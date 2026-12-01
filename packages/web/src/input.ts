/**
 * Input controller: keyboard + gamepad + pointer → gateway commands.
 *
 * Safety model (spec §9: no wire-level watchdog):
 *  - drive commands are re-sent at 20 Hz while input is active
 *  - an explicit zero is sent the moment input goes idle
 *  - E-STOP / blur / gamepad unplug all send zero immediately
 *
 * The re-send is not a nicety. The FC latches 3f/21 and 04/0c: nothing on the
 * robot ever times a speed out (NOTES/13 §5.1), so the last frame sent is the
 * speed it drives at forever. Both the chassis and the turret therefore need a
 * keepalive, and the gateway's own failsafe zeroes any command older than 500 ms
 * — send-on-change alone means every command dies half a second after it is sent.
 *
 * Drift model (dji_robomaster_re NOTES/17): a stick at rest is not zero, and a
 * sub-threshold yaw command is indistinguishable from the FC's own drifting yaw
 * estimate (~1.25 deg/s on a stationary S1, NOTES/13 §10 row 36). So the pad
 * gets a measured per-axis offset + deadzone (padcal.ts), and the final vector
 * gets a floor: anything smaller than minXY / minWz is sent as zero.
 */
import { loadPadCalib, type PadCalib } from './padcal.ts';
import { loadPadMap, type PadAction } from './padmap.ts';

export type Sender = (cmd: Record<string, unknown>) => void;

const DRIVE_KEYS: Record<string, [number, number, number]> = {
  KeyW: [1, 0, 0], KeyS: [-1, 0, 0], KeyA: [0, 1, 0], KeyD: [0, -1, 0],
  KeyQ: [0, 0, 1], KeyE: [0, 0, -1],
};

export class InputController {
  private keys = new Set<string>();
  private loop: number | null = null;
  private lastDrive: [number, number, number] = [0, 0, 0];
  private lastGimbal: [number, number, number] = [0, 0, 0];
  /**
   * Turret vector the pointer or keys last asked for, and when it was asked for.
   * A drag that stops moving stops asking, and the want expires: the FC latches
   * 04/0c, so a latched turret speed runs the gimbal into its endstop and the
   * chassis keeps trying to follow it.
   */
  private gimbalWant: [number, number] = [0, 0];
  private gimbalWantAt = 0;
  private padIndex: number | null = null;
  private firing = false;
  speedLimit = 1.5;
  gimbalSpeed = 120;
  enabled = true;
  /**
   * Measured pad calibration (padcal.ts): subtract per-axis offsets, then use
   * the measured deadzone instead of the old hard-coded 0.12. null = no
   * calibration taken; the 0.12 fallback stays.
   */
  padCalib: PadCalib | null = loadPadCalib();
  /**
   * Command floor in wire units: a final vector smaller than this is drift
   * (stick bias, or the FC's own ~1.25 deg/s yaw estimate), not intent, and
   * goes out as zero. Defaults sit just above the measured robot drift — the
   * gateway's --drive-deadzone-* flags are the same idea on the other side.
   */
  minXY = 0.02; // m/s
  minWz = 2; // deg/s
  /**
   * Turn rate at full right-stick deflection (and held Q/E), deg/s. The old
   * fixed 0.6 × 60 = 36 deg/s cap made the stick feel half-speed next to the
   * keyboard's Q/E; the wire carries up to 600.
   */
  turnRate = 90;
  /** standard-button-index → action, editable in the portal (padmap.ts) */
  padMap: Record<number, PadAction> = loadPadMap();
  /** pad-mapped boost toggle, same multiplier as holding Shift */
  padBoost = false;
  /** Shift / boost-button multiplier on drive and turn speed */
  boostFactor = 2;
  /**
   * Right-stick mode: false = chassis turn (the default), true = turret
   * yaw/pitch. One stick, one job — toggled by T or a mapped button.
   */
  stickTurret = false;
  /** last-known turret suspend state, so pad and button cannot desync */
  gimbalSuspended = false;
  /** UI sync for actions the portal also exposes as buttons */
  onPadAction?: (action: PadAction) => void;
  private padDown = new Set<number>();
  /** told when input goes live / paused (tab visibility), for the portal's banner */
  onPause?: (live: boolean) => void;

  constructor(private send: Sender) {}

