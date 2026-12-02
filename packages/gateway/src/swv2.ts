/**
 * SwV2Link — the camera, telemetry and stick-control carrier on current S1
 * firmware (dji_robomaster_re NOTES/14_raw_protocol_spec.md §1.3–§1.4, §1.9).
 *
 * Why this exists: the last public firmware binds **no network SDK port at all**
 * — no UDP 20020/30030, no TCP 40921/40922 — so RobotLink's media path
 * (`armStream`) has nothing to dial. UDP 10607 is open, needs no key, and a bare
 * manage request is served 1280x720 25 fps plaintext Annex-B H.264 plus VIRTUAL_BUS
 * telemetry, with nothing installed on the robot and no DJI app connected. Four
 * 20 s runs against hardware confirmed it (§1.4.1).
 *
 * It is also a **control door**, just not the SDK one: a `0x3f` RM command sent
 * here is accepted by the transport and never relayed to the mobile path, so the
 * documented command set does not work. What does work is the app's own actuation
 * frame — `SPECIAL / RM_CONTROL`, an 11-byte stick payload, streamed at 50 Hz in the same
 * type-4 packets that carry the acks (§1.9). That drives the robot with no key, no
 * SDK service, no bridge and nothing installed, which is why `drive` and
 * `gimbal_speed` in server.ts land here when the SDK session is not up.
 *
 * A stick frame is itself the flow-control ack, so at 50 Hz the window never
 * stalls and one session carries control, telemetry and video at once.
 *
 * The two receiver mechanics that decide whether you get video at all:
 *
 *  1. **Ack the window.** The robot sends 99 type-2 packets and stops. Our type-4
 *     ack's channel slot 0 must carry the seq_field of the last type-2 packet we
 *     received — not a copy of the robot's slot 0. So `onMessage` acks on the
 *     timer *and* immediately when the credit runs out; a timer-only client
 *     stalls after one window. The ack *rate* is also the throttle: 1 ack/s gave
 *     1.0 Mbit/s, 10 ack/s gave 2.0 Mbit/s, both at the same 25 fps — the encoder
 *     spends the extra bandwidth on bits per frame, not on fewer dropped frames.
 *  2. **Never wait for an IDR.** Main@L4.1, 45-frame rolling intra refresh, no
 *     IDR frames at all. We emit as soon as an SPS is seen; the browser's
 *     AnnexBParser calls the SPS/PPS-prefixed slice a key frame, which happens
 *     every 1.8 s — that is the resync cost of joining mid-stream.
 *
 * Wire shape out is identical to the TCP media path: raw Annex-B on the `video`
 * event, so server.ts keeps one binary tag (0x00) and the browser keeps one
 * parser.
 */
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  CONNECT_SETUP,
  CONNECT_SETUP_SHA,
  ARM_SETUP,
  ARM_SETUP_SHA,
  STICK_HZ_ACTIVE,
  STICK_HZ_IDLE,
  STICK_MASK_ALL,
  SWV2_LINK,
  SWV2_LINK_ALT,
  SWV2_PORT,
  SWV2_TYPE,
  SWV2_WINDOW,
  SwV2Session,
  V2_CMD_TYPE,
  buildManage,
  decodeDataAnalysis,
  decodeGimbalPosition,
  decodeV2All,
  isV2Ack,
  parsePacket,
  seqField,
  sticksEqual,
  sticksFromVector,
  type GimbalPosition,
  type MotionReport,
  type MotionVector,
  type StickChannels,
  type StickScale,
  type SwV2Packet,
} from '@rmw/core';

