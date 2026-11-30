/**
 * Gateway server: WebSocket ↔ DUML bridge + static hosting of the built portal.
 *
 * Wire protocol (browser ⇄ gateway):
 *   text   frames = JSON. client→gateway: {t:"cmd", c:<name>, ...args}
 *                     gateway→client: {t:"state"|"telemetry"|"log"|"action"|"result", ...}
 *   binary frames = media, 1-byte tag: 0x00 = H.264 Annex-B chunk, 0x01 = audio s16 PCM
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { RobotLink, type RobotLinkOptions } from './robot.ts';
import { SwV2MediaLink, type SwV2Options } from './swv2.ts';

export interface GatewayOptions extends RobotLinkOptions {
  wsPort: number;
  webDist?: string; // directory of built static assets, served at /
  /**
   * The UDP 10607 `sw_v2_proto` carrier: camera + telemetry on firmware that
   * binds no SDK port. It is a media carrier only — actuation stays on the
   * RobotLink transport — so both run at once. When enabled, RobotLink's TCP
   * 40921 media path must stay off (`noMedia`) or tag 0x00 gets two sources.
   */
  swV2?: Omit<SwV2Options, 'robotIp'> & { enable: boolean };
  /** relay raw sw_v2 DUML v2 frames to clients for debugging */
  swV2Frames?: boolean;
}

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.json': 'application/json', '.wasm': 'application/wasm', '.woff2': 'font/woff2',
};

