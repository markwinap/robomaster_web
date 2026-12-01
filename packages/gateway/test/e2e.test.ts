import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import * as duml from '@rmw/core';
import { RobotLink } from '../src/robot.ts';
import { MockRobot } from '../src/mock-robot.ts';
import { MockSwV2Robot } from '../src/mock-swv2.ts';
import { startGateway } from '../src/server.ts';
import type { Transport } from '../src/transport.ts';

function waitFor<T>(em: EventEmitter, event: string, pred?: (v: T) => boolean, ms = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { em.off(event, on); reject(new Error(`timeout waiting for ${event}`)); }, ms);
    const on = (v: T) => {
      if (pred && !pred(v)) return;
      clearTimeout(timer);
      em.off(event, on);
      resolve(v);
    };
    em.on(event, on);
  });
}

/** Record the sender/receiver of every frame a transport writes. */
function spyFrames(t: Transport) {
  const tx: Array<{ cmdSet: number; cmdId: number; sender: number; receiver: number }> = [];
  const orig = t.write.bind(t);
  t.write = (bytes: Uint8Array, port?: number) => {
    for (const f of duml.decodeAll(bytes))
      tx.push({ cmdSet: f.cmdSet, cmdId: f.cmdId, sender: f.sender, receiver: f.receiver });
    orig(bytes, port);
  };
  return tx;
}

const linkTransport = (link: RobotLink) =>
  (link as unknown as { transport: Transport }).transport;

/**
 * Stands in for the USB gadget: everything the link writes goes through a byte
 * stream + deframer before it reaches the mock, and everything coming back is
 * chopped into small reads with junk in front — the way CDC reads actually
 * arrive (NOTES/13 §2.3). The mock itself is unchanged, on UDP.
 */
class StreamBridgeTransport extends EventEmitter implements Transport {
  readonly label = 'stream-bridge';
  private readonly cmdPort: number;
  private readonly bindPort: number;
  private sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  private tx = new duml.StreamDeframer();
  private rx = new duml.StreamDeframer();
  private first = true;

  constructor(cmdPort: number, bindPort: number) {
    super();
    this.cmdPort = cmdPort;
    this.bindPort = bindPort;
  }

  open(): Promise<void> {
    return new Promise((res) => {
      this.sock.on('message', (m) => {
        const noise = this.first ? Buffer.from('0 0 0 4206 3713 3875\n') : Buffer.alloc(0);
        this.first = false;
        const stream = Buffer.concat([noise, m]);
        for (let i = 0; i < stream.length; i += 7)
          for (const f of this.rx.feed(stream.subarray(i, Math.min(i + 7, stream.length))))
            this.emit('frame', f);
      });
      this.sock.bind(this.bindPort, '127.0.0.1', () => res());
    });
  }

  write(bytes: Uint8Array, port = this.cmdPort): void {
    for (const f of this.tx.feed(bytes)) this.sock.send(Buffer.from(duml.encode(f)), port, '127.0.0.1');
  }

  close(): void {
    this.sock.close();
  }
}

