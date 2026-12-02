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
import { audBoundary, ParameterSetTracker, type GimbalPosition, type MotionReport } from '@rmw/core';
import { RobotLink, type RobotLinkOptions } from './robot.ts';
import { SwV2Link, type SwV2Options } from './swv2.ts';
import { SEED_ANNEXB, SEED_TAIL } from './seed.ts';

export interface GatewayOptions extends RobotLinkOptions {
  wsPort: number;
  webDist?: string; // directory of built static assets, served at /
  /**
   * The UDP 10607 `sw_v2_proto` carrier: camera + telemetry + the app's own stick
   * control on firmware that binds no SDK port. When enabled, RobotLink's TCP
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
  // The 10607 carrier, when asked for. Two links, one portal: RobotLink owns the
  // documented SDK commands + DUML telemetry, SwV2Link owns video and pushes
  // and the app's own stick control. Which one a drive command reaches is decided
  // per command by `actuator()` below.
  const media = opts.swV2?.enable
    ? new SwV2Link({ driveDeadzone: opts.driveDeadzone, ...opts.swV2, robotIp: opts.robotIp })
    : null;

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
  /**
   * Clients that asked the telemetry stream off ({"c":"telemetry","on":false}).
   * The robot-side subscriptions stay — the gateway needs the state for its own
   * bookkeeping and the state messages — but the ~10 Hz fan-out to a browser
   * that is not watching it stops at the wire.
   */
  const telemetryOff = new Set<WebSocket>();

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