export function startGateway(opts: GatewayOptions) {
  const link = new RobotLink(opts);
  // The 10607 carrier, when asked for. Two links, one wire protocol: RobotLink
  // owns actuation + DUML telemetry, SwV2MediaLink owns video (+ 40/48 pushes).
  const media = opts.swV2?.enable ? new SwV2MediaLink({ ...opts.swV2, robotIp: opts.robotIp }) : null;

  // ---------------------------------------------------------- static -------
  const server = http.createServer((req, res) => {
    const dist = opts.webDist;
    if (!dist || !fs.existsSync(dist)) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('robomaster-web gateway. Build packages/web and pass --web, or use `npm run dev:web`.');
      return;
    }
    let p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    if (p === '/') p = '/index.html';
    const file = path.join(dist, path.normalize(p));
    // Vite fingerprints its bundle filenames, so those are safe to pin forever.
    // index.html is the one file that must always be re-fetched: cached, it points
    // a browser at the previous bundle, which is how a fixed bug stays on screen.
    const cache = /-[A-Za-z0-9_-]{8}\.(js|css)$/.test(file)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      const fallback = path.join(dist, 'index.html');
      if (fs.existsSync(fallback)) {
        res.writeHead(200, { 'content-type': 'text/html', 'cache-control': cache });
        fs.createReadStream(fallback).pipe(res);
      } else {
        res.writeHead(404); res.end('not found');
      }
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': cache,
    });
    fs.createReadStream(file).pipe(res);
  });

  // ------------------------------------------------------------ websocket --
  const wss = new WebSocketServer({ server, path: '/ws' });
  const clients = new Set<WebSocket>();

  const sendJson = (ws: WebSocket, o: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o));
  };
  const broadcastJson = (o: unknown) => {
    const s = JSON.stringify(o);
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(s);
  };
  const broadcastBinary = (tag: number, data: Buffer) => {
    const buf = Buffer.allocUnsafe(data.length + 1);
    buf[0] = tag;
    buf.set(data, 1);
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(buf);
  };

  link.on('telemetry', (t) => broadcastJson({ t: 'telemetry', ...t }));
  link.on('state', (s) => broadcastJson({ t: 'state', ...s }));
  link.on('log', (l) => {
    broadcastJson({ t: 'log', ...l });
    // the gateway runs in a terminal: a serial link's diagnostics (stty, stream
    // resync, the device going away) must be visible without a browser attached
    console.log(`[${l.level}] ${l.msg}`);
  });
  link.on('action', (a) => broadcastJson({ t: 'action', ...a }));
  link.on('hit', (h) => broadcastJson({ t: 'hit', ...h }));
  link.on('video', (b: Buffer) => broadcastBinary(0x00, b));
  link.on('audio', (b: Buffer) => broadcastBinary(0x01, b));

  if (media) {
    // Same tag as the TCP media path, so the browser keeps one video pipeline.
    media.on('video', (b: Buffer) => broadcastBinary(0x00, b));
    // sent ahead of the bytes that follow the hole, so the browser can drop the
    // NAL the hole landed in rather than hand a corrupt unit to the decoder
    media.on('gap', (lost: number) => broadcastJson({ t: 'video_gap', lost }));
    media.on('state', (s) => broadcastJson({ t: 'state', ...s }));
    media.on('log', (l) => {
      broadcastJson({ t: 'log', ...l });
      console.log(`[${l.level}] ${l.msg}`);
    });
    if (opts.swV2Frames) {
      media.on('duml', (d: { set: number; id: number; sender: number; receiver: number; frame: { payload: Uint8Array } }) =>
        broadcastJson({
          t: 'duml', set: d.set, id: d.id, sender: d.sender, receiver: d.receiver,
          hex: Buffer.from(d.frame.payload).toString('hex'),
        }));
    }
  }

  wss.on('connection', (ws) => {
    clients.add(ws);
    sendJson(ws, { t: 'hello', robot: { ip: opts.robotIp, connection: opts.connection } });
    sendJson(ws, { t: 'state', ...link.state });
    ws.on('close', () => {
      clients.delete(ws);
      if (clients.size === 0) link.clientFailsafe();
    });
    ws.on('message', (raw: Buffer) => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      handle(m, ws);
    });
  });

  const result = (ws: WebSocket, ok: boolean, msg?: string) =>
    sendJson(ws, { t: 'result', ok, ...(msg ? { msg } : {}) });

  function handle(m: Record<string, unknown>, ws: WebSocket): void {
    const num = (k: string, d = 0) => (typeof m[k] === 'number' && Number.isFinite(m[k]) ? (m[k] as number) : d);
    try {
      switch (m.c) {
        case 'drive': link.drive(num('x'), num('y'), num('z')); break;
        case 'wheels': link.driveWheels(num('w1'), num('w2'), num('w3'), num('w4')); break;
        case 'stop': link.stopAll(); break;
        case 'gimbal_speed': link.gimbalSpeed(num('yaw'), num('roll'), num('pitch')); break;
        case 'gimbal_goto':
          void link.gimbalGoto({
            yaw: m.yaw as number | undefined, roll: m.roll as number | undefined,
            pitch: m.pitch as number | undefined, speed: num('speed', 60),
            relative: !!m.relative,
          }).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'gimbal_recenter':
          void link.gimbalRecenter(num('speed', 60)).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'gimbal_suspend':
          void link.gimbalSuspend(!!m.on).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'fire':
          void link.fireBlaster(m.type === 'ir' ? 'ir' : 'gel', num('times', 1)).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'gun_led': link.gunLed(num('r'), num('g'), num('b'), num('effect', 1)); break;
        case 'led':
          link.led({
            compMask: num('compMask', 0x3f), ledMask: num('ledMask', 0xff),
            effect: num('effect', 1) as 0 | 1 | 2 | 3 | 4 | 5,
            r: num('r'), g: num('g'), b: num('b'),
            t1: num('t1', 500), t2: num('t2', 500),
          });
          break;
        case 'mode':
          void link.setRobotMode(num('mode') as 0 | 1 | 2).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'photo':
          void link.photo().then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'zoom': link.zoom(num('value')); break;
        case 'gripper':
          void link.gripper(num('control') as 0 | 1 | 2).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'servo':
          void link.servo(num('id'), num('angle')).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
          break;
        case 'video':
          // One toggle, whichever carrier this firmware gives us.
          if (media) {
            if (m.on) void media.start().catch((e) => result(ws, false, (e as Error).message));
            else media.stop();
          } else if (m.on) link.startVideo(resToNum(m.res));
          else link.stopVideo();
          break;
        case 'audio':
          if (m.on) link.startAudio(); else link.stopAudio();
          break;
        default: result(ws, false, `unknown command ${m.c}`);
      }
    } catch (e) {
      result(ws, false, (e as Error).message);
    }
  }

  const resToNum = (r: unknown): 0 | 1 | 2 => (r === '360p' ? 1 : r === '540p' ? 2 : 0);

  server.listen(opts.wsPort, () => {
    const target = opts.serialPath ? `serial ${opts.serialPath}` : `robot ${opts.robotIp}`;
    console.log(`gateway listening on :${opts.wsPort} (ws path /ws), ${target}`);
  });

  // connect to the robot with backoff; survives robot reboots
  let attempt = 0;
  let hintedSilent = false;
  // A timeout means the robot never answered, which is not the same as being
  // down: this firmware answers no ICMP at all, so ping proves nothing. The one
  // thing the robot advertises unprompted is its SN on UDP 40927.
  const hintIfSilent = (what: string) => {
    if (opts.serialPath || hintedSilent || !/timeout|no manage ack/.test(what)) return;
    hintedSilent = true;
    console.log(`hint: ${opts.robotIp} is silent, which does not mean it is off — this firmware answers no `
      + `ICMP, so ping proves nothing. Confirm it is up by its UDP 40927 SN broadcast `
      + `(dji_robomaster_re: tools/probe_robot_surface.py bcast), and check the SN it carries is the robot you expect.`);
  };
  const dial = () => {
    if (link.closed) return;
    link.connect().catch((e) => {
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt++, 4));
      console.log(`robot connect failed: ${(e as Error).message} — retry in ${delay}ms`);
      hintIfSilent((e as Error).message);
      broadcastJson({ t: 'log', level: 'warn', msg: `connect failed: ${(e as Error).message}`, ts: Date.now() });
      setTimeout(dial, delay);
    });
  };
  dial();

  // The 10607 session opens on its own schedule: it is independent of the SDK
  // session, and on current firmware it is the only thing that carries video.
  let mediaAttempt = 0;
  const openMedia = () => {
    if (!media || media.closed) return;
    media.start().catch((e) => {
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(mediaAttempt++, 4));
      console.log(`sw_v2 open failed: ${(e as Error).message} — retry in ${delay}ms`);
      hintIfSilent((e as Error).message);
      setTimeout(openMedia, delay);
    });
  };
  openMedia();

  return {
    close: () => {
      media?.stop();
      link.close();
      server.close();
    },
    link,
    media,
  };
}