test('full session against the mock robot: handshake, telemetry, actuation, video', async () => {
  // the link targets the protocol's standard ports, so the mock serves them
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_333,
    connection: 0,
    subscriptions: { attitude: 10, battery: 5, gimbalPos: 10 },
  });
  link.on('log', () => undefined);

  try {
    await link.connect();
    assert.equal(link.state.connected, true);
    assert.equal(link.state.sdkMode, true);
    assert.equal(link.state.sn, 'MOCK16S1TEST000000000000A');
    const tx = spyFrames(linkTransport(link));

    // telemetry flows and dispatches by msg_id
    const atti = await waitFor<{ subject: string; data: any }>(link, 'telemetry', (t) => t.subject === 'attitude');
    assert.ok(Number.isFinite(atti.data.yaw));

    // actuation: drive command changes mock physics → yaw integrates
    link.drive(1.5, 0, 90);
    // stock network path: every frame goes to the proxy (0x09), like DJI's client
    assert.equal(tx.find((f) => f.cmdId === 0x21)?.receiver, 0x09);
    const moved = await waitFor<{ subject: string; data: any }>(
      link, 'telemetry',
      (t) => t.subject === 'attitude' && Math.abs(t.data.yaw) > 0.5,
      5000
    );
    assert.ok(moved.data.yaw > 0.5, 'yaw should integrate from +90 deg/s');

    // action command round-trips with retcode+accept
    await link.gimbalGoto({ yaw: 30, pitch: 10 });

    // video: 3f/d2 arms one accept, then TCP 40921 delivers Annex-B
    link.startVideo(0);
    const chunk = await waitFor<Buffer>(link, 'video', (b) => b.length > 0, 5000);
    const head = chunk.subarray(0, 5).toString('hex');
    assert.ok(head.startsWith('000001') || head.startsWith('00000001'), `expected Annex-B start code, got ${head}`);

    // failsafe: stale non-zero drive gets zeroed
    link.drive(2, 0, 0);
    await new Promise((r) => setTimeout(r, 800)); // failsafe fires at >500ms
  } finally {
    link.close();
    std.stop();
  }
});

test('bus-bridge framing: actuation frames carry device receivers', async () => {
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_333,
    connection: 1,
    busBridge: true,
    noMedia: true,
    subscriptions: { attitude: 10 },
  });
  link.on('log', () => undefined);

  try {
    await link.connect();
    const tx = spyFrames(linkTransport(link));

    link.drive(1, 0, 0);
    await link.gimbalGoto({ yaw: 10 });
    link.led({ compMask: 0x3f, ledMask: 0xff, effect: 0, r: 1, g: 2, b: 3 });

    const recv = (cmdId: number) => tx.find((f) => f.cmdId === cmdId)?.receiver;
    assert.equal(recv(0x21), 0xc3, 'drive -> chassis host');
    assert.equal(recv(0xb0), 0x04, 'gimbal goto -> gimbal host');
    assert.equal(recv(0x33), 0x09, 'led -> proxy/hdvt');
  } finally {
    link.close();
    std.stop();
  }
});

test('serial transport: gadget addressing, no 3f/d4, msg_ids cleared, stream framing', async () => {
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const tr = new StreamBridgeTransport(20_020, 10_334);
  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_334,
    connection: 1,
    serialPath: '/dev/fake-cdc', // selects the gadget rules; bytes go via tr
    transport: tr,
    subscriptions: { attitude: 10 },
  });
  const logs: string[] = [];
  link.on('log', (e) => logs.push(e.msg));
  const tx = spyFrames(tr); // installed before connect so the handshake is captured

  try {
    await link.connect();
    assert.equal(link.state.connected, true);
    assert.equal(link.state.sdkMode, true);

    // 3f/d4 SET_SDK_CONNECTION is a network-only step: it hands the proxy a UDP
    // source address, and the gadget never answers it
    assert.equal(tx.find((f) => f.cmdId === 0xd4), undefined, 'no 3f/d4 over a cable');

    // the gadget has one host slot: everything we send comes from packid 0x0a
    assert.ok(tx.length > 5, 'handshake frames recorded');
    assert.ok(tx.every((f) => f.sender === 0x0a), 'host packid 0x0a on every frame');

    // 3f/19 chassis work mode is sent on any raw bus, and the FC dispatches on
    // the per-device receiver byte
    assert.equal(tx.find((f) => f.cmdId === 0x19)?.receiver, 0xc3, '3f/19 -> chassis host');
    link.drive(1, 0, 0);
    assert.equal(tx.find((f) => f.cmdId === 0x21)?.receiver, 0xc3, 'drive -> chassis host');

    // subscriptions outlive the link, so each msg_id is deleted before it is used
    const vbus = tx.filter((f) => f.cmdSet === 0x48).map((f) => f.cmdId);
    assert.ok(vbus.indexOf(0x04) >= 0 && vbus.indexOf(0x04) < vbus.indexOf(0x03),
      `48/04 must precede 48/03, got ${vbus.join(',')}`);

    // pushes survive being chopped into 7-byte reads behind ASCII junk
    const atti = await waitFor<{ subject: string; data: any }>(link, 'telemetry', (t) => t.subject === 'attitude');
    assert.ok(Number.isFinite(atti.data.yaw));

    // no camera on this path: the proxy's TCP media ports are not reachable
    link.startVideo(0);
    assert.equal(link.state.video, false);
    assert.ok(logs.some((m) => m.includes('video needs the network media service')));
  } finally {
    link.close();
    // close() must unsubscribe by hand — a stale msg_id answers the next
    // session's 48/03 with 0x23 and that subject then streams nothing
    const teardown = tx.filter((f) => f.cmdSet === 0x48 && f.cmdId === 0x04);
    assert.ok(teardown.length >= 1, 'close() unsubscribes before resetting the node');
    assert.ok(tx.at(-1)?.cmdId === 0x02, 'last frame is 48/02 node reset');
    std.stop();
  }
});

