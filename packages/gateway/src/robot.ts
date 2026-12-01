/**
 * RobotLink — the DUML session state machine (NOTES/14_raw_protocol_spec.md §5)
 * over one transport (§transport.ts), plus the TCP media streams (§8).
 *
 * Hard rules implemented here:
 *  - ONE transport for the whole session; 48/01 pins the push endpoint to its
 *    source address, so the announced client port is bound first.
 *  - 3f/d5 heartbeat at 1 Hz — 3 s of silence kills the session.
 *  - 3f/d1 = 1 before any actuation.
 *  - One uuid per 48/03 subscribe, fresh msg_id, dispatch pushes by msg_id.
 *  - Velocity has no wire watchdog: re-send at 10 Hz while driving, explicit
 *    zero on failsafe (no client / stale command).
 *
 * Two carriers, one state machine. The differences are all in connect() and
 * come from what the S1 actually does on each (NOTES/13 §2.1/§2.3):
 *  - 3f/d4 SET_SDK_CONNECTION is a network-proxy-only step: it hands the proxy
 *    the UDP source address to push to. Nothing to hand over a cable, and
 *    nothing over the wireless pc/3 route either — both are raw frame streams.
 *  - the USB gadget's host slot is packid 0x0a (host 1000); 0xc9 is ignored.
 *    The wireless route's slot is pc/3, packid 0x6a (host 1003).
 *  - per-device receiver bytes (chassis 0xc3, gimbal 0x04, gun 0x17) are only
 *    honoured by the FC on a raw bus; the network proxy wants 0x09 everywhere.
 *  - subscriptions outlive the link, so msg_ids are deleted before reuse.
 */
import net from 'node:net';
import { EventEmitter } from 'node:events';
import * as duml from '@rmw/core';
import { SerialTransport, TcpTransport, UdpTransport } from './transport.ts';
import type { Transport } from './transport.ts';
import type { TcpTransportOptions } from './transport.ts';

export interface RobotLinkOptions {
  robotIp: string;
  /** client UDP port to bind, 10100–10500 */
  clientPort: number;
  /** 0 WiFi AP, 1 WiFi STA, 2 RNDIS */
  connection: 0 | 1 | 2;
  subscriptions?: Partial<Record<duml.SubjectName, number>>;
  /** firmware without the network media service (TCP 40921/40922 never bound):
   *  skip 3f/d2 arming and the TCP dial entirely */
  noMedia?: boolean;
  /** the target is a raw-bus bridge (tools/duml_bus_bridge.py), not DJI's
   *  network SDK proxy: honour per-device receiver bytes (chassis 0xc3,
   *  gimbal 0x04, gun 0x17). Default false = stock network SDK path, where
   *  DJI's own client sends every frame to 0x09 and the proxy dispatches. */
  busBridge?: boolean;
  /** talk to the robot's USB CDC gadget / UART instead of the network proxy:
   *  character device path, no bridge and no network service involved. */
  serialPath?: string;
  serialBaud?: number;
  /** the wireless DUML route (patched dji.json pc/3, TCP 22350): same frame
   *  stream as the serial path, over WiFi. Mutually exclusive with serialPath. */
  tcp?: TcpTransportOptions;
  /**
   * Minimum command floor, applied to every 3f/21 before it reaches the wire:
   * |x|,|y| below `xy` m/s and |z| below `z` deg/s are sent as zero. A stick at
   * rest is not exactly zero — the portal's gamepad axes and the FC's own gyro
   * both drift — and a sub-threshold yaw command is indistinguishable from
   * that drift on the wire. 0 = off (default): the floor is a measured call,
   * not a guess (tools/drift-probe.ts produces the numbers).
   */
  driveDeadzone?: { xy: number; z: number };
  /** inject a transport (tests); overrides serialPath/robotIp */
  transport?: Transport;
}

export const DEFAULT_SUBSCRIPTIONS: Partial<Record<duml.SubjectName, number>> = {
  attitude: 10,
  velocity: 10,
  gimbalPos: 10,
  esc: 10,
  battery: 1,
  tof: 5,
  chassisMode: 2,
};

export interface RobotState {
  connected: boolean;
  sdkMode: boolean;
  video: boolean;
  audio: boolean;
  sn: string | null;
  version: string | null;
  robotMode: number | null;
}

