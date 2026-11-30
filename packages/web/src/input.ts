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
 */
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
  gimbalSpeed = 45;
  enabled = true;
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
      if (e.code === 'KeyR' && !e.repeat) this.send({ c: 'gimbal_recenter', speed: 120 });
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

  private tick(): void {
    if (!this.enabled) return;
    let [x, y, z] = [0, 0, 0];
    let turretYaw = 0, turretPitch = 0;

    for (const code of this.keys) {
      const k = DRIVE_KEYS[code];
      if (k) { x += k[0]; y += k[1]; z += k[2]; }
      if (code === 'ArrowLeft') turretYaw -= 1;
      if (code === 'ArrowRight') turretYaw += 1;
      if (code === 'ArrowUp') turretPitch += 1;
      if (code === 'ArrowDown') turretPitch -= 1;
    }
    const boost = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight') ? 2 : 1;

    // gamepad overlay: left stick drive, right stick turret, RT fire
    const pad = this.padIndex !== null ? navigator.getGamepads()[this.padIndex] : null;
    if (pad) {
      const dz = (v: number) => (Math.abs(v) < 0.12 ? 0 : v);
      x += dz(-(pad.axes[1] ?? 0)); y += dz(-(pad.axes[0] ?? 0)); z += dz(-(pad.axes[3] ?? 0)) * 0.6;
      turretYaw += dz(pad.axes[2] ?? 0);
      turretPitch += dz(-(pad.axes[5] ?? 0));
      const rt = pad.buttons[7]?.value ?? 0;
      if (rt > 0.5) this.fire('gel');
    }

    const lim = this.speedLimit * boost;
    const vx = clamp(x * lim, -3.5, 3.5);
    const vy = clamp(y * lim, -3.5, 3.5);
    const wz = clamp(z * 60 * boost, -600, 600);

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