  attach(target: HTMLElement): void {
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
    window.addEventListener('blur', () => { this.keys.clear(); this.emergency(); });
    // A hidden tab cannot keep the 20 Hz keepalive alive: browsers throttle timers
    // in background tabs, and Safari clamps setInterval to roughly 1 Hz. The
    // gateway's 500 ms staleness zero then cuts every command off, and the next
    // tick re-latches it — a robot that rotates a few degrees, stops, and lurches
    // again, which is what looks like the chassis twitching to one side. So a
    // hidden page stops and stops accepting input; it does not get to drive a
    // robot it cannot keep talking to.
    document.addEventListener('visibilitychange', () => {
      const hidden = document.visibilityState === 'hidden';
      this.enabled = !hidden;
      if (hidden) { this.keys.clear(); this.emergency(); }
      this.onPause?.(!hidden);
    });
    window.addEventListener('gamepadconnected', (e) => { this.padIndex = (e.gamepad as Gamepad).index; });
    window.addEventListener('gamepaddisconnected', () => { this.padIndex = null; this.emergency(); });

    // pointer drag on the video = turret velocity while dragging
    let dragging = false;
    target.addEventListener('pointerdown', (e) => {
      dragging = true;
      target.setPointerCapture(e.pointerId);
    });
    target.addEventListener('pointermove', (e) => {
      if (!dragging || !this.enabled) return;
      const yaw = -e.movementX * 2;
      const pitch = -e.movementY * 2;
      this.wantGimbal(clamp(yaw, -180, 180), clamp(pitch, -180, 180));
    });
    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      this.wantGimbal(0, 0);
    };
    target.addEventListener('pointerup', endDrag);
    target.addEventListener('pointercancel', endDrag);