export interface SwV2Options {
  robotIp: string;
  /** 10607 — the only port this transport exists on */
  port?: number;
  /**
   * Ack/keepalive rate in Hz. It is the bandwidth throttle: ~1.0 Mbit/s at 1,
   * ~2.0 Mbit/s at 10 (measured). Must stay > ~2 Hz for a 25 fps 720p stream to
   * keep a 99-packet window moving; default 10.
   */
  ackHz?: number;
  /**
   * Open the app's second link (0x71ec) and arm media there with
   * COMMON/cmd01 + RM/PRODUCT_ATTRIBUTE_GET to the media host 0x28, which returns
   * the camera capability
   * report (model string, e.g. `W0607_1860AC01`). Purely informational: a bare
   * manage on the control link already streams (§1.4).
   */
  armMedia?: boolean;
  /**
   * Replay the official app's connect sequence after the manage ack, from the
   * generated `CONNECT_SETUP` table. Off by default: the sequence contains frames
   * that write the robot's clock, WiFi country code and config file, and it is not
   * yet known which (if any) of them enable actuation after a reboot. When a
   * `--swv2-stick` run reads still on a freshly rebooted robot, this is the switch
   * to try — see NOTES/14 §1.9 and the skip list below.
   */
  connectReplay?: boolean;
  /**
   * Send the actuation enable (`40/3f/09` + the 236-byte parameter write) after the
   * manage ack. On by default, because without it a freshly powered-on robot answers
   * the stick frame and never moves — see `armActuation()` and NOTES/14 §1.9. Off
   * only for experiments that want to observe the unarmed case.
   */
  arm?: boolean;
  /**
   * Send the telemetry subscription — the `48/01`/`48/03`/`48/04` frames out of the
   * generated `CONNECT_SETUP` table, and nothing else from it — after the manage ack.
   * On by default, because `48/08` (position, velocity, `gimbal_pos`) only flows for
   * a boot in which someone has subscribed, and the subscription is a separate
   * robot-global state from the actuation enable: `arm` alone buys actuation with no
   * readout. Only the `48` frames are sent — not the clock write, country-code write
   * or config write that the rest of the table carries. See `subscribeTelemetry()`
   * and NOTES/14 §1.10.
   */
  subscribe?: boolean;
  /** piggyback the app's idle stick frame on every Nth ack */
  pollFrames?: number;
  /**
   * Arm the `SPECIAL / RM_CONTROL` stick stream — the app's own actuation frame —
   * so `drive` and
   * `gimbalSpeed` on this link move the robot. Default true. It is the only
   * actuation path on firmware that binds no SDK port, and it needs nothing on the
   * robot side.
   */
  drive?: boolean;
  /**
   * Stick rate while a command is non-zero, default 50 Hz — the rate the official
   * app uses. Rate is not cosmetic: hdvt holds a stick state that expires, so a
   * slow send reads as "not driving" (§1.9).
   */
  stickHz?: number;
  /** Stick rate at centre, default 11 Hz — also the app's own idle rate. */
  stickIdleHz?: number;
  /**
   * Engaged-stick mask on every frame, default 3 (both sticks). This is the
   * actuation gate: mask 0 never moves the robot and a channel whose bit is clear
   * is ignored, so holding both engaged is the only setting that cannot gate a
   * command off. Only worth lowering to reproduce a capture byte-for-byte.
   */
  stickMask?: 0 | 1 | 2 | 3;
  /**
   * What a full stick deflection (±660) stands for, in the portal's units.
   * Defaults to the SDK command maxima (3.5 m/s, 600 deg/s, 540 deg/s) — full
   * authority, not a measured calibration. Lower it to make the stick gentler.
   */
  stickScale?: StickScale;
  /**
   * Command floor, same shape and meaning as RobotLink's `driveDeadzone`: a
   * sub-threshold vector is sensor drift, not intent, and on this transport it
   * would become a handful of stick counts the robot would chase at 50 Hz.
   */
  driveDeadzone?: { xy?: number; z?: number; pitch?: number };
}

export interface SwV2State {
  /** matches RobotLink.state.video so the portal's video toggle drives either */
  video: boolean;
  open: boolean;
  cameraModel: string | null;
  /** the stick stream is armed and the session is open, so drive() reaches the robot */
  control: boolean;
}

/**
 * The app's idle stick payload: every channel centred, mask 0, fire clear.
 * What earlier read as a device-version poll is the stick frame at rest (§1.9) —
 * and the app never stops sending it, which is the shape a driver should copy:
 * hdvt holds a stick state that expires, so an idle stream is part of the protocol.
 */
const AT_REST: StickChannels = {};

/**
 * Connect frames the gateway will not replay, keyed `set/id`, with the reason.
 *
 * The table is capture data and says what the app sent; this list is a decision
 * about what is safe for a third-party client to send into someone's robot. It
 * stays separate from the generated table on purpose: regenerating the table from
 * a new capture must never silently add a clock write.
 */
export const CONNECT_SKIP: Readonly<Record<string, string>> = {
  '02/54': 'writes the camera clock from the phone’s wall time',
  '07/30': 'sets the WiFi country code — regulatory, and wrong values de-band the radio',
  '00/32': 'ATIVATE_CONFIG to the media host: config-file side effects',
  '3f/a3': 'SCRIPT_CTRL with a 33-byte body — starts script machinery',
  '3f/b3': 'PLAY_SOUND_TASK — makes the robot beep',
  '3f/19': 'to receiver 0x03, unnamed in the SDK — unknown effect',
  '02/34': 'SET_ZOOM_PARAM — moves the camera lens',
  '0a/a3': 'ENABLE_SDK_FUNC to 0xf1 — toggles the on-robot SDK service',
};