  /**
   * The random-access point this robot's encoder does not produce.
   *
   * Its GOP is a 45-frame rolling intra refresh (dji_robomaster_re NOTES/14
   * §1.4.2), so every chunk on the wire is a P-slice and no browser will begin
   * with one: Chromium's WebCodecs validator throws on the chunk outright,
   * Safari's decoder dies with "Decoder failure". The seed is one IDR from a real
   * encoder, put in front of the stream so the browser has an entry point; the
   * robot's own P-slices decode against it and its intra refresh replaces it
   * 1.8 s later. seed.ts explains why it has to come from a real encoder.
   *
   * The seed is always followed by the stream's own SPS and PPS, and that pairing
   * is load-bearing. The seed's parameter sets describe a different encoder's
   * bitstream, so the robot's slices are undecodable while the seed's sets are
   * still in force — the live capture gives 0 frames and "Decoding error" if they
   * are fed that way, and every frame if they wait for the stream's own sets
   * (test/seed.test.ts pins that measurement). The robot re-sends its sets only
   * every 1.8 s; the gateway has seen them since the session began, so it hands
   * them over with the seed and the switch happens on the next picture.
   *
   * Seeding is tracked per client, not globally, and that is not a detail. Two
   * seeds reaching one browser with no AUD between them are not two access units:
   * the parser is still holding the first one open, so the second seed's slices
   * land in the same unit and the chunk the decoder is handed is a 4.9 kB
   * two-headed IDR it rejects outright. That happened with a global flag, because
   * a client that connects to a live stream is seeded on connect *and* again by
   * the next broadcast, and a client whose decoder died re-asks while its peers
   * are mid-GOP. So: one seed in flight per client, and a fresh one only when the
   * stream itself restarts or the transport drops a packet.
   */
  const seeded = new Map<WebSocket, number>(); // socket → ms timestamp of its last seed
  /** the stream's own parameter sets, from the bytes going out to every client */
  const streamSets = new ParameterSetTracker();
  /**
   * Set whenever a seed goes out: the seed and the stream's parameter sets are
   * being inserted in front of a picture that had already begun, and the bytes
   * that follow are the tail of a picture no client can use. Annex-B gives the
   * browser no way to know that — the tail reads as part of the PPS in front of
   * it, and the PPS the parser then builds is a kilobyte of slice data, which is
   * how a stream that looks correct starts dying. So everything up to the next AUD
   * is dropped rather than forwarded. Cutting at an AUD is the one clean seam, and
   * the robot writes one in front of every access unit, so a seed costs every client
   * at most one picture — 40 ms, against a decoder that otherwise never recovers.
   */
  let cutToNextAud = false;
  /** at most one seed per client per second, however many times it asks */
  const SEED_MIN_MS = 1000;
  const sendSeed = (ws: WebSocket, why: string, force = false): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const now = Date.now();
    const at = seeded.get(ws);
    if (at === undefined) {
      // a client that has never been seeded is only seeded by the stream itself
      // (or when it joins one that is already running), never by its own request
      if (!force) return false;
    } else if (now - at < SEED_MIN_MS) {
      return false;
    }
    seeded.set(ws, now);
    cutToNextAud = true;
    const sets = streamSets.annexb;
    ws.send(Buffer.concat([Buffer.from([0x00]), SEED_ANNEXB, SEED_TAIL, ...(sets ? [sets] : [])]));
    if (why !== 'stream')
      console.log(`[info] seed → client (${why})`);
    return true;
  };
  /**
   * A client is only ever seeded when it is about to receive video: an entry in
   * `seeded` means "this socket is mid-stream and holds a usable IDR". Clearing
   * the map is therefore the whole of "the stream restarted" — the next video
   * chunk finds every client unseeded and puts a seed in front of it.
   */
  const reseedAll = () => seeded.clear();
  const broadcastVideo = (data: Buffer) => {
    // First the tracker, so a seed sent for this frame already carries the sets
    // the frame's own slices are described by.
    streamSets.push(data);
    for (const ws of clients)
      if (!seeded.has(ws)) sendSeed(ws, 'stream', true);
    if (cutToNextAud) {
      const cut = audBoundary(data);
      if (cut < 0) return; // no picture boundary in this frame: drop the lot
      cutToNextAud = false;
      broadcastBinary(0x00, data.subarray(cut));
      return;
    }
    broadcastBinary(0x00, data);
  };

  link.on('telemetry', (t) => {
    const s = JSON.stringify({ t: 'telemetry', ...t });
    for (const ws of clients)
      if (!telemetryOff.has(ws) && ws.readyState === WebSocket.OPEN) ws.send(s);
  });
  link.on('state', (s) => { broadcastJson({ t: 'state', ...s }); publishActuation(); });
  link.on('log', (l) => {
    broadcastJson({ t: 'log', ...l });
    // the gateway runs in a terminal: a serial link's diagnostics (stty, stream
    // resync, the device going away) must be visible without a browser attached
    console.log(`[${l.level}] ${l.msg}`);
  });
  link.on('action', (a) => broadcastJson({ t: 'action', ...a }));
  link.on('hit', (h) => broadcastJson({ t: 'hit', ...h }));
  link.on('video', (b: Buffer) => broadcastVideo(b));
  link.on('audio', (b: Buffer) => broadcastBinary(0x01, b));

  if (media) {
    // Same tag as the TCP media path, so the browser keeps one video pipeline.
    media.on('video', (b: Buffer) => broadcastVideo(b));
    // sent ahead of the bytes that follow the hole, so the browser can drop the
    // NAL the hole landed in rather than hand a corrupt unit to the decoder. The
    // hole breaks the reference chain, so the next chunk needs the seed again.
    media.on('gap', (lost: number) => {
      broadcastJson({ t: 'video_gap', lost });
      reseedAll();
    });
    let mediaVideo = false;
    media.on('state', (s: { video: boolean }) => {
      // A fresh 10607 session is a fresh GOP, and the browser cannot open one on
      // its own — the seed goes out in front of the first chunk.
      if (s.video && !mediaVideo) reseedAll();
      mediaVideo = s.video;
      broadcastJson({ t: 'state', ...s });
      publishActuation();
    });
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
    // The two 48/08 pushes are the only feedback a keyless 10607 session gets, so
    // they go out on the same telemetry channel the SDK path uses. Distinct
    // subjects rather than reusing `gimbalPos`/`velocity`: the field names differ,
    // and a HUD reading the wrong shape shows NaN, which is worse than nothing.
    media.on('motion', (m: MotionReport) =>
      broadcastJson({ t: 'telemetry', subject: 'swv2_motion', data: m, ts: Date.now() }));
    media.on('gimbal', (g: GimbalPosition) =>
      broadcastJson({ t: 'telemetry', subject: 'swv2_gimbal', data: g, ts: Date.now() }));
  }

  wss.on('connection', (ws) => {
    clients.add(ws);
    sendJson(ws, { t: 'hello', robot: { ip: opts.robotIp, connection: opts.connection },
      // which transport a drive command lands on right now: 'sdk' (3f/21), 'swv2'
      // (the app's stick frame on 10607) or 'none'. It is the starting view;
      // every later change arrives as its own `actuation` message.
      actuation: actuator() });
    sendJson(ws, { t: 'state', ...link.state });
    // A browser that joins a stream already running would otherwise never see an
    // entry point, so it is seeded straight away — and marked as holding one, so
    // the next broadcast does not seed it a second time. Two seeds in a row with
    // no AUD between them are one corrupt access unit, not two.
    if (link.state.video || media?.state.video) sendSeed(ws, 'join', true);
    ws.on('close', () => {
      clients.delete(ws);
      seeded.delete(ws);
      telemetryOff.delete(ws);
      if (clients.size === 0) link.clientFailsafe();
    });
    ws.on('message', (raw: Buffer) => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (process.env.RMW_TAP_WS && typeof m.c === 'string')
        console.log(`${new Date().toISOString().slice(11, 23)} WS  ${raw.toString()}`);
      handle(m, ws);
    });
  });

  const result = (ws: WebSocket, ok: boolean, msg?: string) =>
    sendJson(ws, { t: 'result', ok, ...(msg ? { msg } : {}) });

  /**
   * Which transport a chassis or gimbal command goes to, decided per command.
   *
   * The SDK session wins whenever it is up: `3f/21` and `04/0c` are the documented
   * commands and their units are exact. When it is not — which is every recent
   * firmware, since none of them binds UDP 20020/30030 — the app's own stick frame
   * stick frame on 10607 is the only thing that moves the robot with nothing
   * installed on it, so the command lands there instead.
   *
   * Not a one-time choice: the SDK session comes and goes with retries, and a
   * stick stream that has not opened yet cannot be driven.
   */
  const actuator = (): 'sdk' | 'swv2' | 'none' => {
    if (link.state.connected) return 'sdk';
    if (media?.state.control) return 'swv2';
    return 'none';
  };
  // Edge-triggered, like the warning below: the portal's `robot` pill is the SDK
  // session, and on current firmware that session can never exist — so the pill
  // that tells a driver whether the drive keys do anything has to be this one.
  let actuationLast = actuator();
  const publishActuation = (): void => {
    const now = actuator();
    if (now === actuationLast) return;
    actuationLast = now;
    // a second outage deserves a second warning, so the one-shot is re-armed
    // whenever the path comes back
    if (now !== 'none') actuationWarned = false;
    broadcastJson({ t: 'actuation', via: now });
  };
  /** edge-triggered: drive commands arrive at 20 Hz, a warning must not */
  let actuationWarned = false;
  const noActuation = () => {
    if (actuationWarned) return;
    actuationWarned = true;
    broadcastJson({
      t: 'log', level: 'warn', ts: Date.now(),
      msg: 'no actuation path: the SDK session is down and the sw_v2 stick stream is not open — '
        + 'commands are dropped. Check --swv2 and that the robot answers manage on UDP 10607.',
    });
  };

  function handle(m: Record<string, unknown>, ws: WebSocket): void {
    const num = (k: string, d = 0) => (typeof m[k] === 'number' && Number.isFinite(m[k]) ? (m[k] as number) : d);
    try {
      switch (m.c) {
        case 'drive': {
          const where = actuator();
          if (where === 'swv2') media!.drive(num('x'), num('y'), num('z'));
          else if (where === 'sdk') link.drive(num('x'), num('y'), num('z'));
          else noActuation();
          break;
        }
        case 'wheels': link.driveWheels(num('w1'), num('w2'), num('w3'), num('w4')); break;
        case 'stop':
          // Both paths, regardless of which one last drove: a latched 3f/21 left on
          // a session that has since dropped is exactly the thing that must be
          // zeroed, and the stick stream needs its at-rest frame sent explicitly.
          media?.stopAll();
          try { link.stopAll(); } catch { /* no SDK session — nothing latched there */ }
          break;
        case 'gimbal_speed': {
          // The stick frame has one gimbal axis: ch4 pitch. There is no yaw or roll
          // channel, because the app turns the head by rotating the chassis — that
          // is drive()'s z. So yaw here is deliberately dropped, not approximated:
          // folding it into chassis yaw would move the robot when the user asked
          // for a head turn.
          const where = actuator();
          if (where === 'swv2') media!.gimbalSpeed(num('pitch'));
          else if (where === 'sdk') link.gimbalSpeed(num('yaw'), num('roll'), num('pitch'));
          else noActuation();
          break;
        }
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
        case 'work_mode':
          // 3f/19: 1 = sdk (what connect() arms), 0 = fpv. The drift probe and
          // the idle-release workaround both need to move the chassis in and
          // out of the mode that runs the FC's yaw loop.
          void link.setWorkMode(num('mode') as 0 | 1 | 2 | 3).then(() => result(ws, true), (e) => result(ws, false, (e as Error).message));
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
        case 'video_seed':
          // the portal's decoder restarted — a transport hole or a decoder error —
          // and needs the entry point this stream does not carry. Only a client
          // that is already mid-stream qualifies: seeding a socket that has never
          // seen video would put a second seed in front of its first chunk.
          sendSeed(ws, 'requested');
          break;
        case 'audio':
          if (m.on) link.startAudio(); else link.stopAudio();
          break;
        case 'telemetry':
          // per-client stream switch: off stops the ~10 Hz fan-out to this
          // socket only; other clients and the gateway's own state keep flowing
          if (m.on) telemetryOff.delete(ws); else telemetryOff.add(ws);
          result(ws, true);
          break;
        default: result(ws, false, `unknown command ${m.c}`);
      }
    } catch (e) {
      result(ws, false, (e as Error).message);
    }
  }

  const resToNum = (r: unknown): 0 | 1 | 2 => (r === '360p' ? 1 : r === '540p' ? 2 : 0);

  server.listen(opts.wsPort, () => {
    const target = opts.serialPath ? `serial ${opts.serialPath}`
      : opts.tcp ? (opts.tcp.listen ? `tcp listen :${opts.tcp.port}` : `tcp ${opts.tcp.host}:${opts.tcp.port}`)
      : `robot ${opts.robotIp}`;
    console.log(`gateway listening on :${opts.wsPort} (ws path /ws), ${target}`);
  });

  // connect to the robot with backoff; survives robot reboots
  let attempt = 0;
  let hintedSilent = false;
  // A timeout means the robot never answered, which is not the same as being
  // down: this firmware answers no ICMP at all, so ping proves nothing. The one
  // thing the robot advertises unprompted is its SN on UDP 40927.
  const hintIfSilent = (what: string) => {
    if (opts.serialPath || opts.tcp || hintedSilent || !/timeout|no manage ack/.test(what)) return;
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