    this.loop = setInterval(() => this.tick(), 50) as unknown as number;
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    // Only keydown is filtered — by focus, and by `enabled` (a hidden tab). Filtering
    // keyup too leaves a key stuck in the set when focus moves into the resolution
    // select (or any form control) while the key is held — and a stuck Q/E is a
    // chassis that rotates forever, because the FC never times a speed command out.
    if (down && ((this.enabled === false) || (e.target as HTMLElement)?.tagName?.match(/INPUT|SELECT|TEXTAREA/))) return;
    if (down) {
      this.keys.add(e.code);
      if (e.code === 'Space' && !e.repeat && this.enabled) this.fire('gel');
      if (e.code === 'KeyR' && !e.repeat) this.send({ c: 'gimbal_recenter', speed: this.gimbalSpeed });
      if (e.code === 'KeyT' && !e.repeat && this.enabled) this.toggleStickMode();
    } else {
      this.keys.delete(e.code);
      if (e.code.startsWith('Arrow')) this.gimbalWant = [0, 0]; // released turret key
    }
    if (e.code === 'Space') e.preventDefault();
  }

  fire(type: 'gel' | 'ir'): void {
    if (!this.enabled || this.firing) return;
    this.firing = true;
    setTimeout(() => (this.firing = false), 250);
    this.send({ c: 'fire', type, times: 1 });
  }

  emergency(): void {
    this.send({ c: 'stop' });
    this.keys.clear();
    this.gimbalWant = [0, 0];
    this.lastDrive = [0, 0, 0];
    this.lastGimbal = [0, 0, 0];
  }

  /** ask for a turret velocity; the tick loop keeps it alive, and an unrefreshed want expires */
  private wantGimbal(yaw: number, pitch: number): void {
    this.gimbalWant = [yaw, pitch];
    this.gimbalWantAt = performance.now();
  }

  toggleSuspend(): void {
    this.gimbalSuspended = !this.gimbalSuspended;
    this.send({ c: 'gimbal_suspend', on: this.gimbalSuspended });
  }

  toggleStickMode(): void {
    this.stickTurret = !this.stickTurret;
    this.onPadAction?.('stick_mode');
  }

  /**
   * Mapped buttons: fire actions are hold-to-repeat (`fire` rate-limits itself),
   * everything else is edge-triggered — one press, one command. The FC latches
   * (NOTES/13 §5.1), so a held "stop" or "work reset" repeating at 20 Hz would
   * fight the next command the moment the stick moved.
   */
  private tickPadButtons(pad: Gamepad): void {
    for (const key of Object.keys(this.padMap)) {
      const i = Number(key);
      const action = this.padMap[i];
      if (!action || action === 'none') continue;
      const b = pad.buttons[i];
      const down = !!b && (b.pressed || b.value > 0.5);
      const was = this.padDown.has(i);
      if (down) this.padDown.add(i); else this.padDown.delete(i);
      if (action === 'fire_gel' || action === 'fire_ir') {
        if (down) this.fire(action === 'fire_gel' ? 'gel' : 'ir');
        continue;
      }
      if (!down || was) continue;
      switch (action) {
        case 'stop': this.emergency(); break;
        case 'recenter': this.send({ c: 'gimbal_recenter', speed: this.gimbalSpeed }); break;
        case 'work_cycle':
          // 1→0→1: the verified cure for wheel creep and a drifting yaw
          // estimate (dji_robomaster_re NOTES/17 §6b); the gap is the mode-0 dwell.
          this.send({ c: 'work_mode', mode: 0 });
          setTimeout(() => this.send({ c: 'work_mode', mode: 1 }), 300);
          break;
        case 'work_off': this.send({ c: 'work_mode', mode: 0 }); break;
        case 'work_on': this.send({ c: 'work_mode', mode: 1 }); break;
        case 'suspend': this.toggleSuspend(); this.onPadAction?.('suspend'); break;
        case 'calibrate': this.onPadAction?.('calibrate'); break;
        case 'boost': this.padBoost = !this.padBoost; this.onPadAction?.('boost'); break;
        case 'stick_mode': this.toggleStickMode(); break;
      }
    }
  }

  private tick(): void {
    if (!this.enabled) return;
    let [x, y, z] = [0, 0, 0];
    let turretYaw = 0, turretPitch = 0;

    for (const code of this.keys) {
      const k = DRIVE_KEYS[code];
      if (k) { x += k[0]; y += k[1]; z += k[2] * (this.turnRate / 60); }
      if (code === 'ArrowLeft') turretYaw -= 1;
      if (code === 'ArrowRight') turretYaw += 1;
      if (code === 'ArrowUp') turretPitch += 1;
      if (code === 'ArrowDown') turretPitch -= 1;
    }
    const boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') || this.padBoost ? this.boostFactor : 1;

    // gamepad overlay: left stick drive, right stick turret, mapped buttons
    const pad = this.padIndex !== null ? navigator.getGamepads()[this.padIndex] : null;
    if (pad) {
      // Measured calibration first: subtract the at-rest bias, then apply the
      // deadzone that was derived from the pad's own noise floor. A worn stick
      // biased past a fixed 0.12 otherwise sends a small non-zero z at 20 Hz
      // forever — healthy keepalive, so no failsafe fires, and the robot turns.
      const cal = this.padCalib;
      const dzv = (v: number, axis: number) => {
        const raw = v - (cal?.offsets[axis] ?? 0);
        const dz = cal?.deadzone ?? 0.12;
        return Math.abs(raw) < dz ? 0 : raw;
      };
      x += dzv(-(pad.axes[1] ?? 0), 1); y += dzv(-(pad.axes[0] ?? 0), 0);
      if (this.stickTurret) {
        // turret mode: right stick X = yaw, Y = pitch, and the stick contributes
        // no chassis turn — keyboard Q/E still rotates the chassis if wanted
        turretYaw += dzv(pad.axes[2] ?? 0, 2);
        turretPitch += dzv(-(pad.axes[3] ?? 0), 3);
      } else {
        // turnRate/60 so full right-stick deflection lands on turnRate deg/s once
        // the tick multiplies by 60 below; the old hard 0.6 capped the stick at
        // 36 deg/s — half the keyboard's Q/E rate, and it felt dead.
        z += dzv(-(pad.axes[3] ?? 0), 3) * (this.turnRate / 60);
        turretYaw += dzv(pad.axes[2] ?? 0, 2);
        turretPitch += dzv(-(pad.axes[5] ?? 0), 5);
      }
      this.tickPadButtons(pad);
    }

    const lim = this.speedLimit * boost;
    let vx = clamp(x * lim, -3.5, 3.5);
    let vy = clamp(y * lim, -3.5, 3.5);
    let wz = clamp(z * 60 * boost, -600, 600);
    // Floor last, after every source is summed: a vector this small cannot be
    // told apart from drift on the wire, so it is not worth latching.
    if (Math.abs(vx) < this.minXY) vx = 0;
    if (Math.abs(vy) < this.minXY) vy = 0;
    if (Math.abs(wz) < this.minWz) wz = 0;

    // A nonzero vector is re-sent every tick as a keepalive; only the transition to
    // zero is edge-triggered. Sending on change alone lets the gateway's 500 ms
    // failsafe zero the command while the key is still held, so the robot lurches
    // on every input change and stops half a second later — what looks like the
    // chassis twitching to one side.
    const drive: [number, number, number] = [round2(vx), round2(vy), round2(wz)];
    if (drive[0] !== this.lastDrive[0] || drive[1] !== this.lastDrive[1] || drive[2] !== this.lastDrive[2]
      || drive[0] || drive[1] || drive[2]) {
      this.lastDrive = drive;
      this.send({ c: 'drive', x: drive[0], y: drive[1], z: drive[2] });
    }

    // keys win over the pointer; a want nothing refreshed goes to zero, which is the
    // only thing that stops a latched 04/0c when a drag stops moving
    if (turretYaw || turretPitch) this.wantGimbal(turretYaw * this.gimbalSpeed, turretPitch * this.gimbalSpeed);
    else if (performance.now() - this.gimbalWantAt > 120) this.gimbalWant = [0, 0];

    const gimbal: [number, number, number] = [Math.round(this.gimbalWant[0]), 0, Math.round(this.gimbalWant[1])];
    if (gimbal[0] !== this.lastGimbal[0] || gimbal[2] !== this.lastGimbal[2] || gimbal[0] || gimbal[2]) {
      this.lastGimbal = gimbal;
      this.send({ c: 'gimbal_speed', yaw: gimbal[0], roll: gimbal[1], pitch: gimbal[2] });
    }
  }

  /** current drive vector for the HUD */
  get driveVector(): [number, number, number] { return this.lastDrive; }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round2 = (v: number) => Math.round(v * 100) / 100;
