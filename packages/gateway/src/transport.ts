/**
 * Transport seam — the two carriers DUML rides on (NOTES/13 §2.1, §2.2, §2.3).
 *
 * The session state machine is the same on both; only the carrier and the
 * host's own address differ:
 *
 *   udp     → the network SDK proxy on UDP 20020 / 30030. Only exists on
 *             firmware that declares those ports in its mb route table; the
 *             final public S1 firmware (00.06.0521) does not, so this path
 *             needs the on-robot bus bridge.
 *   serial  → a raw byte stream: the robot's USB CDC gadget (`/dev/cu.usbmodem*`
 *             on macOS, `/dev/ttyACM*` on Linux) or a UART. Nothing is
 *             installed on the robot and no network is involved.
 *   tcp     → the same raw byte stream over the bus router's wireless pc route
 *             (dji.json `mb_route_table.system.31`, TCP 22350). It only exists
 *             after that entry is patched to status 1 — see NOTES/16.
 *
 * A transport hands up whole frames and takes whole encoded frames, so
 * RobotLink never learns about datagrams, partial reads or CRC resync.
 */
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as duml from '@rmw/core';

/** Emits `frame` for every decoded frame, `log` for diagnostics, `close` when
 *  the carrier goes away on its own (device unplugged, UART dropped). */
export interface Transport extends EventEmitter {
  readonly label: string;
  open(): Promise<void>;
  /** `port` selects the UDP destination; a stream carrier ignores it. */
  write(bytes: Uint8Array, port?: number): void;
  close(): void;
}

export interface UdpTransportOptions {
  host: string;
  /** default command port — 3f/d4 and the vbus handshake go to the proxy */
  cmdPort: number;
  /** client port to bind: 48/01 pins the push endpoint to this socket */
  clientPort: number;
}

export class UdpTransport extends EventEmitter implements Transport {
  readonly label: string;
  private readonly o: UdpTransportOptions;
  private sock: dgram.Socket | null = null;

  constructor(o: UdpTransportOptions) {
    super();
    this.o = o;
    this.label = `udp ${o.host}:${o.cmdPort}`;
  }

  async open(): Promise<void> {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('message', (m) => {
      for (const f of duml.decodeAll(new Uint8Array(m))) this.emit('frame', f);
    });
    sock.on('error', (e) => this.emit('log', { level: 'warn', msg: `udp: ${e.message}`, ts: Date.now() }));
    await new Promise<void>((res) => sock.bind(this.o.clientPort, () => res()));
    this.sock = sock;
  }

  write(bytes: Uint8Array, port = this.o.cmdPort): void {
    if (!this.sock) throw new Error('udp transport is closed');
    this.sock.send(bytes, port, this.o.host);
  }

  close(): void {
    this.sock?.close();
    this.sock = null;
    this.emit('close');
  }
}

export interface SerialTransportOptions {
  /** character device: /dev/cu.usbmodem1405, /dev/ttyACM0, /dev/ttyS3 ... */
  path: string;
  /**
   * CDC-ACM line coding. Advisory on the S1: the gadget end runs at 8 000 000
   * and the USB link carries whatever you ask for, so any standard rate works
   * (VERIFIED at 230400). Only a real UART honours it.
   */
  baud?: number;
}

/** Rates to try in order — a CDC gadget accepts any of them, a UART may not. */
const BAUD_FALLBACKS = [230_400, 115_200];

export class SerialTransport extends EventEmitter implements Transport {
  readonly label: string;
  private readonly o: SerialTransportOptions;
  private handle: fs.promises.FileHandle | null = null;
  private deframer = new duml.StreamDeframer();
  private queue: Promise<void> = Promise.resolve();
  private stopping = false;

  constructor(o: SerialTransportOptions) {
    super();
    this.o = o;
    this.label = `serial ${o.path}`;
  }