interface Pending {
  resolve: (f: duml.Frame) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const VIDEO_PORT = 40921;
const AUDIO_PORT = 40922;
const PROXY_PORT = 30030;
const CMD_PORT = 20020;

export class RobotLink extends EventEmitter {
  readonly opts: RobotLinkOptions;
  readonly state: RobotState = {
    connected: false, sdkMode: false, video: false, audio: false,
    sn: null, version: null, robotMode: null,
  };

  private transport: Transport | null = null;
  private seq = new duml.Seq();
  private pending = new Map<number, Pending>();
  private msgId = 19; // allocates 20..255 per reference client
  private actionId = 0;
  private hbTimer: NodeJS.Timeout | null = null;
  private failsafeTimer: NodeJS.Timeout | null = null;
  private lastDriveAt = 0;
  private driveActive = false;
  private lastGimbalAt = 0;
  private gimbalActive = false;
  private driveFailsafeLogged = false;
  private gimbalFailsafeLogged = false;
  private videoSock: net.Socket | null = null;
  private audioSock: net.Socket | null = null;
  private wantVideo = false;
  private wantAudio = false;
  private videoRes: 0 | 1 | 2 = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  closed = false;

  constructor(opts: RobotLinkOptions) {
    super();
    this.opts = opts;
  }

  /** true when the carrier is a raw byte stream (USB gadget / UART), not UDP */
  private get serial(): boolean {
    return !!this.opts.serialPath;
  }

  /** true when the carrier is a raw DUML stream — the cable, or the patched
   *  wireless pc/3 route. No DJI network proxy sits in front of either. */
  private get rawStream(): boolean {
    return this.serial || !!this.opts.tcp;
  }

  /** true when the FC, not DJI's proxy, dispatches our receiver byte */
  private get rawBus(): boolean {
    return this.rawStream || !!this.opts.busBridge;
  }

  /** our own address: the gadget has one host slot (0x0a); the wireless route
   *  is declared as pc/3 (0x6a) and the router resolves replies back to it */
  private get hostPackid(): number {
    if (this.opts.tcp) return duml.PC3_PACKID;
    return this.serial ? duml.HOST_PACKID : duml.CLIENT_PACKID;
  }

  /** media needs the network proxy's TCP 40921/40922, so a raw stream has none */
  private get mediaEnabled(): boolean {
    return !this.opts.noMedia && !this.rawStream;
  }

  private log(level: string, msg: string) {
    this.emit('log', { level, msg, ts: Date.now() });
  }

  // ------------------------------------------------------------- session ---