export class SwV2Link extends EventEmitter {
  private readonly port: number;
  private readonly ackHz: number;
  private readonly pollFrames: number;
  private readonly driveEnabled: boolean;
  private readonly armEnabled: boolean;
  private readonly subscribeEnabled: boolean;
  private readonly stickHz: number;
  private readonly stickIdleHz: number;
  private readonly stickMask: 0 | 1 | 2 | 3;
  private readonly stickScale: StickScale;
  private readonly deadzone: { xy?: number; z?: number; pitch?: number };
  private sock: dgram.Socket | null = null;
  private session: SwV2Session | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private manageTimer: NodeJS.Timeout | null = null;
  private stallTimer: NodeJS.Timeout | null = null;
  private stickTimer: NodeJS.Timeout | null = null;
  private manageTries = 0;
  private lastRxAt = 0;
  private lastStats = { rxStream: 0, videoBytes: 0, at: 0 };
  /**
   * The command the stick stream is currently broadcasting, in the portal's
   * units. There is no single "send a drive command" packet on this transport:
   * the command IS the stream, so a new command only replaces what the next tick
   * sends. That is also why nothing has to be cancelled on shutdown — the stream
   * falls back to the centred frame.
   */
  private stickVector: MotionVector = {};
  /** tick counter, used to drop to `stickIdleHz` when the vector is centred */
  private stickTick = 0;
  private sticksSent = 0;
  private stickLogged = false;
  /**
   * The stream's own 13-bit counter, one step per packet. It is the only loss
   * signal this protocol offers — there is no retransmission — and a hole lands
   * inside whichever NAL was being filled, which is what makes the browser's
   * decoder fail. Tracking it says how lossy the WiFi path really is.
   */
  private lastStreamSeq = -1;
  private gapCount = 0;
  private lostPkts = 0;
  /** suppress video bytes until the first SPS so the browser never starts on a partial GOP */
  private paramsSeen = false;
  private stalled = false;
  private polls = 0;
  closed = false;

  readonly opts: SwV2Options;
  readonly state: SwV2State = { video: false, open: false, cameraModel: null, control: false };

  /**
   * Last 48/08 motion report — position in metres, velocity in m/s. Arrives at
   * the 1 Hz the subscription asked for, so it confirms that a phase moved the
   * robot; it is far too slow to close a control loop. Null until the first
   * 62-byte push. `dji_robomaster_re/NOTES/14_raw_protocol_spec.md` §1.10.
   */
  motion: MotionReport | null = null;

  /**
   * Last 48/08 `gimbal_pos` push — four angles in degrees, arriving at 10 Hz.
   * Unlike the motion report this is fast enough to close a loop with, and it
   * is the only feedback on the gimbal axes. Null until the first 11-byte push;
   * `gimbalTotal` is the health signal, since a session that receives nothing
   * has no evidence either way (§1.10).
   */
  gimbal: GimbalPosition | null = null;
  gimbalTotal = 0;

  constructor(opts: SwV2Options) {
    super();
    this.opts = opts;
    this.port = opts.port ?? SWV2_PORT;
    this.ackHz = Math.max(2, Math.min(20, opts.ackHz ?? 10));
    this.pollFrames = opts.pollFrames ?? 10;
    this.driveEnabled = opts.drive ?? true;
    this.armEnabled = opts.arm ?? true;
    this.subscribeEnabled = opts.subscribe ?? true;
    this.stickHz = Math.max(5, Math.min(100, opts.stickHz ?? STICK_HZ_ACTIVE));
    this.stickIdleHz = Math.max(1, Math.min(this.stickHz, opts.stickIdleHz ?? STICK_HZ_IDLE));
    this.stickMask = opts.stickMask ?? STICK_MASK_ALL;
    this.stickScale = opts.stickScale ?? {};
    this.deadzone = opts.driveDeadzone ?? {};
  }

  private log(level: string, msg: string) {
    this.emit('log', { level, msg, ts: Date.now() });
  }