  /**
   * Node has no termios, so configure the line discipline with `stty` before
   * opening: raw 8N1, no echo, no CR/NL translation, no XON/XOFF (0x11/0x13
   * appear inside DUML frames), ignore modem state.
   */
  private configure(): string {
    const flag = process.platform === 'darwin' ? '-f' : '-F';
    const wanted = this.o.baud ?? 230_400;
    const tried: number[] = [];
    for (const baud of [wanted, ...BAUD_FALLBACKS.filter((b) => b !== wanted)]) {
      tried.push(baud);
      const r = spawnSync('stty', [flag, this.o.path, String(baud), 'raw', '-echo', 'clocal', '-crtscts', 'min', '1', 'time', '0'], {
        encoding: 'utf8',
      });
      if (r.status === 0) {
        if (baud !== wanted) this.emit('log', { level: 'warn', msg: `stty rejected ${wanted}, using ${baud} baud`, ts: Date.now() });
        return String(baud);
      }
      // macOS speaks -f, Linux -F; retry the other spelling before giving up
      if (r.stderr && /invalid option|illegal option/.test(r.stderr)) {
        const alt = spawnSync('stty', [flag === '-f' ? '-F' : '-f', this.o.path, String(baud), 'raw', '-echo', 'clocal', '-crtscts', 'min', '1', 'time', '0'], {
          encoding: 'utf8',
        });
        if (alt.status === 0) return String(baud);
      }
    }
    throw new Error(`stty could not set ${this.o.path} to raw ${wanted} 8N1: ${tried.join('/')} baud all rejected`);
  }

  async open(): Promise<void> {
    const baud = this.configure();
    this.emit('log', { level: 'info', msg: `opened ${this.o.path} raw 8N1 @ ${baud} baud`, ts: Date.now() });
    this.handle = await fs.promises.open(this.o.path, 'r+');
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    const buf = new Uint8Array(16_384);
    while (!this.stopping && this.handle) {
      let bytesRead = 0;
      try {
        ({ bytesRead } = await this.handle.read(buf, 0, buf.length));
      } catch (e) {
        if (!this.stopping) this.emit('log', { level: 'warn', msg: `read ${this.o.path}: ${(e as Error).message}`, ts: Date.now() });
        break;
      }
      if (bytesRead === 0) break; // device went away
      for (const f of this.deframer.feed(buf.subarray(0, bytesRead))) this.emit('frame', f);
    }
    if (!this.stopping) {
      const s = this.deframer.stats;
      this.emit('log', {
        level: 'warn',
        msg: `${this.o.path} stopped: ${s.frames} frames, ${s.junk} junk bytes, ${this.deframer.pending} partial`,
        ts: Date.now(),
      });
      this.emit('close');
    }
  }

  /**
   * Writes go through a promise chain: concurrent fs writes share a threadpool
   * and could reach the wire out of order, which would interleave two frames.
   */
  write(bytes: Uint8Array): void {
    if (!this.handle) throw new Error('serial transport is closed');
    const h = this.handle;
    this.queue = this.queue.then(() => h.write(bytes)).then(() => undefined).catch((e) => {
      this.emit('log', { level: 'warn', msg: `write ${this.o.path}: ${(e as Error).message}`, ts: Date.now() });
    });
  }

  close(): void {
    this.stopping = true;
    void this.queue.finally(() => this.handle?.close());
    this.handle = null;
    this.emit('close');
  }
}

/**
 * TCP carrier — the bus router's wireless pc route, not DJI's network SDK proxy.
 *
 * The S1's `dji.json` declares a pc/3 route (`mb_route_table.system.31`,
 * TCP 22350, `protocol: "v1"`) that ships with `status: 0`, so the listener is
 * never created. Flipping it to 1 (patched copy on /data, `DJI_JSON=` — see
 * NOTES/16) makes `dji_sys` speak plain DUML frames over TCP: identical framing
 * to the serial transport, no proxy, no 3f/d4, sender/receiver bytes dispatched
 * by the bus router. VERIFIED on fw 00.06.0521: 48/01 and 00/51 answer from the
 * patched route.
 *
 * Two directions, one frame stream:
 *   dial   — the gateway connects to the robot's listening port (stock route
 *            shape: `server: true`, local_port 22350).
 *   listen — the gateway binds a port and waits for the robot to dial it
 *            (route flipped to `server: false`, remote_address = this host).
 *            The robot's wl client reconnects on its own, so this direction
 *            survives gateway restarts without touching the robot.
 */