test('the failsafe zeroes a speed the client stopped keeping alive', async () => {
  // The other half of the twitching story. The FC latches 3f/21 and 04/0c and never
  // times them out (NOTES/13 §5.1), so a client that sends one frame and then goes
  // quiet leaves the robot turning forever. The client owes a keepalive; the gateway
  // owes the cleanup when one stops — and must not touch a command that is alive.
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_343,
    connection: 1,
    noMedia: true,
    subscriptions: { attitude: 10 },
  });
  const logs: string[] = [];
  link.on('log', (e) => logs.push(e.msg));

  try {
    await link.connect();

    const speeds: number[][] = [];
    const turret: number[][] = [];
    const tr = linkTransport(link);
    const orig = tr.write.bind(tr);
    tr.write = (bytes: Uint8Array, port?: number) => {
      for (const f of duml.decodeAll(bytes)) {
        const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
        if (f.cmdSet === 0x3f && f.cmdId === 0x21)
          speeds.push([v.getFloat32(0, true), v.getFloat32(4, true), v.getFloat32(8, true)]);
        if (f.cmdSet === 0x04 && f.cmdId === 0x0c)
          turret.push([v.getInt16(0, true), v.getInt16(2, true), v.getInt16(4, true)]);
      }
      orig(bytes, port);
    };

    link.drive(0, 0, 30);
    link.gimbalSpeed(-45, 0, 0);
    assert.deepEqual(speeds, [[0, 0, 30]], 'the command itself goes out at once');
    assert.deepEqual(turret, [[-45, 0, 0]]);

    await new Promise((r) => setTimeout(r, 1100));
    assert.deepEqual(speeds.at(-1), [0, 0, 0], 'a stale 3f/21 gets zeroed');
    assert.deepEqual(turret.at(-1), [0, 0, 0], 'a stale 04/0c gets zeroed too — it latches the same way');
    assert.ok(logs.some((m) => m.includes('drive failsafe')), 'the log says which one');
    assert.ok(logs.some((m) => m.includes('gimbal failsafe')));

    // A client that keeps its command alive is never interfered with: this is the
    // 20 Hz the portal sends, and the robot should see one steady speed.
    speeds.length = 0;
    turret.length = 0;
    for (let i = 0; i < 8; i++) {
      link.drive(0, 0, 30);
      link.gimbalSpeed(-45, 0, 0);
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(speeds.length >= 8 && speeds.every((s) => s[2] === 30), 'a keepalive never trips it');
    assert.ok(turret.every((g) => g[0] === -45));
  } finally {
    link.close();
    std.stop();
  }
});