  async connect(): Promise<void> {
    const { robotIp, clientPort, connection } = this.opts;
    this.transport =
      this.opts.transport ??
      (this.opts.tcp
        ? new TcpTransport(this.opts.tcp)
        : this.serial
          ? new SerialTransport({ path: this.opts.serialPath!, baud: this.opts.serialBaud })
          : new UdpTransport({ host: robotIp, cmdPort: CMD_PORT, clientPort }));
    this.transport.on('frame', (f) => this.onFrame(f));
    this.transport.on('log', (e) => this.emit('log', e));
    await this.transport.open();
    this.log('info', `transport ${this.transport.label}`);

    // [1] SET_SDK_CONNECTION from the real socket (0.0.0.0 = use source addr).
    // Network-proxy only: this exists to hand the proxy a UDP source address,
    // and on the raw-stream carriers (USB gadget, wireless pc/3) it is not
    // answered at all (NOTES/13 §2.3, NOTES/16).
    if (!this.rawStream) {
      const conn = await this.request(duml.sdkConnection({ connection, port: clientPort }), PROXY_PORT);
      const state = conn.payload[1] ?? 0;
      if (state === 1) throw new Error('robot rejected SDK connection (service busy)');
      this.log('info', '3f/d4 accepted');
    }

    // [2] ADD_NODE — pins the push endpoint to this transport's source
    const node = await this.request(duml.vbusAddNode(this.hostPackid));
    if (node.payload[0] !== 0 && node.payload[0] !== 0x50) throw new Error(`48/01 retcode ${node.payload[0]}`);
    this.log('info', `48/01 node ${this.hostPackid} registered`);

    // [3] heartbeat at 1 Hz, forever
    this.hbTimer = setInterval(() => this.fire(duml.heartbeat()), 1000);
    this.fire(duml.heartbeat());

    // [4] SDK mode — hard prerequisite for actuation on hardware
    const sdk = await this.request(duml.sdkMode(true));
    if (sdk.payload[0] !== 0) throw new Error(`3f/d1 retcode ${sdk.payload[0]}`);
    this.state.sdkMode = true;

    // [4b] chassis SDK work mode — the FC ignores drive frames without it.
    // 3f/19 to the chassis host (gen-A rm_ctrl.py:355). On the raw bus this is
    // the only way in. On the other transports it looks redundant, because
    // DJI's own client never sends it there and 3f/46 is supposed to cover it —
    // that assumption was measured and is wrong: a serial session with 3f/d1
    // set still reported chassisMode {sdkCurType: 0}, and a 20 deg/s 3f/21
    // burst moved nothing (peak |vgz| 0.0 over the whole burst) while gimbal
    // commands on the same session worked. So ask on every transport, and treat
    // a refusal as a warning rather than a failed session: everything except
    // the chassis still works without it.
    try {
      const wm = await this.request(duml.chassisWorkMode(1));
      if (wm.payload[0] !== 0) this.log('warn', `3f/19 work mode retcode ${wm.payload[0]}`);
    } catch (e) {
      this.log('warn', `3f/19 work mode: ${(e as Error).message} — chassis commands will be dropped`);
    }

    // identity (best effort)
    await this.readIdentity().catch(() => undefined);
    if (this.serial && !this.state.sn) {
      this.log('info', 'identity reads (00/51, 00/4f) are not answered on the USB channel: '
        + 'the robot pushes 00/01 versions unsolicited there instead');
    }

    // telemetry subscriptions — one uuid per request, fresh msg_id (§6.8)
    const subs = this.opts.subscriptions ?? DEFAULT_SUBSCRIPTIONS;
    for (const [name, freq] of Object.entries(subs)) {
      const uuid = duml.SUBJECT[name as duml.SubjectName];
      if (uuid === undefined || !freq) continue;
      const id = this.allocMsgId();
      this.subNames.set(id, name as duml.SubjectName);
      // Subscriptions outlive the link on the raw bus: a 48/03 onto a msg_id
      // the robot still holds answers retcode 0x23 and is then silently
      // ignored, leaving you reading the previous run's subject. Delete first
      // (0x05 back means it was free), in order on the same transport.
      if (this.rawBus) this.fire(duml.vbusUnsubscribe(this.hostPackid, id));
      const ack = await this.request(duml.vbusSubscribe(this.hostPackid, id, uuid, freq));
      if (ack.payload[0] !== 0 && ack.payload[0] !== 0x50) {
        this.log('warn', `subscribe ${name} rejected (retcode ${ack.payload[0]})`);
      }
    }

    this.state.connected = true;
    this.startFailsafe();
    this.emit('state', { ...this.state });
    this.log('info', `session active with ${this.transport.label}`);
  }

  private async readIdentity(): Promise<void> {
    // best effort on every carrier; on the USB channel the robot pushes 00/01
    // versions unsolicited rather than answering reads, so keep it short. The
    // wireless pc/3 route does answer 00/51 (VERIFIED), so it gets the full
    // network timeout.
    const to = this.serial ? 600 : 1500;
    const sn = await this.request(duml.getSn(), CMD_PORT, to);
    const len = sn.payload[1] ?? 0;
    if (len > 0) this.state.sn = Buffer.from(sn.payload.subarray(3, 3 + len)).toString('ascii');
    const ver = await this.request(duml.getProductVersion(), CMD_PORT, to);
    if (ver.payload.length >= 12) {
      const dv = new DataView(ver.payload.buffer, ver.payload.byteOffset);
      const cc = dv.getUint16(9, true), bb = dv.getUint8(11), aa = dv.getUint8(12);
      this.state.version = `${aa}.${bb}.${cc.toString().padStart(4, '0')}`;
    }
    const mode = await this.request(duml.robotModeGet(), CMD_PORT, to);
    if (mode.payload.length >= 2) this.state.robotMode = mode.payload[1]!;
    this.emit('state', { ...this.state });
  }

  // ------------------------------------------------------------- framing ---