export interface TcpTransportOptions {
  /** dial mode: robot address to connect to */
  host?: string;
  port: number;
  /** listen mode: bind this port and wait for the robot to connect */
  listen?: boolean;
  /** listen mode: how long open() waits for the robot before failing (the
   *  gateway's dial() backoff then retries us) */
  waitMs?: number;
}

export class TcpTransport extends EventEmitter implements Transport {
  readonly label: string;
  private readonly o: TcpTransportOptions;
  private deframer = new duml.StreamDeframer();
  private sock: net.Socket | null = null;
  private server: net.Server | null = null;
  private stopping = false;

  constructor(o: TcpTransportOptions) {
    super();
    this.o = o;
    this.label = o.listen ? `tcp listen :${o.port}` : `tcp ${o.host}:${o.port}`;
  }

  async open(): Promise<void> {
    if (this.o.listen) return this.openListen();
    const sock = net.connect(this.o.port, this.o.host!);
    await new Promise<void>((res, rej) => {
      sock.once('connect', res);
      sock.once('error', rej);
    });
    this.attach(sock);
  }

  private openListen(): Promise<void> {
    const server = net.createServer();
    this.server = server;
    server.on('error', (e) => this.emit('log', { level: 'warn', msg: `tcp listen: ${e.message}`, ts: Date.now() }));
    server.on('connection', (sock) => {
      if (this.sock) {
        // one pc/3 slot on the robot; a second dialer gets the door, not the bus
        this.emit('log', { level: 'warn', msg: 'tcp: second client, replacing the first', ts: Date.now() });
        this.sock.destroy();
      }
      this.attach(sock);
    });
    return new Promise<void>((res, rej) => {
      server.listen(this.o.port, () => {
        this.emit('log', { level: 'info', msg: `tcp: waiting for the robot to dial :${this.o.port}`, ts: Date.now() });
      });
      server.once('error', rej);
      const timer = setInterval(() => {
        if (this.sock) {
          clearInterval(timer);
          res();
        } else if (this.stopping) {
          clearInterval(timer);
          rej(new Error('tcp transport closed while listening'));
        }
      }, 100);
      const wait = this.o.waitMs ?? 30_000;
      setTimeout(() => {
        clearInterval(timer);
        if (!this.sock) rej(new Error(`no robot dial-in within ${wait / 1000} s on :${this.o.port} — is the pc route's remote_address this host?`));
      }, wait).unref();
    });
  }

  private attach(sock: net.Socket): void {
    this.sock = sock;
    sock.on('data', (b) => {
      for (const f of this.deframer.feed(new Uint8Array(b))) this.emit('frame', f);
    });
    sock.on('error', (e) => this.emit('log', { level: 'warn', msg: `tcp: ${e.message}`, ts: Date.now() }));
    sock.on('close', () => {
      this.sock = null;
      if (this.stopping) return;
      this.emit('log', { level: 'warn', msg: `${this.label} dropped: ${this.deframer.stats.frames} frames, ${this.deframer.stats.junk} junk bytes`, ts: Date.now() });
      // listen mode keeps its server: the robot's wl client redials and the
      // gateway's dial() re-runs the session over the new socket
      this.emit('close');
    });
  }

  write(bytes: Uint8Array): void {
    if (!this.sock) throw new Error('tcp transport is closed');
    this.sock.write(bytes);
  }

  close(): void {
    this.stopping = true;
    this.sock?.destroy();
    this.sock = null;
    this.server?.close();
    this.server = null;
    this.emit('close');
  }
}

/**
 * Best-effort gadget discovery, so `--serial auto` works: macOS enumerates the
 * S1's CDC-ACM function as /dev/cu.usbmodem*, Linux as /dev/ttyACM*.
 */
export function findSerialDevices(): string[] {
  const out: string[] = [];
  for (const dir of ['/dev']) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (/^(cu|tty)\.(usbmodem|usbserial|ACM|USB)/.test(n) || /^(ttyACM|ttyUSB)\d+$/.test(n)) out.push(`${dir}/${n}`);
    }
  }
  // macOS exposes each port twice: cu.* is call-out (no wait for carrier),
  // tty.* blocks until DCD — prefer cu.* whenever it exists
  const rank = (p: string) => (p.includes('/cu.') ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