test('a client that cannot keep a speed alive loses the right to drive', async () => {
  // The twitching client, on the wire: three lurches (a non-zero 3f/21 that is
  // never refreshed, each one cancelled by the failsafe) is a client whose
  // keepalive arrives slower than the staleness window — a background tab whose
  // timers are clamped does exactly this. Letting it keep latching speeds just
  // moves the lurching onto the robot, so after three trips in 3 s the gateway
  // refuses non-zero drive for 2 s. Zeroes are never refused.
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_344,
    connection: 1,
    noMedia: true,
    subscriptions: { attitude: 10 },
  });
  const logs: string[] = [];
  link.on('log', (e) => logs.push(e.msg));

  try {
    await link.connect();
    const speeds: number[][] = [];
    const tr = linkTransport(link);
    const orig = tr.write.bind(tr);
    tr.write = (bytes: Uint8Array, port?: number) => {
      for (const f of duml.decodeAll(bytes)) {
        if (f.cmdSet !== 0x3f || f.cmdId !== 0x21) continue;
        const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
        speeds.push([v.getFloat32(0, true), v.getFloat32(4, true), v.getFloat32(8, true)]);
      }
      orig(bytes, port);
    };

    for (let i = 0; i < 3; i++) {
      link.drive(0, 0, 60);
      await new Promise((r) => setTimeout(r, 900)); // > 500 ms: the failsafe zeroes it
    }
    assert.equal(speeds.filter((s) => s[2] === 60).length, 3, 'three lurches went out');
    assert.ok(logs.some((m) => m.includes('drive failsafe')), 'each lurch warns once');
    assert.ok(logs.some((m) => m.includes('locked out')), 'three trips in 3 s costs it the drive');

    const seen = speeds.length;
    link.drive(0, 0, 60);
    assert.equal(speeds.length, seen, 'a starved client cannot latch a new speed while locked out');
    link.drive(0, 0, 0);
    assert.equal(speeds.at(-1)?.[2], 0, 'stopping is never locked out');

    await new Promise((r) => setTimeout(r, 2100));
    link.drive(0, 0, 60);
    assert.equal(speeds.at(-1)?.[2], 60, 'drive comes back when the lockout expires');
  } finally {
    link.close();
    std.stop();
  }
});

test('the telemetry switch stops the fan-out to one client, not the others', async () => {
  // {"c":"telemetry","on":false} is a per-socket wire switch: a browser that
  // is not watching the HUD should not pay for ~10 Hz of sensor JSON, while
  // every other client (and the gateway's own state) keeps flowing.
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();
  const gw = startGateway({
    robotIp: '127.0.0.1',
    clientPort: 10_399,
    connection: 1,
    noMedia: true,
    subscriptions: { attitude: 10 },
    wsPort: 18_099,
  });
  gw.link.on('log', () => undefined);

  const open = () => new Promise<WebSocket>((res, rej) => {
    const ws = new WebSocket('ws://127.0.0.1:18099/ws');
    ws.on('open', () => res(ws));
    ws.on('error', rej);
  });
  const firstTelemetry = (ws: WebSocket) => new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error('no telemetry within 5 s — session never armed')), 5000);
    ws.on('message', (raw: Buffer) => {
      try { if (JSON.parse(raw.toString()).t === 'telemetry') { clearTimeout(t); res(); } } catch { /* ignore */ }
    });
  });
  const countTelemetry = (ws: WebSocket, ms: number) => new Promise<number>((res) => {
    let n = 0;
    ws.on('message', (raw: Buffer) => {
      try { if (JSON.parse(raw.toString()).t === 'telemetry') n++; } catch { /* ignore */ }
    });
    setTimeout(() => res(n), ms);
  });

  const a = await open(), b = await open();
  try {
    // the gateway dials the mock with backoff — wait for the stream itself
    // rather than a fixed settle, or the first window measures an unarmed session
    await firstTelemetry(a); await firstTelemetry(b);
    a.send(JSON.stringify({ c: 'telemetry', on: false }));
    await new Promise((res) => setTimeout(res, 150)); // let the switch land
    const [aOff, bStill] = await Promise.all([countTelemetry(a, 600), countTelemetry(b, 600)]);
    assert.equal(aOff, 0, 'the opted-out client goes silent');
    assert.ok(bStill > 0, 'the other client is untouched');
    a.send(JSON.stringify({ c: 'telemetry', on: true }));
    await new Promise((res) => setTimeout(res, 150));
    assert.ok((await countTelemetry(a, 600)) > 0, 'opting back in resumes the stream');
  } finally {
    a.close(); b.close(); // open sockets keep server.close() — and the test runner — waiting
    gw.close();
    std.stop();
  }
});