  private send(cmd: duml.Cmd, attri: number, port = CMD_PORT): number {
    const t = this.transport;
    if (!t) throw new Error('not connected');
    const seq = this.seq.next();
    const bytes = duml.encode({
      sender: this.hostPackid,
      // stock network path: always 0x09, the proxy rewrites receivers;
      // raw-bus path: the builder's device receiver, the FC dispatches on it
      receiver: (this.rawBus ? cmd.receiver : undefined) ?? duml.TARGET_PACKID,
      seq,
      attri,
      cmdSet: cmd.cmdSet,
      cmdId: cmd.cmdId,
      payload: cmd.payload,
    });
    t.write(bytes, port);
    if (process.env.RMW_TAP_OUT)
      console.log(`${new Date().toISOString().slice(11, 23)} OUT ${cmd.cmdSet.toString(16)}/${cmd.cmdId.toString(16)} `
        + `seq ${seq} len ${cmd.payload.length} ` + Buffer.from(cmd.payload).toString('hex'));
    return seq;
  }

  /** fire-and-forget (attri 0x00, no ack awaited) — DJI's own client pattern */
  fire(cmd: duml.Cmd, port = CMD_PORT): void {
    this.send(cmd, 0x00, port);
  }

  /** request with ack matched on seq + bit 7 of attri (§2) */
  request(cmd: duml.Cmd, port = CMD_PORT, timeoutMs = 1500): Promise<duml.Frame> {
    return new Promise((resolve, reject) => {
      if (!this.transport) return reject(new Error('not connected'));
      const seq = this.send(cmd, duml.ATTRI_ACK_ON_FINISH, port);
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`ack timeout ${cmd.cmdSet.toString(16)}/${cmd.cmdId.toString(16)}`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
    });
  }

  private onFrame(f: duml.Frame): void {
    if (duml.isAck(f)) {
      const p = this.pending.get(f.seq);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(f.seq);
        p.resolve(f);
      }
      return;
    }
    this.onPush(f);
  }

  private onPush(f: duml.Frame): void {
    const key = `${f.cmdSet.toString(16)}/${f.cmdId.toString(16)}`;
    if (process.env.RMW_TAP_IN && f.cmdSet !== duml.CMD_SET.VBUS)
      console.log(`IN  ${key} seq ${f.seq} attri 0x${f.attri.toString(16)} len ${f.payload.length} `
        + Buffer.from(f.payload).toString('hex'));
    if (f.cmdSet === duml.CMD_SET.VBUS && f.cmdId === 0x08) {
      // 48/08 push: sub_mode, msg_id, then subject bytes — dispatch by msg_id
      const msgId = f.payload[1];
      const name = this.subNames.get(msgId ?? -1);
      if (!name) return;
      const data = duml.parseSubject(name, f.payload.subarray(2));
      if (data !== undefined) {
        // the FC reports the return_center latch, so trust it over our own
        // bookkeeping: a previous session (or the DJI app) can leave it set,
        // and while it is set every 3f/b0 acks retcode 0 and moves nothing
        if (name === 'gimbalPos') this.returnCenter = (data as { returnCenter?: boolean }).returnCenter === true;
        this.emit('telemetry', { subject: name, data, ts: Date.now() });
      }
      return;
    }
    if (f.cmdSet === duml.CMD_SET.RM && [0x2a, 0xb1, 0xb4, 0xb6, 0xb8].includes(f.cmdId)) {
      this.emit('action', { opcode: key, payload: f.payload });
      return;
    }
    if (f.cmdSet === duml.CMD_SET.VISION && f.cmdId === 0xa4) {
      this.emit('vision', { payload: f.payload });
      return;
    }
    if (f.cmdSet === duml.CMD_SET.RM && (f.cmdId === 0x02 || f.cmdId === 0x10)) {
      this.emit('hit', { opcode: key, payload: f.payload });
    }
  }

  private subNames = new Map<number, duml.SubjectName>();
  private allocMsgId(): number {
    this.msgId = this.msgId >= 255 ? 20 : this.msgId + 1;
    return this.msgId;
  }

  // ---------------------------------------------------------- actuation ----

  private nextActionId(): number {
    this.actionId = this.actionId >= 255 ? 1 : this.actionId + 1;
    return this.actionId;
  }

  /** set after a 3f/b2: the FC holds the task open and ignores new 3f/b0s */
  private returnCenter = false;