  /**
   * Open the session. Resolves once the robot has answered the manage request;
   * rejects if it never does, which on this firmware means 10607 is filtered or
   * the robot is not on this network — not an auth failure, there is no auth.
   */
  async start(): Promise<void> {
    if (this.sock) return;
    this.closed = false;
    this.session = new SwV2Session({ linkId: SWV2_LINK });
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock = sock;
    sock.on('message', (b, rinfo) => this.onMessage(b, rinfo));
    sock.on('error', (e) => this.log('warn', `sw_v2 udp: ${(e as Error).message}`));

    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('udp bind timeout')), 2000);
      sock.bind(0, () => {
        clearTimeout(t);
        resolve();
      });
    });
    this.log('info', `sw_v2 link to ${this.opts.robotIp}:${this.port} from :${sock.address().port} `
      + `(ack ${this.ackHz} Hz = the bandwidth throttle)`);

    this.sendManage();
    // The manage request is the only packet that allocates peer state, so
    // nothing else is worth sending until it is answered.
    await new Promise<void>((resolve, reject) => {
      let check: NodeJS.Timeout;
      const t = setTimeout(() => {
        clearInterval(check);
        reject(new Error(`no manage ack from ${this.opts.robotIp}:${this.port}`));
      }, 6000);
      check = setInterval(() => {
        if (this.session?.open) {
          clearTimeout(t);
          clearInterval(check);
          resolve();
        }
      }, 100);
    });

    this.state.open = true;
    this.state.video = true;
    this.state.control = this.driveEnabled;
    this.emit('state', { ...this.state });
    this.lastRxAt = Date.now();
    // the throughput sampler needs a real baseline; leaving `at` at 0 makes the
    // first rate line divide by the epoch
    this.lastStats = { rxStream: 0, videoBytes: 0, at: this.lastRxAt };
    this.lastStreamSeq = -1;
    this.gapCount = 0;
    this.lostPkts = 0;

    const every = Math.round(1000 / this.ackHz);
    this.ackTimer = setInterval(() => this.sendAck(), every);
    this.stallTimer = setInterval(() => this.checkStall(), 2000);
    // Before the stick timer: a cold-booted robot is deaf to `01/04` until this
    // lands, so arming after the first stick frame wastes the first second.
    if (this.armEnabled) this.armActuation();
    if (this.subscribeEnabled) this.subscribeTelemetry();
    if (this.driveEnabled) {
      this.stickTick = 0;
      this.stickTimer = setInterval(() => this.sendStick(), Math.round(1000 / this.stickHz));
      this.log('info', `stick stream armed: SPECIAL/RM_CONTROL at ${this.stickHz} Hz driving, `
        + `${this.stickIdleHz} Hz at rest, mask ${this.stickMask} (the actuation gate)`);
    }
    if (this.opts.armMedia) this.armMedia();
    if (this.opts.connectReplay) this.replayConnectSetup();
  }

  private sendManage(): void {
    const s = this.session;
    if (!s || this.closed || s.open) return;
    this.manageTries++;
    this.send(s.managePacket());
    if (this.manageTries < 5) this.manageTimer = setTimeout(() => this.sendManage(), 1200);
  }

  /**
   * Arm the media host the way the app does: `COMMON/cmd01` (the camera buffer
   * name) and `RM/PRODUCT_ATTRIBUTE_GET` (the serial), both cmd_type REQ_ACK to
   * receiver 0x28 on type-5, on the media link's own counters. The `ACK` replies
   * are the camera capability report. Not required for video.
   */
  private armMedia(): void {
    const s = this.session;
    if (!s) return;
    const manage = buildManage(SWV2_LINK_ALT, seqField(0x1234));
    this.send(manage);
    for (const [cmdSet, cmdId, payload] of [
      [0x00, 0x01, new Uint8Array(0)],
      [0x3f, 0xfe, Uint8Array.from([0x00])],
    ] as const) {
      this.send(s.request(cmdSet, cmdId, payload,
        { receiver: 0x28, reliable: true, linkId: SWV2_LINK_ALT, cmdType: V2_CMD_TYPE.REQ_ACK }));
    }
  }

  /**
   * Replay the app's connect sequence, in capture order, on this session's own
   * counters. Every frame in the table rode the reliable channel, which is the
   * only channel the robot acks on (§9), so `reliable` is taken from the frame
   * rather than assumed.
   *
   * This is deliberately not part of `start()`: it is an experiment, not a
   * handshake. Whether any of these frames carry an actuation enable that a reboot
   * clears is still open (NOTES/14 §1.9), and a replay that is not needed is just
   * 488 bytes of someone else's session — including a clock write — sent into a
   * robot we do not own.
   */
  private replayConnectSetup(): void {
    const s = this.session;
    if (!s) return;
    let sent = 0;
    let skipped = 0;
    for (const f of CONNECT_SETUP) {
      const key = `${f.cmdSet.toString(16).padStart(2, '0')}/`
        + `${f.cmdId.toString(16).padStart(2, '0')}`;
      const why = CONNECT_SKIP[key];
      if (why) {
        skipped++;
        this.log('info', `connect replay skip ${key} ${f.name || '(unnamed)'}: ${why}`);
        continue;
      }
      this.send(s.request(f.cmdSet, f.cmdId, Buffer.from(f.payload, 'hex'), {
        receiver: f.receiver,
        cmdType: f.cmdType,
        reliable: f.pktType === SWV2_TYPE.P2R_RELIABLE,
      }));
      sent++;
    }
    this.log('info', `connect replay: ${sent} frames sent, ${skipped} skipped `
      + `(table ${CONNECT_SETUP.length}, sha ${CONNECT_SETUP_SHA.slice(0, 12)})`);
  }

  /**
   * Send the actuation enable: `40/3f/09` + the 236-byte parameter write, from the
   * generated `ARM_SETUP` table.
   *
   * A freshly powered-on robot ignores a byte-perfect stick frame without it: hdvt
   * answers `01/04` and never moves, and no telemetry arrives either. The write is
   * robot-global and outlives the official app's own session, but a power cycle
   * clears it, so every link has to make it once per boot (NOTES/14 §1.9, VERIFIED
   * live on four boots: same byte-perfect frame, no motion before the write,
   * +0.408 m and +35 deg after it).
   *
   * It is *not* part of the connect sequence — the app sends it ~30 s into its
   * session — which is why every earlier "replay the connect sequence" bisect came
   * back empty. DJI's own SDK table names this command `RM/GAME_STATE_SYNC`, and the
   * blob is a parameter table (13 key/value records, keys 1001..1010 and 1030..1033);
   * which key carries the enable is still unknown, so the frame is replayed verbatim
   * from the app's session rather than reconstructed.
   */
  private armActuation(): void {
    const s = this.session;
    if (!s) return;
    let sent = 0;
    for (const f of ARM_SETUP) {
      this.send(s.request(f.cmdSet, f.cmdId, Buffer.from(f.payload, 'hex'), {
        receiver: f.receiver,
        cmdType: f.cmdType,
        reliable: f.pktType === SWV2_TYPE.P2R_RELIABLE,
      }));
      sent++;
    }
    this.log('info', `actuation armed: ${sent} frame(s) `
      + ARM_SETUP.map((f) => `${f.cmdSet.toString(16).padStart(2, '0')}/`
        + `${f.cmdId.toString(16).padStart(2, '0')} ${f.name || '(unnamed)'}`).join(', ')
      + ` (table sha ${ARM_SETUP_SHA.slice(0, 12)}); without this a freshly booted `
      + 'robot answers the stick frame and does not move');
  }

  /**
   * Subscribe `48/08` the way the app does: the VIRTUAL_BUS frames from the generated
   * `CONNECT_SETUP` table, in capture order, on the reliable channel — `48/01`
   * ADD_NODE, then `48/04` DEL_MSG + `48/03` ADD_MSG twice (the 62-byte motion report
   * at 1 Hz and the 11-byte `gimbal_pos` at 10 Hz). Nothing else from the table: the
   * clock write, the WiFi country-code write and the config write are deliberately
   * left in it (NOTES/14 §1.9 skip list).
   *
   * This is a separate write from `armActuation()`, and the two are separate
   * robot-global states, both cleared by a power cycle: the enable without the
   * subscription drives a cold robot that reports nothing, and the subscription
   * without the enable reports without driving. Verified live as the three-step
   * recipe — manage, `3f/09`, subscribe — on four boots (NOTES/14 §1.9).
   */
  private subscribeTelemetry(): void {
    const s = this.session;
    if (!s) return;
    let sent = 0;
    for (const f of CONNECT_SETUP) {
      if (f.cmdSet !== 0x48) continue;
      this.send(s.request(f.cmdSet, f.cmdId, Buffer.from(f.payload, 'hex'), {
        receiver: f.receiver,
        cmdType: f.cmdType,
        reliable: f.pktType === SWV2_TYPE.P2R_RELIABLE,
      }));
      sent++;
    }
    this.log('info', `telemetry subscribed: ${sent} VIRTUAL_BUS frame(s) from the `
      + `connect table (48/01, 48/04+48/03 x2) — 48/08 motion at 1 Hz, gimbal_pos at `
      + '10 Hz; without this a freshly booted robot reports nothing at all');
  }

  private send(bytes: Uint8Array): void {
    this.sock?.send(bytes, this.port, this.opts.robotIp, (e) => {
      if (e) this.log('warn', `sw_v2 send: ${e.message}`);
    });
  }

  private sendAck(): void {
    const s = this.session;
    if (!s?.open) return;
    this.polls++;
    if (!this.driveEnabled && this.polls % this.pollFrames === 0) {
      // the app's 1 Hz at-rest stick frame, riding the same type-4. With the
      // stick stream armed this is redundant — the stream sends this exact frame
      // at its idle rate — and every extra ack is extra video bandwidth.
      this.send(s.stickPacket(AT_REST, { mask: 0 }));
      return;
    }
    // The timer keeps running even while the stick stream is armed, and that is a
    // bandwidth decision, not a correctness one: a stick frame is an ack too, so
    // 50 Hz of it slides the window on its own. But the ack *rate* is also the
    // encoder's throttle, so letting the stream set the cadence would silently
    // override --swv2-ack and raise the video bitrate while driving. Both go out;
    // the effective cadence while driving is ackHz + stickHz.
    this.send(s.ackPacket());
  }

  /**
   * One tick of the stick stream. Rate is the whole trick: the app runs this
   * frame at ~50 Hz while driving and drops to ~11 Hz at rest, and hdvt holds a
   * stick state that expires, so a slow send reads as "not driving".
   *
   * At rest the frame is the app's own idle constant — mask 0, valid clear —
   * because that is what the capture shows. While driving the mask is held at
   * `stickMask` (default 3): the mask is the actuation gate, and both bits set is
   * the one setting that can never gate a channel off.
   */
  private sendStick(): void {
    const s = this.session;
    if (!s?.open || this.closed) return;
    const ch = sticksFromVector(this.stickVector, this.stickScale);
    const driving = !sticksEqual(ch, AT_REST);
    this.stickTick++;
    if (!driving) {
      const every = Math.max(1, Math.round(this.stickHz / this.stickIdleHz));
      if (this.stickTick % every) return;
    }
    this.send(s.stickPacket(ch, { mask: driving ? this.stickMask : 0 }));
    this.sticksSent++;
  }

  /**
   * Chassis command, same units as the SDK's 3f/21: m/s forward, m/s left,
   * deg/s CCW. It becomes ch1 / ch0 / ch6 on the stick frame — note ch6 is
   * clockwise-positive, so the yaw sign flips on the way out.
   */
  drive(x: number, y: number, zDegPerSec: number): void {
    if (!this.driveEnabled) {
      if (!this.stickLogged) {
        this.stickLogged = true;
        this.log('warn', 'sw_v2 drive ignored: the stick stream is disabled on this link');
      }
      return;
    }
    // Same floor as the SDK path: a drifting yaw estimate of ~1.25 deg/s on a
    // still robot would otherwise become a live stick count 50 times a second.
    const dz = this.deadzone;
    if (Math.abs(x) < (dz.xy ?? 0)) x = 0;
    // One floor for both axes, in m/s. Worth knowing that strafing saturates at
    // 0.15 m/s while forward goes to 0.65 (NOTES/14 §1.11), so a floor sized for
    // forward eats most of the strafe range: keep this small (it defaults to 0)
    // and use --drive-deadzone-* only for a gamepad that genuinely drifts.
    if (Math.abs(y) < (dz.xy ?? 0)) y = 0;
    if (Math.abs(zDegPerSec) < (dz.z ?? 0)) zDegPerSec = 0;
    this.stickVector = { ...this.stickVector, vx: x, vy: y, wz: zDegPerSec };
    if (!this.session?.open) this.log('warn', 'sw_v2 drive before the session is open — the frame is not queued');
  }

  /**
   * Gimbal pitch rate in deg/s, up positive → ch4. There is no gimbal-yaw or
   * roll channel on this frame: the app turns the head by rotating the chassis,
   * so `yaw` belongs to drive(), not here.
   */
  gimbalSpeed(pitchDegPerSec: number): void {
    if (!this.driveEnabled) return;
    if (Math.abs(pitchDegPerSec) < (this.deadzone.pitch ?? 0)) pitchDegPerSec = 0;
    this.stickVector = { ...this.stickVector, pitch: pitchDegPerSec };
  }

  /**
   * Centre everything. On this transport that is not a special command — it is
   * the at-rest frame the stream sends anyway — so calling it is about latency,
   * not correctness: the next tick goes out centred instead of the previous
   * vector.
   */
  stopAll(): void {
    this.stickVector = {};
  }

  /** The command the stream is broadcasting, for the portal's HUD. */
  get sticks(): MotionVector {
    return { ...this.stickVector };
  }

  private onMessage(b: Buffer, rinfo: dgram.RemoteInfo): void {
    const s = this.session;
    if (!s) return;
    const p = parsePacket(new Uint8Array(b));
    if (!p) return;
    if (rinfo.port !== this.port) return; // our own unicast loopback, if any
    this.lastRxAt = Date.now();
    s.onRx(p);

    if (SwV2Session.isManageAck(p)) {
      this.log('info', `manage ack, link 0x${p.linkId.toString(16)} — window ${SWV2_WINDOW} packets`);
      return;
    }

    switch (p.type) {
      case SWV2_TYPE.R2P_STREAM:
        this.onStreamGap(p.seq);
        this.onVideo(p);
        // Stop-and-wait guard: the robot halts at 99 unacked packets, so an ack
        // is due the moment the credit is gone, whatever the timer says.
        if (s.stats.sinceAck >= SWV2_WINDOW) this.send(s.ackPacket());
        break;
      case SWV2_TYPE.R2P_CONTROL:
      case SWV2_TYPE.R2P_RELIABLE:
        this.onFrames(p);
        break;
    }
  }

  /**
   * The stream counter advances exactly one per packet, so a jump is a dropped
   * packet and the Annex-B byte stream has a hole in it. Tell the browser so it
   * can drop the NAL the hole landed in instead of feeding a corrupt unit to the
   * decoder — a decoder error costs 1.8 s here, because this stream has no IDR.
   */
  private onStreamGap(seq: number): void {
    const prev = this.lastStreamSeq;
    this.lastStreamSeq = seq;
    if (prev < 0) return;
    const ahead = (seq - prev) & 0x1fff; // 13-bit counter space
    if (ahead <= 1) return;
    this.gapCount++;
    this.lostPkts += ahead - 1;
    this.emit('gap', ahead - 1);
    if (this.gapCount === 1 || this.gapCount % 20 === 0)
      this.log('warn', `sw_v2 seq gap: ${ahead - 1} packet(s) lost (${this.gapCount} gaps, `
        + `${this.lostPkts} packets total) — video bytes have a hole`);
  }

  private onVideo(p: SwV2Packet): void {
    if (!p.video?.length) return;
    let bytes = p.video;
    if (!this.paramsSeen) {
      const at = findParamStart(bytes);
      if (at < 0) return; // no parameter set yet — a mid-GOP head is undecodable
      bytes = bytes.subarray(at);
      this.paramsSeen = true;
      this.log('info', `video: SPS seen, emitting Annex-B (${SWV2_WINDOW}-packet window)`);
    }
    this.emit('video', Buffer.from(bytes));
  }

  private onFrames(p: SwV2Packet): void {
    if (!p.frames?.length) return;
    for (const f of decodeV2All(p.frames)) {
      // ACK reply to our COMMON/cmd01 arm request: the camera buffer name, at
      // payload offset 2 behind a u8 length byte
      if (isV2Ack(f) && f.cmdSet === 0x00 && f.cmdId === 0x01) {
        const model = asciiRun(f.payload, 2);
        if (model) {
          this.state.cameraModel = model;
          this.emit('state', { ...this.state });
          this.log('info', `camera capability: ${model}`);
        }
      }
      // VIRTUAL_BUS/DATA_ANALYSIS carries two different subscriptions under the
      // same command id, told apart by payload length and msg_id: the 62-byte
      // motion report at 1 Hz and the 11-byte gimbal_pos at 10 Hz.
      if (f.cmdSet === 0x48 && f.cmdId === 0x08) {
        const m = decodeDataAnalysis(f.payload);
        if (m) {
          this.motion = m;
          this.emit('motion', m);
        }
        const g = decodeGimbalPosition(f.payload);
        if (g) {
          this.gimbal = g;
          this.gimbalTotal++;
          this.emit('gimbal', g);
        }
      }
      this.emit('duml', {
        dir: 'rx', type: f.cmdType, set: f.cmdSet, id: f.cmdId,
        sender: f.sender, receiver: f.receiver, frame: f,
      });
    }
  }

  private checkStall(): void {
    const s = this.session;
    if (!s?.open || this.closed) return;
    const gap = Date.now() - this.lastRxAt;
    if (gap > 3000 && s.stats.rxStream > 0 && !this.stalled) {
      // The single most common failure on this transport: the window ran out
      // because our acks stopped carrying the stream counter in slot 0.
      this.stalled = true;
      this.log('warn', `sw_v2 silent for ${(gap / 1000).toFixed(1)}s after ${s.stats.rxStream} stream `
        + 'packets — window exhausted; check the ack channel slot 0');
    } else if (gap < 1000) {
      this.stalled = false;
    }
    const now = Date.now();
    const dt = (now - this.lastStats.at) / 1000;
    if (dt >= 10) {
      const pk = s.stats.rxStream - this.lastStats.rxStream;
      const by = s.stats.videoBytes - this.lastStats.videoBytes;
      this.log('info', `sw_v2 ${pk} stream packets in ${dt.toFixed(0)}s = `
        + `${((by * 8) / dt / 1000).toFixed(0)} kbit/s, acks ${s.stats.acks}`
        + (this.driveEnabled ? `, stick frames ${this.sticksSent}` : '')
        + (this.gapCount ? `, seq gaps ${this.gapCount} (${this.lostPkts} packets lost)` : ', no seq gaps'));
      this.lastStats = { rxStream: s.stats.rxStream, videoBytes: s.stats.videoBytes, at: now };
    }
  }

  stop(): void {
    this.closed = true;
    if (this.ackTimer) clearInterval(this.ackTimer);
    if (this.manageTimer) clearTimeout(this.manageTimer);
    if (this.stallTimer) clearInterval(this.stallTimer);
    if (this.stickTimer) clearInterval(this.stickTimer);
    this.ackTimer = this.manageTimer = this.stallTimer = this.stickTimer = null;
    // A stopped stream is not a proven stop: nothing on this transport says what
    // hdvt does with a stick state it stops receiving, so leave the robot the
    // at-rest frame explicitly rather than rely on silence.
    const s = this.session;
    const sock = this.sock;
    const last = s?.open && this.driveEnabled && !sticksEqual(sticksFromVector(this.stickVector, this.stickScale), AT_REST)
      ? s.stickPacket(AT_REST, { mask: 0 })
      : null;
    this.stickVector = {};
    this.sock = null;
    this.session = null;
    this.paramsSeen = false;
    this.state.video = false;
    this.state.open = false;
    this.state.control = false;
    this.emit('state', { ...this.state });
    // The frame has to be handed to the kernel before the socket goes away —
    // closing first can discard it, and a discarded at-rest frame is a robot that
    // keeps its last command for as long as hdvt's stick state survives.
    if (last && sock) sock.send(last, this.port, this.opts.robotIp, () => sock.close());
    else sock?.close();
  }

  get stats(): {
    rx: number; rxStream: number; videoBytes: number; acks: number; credit: number | undefined;
    sticks: number;
  } {
    const s = this.session;
    return {
      rx: s?.stats.rx ?? 0,
      rxStream: s?.stats.rxStream ?? 0,
      videoBytes: s?.stats.videoBytes ?? 0,
      acks: s?.stats.acks ?? 0,
      credit: s?.credit(),
      sticks: this.sticksSent,
    };
  }
}

