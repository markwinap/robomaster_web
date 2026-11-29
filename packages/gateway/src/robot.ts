/**
 * RobotLink — the DUML session state machine (NOTES/14_raw_protocol_spec.md §5)
 * over one UDP socket, plus the TCP media streams (§8).
 *
 * Hard rules implemented here:
 *  - ONE socket for the whole session; 48/01 pins the push endpoint to its
 *    source address, so the announced client port is bound first.
 *  - 3f/d5 heartbeat at 1 Hz — 3 s of silence kills the session.
 *  - 3f/d1 = 1 before any actuation.
 *  - One uuid per 48/03 subscribe, fresh msg_id, dispatch pushes by msg_id.
 *  - Velocity has no wire watchdog: re-send at 10 Hz while driving, explicit
 *    zero on failsafe (no client / stale command).
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import * as duml from '@rmw/core';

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

  private sock: dgram.Socket | null = null;
  private seq = new duml.Seq();
  private pending = new Map<number, Pending>();
  private msgId = 19; // allocates 20..255 per reference client
  private actionId = 0;
  private hbTimer: NodeJS.Timeout | null = null;
  private failsafeTimer: NodeJS.Timeout | null = null;
  private lastDriveAt = 0;
  private driveActive = false;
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

  private log(level: string, msg: string) {
    this.emit('log', { level, msg, ts: Date.now() });
  }

  // ------------------------------------------------------------- session ---

  async connect(): Promise<void> {
    const { robotIp, clientPort, connection } = this.opts;
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('message', (m) => this.onDatagram(m));
    this.sock.on('error', (e) => this.log('warn', `udp: ${(e as Error).message}`));

    await new Promise<void>((res) => this.sock!.bind(clientPort, () => res()));
    this.log('info', `bound udp :${clientPort}`);

    // [1] SET_SDK_CONNECTION from the real socket (0.0.0.0 = use source addr)
    const conn = await this.request(duml.sdkConnection({ connection, port: clientPort }), PROXY_PORT);
    const state = conn.payload[1] ?? 0;
    if (state === 1) throw new Error('robot rejected SDK connection (service busy)');
    this.log('info', '3f/d4 accepted');

    // [2] ADD_NODE — pins the push endpoint to this socket's source address
    const node = await this.request(duml.vbusAddNode(duml.CLIENT_PACKID));
    if (node.payload[0] !== 0 && node.payload[0] !== 0x50) throw new Error(`48/01 retcode ${node.payload[0]}`);
    this.log('info', '48/01 node registered');

    // [3] heartbeat at 1 Hz, forever
    this.hbTimer = setInterval(() => this.fire(duml.heartbeat()), 1000);
    this.fire(duml.heartbeat());

    // [4] SDK mode — hard prerequisite for actuation on hardware
    const sdk = await this.request(duml.sdkMode(true));
    if (sdk.payload[0] !== 0) throw new Error(`3f/d1 retcode ${sdk.payload[0]}`);
    this.state.sdkMode = true;

    // [4b] chassis SDK work mode — the FC ignores drive frames without it.
    // Bus path: 3f/19 to the chassis host (gen-A rm_ctrl.py:355). The stock
    // network proxy never sees this cmd from DJI's client (3f/46 covers it),
    // so only send it when talking to a raw-bus bridge.
    if (this.opts.busBridge) {
      try {
        const wm = await this.request(duml.chassisWorkMode(1));
        if (wm.payload[0] !== 0) this.log('warn', `3f/19 work mode retcode ${wm.payload[0]}`);
      } catch (e) {
        this.log('warn', `3f/19 work mode: ${(e as Error).message}`);
      }
    }

    // identity (best effort)
    await this.readIdentity().catch(() => undefined);

    // telemetry subscriptions — one uuid per request, fresh msg_id (§6.8)
    const subs = this.opts.subscriptions ?? DEFAULT_SUBSCRIPTIONS;
    for (const [name, freq] of Object.entries(subs)) {
      const uuid = duml.SUBJECT[name as duml.SubjectName];
      if (uuid === undefined || !freq) continue;
      const id = this.allocMsgId();
      this.subNames.set(id, name as duml.SubjectName);
      const ack = await this.request(duml.vbusSubscribe(duml.CLIENT_PACKID, id, uuid, freq));
      if (ack.payload[0] !== 0 && ack.payload[0] !== 0x50) {
        this.log('warn', `subscribe ${name} rejected (retcode ${ack.payload[0]})`);
      }
    }

    this.state.connected = true;
    this.startFailsafe();
    this.emit('state', { ...this.state });
    this.log('info', `session active with ${robotIp}`);
  }

  private async readIdentity(): Promise<void> {
    const sn = await this.request(duml.getSn());
    const len = sn.payload[1] ?? 0;
    if (len > 0) this.state.sn = Buffer.from(sn.payload.subarray(3, 3 + len)).toString('ascii');
    const ver = await this.request(duml.getProductVersion());
    if (ver.payload.length >= 12) {
      const dv = new DataView(ver.payload.buffer, ver.payload.byteOffset);
      const cc = dv.getUint16(9, true), bb = dv.getUint8(11), aa = dv.getUint8(12);
      this.state.version = `${aa}.${bb}.${cc.toString().padStart(4, '0')}`;
    }
    const mode = await this.request(duml.robotModeGet());
    if (mode.payload.length >= 2) this.state.robotMode = mode.payload[1]!;
    this.emit('state', { ...this.state });
  }

  // ------------------------------------------------------------- framing ---

  private send(cmd: duml.Cmd, attri: number, port = CMD_PORT): number {
    if (!this.sock) throw new Error('not connected');
    const seq = this.seq.next();
    const bytes = duml.encode({
      sender: duml.CLIENT_PACKID,
      // stock network path: always 0x09, the proxy rewrites receivers;
      // raw-bus path: the builder's device receiver, the FC dispatches on it
      receiver: (this.opts.busBridge ? cmd.receiver : undefined) ?? duml.TARGET_PACKID,
      seq,
      attri,
      cmdSet: cmd.cmdSet,
      cmdId: cmd.cmdId,
      payload: cmd.payload,
    });
    this.sock.send(bytes, port, this.opts.robotIp);
    return seq;
  }

  /** fire-and-forget (attri 0x00, no ack awaited) — DJI's own client pattern */
  fire(cmd: duml.Cmd, port = CMD_PORT): void {
    this.send(cmd, 0x00, port);
  }

  /** request with ack matched on seq + bit 7 of attri (§2) */
  request(cmd: duml.Cmd, port = CMD_PORT, timeoutMs = 1500): Promise<duml.Frame> {
    return new Promise((resolve, reject) => {
      if (!this.sock) return reject(new Error('not connected'));
      const seq = this.send(cmd, duml.ATTRI_ACK_ON_FINISH, port);
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`ack timeout ${cmd.cmdSet.toString(16)}/${cmd.cmdId.toString(16)}`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
    });
  }

  private onDatagram(msg: Buffer): void {
    let frames: duml.Frame[];
    try {
      frames = duml.decodeAll(new Uint8Array(msg));
    } catch (e) {
      this.log('warn', `frame decode: ${(e as Error).message}`);
      return;
    }
    for (const f of frames) {
      if (duml.isAck(f)) {
        const p = this.pending.get(f.seq);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(f.seq);
          p.resolve(f);
        }
        continue;
      }
      this.onPush(f);
    }
  }

  private onPush(f: duml.Frame): void {
    const key = `${f.cmdSet.toString(16)}/${f.cmdId.toString(16)}`;
    if (f.cmdSet === duml.CMD_SET.VBUS && f.cmdId === 0x08) {
      // 48/08 push: sub_mode, msg_id, then subject bytes — dispatch by msg_id
      const msgId = f.payload[1];
      const name = this.subNames.get(msgId ?? -1);
      if (!name) return;
      const data = duml.parseSubject(name, f.payload.subarray(2));
      if (data !== undefined) this.emit('telemetry', { subject: name, data, ts: Date.now() });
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

  /** 3f/21 velocity — fire-and-forget at up to 20 Hz from the client */
  drive(x: number, y: number, zDegPerSec: number): void {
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
  }

  async gimbalGoto(opts: Parameters<typeof duml.gimbalGoto>[1]): Promise<void> {
    await this.request(duml.gimbalGoto(this.nextActionId(), opts));
  }

  async gimbalRecenter(speed?: number): Promise<void> {
    await this.request(duml.gimbalRecenter(this.nextActionId(), speed));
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
    if (this.opts.noMedia) {
      this.log('warn', 'video requested but this firmware has no media service (--no-media)');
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
    if (this.opts.noMedia) return;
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
        sock.on('error', (e) => this.log('warn', `${kind}: ${(e as Error).message}`));
        resolve();
      }, 120);
    });
  }

  // ----------------------------------------------------------- failsafe ----

  private startFailsafe(): void {
    this.failsafeTimer = setInterval(() => {
      if (this.driveActive && Date.now() - this.lastDriveAt > 500) {
        this.drive(0, 0, 0);
        this.log('warn', 'drive failsafe: zeroed velocity (stale command)');
      }
    }, 250);
  }

  /** called when the last browser client goes away */
  clientFailsafe(): void {
    if (this.driveActive) this.drive(0, 0, 0);
    this.gimbalSpeed(0, 0, 0);
  }

  close(): void {
    this.closed = true;
    if (this.hbTimer) clearInterval(this.hbTimer);
    if (this.failsafeTimer) clearInterval(this.failsafeTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.videoSock?.destroy();
    this.audioSock?.destroy();
    if (this.sock) {
      try {
        this.fire(duml.sdkMode(false)); // note: clears all subscriptions (§5)
        this.fire(duml.vbusNodeReset(duml.CLIENT_PACKID));
      } catch { /* already down */ }
      this.sock.close();
      this.sock = null;
    }
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    this.state.connected = false;
    this.emit('state', { ...this.state });
  }
}