  /** 3f/21 velocity — fire-and-forget at up to 20 Hz from the client */
  drive(x: number, y: number, zDegPerSec: number): void {
    // Command floor first: a sub-threshold vector is drift, not intent, and
    // zeroing it here means the lockout check below sees a zero and lets it
    // through — zeros are never locked out.
    const dz = this.opts.driveDeadzone;
    if (dz) {
      if (Math.abs(x) < dz.xy) x = 0;
      if (Math.abs(y) < dz.xy) y = 0;
      if (Math.abs(zDegPerSec) < dz.z) zDegPerSec = 0;
    }
    // A starved client is not allowed to latch a speed (see the failsafe block):
    // its keepalive cannot hold one, so every non-zero frame it sends becomes a
    // lurch the gateway has to cancel half a second later. Zeros always pass.
    if ((x !== 0 || y !== 0 || zDegPerSec !== 0) && Date.now() < this.driveLockedUntil) return;
    this.fire(duml.driveSpeed(x, y, zDegPerSec));
    this.lastDriveAt = Date.now();
    this.driveActive = x !== 0 || y !== 0 || zDegPerSec !== 0;
  }

  driveWheels(w1: number, w2: number, w3: number, w4: number): void {
    this.fire(duml.wheelSpeed(w1, w2, w3, w4));
    this.lastDriveAt = Date.now();
    this.driveActive = !!(w1 || w2 || w3 || w4);
  }

  stopAll(): void {
    this.drive(0, 0, 0);
    this.fire(duml.gimbalSpeed(0, 0, 0));
  }

  gimbalSpeed(yaw: number, roll: number, pitch: number): void {
    this.fire(duml.gimbalSpeed(yaw, roll, pitch));
    this.lastGimbalAt = Date.now();
    this.gimbalActive = !!(yaw || roll || pitch);
  }

  async gimbalGoto(opts: Parameters<typeof duml.gimbalGoto>[1]): Promise<void> {
    // 3f/b2 latches gimbal_pos flags bit 2 (return_center) on hardware, and a
    // 3f/b0 sent afterwards acks retcode 0 and moves nothing. Only 3f/b2 with
    // action_ctrl=1 clears it (VERIFIED, NOTES/13 §2.3), so clear it first.
    if (this.returnCenter) {
      this.fire(duml.gimbalRecenter(this.nextActionId(), undefined, true));
      this.returnCenter = false;
    }
    await this.request(duml.gimbalGoto(this.nextActionId(), opts));
  }

  async gimbalRecenter(speed?: number): Promise<void> {
    await this.request(duml.gimbalRecenter(this.nextActionId(), speed));
    this.returnCenter = true;
  }

  async gimbalSuspend(suspend: boolean): Promise<void> {
    await this.request(duml.gimbalSuspend(suspend));
  }

  async fireBlaster(type: 'gel' | 'ir', times: number): Promise<void> {
    await this.request(duml.fire(type, times));
  }

  gunLed(r: number, g: number, b: number, effect = 1): void {
    this.fire(duml.gunLed(r, g, b, effect));
  }

  led(opts: Parameters<typeof duml.systemLed>[0]): void {
    this.fire(duml.systemLed(opts));
  }

  async setRobotMode(mode: 0 | 1 | 2): Promise<void> {
    await this.request(duml.robotModeSet(mode));
    this.state.robotMode = mode;
    this.emit('state', { ...this.state });
  }

  /**
   * 3f/19 chassis work mode after the session is up. Mode 1 (sdk) is what
   * connect() arms to make the FC accept 3f/20/21 at all; dropping back to 0
   * (fpv) while idle is the only lever this protocol has over the FC's own
   * yaw loop — the FC never times a latched speed out, and there is no
   * gyro-reset opcode anywhere in the frame table (NOTES/13 §10 row 36), so
   * a heading-hold that chases gyro drift can only be stopped by taking the
   * chassis out of the mode that runs it.
   */
  async setWorkMode(mode: 0 | 1 | 2 | 3): Promise<void> {
    const ack = await this.request(duml.chassisWorkMode(mode));
    if (ack.payload[0] !== 0 && ack.payload[0] !== 0x50)
      throw new Error(`3f/19 work mode ${mode}: retcode ${ack.payload[0]}`);
    this.log('info', `chassis work mode → ${mode}`);
  }

  async photo(): Promise<void> {
    await this.request(duml.takePhoto());
  }