/**
 * Offset of the first NAL that starts with an SPS (type 7), or -1. A stream
 * joined mid-GOP with no parameter set decodes to nothing, so the first bytes of
 * a session are dropped until one shows up; the encoder re-sends SPS/PPS every
 * 45 frames (1.8 s), so the wait is bounded.
 */
export function findParamStart(b: Uint8Array): number {
  for (let i = 0; i + 4 < b.length; i++) {
    const sc = b[i] === 0 && b[i + 1] === 0 && (b[i + 2] === 1 ? 3 : b[i + 2] === 0 && b[i + 3] === 1 ? 4 : 0);
    if (!sc) continue;
    if ((b[i + sc]! & 0x1f) === 7) return i;
    i += sc - 1;
  }
  return -1;
}

/** First printable ASCII run after `skip` bytes — the COMMON/cmd01 buffer name
 *  and the RM/PRODUCT_ATTRIBUTE_GET serial. The binary header before the name can end on
 *  a byte that happens to be printable (`0x58` = 'X'), so skipping it matters. */
export function asciiRun(b: Uint8Array, skip = 0, min = 4): string | null {
  let run = '';
  for (const c of b.subarray(skip)) {
    if (c >= 0x20 && c < 0x7f) run += String.fromCharCode(c);
    else {
      if (run.length >= min) return run;
      run = '';
    }
  }
  return run.length >= min ? run : null;
}