test('the drive deadzone floors sub-threshold vectors to zero on the wire', async () => {
  // The other twitch source: a stick at rest is not exactly zero, and a 1 deg/s
  // yaw command is indistinguishable from the FC's own drifting yaw estimate
  // (~1.25 deg/s on a stationary S1, NOTES/13 §10 row 36). With a floor set,
  // anything below it must leave the gateway as an exact zero — the robot's
  // heading loop can then rest, instead of chasing drift at 20 Hz.
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_345,
    connection: 1,
    noMedia: true,
    subscriptions: { attitude: 10 },
    driveDeadzone: { xy: 0.05, z: 2 },
  });
  link.on('log', () => undefined);

  try {
    await link.connect();
    const speeds: number[][] = [];
    const tr = linkTransport(link);
    const orig = tr.write.bind(tr);
    tr.write = (bytes: Uint8Array, port?: number) => {
      for (const f of duml.decodeAll(bytes)) {
        if (f.cmdSet !== 0x3f || f.cmdId !== 0x21) continue;
        const v = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
        speeds.push([v.getFloat32(0, true), v.getFloat32(4, true), v.getFloat32(8, true)]);
      }
      orig(bytes, port);
    };

    link.drive(0.03, 0.01, 1.5); // all three under the floor
    assert.deepEqual(speeds.at(-1), [0, 0, 0], 'drift-sized vector goes out as exact zeros');
    link.drive(0.2, 0.01, 30); // x and z real intent, y drift
    const near = (a: number[] | undefined, e: number[]) =>
      !!a && a.length === 3 && a.every((v, i) => Math.abs(v - e[i]!) < 1e-5);
    assert.ok(near(speeds.at(-1), [0.2, 0, 30]), `per-axis floor: real axes pass, drifting axes zero (got ${speeds.at(-1)})`);
    link.drive(0, 0, 0);
    assert.deepEqual(speeds.at(-1), [0, 0, 0], 'zero stays zero');
  } finally {
    link.close();
    std.stop();
  }
});