  zoom(value: number): void {
    this.fire(duml.setZoom(value));
  }

  async gripper(control: 0 | 1 | 2): Promise<void> {
    await this.request(duml.gripperCtrl(control));
  }

  async servo(id: number, angle: number): Promise<void> {
    await this.request(duml.servoAngle(this.nextActionId(), id, angle));
  }

  // ------------------------------------------------------------- media -----

  /**
   * §8: send 3f/d2 FIRST, then TCP-connect — the server arms exactly one
   * accept per command, and re-arms only after the disconnect + new command.
   */
  startVideo(res: 0 | 1 | 2 = 0): void {
    if (!this.mediaEnabled) {
      this.log('warn', this.rawStream
        ? 'video needs the network media service — not available over the USB/serial or wireless pc/3 transport'
        : 'video requested but this firmware has no media service (--no-media)');
      return;
    }
    this.wantVideo = true;
    this.videoRes = res;
    void this.armStream('video');
  }

  stopVideo(): void {
    this.wantVideo = false;
    this.videoSock?.destroy();
    this.videoSock = null;
    this.fire(duml.streamCtrl(2, false, { connection: this.opts.connection === 2 ? 1 : 0 }));
    this.state.video = false;
    this.emit('state', { ...this.state });
  }

  startAudio(): void {
    if (!this.mediaEnabled) return;
    this.wantAudio = true;
    void this.armStream('audio');
  }

  stopAudio(): void {
    this.wantAudio = false;
    this.audioSock?.destroy();
    this.audioSock = null;
    this.fire(duml.streamCtrl(3, false, { connection: this.opts.connection === 2 ? 1 : 0 }));
    this.state.audio = false;
    this.emit('state', { ...this.state });
  }

  private armStream(kind: 'video' | 'audio'): Promise<void> {
    if (this.closed || !this.state.connected) return Promise.resolve();
    const connFlag = this.opts.connection === 2 ? 1 : 0;
    this.fire(
      kind === 'video'
        ? duml.streamCtrl(2, true, { connection: connFlag as 0 | 1, resolution: this.videoRes })
        : duml.streamCtrl(3, true, { connection: connFlag as 0 | 1 })
    );
    return new Promise((resolve) => {
      // give the server a beat to arm the acceptor
      setTimeout(() => {
        const sock = net.connect({ host: this.opts.robotIp, port: kind === 'video' ? VIDEO_PORT : AUDIO_PORT });
        sock.on('connect', () => {
          if (kind === 'video') { this.videoSock = sock; this.state.video = true; }
          else { this.audioSock = sock; this.state.audio = true; }
          this.emit('state', { ...this.state });
          this.log('info', `${kind} stream connected`);
        });
        sock.on('data', (b) => this.emit(kind, b));
        sock.on('close', () => {
          if (kind === 'video') this.videoSock = null;
          else this.audioSock = null;
          this.state[kind] = false;
          this.emit('state', { ...this.state });
          const want = kind === 'video' ? this.wantVideo : this.wantAudio;
          if (want && !this.closed && !this.reconnectTimer) {
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null;
              void this.armStream(kind);
            }, 500);
          }
        });
        sock.on('error', (e: NodeJS.ErrnoException) => {
          this.log('warn', `${kind}: ${e.message}`);
          // Recent firmware binds no media port at all. Say so, and name the door
          // that does work, rather than retrying a port that will never open.
          if (kind === 'video' && (e.code === 'ECONNREFUSED' || e.code === 'ENETUNREACH'))
            this.log('warn', 'this firmware has no TCP 40921 media service — start the gateway with '
              + '--swv2 to take the camera from UDP 10607 instead (NOTES/14 §1.4)');
        });
        resolve();
      }, 120);
    });
  }

  // ----------------------------------------------------------- failsafe ----

  /**
   * A client whose keepalive arrives slower than the 500 ms staleness window
   * cannot drive this robot safely. The FC latches every 3f/21, so the chassis
   * gets a lurch, a gateway zero, then another lurch on the client's next tick:
   * that is what "the chassis is twitching to one side" looks like on the wire,
   * and it was measured here as bursts of three z=60 frames with a zero between
   * them (2026-11-29, `RMW_TAP_OUT=1`).
   *
   * The usual cause is a background tab: browsers clamp timers in hidden pages,
   * so a 50 ms tick fires in bursts of two or three and then not for a second.
   * The portal now stops driving when it goes hidden, but the gateway cannot
   * rely on any browser behaving. Three staleness trips inside 3 s therefore
   * locks out non-zero drive for 2 s. Zero commands are never locked out — only
   * the half that can hurt.
   */
  private driveTrips: number[] = [];
  private driveLockedUntil = 0;

  private startFailsafe(): void {
    this.failsafeTimer = setInterval(() => {
      // 3f/21 and 04/0c are both latched by the FC, which never times them out
      // (NOTES/13 §5.1), so a client that stops talking leaves the robot moving.
      // A client that sends its keepalive at 20 Hz never trips this; if it does
      // fire, the robot was left driving on a command nobody was maintaining.
      //
      // A slow client trips this every pass and re-latches on its next tick, and
      // that loop is the twitching robot: a few degrees of rotation, a stop,
      // another lurch. The warning is edge-triggered so the log says "once per
      // incident" rather than four times a second about it.
      const now = Date.now();
      if (this.driveActive && now - this.lastDriveAt > 500) {
        this.drive(0, 0, 0);
        if (!this.driveFailsafeLogged) {
          this.log('warn', 'drive failsafe: zeroed a stale 3f/21 — client keepalive stopped');
          this.driveFailsafeLogged = true;
        }
        this.driveTrips = this.driveTrips.filter((t) => now - t < 3000);
        this.driveTrips.push(now);
        if (this.driveTrips.length >= 3) {
          this.driveLockedUntil = now + 2000;
          this.driveTrips = [];
          this.log('warn', 'drive locked out for 2 s: 3 stale 3f/21 in 3 s — this client cannot keep a latched speed alive');
        }
      }
      if (this.gimbalActive && now - this.lastGimbalAt > 500) {
        this.gimbalSpeed(0, 0, 0);
        if (!this.gimbalFailsafeLogged) {
          this.log('warn', 'gimbal failsafe: zeroed a stale 04/0c — client keepalive stopped');
          this.gimbalFailsafeLogged = true;
        }
      }
      // a client that came back with a fresh non-zero command clears the warning
      // edge. The trip list and the lockout are not cleared here: the trips age
      // out on their own 3 s window and the lock is a fixed 2 s penalty, so a
      // client that lurches (fresh for a moment, then silent) cannot dodge it by
      // sending a zero between lurches
      if (now - this.lastDriveAt < 500) this.driveFailsafeLogged = false;
      if (now - this.lastGimbalAt < 500) this.gimbalFailsafeLogged = false;
    }, 250);
  }

  /** called when the last browser client goes away */
  clientFailsafe(): void {
    // a ws 'close' can land after close(): the transport is already gone and
    // the exit zeroing in close() has run — firing here would throw on a null
    // transport, out of an event handler, as an uncaughtException
    if (this.closed) return;
    if (this.driveActive) this.drive(0, 0, 0);
    this.gimbalSpeed(0, 0, 0);
  }

  close(): void {
    this.closed = true;
    if (this.hbTimer) clearInterval(this.hbTimer);
    if (this.failsafeTimer) clearInterval(this.failsafeTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    // Zero anything latched before the session goes away. The FC never times a
    // 3f/21 or 04/0c out (§5.1), so a gateway that exits mid-command would
    // otherwise hand the robot a speed with nothing left to cancel it.
    try {
      if (this.driveActive) this.drive(0, 0, 0);
      if (this.gimbalActive) this.gimbalSpeed(0, 0, 0);
    } catch { /* transport already down */ }
    this.videoSock?.destroy();
    this.audioSock?.destroy();
    if (this.transport) {
      try {
        // Unsubscribe by hand: on the raw bus a subscription outlives the link,
        // so a stale msg_id answers the next run's 48/03 with 0x23 and that
        // subject then streams nothing. 3f/d1 = 0 also clears them (§5).
        for (const id of this.subNames.keys()) this.fire(duml.vbusUnsubscribe(this.hostPackid, id));
        this.fire(duml.sdkMode(false));
        this.fire(duml.vbusNodeReset(this.hostPackid));
      } catch { /* already down */ }
      this.transport.close();
      this.transport = null;
    }
    this.subNames.clear();
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.state.connected = false;
    this.emit('state', { ...this.state });
  }
}