test('with no SDK session up, the portal’s drive command reaches the robot on the 10607 stick frame', async () => {
  // The point of the sw_v2 control path. Recent S1 firmware binds no SDK port, so
  // the documented 3f/21 has nowhere to go and the only thing that moves the robot
  // with nothing installed on it is the app's own stick frame. There is no
  // MockRobot here at all: the SDK link is dialling into the void, and the drive
  // command must still land — on 10607, as a stick frame.
  const robot = new MockSwV2Robot();
  const swPort = await robot.listen();
  const gw = startGateway({
    robotIp: '127.0.0.1',
    clientPort: 10_397,
    connection: 1,
    noMedia: true,
    subscriptions: { attitude: 10 },
    wsPort: 18_097,
    swV2: { enable: true, port: swPort, ackHz: 10 },
    driveDeadzone: { xy: 0.05, z: 2 },
  });
  gw.link.on('log', () => undefined); // the SDK retries are expected noise here
  const logs: string[] = [];
  gw.media!.on('log', (l: { msg: string }) => logs.push(l.msg));

  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 100 && !gw.media!.state.control; i++) await settle(50);
  assert.ok(gw.media!.state.control, 'the stick stream armed with the 10607 session');
  assert.equal(gw.link.state.connected, false, 'the SDK session never came up — that is the scenario');

  const ws = new WebSocket('ws://127.0.0.1:18097/ws');
  // Collect from the first frame, with the listener attached before `open`
  // resolves: ws can emit the server's synchronous hello in the same tick, and a
  // listener attached in the await continuation would have already missed it.
  const seen: Array<Record<string, unknown>> = [];
  ws.on('message', (b: Buffer | string) => {
    // The sw_v2 link is carrying video, so this client also gets binary seed and
    // media frames: only the JSON control frames start with a brace.
    const s = typeof b === 'string' ? b : b.toString('utf8');
    if (s.charCodeAt(0) === 0x7b) seen.push(JSON.parse(s));
  });
  await new Promise<void>((res, rej) => {
    ws.on('open', () => res());
    ws.on('error', rej);
  });
  try {
    for (let i = 0; i < 100 && !seen.some((m) => m.t === 'hello'); i++) await settle(50);
    const hello = seen.find((m) => m.t === 'hello')!;
    assert.ok(hello, 'no hello frame');
    assert.equal(hello.actuation, 'swv2', 'the gateway tells the client which carrier a command will use');

    ws.send(JSON.stringify({ c: 'drive', x: 3.5, y: 0, z: 600 }));
    await settle(300);
    assert.ok(robot.stickFrames >= 5, `${robot.stickFrames} stick frames went out`);
    assert.equal(robot.lastStick!.mask, 3, 'both sticks engaged — the actuation gate');
    assert.equal(robot.lastStick!.offsets[1], 660, 'ch1: full forward');
    assert.equal(robot.lastStick!.offsets[6], -660, 'ch6: 600 deg/s CCW is clockwise-negative on this frame');
    assert.ok(logs.some((m) => m.includes('stick stream armed')), 'the arming is reported once, at open');

    // One session, both jobs: the stick frames are also the acks that keep the
    // video window sliding, so driving does not starve the camera. The mock stops
    // at SWV2_WINDOW in flight, so more than a window of growth proves the
    // stick frames were credited as acks while the stick was being driven.
    const deliveredBefore = robot.delivered;
    await settle(600);
    assert.ok(robot.delivered - deliveredBefore > duml.SWV2_WINDOW,
      `video kept flowing while driving: ${robot.delivered - deliveredBefore} packets past one window`);

    // The deadzone is a gateway policy, not an SDK-path detail: a drift-sized
    // vector must not become a live stick count at 50 Hz on either carrier.
    ws.send(JSON.stringify({ c: 'drive', x: 0.03, y: 0, z: 1.5 }));
    await settle(200);
    assert.deepEqual(robot.lastStick!.offsets, new Array(7).fill(0), 'sub-threshold axes floor to centre');
    assert.equal(robot.lastStick!.mask, 0, 'and the frame goes back to the app’s at-rest shape');

    // stop() has to clear both carriers even though only one ever drove, and the
    // SDK one is not connected — a throw there would leave the stick latched.
    ws.send(JSON.stringify({ c: 'drive', x: 0, y: 3.5, z: 0 }));
    await settle(200);
    assert.equal(robot.lastStick!.offsets[0], 660, 'strafing left on the stick frame');
    ws.send(JSON.stringify({ c: 'stop' }));
    await settle(200);
    assert.deepEqual(robot.lastStick!.offsets, new Array(7).fill(0), 'stop centred it');

    // The portal's `robot` pill is the SDK session, and on this firmware that
    // session never comes up — so the gateway has to say out loud when the path
    // that DOES work goes away, rather than letting it look like a stopped robot.
    gw.media!.stop();
    await settle(100);
    assert.ok(seen.some((m) => m.t === 'actuation' && m.via === 'none'),
      'the portal is told the control path is gone, not just that the video stopped');
  } finally {
    ws.close();
    gw.close();
    robot.close();
  }
});
