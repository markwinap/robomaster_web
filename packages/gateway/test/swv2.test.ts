import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  AnnexBParser,
  NAL,
  SWV2_LINK,
  SWV2_TYPE,
  SWV2_WINDOW,
  buildControl,
  buildManage,
  parsePacket,
  seqField,
  stickPack,
  type Channel,
  type MotionReport,
} from '@rmw/core';
import { MockSwV2Robot, fakeAnnexB } from '../src/mock-swv2.ts';
import { CONNECT_SKIP, SwV2Link, asciiRun, findParamStart } from '../src/swv2.ts';
import { CONNECT_SETUP } from '@rmw/core';
import { ARM_SETUP, ARM_SETUP_SHA } from '@rmw/core';

const unhex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('sw_v2 link opens the session and keeps the 99-packet window moving', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  // Always tear down: an un-cleared interval keeps the event loop alive, and the
  // runner then hangs instead of reporting the failure.
  t.after(() => {
    link.stop();
    robot.close();
  });

  const chunks: Buffer[] = [];
  link.on('video', (b: Buffer) => chunks.push(b));
  await link.start();
  assert.equal(link.state.open, true, 'manage ack received');
  assert.equal(link.state.video, true);

  // A few ack cycles. Each accepted ack slides the window, so a correct client
  // blows straight past 99; one that acks wrong is pinned near it.
  await wait(700);
  assert.ok(robot.delivered > 2 * SWV2_WINDOW, `delivered ${robot.delivered} packets`);
  assert.ok(robot.acceptedAcks > 0, 'the link acked on its own timer and the robot granted credit');
  assert.ok(chunks.length > 0, 'video bytes reached the gateway');

  // The flow-control rule: an ack never credits a sequence number the robot
  // never sent (that would be inventing flow control), and the credit it does
  // report only moves forward. Repeating a value is honest but useless — a timer
  // ack fired while the robot was silent.
  assert.ok(robot.ackSlots.length > 0);
  let prev = 0;
  for (const a of robot.ackSlots) {
    assert.ok(a.got <= a.sentTo, `ack ${a.got} credits more than was sent (${a.sentTo})`);
    assert.ok(a.got >= prev, `ack ${a.got} went backwards from ${prev}`);
    prev = a.got;
  }

  // Nothing is emitted before the first SPS, and the reassembled stream is whole.
  const all = Buffer.concat(chunks);
  assert.equal(findParamStart(all), 0, 'emission starts at an SPS, not a mid-GOP slice');
  assert.ok(all.includes(Buffer.from(unhex('00000001419a'))), 'slice NALs survive the packet split');
  assert.ok(link.stats.videoBytes > 0 && link.stats.rxStream > SWV2_WINDOW);
});

test('the credit guard acks early when the window runs out', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  // 1 Hz: the timer alone can only produce a couple of acks here, yet the robot
  // halts at 99 unacked packets, so the guard has to ack on credit exhaustion.
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 1 });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  await wait(900);
  assert.ok(robot.delivered > SWV2_WINDOW, `stream kept moving: ${robot.delivered} packets`);
  // Every WINDOW packets received must have been paid for by an ack. This is a
  // credit invariant, not a wall-clock count, so it cannot be satisfied by the
  // 1 Hz timer — that is the point.
  assert.ok(link.stats.acks >= Math.floor(robot.delivered / SWV2_WINDOW),
    `${link.stats.acks} acks for ${robot.delivered} packets`);
  assert.ok(link.stats.credit !== undefined && link.stats.credit >= 0);
});

test('negative control: echoing the robot’s own slot 0 stalls after ~one window', async (t) => {
  // The trap this module exists to avoid, reproduced against the same mock. If
  // this client also streamed freely, the passing tests above would prove
  // nothing about the slot-0 rule.
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const sock = dgram.createSocket('udp4');
  t.after(() => {
    sock.close();
    robot.close();
  });
  await new Promise<void>((r) => sock.bind(0, '127.0.0.1', r));

  let slots: Channel[] | null = null;
  let stream = 0;
  sock.send(buildManage(SWV2_LINK, seqField(0x1234)), port);
  sock.on('message', (b) => {
    const p = parsePacket(new Uint8Array(b));
    if (!p) return;
    if (p.channels) slots = p.channels.map((c) => ({ ...c }));
    if (p.type === SWV2_TYPE.R2P_STREAM) stream++;
    // every packet answered, with the robot's own slots copied verbatim
    if (slots) sock.send(buildControl(0, slots, new Uint8Array(0), SWV2_TYPE.P2R_CONTROL, SWV2_LINK), port);
  });

  // Long enough for the credit it bought to be fully spent, then check that
  // nothing further ever arrives.
  await wait(700);
  const first = stream;
  await wait(500);
  assert.ok(first > 0, 'it did get some video');
  assert.equal(stream, first, `silent after ${first} packets — the window was never refilled`);
  assert.ok(first < 2 * SWV2_WINDOW, `stalled near one window, not freely streaming (${first})`);
  assert.equal(robot.acceptedAcks, 1, 'the copied slot 0 bought credit exactly once');
});

test('findParamStart skips an undecodable mid-GOP head', () => {
  const junk = new Uint8Array([0x41, 0x9a, 0xde, 0xad, 0x00, 0x00, 0x01, 0x67, 0x42]);
  assert.equal(findParamStart(junk), 4);
  assert.equal(findParamStart(new Uint8Array([0x41, 0x9a, 0x00, 0x00, 0x01, 0x68])), -1, 'PPS alone is not enough');
  assert.equal(findParamStart(unhex('0000000167420029')), 0);
});

test('asciiRun reads the camera buffer name past its binary header', () => {
  // byte-exact COMMON/cmd01 ACK payload body from the capture (NOTES/14 §1.4)
  const payload = unhex('0100125857303630375f31383630414330310003090b0003090b000100008000');
  assert.equal(asciiRun(payload, 4), 'W0607_1860AC01');
  assert.equal(asciiRun(payload), 'XW0607_1860AC01', 'without the skip, header byte 0x58 leaks in');
  assert.equal(asciiRun(new Uint8Array([1, 2, 3])), null);
});

test('a real 28 kB video window survives the link byte-for-byte and parses', async (t) => {
  // Fixture: 20 consecutive type-2 payloads from a live manage-only session
  // against the robot (dji_robomaster_re NOTES/14 §1.4.1), cut to start exactly
  // at an SPS. Nothing here is synthetic: it is the encoder's own bytes, so it
  // carries the shapes a third-party client has to handle — both 3- and 4-byte
  // start codes, nal_ref_idc 0 on the parameter sets (SPS header 0x27, not
  // 0x67), AUDs, and NAL units that straddle packet boundaries because the
  // transport has no per-packet framing at all.
  const fixture = readFileSync(new URL('./fixtures/swv2-window.bin', import.meta.url));
  assert.equal(createHash('sha256').update(fixture).digest('hex'),
    'e0c1c1a174dad2d9ce63f1a1f6e399fa04ad8b0a9555ad19205a4b3d9f41eb23', 'fixture unchanged');
  assert.equal(fixture.subarray(0, 5).toString('hex'), '0000000127',
    'starts at an SPS: 4-byte start code, nal_ref_idc 0');

  const robot = new MockSwV2Robot(fixture);
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => {
    link.stop();
    robot.close();
  });

  // Feed the browser's parser incrementally, exactly as server.ts fans the
  // `video` events out over one WebSocket.
  const parser = new AnnexBParser();
  const nals: { type: number; keyFrame: boolean }[] = [];
  let chunks = 0;
  const emitted: Buffer[] = [];
  link.on('video', (b: Buffer) => {
    emitted.push(b);
    for (const c of parser.push(new Uint8Array(b))) {
      // AVCC: [4-byte length][NAL] repeated — the parser groups one picture's
      // slices (and the parameter sets in front of them) into a single chunk.
      chunks++;
      let o = 0;
      while (o + 5 <= c.data.length) {
        const len = ((c.data[o]! << 24) | (c.data[o + 1]! << 16) | (c.data[o + 2]! << 8) | c.data[o + 3]!) >>> 0;
        nals.push({ type: c.data[o + 4]! & 0x1f, keyFrame: c.keyFrame });
        o += 4 + len;
      }
    }
  });
  await link.start();
  // The fixture is 28 kB and the mock sends one 400-byte packet per 2 ms, so
  // this is ~140 ms of transport; wait past it, then stop the link so the
  // comparison below is exactly one pass over the fixture.
  await wait(400);
  link.stop();

  const all = Buffer.concat(emitted);
  assert.ok(all.length >= fixture.length, `the whole window arrived (${all.length} of ${fixture.length})`);
  assert.equal(all.subarray(0, fixture.length).toString('hex'), fixture.toString('hex'),
    'the link reassembles the robot’s bytes exactly — no framing added, none dropped');

  // The encoder the robot actually runs: Main profile, level 4.1.
  assert.equal(parser.codec, 'avc1.4d6029');
  const types = new Set(nals.map((n) => n.type));
  assert.ok(types.has(NAL.SPS) && types.has(NAL.PPS) && types.has(NAL.SLICE),
    `NAL mix from the real encoder: ${[...types].join(',')}`);
  assert.ok(!types.has(NAL.AUD), 'the parser drops AUDs, as it is documented to');
  // No IDR exists anywhere in this stream, so nothing the robot sends can open a
  // decoder — which is why the gateway prefixes its own (gateway/src/seed.ts).
  assert.equal(nals.filter((n) => n.keyFrame).length, 0, 'no key frames in the robot’s own bytes');
  const slices = nals.filter((n) => n.type === NAL.SLICE).length;
  assert.ok(slices > chunks,
    `${slices} slice NALs grouped into ${chunks} access-unit chunks — WebCodecs wants one chunk per picture`);
});

test('sw_v2 reports the stream-counter gap that is the only sign of lost video bytes', async (t) => {
  // Nothing in the Annex-B bytes reveals a dropped packet — the hole is inside a
  // NAL that was split across packets. The stream's own 13-bit counter is the one
  // loss signal this transport offers, and the browser needs the warning so it can
  // drop the poisoned unit instead of feeding it to the decoder.
  const robot = new MockSwV2Robot();
  robot.dropAt = 5; // the counter advances, the bytes do not
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => {
    link.stop();
    robot.close();
  });

  const gaps: number[] = [];
  link.on('gap', (lost: number) => gaps.push(lost));
  await link.start();
  await wait(700);

  assert.equal(robot.dropped, 1, 'the mock lost exactly one packet');
  assert.deepEqual(gaps, [1], 'the link inferred that one hole from the counter jump alone');
});

/**
 * The control path: the link streams the app's own stick frame, so the
 * robot is driven with no SDK service and nothing installed on it (NOTES/14 §1.9).
 *
 * What this proves is the wire, not the motion — the mock never moves, and it does
 * not model hdvt's mask gate. The bytes are the whole contract: a real robot reads
 * exactly these and nothing else. The golden payload below is the reference
 * codec's encoding of ch1=+660, ch6=-660 at mask 3, i.e. full forward plus full
 * clockwise yaw.
 */
const STICK_DRIVE_HEX = '0300a4340001084000b205';
const STICK_REST_HEX = '0000042000010840000210';
/** decoded offsets → the sparse channel set an encoder was handed */
const deflected = (offsets: number[]) =>
  Object.fromEntries([...offsets.entries()].filter(([, v]) => v)) as Record<number, number>;

test('the link streams the app’s stick frame, and it doubles as the flow-control ack', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  assert.equal(link.state.control, true, 'the stick stream is armed with the session');

  link.drive(3.5, 0, 600); // full forward + full counter-clockwise, the SDK command maxima
  await wait(500);

  assert.ok(robot.stickFrames >= 10, `${robot.stickFrames} stick frames in 300 ms — 50 Hz is the app's rate`);
  assert.deepEqual([...robot.stickSenders], [0x02], 'from the mobile packid');
  assert.deepEqual([...robot.stickReceivers], [0x09], 'to dji_hdvt_uav, the process that actuates');
  assert.equal(robot.lastStick!.mask, 3, 'both sticks engaged — the gate that can never ignore a channel');
  assert.equal(robot.lastStick!.fire, false, 'the fire button stays clear — driving is not shooting');
  assert.equal(robot.lastStick!.offsets[1], 660, 'ch1 forward');
  assert.equal(robot.lastStick!.offsets[6], -660, 'ch6 is clockwise-positive, so a CCW command goes out negative');
  assert.equal(Buffer.from(stickPack(deflected(robot.lastStick!.offsets), 3))
    .toString('hex'), STICK_DRIVE_HEX, 'the frame the robot receives is the reference codec’s bytes');

  // The reason one session carries control and video: a stick frame is a type-4
  // packet carrying the ack slots, so streaming it at 50 Hz keeps the 99-packet
  // window sliding on its own.
  assert.ok(robot.acceptedAcks > 0, 'the robot accepted stick frames as acks');
  assert.ok(robot.delivered > 2 * SWV2_WINDOW, `video kept flowing while driving: ${robot.delivered} packets`);
  assert.ok(link.stats.sticks >= 10);

  // Centre it: not a new command, just the next tick going out at rest.
  const drove = robot.stickFrames;
  link.stopAll();
  await wait(300);
  assert.ok(robot.stickFrames > drove, 'the stream keeps running after the command ends');
  assert.equal(robot.lastStick!.mask, 0, 'back to the app’s at-rest frame');
  assert.deepEqual(robot.lastStick!.offsets, new Array(7).fill(0));
  assert.ok(robot.atRestFrames > 0);
});

test('the idle stream is the app’s at-rest frame, and it is slower than the driving one', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  await wait(600); // never driven at all

  assert.ok(robot.stickFrames >= 4, `${robot.stickFrames} frames in 600 ms ≈ the app's 11 Hz idle`);
  assert.ok(robot.stickFrames <= 20, `${robot.stickFrames} frames — 50 Hz at rest would be ~30`);
  assert.equal(robot.atRestFrames, robot.stickFrames, 'every frame at rest is mask 0');
  assert.equal(Buffer.from(stickPack(deflected(robot.lastStick!.offsets), 0))
    .toString('hex'), STICK_REST_HEX);

  const idle = robot.stickFrames;
  link.gimbalSpeed(540); // full pitch rate: ch4, the gimbal axis on this frame
  await wait(300);
  assert.ok(robot.stickFrames - idle >= 10, `driving jumps to 50 Hz (${robot.stickFrames - idle} in 300 ms)`);
  assert.equal(robot.lastStick!.offsets[4], 660, 'head up is ch4 positive');
  assert.equal(robot.lastStick!.offsets[1], 0, 'and nothing else moves');
});

test('stop() leaves the robot an explicit at-rest frame rather than relying on silence', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => robot.close());
  link.on('video', () => {});
  await link.start();
  link.drive(0, 3.5, 0);
  await wait(150);
  assert.equal(robot.lastStick!.offsets[0], 660, 'strafing left');
  link.stop();
  await wait(60); // the at-rest frame is a datagram: give the robot time to read it
  assert.equal(robot.lastStick!.mask, 0, 'the last thing the robot was told is: nothing held');
  assert.deepEqual(robot.lastStick!.offsets, new Array(7).fill(0));
  assert.equal(link.state.control, false);
});

test('--no-swv2-drive keeps the link a passive listener: no deflected frame ever leaves', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10, drive: false, pollFrames: 2 });
  t.after(() => {
    link.stop();
    robot.close();
  });
  const logs: string[] = [];
  link.on('log', (l: { level: string; msg: string }) => logs.push(l.msg));
  link.on('video', () => {});
  await link.start();
  assert.equal(link.state.control, false, 'the portal is told this link cannot actuate');

  link.drive(3.5, 3.5, 600);
  link.gimbalSpeed(540);
  await wait(400);
  assert.ok(robot.delivered > SWV2_WINDOW, 'the camera still works — this is a control toggle, not a break');
  assert.ok(logs.some((m) => m.includes('stick stream is disabled')), 'the drop is reported, not silent');
  assert.ok(logs.filter((m) => m.includes('stick stream is disabled')).length === 1, 'reported once, not at 20 Hz');
  // the 1 Hz at-rest poll still rides the acks, exactly as the app's own idle does
  assert.ok(robot.atRestFrames > 0);
  assert.equal(robot.atRestFrames, robot.stickFrames, 'nothing but at-rest frames went out');
  assert.equal(robot.lastStick!.mask, 0);
});

test('a custom stick scale maps the portal’s units onto the same travel', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  // 1.5 m/s full scale: the portal's own speed cap, so a pushed stick is a pushed
  // stick rather than a fraction of an authority nobody measured.
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10, stickScale: { vx: 1.5, strafe: 1.5, wz: 300 } });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  link.drive(1.5, -1.5, 300);
  await wait(200);
  assert.equal(robot.lastStick!.offsets[1], 660);
  assert.equal(robot.lastStick!.offsets[0], -660);
  assert.equal(robot.lastStick!.offsets[6], -660);
  assert.equal(link.sticks.vx, 1.5, 'the HUD reports the command, in the units it was given');
});

test('the link decodes the robot’s 48/08 motion push into position and velocity', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => {
    link.stop();
    robot.close();
  });
  const seen: MotionReport[] = [];
  link.on('motion', (m: MotionReport) => seen.push(m));
  await link.start();
  // A real push from an app session (dji_robomaster_re captures/app_all.pcap).
  robot.pushMotion(unhex('0001b52ee500aefcffff5200c2fe814200000000000001040011'
    + 'b71a0bbe80c583bd0000000022e0f0b9c82f9639000000009d289cb92a0cedb900000000'));
  await wait(200);
  assert.ok(seen.length >= 1, 'motion event fired');
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-3, `${a} vs ${b}`);
  near(seen[0]!.position.x, -0.1358);
  assert.ok(link.motion, 'the link keeps the last report for a HUD');
  near(link.motion!.velocityBody.y, -0.0005);
  // Same command id, 11-byte payload: the gimbal_pos subscription, at 10 Hz.
  // It must not decode as motion — a HUD that let it would invent position out
  // of angles — and it must decode as gimbal feedback.
  robot.pushMotion(unhex('000a6dfcf8000700f10002'));
  await wait(150);
  assert.equal(seen.length, 1, 'the short push must not decode as motion');
  assert.ok(link.gimbal, 'the short push decodes as gimbal_pos');
  assert.ok(Math.abs(link.gimbal!.pitchCur - 24.8) < 1e-9, `${link.gimbal!.pitchCur}`);
  assert.equal(link.gimbalTotal, 1);
  robot.pushGimbal({ yawGround: -17.2, pitchCur: 36.6, yawCur: -3.9, pitchGround: 35.4, flags: 0 });
  await wait(150);
  assert.equal(link.gimbalTotal, 2);
  assert.ok(Math.abs(link.gimbal!.yawGround + 17.2) < 1e-9, `${link.gimbal!.yawGround}`);
  assert.equal(seen.length, 1, 'a gimbal push is not a motion report');
});

test('the actuation enable goes out on connect, before any stick frame', async (t) => {
  // NOTES/14 §1.9, VERIFIED on hardware across four boots: a freshly powered-on
  // robot answers a byte-perfect `01/04` stick frame and never moves until the
  // `3f/09` parameter write lands, and a power cycle clears it again. So the link
  // sends it itself — this test is what stops the ports regressing to "only drives
  // a robot the official app has already armed".
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  // subscribe: false so the reliable-ack count below means "the enable was acked"
  // and not "the enable plus the five subscription frames were". The default
  // session, which sends both, is pinned by its own test further down.
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10, subscribe: false });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  await wait(200);

  const key = (f: { cmdSet: number; cmdId: number }) =>
    `${f.cmdSet.toString(16).padStart(2, '0')}/${f.cmdId.toString(16).padStart(2, '0')}`;
  const arm = robot.requests.filter((r) => r.cmdSet === 0x3f && r.cmdId === 0x09);
  assert.equal(arm.length, ARM_SETUP.length, 'the arm table went out exactly once');
  assert.deepEqual(
    arm.map((r) => `${r.pktType} ${r.cmdType} ${key(r)}@${r.receiver.toString(16)} ${r.payload}`),
    ARM_SETUP.map((f) => `${f.pktType} ${f.cmdType} ${key(f)}@${f.receiver.toString(16)} ${f.payload}`),
  );
  // Type 5, because that is the only channel the robot acks on (§9) — a type-4 copy
  // of the same bytes is never answered, which is how this frame was first missed.
  assert.deepEqual([...new Set(arm.map((r) => r.pktType))], [SWV2_TYPE.P2R_RELIABLE]);
  assert.equal(robot.reliableAcks, ARM_SETUP.length, 'the robot acked the enable');
  // Pin the payload by its own digest, independently of the table digest: the table
  // hash alone would also pass if the generator emitted a different frame.
  assert.equal(arm[0].payload.length / 2, 236, 'the 236-byte parameter write');
  assert.equal(createHash('sha256').update(Buffer.from(arm[0].payload, 'hex'))
    .digest('hex').slice(0, 12), '57d6861d558c');
  assert.equal(ARM_SETUP_SHA.slice(0, 12), '69db32773c5c');
  // Ordering is part of the contract: arming after the stick stream starts wastes
  // the first second of every drive, on a robot that ignores frames until it lands.
  assert.ok(robot.stickAfterRequests >= 1,
    `arm must precede the first stick frame (requests before it: ${robot.stickAfterRequests})`);
  assert.equal(key(robot.requests[0]), '3f/09', 'the enable is the first request out');
});

test('--swv2-connect replays the app sequence on the reliable channel only', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10, connectReplay: true, arm: false, subscribe: false });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  await wait(200);

  const key = (f: { cmdSet: number; cmdId: number }) =>
    `${f.cmdSet.toString(16).padStart(2, '0')}/${f.cmdId.toString(16).padStart(2, '0')}`;
  const expected = CONNECT_SETUP.filter((f) => !CONNECT_SKIP[key(f)]);
  assert.ok(expected.length < CONNECT_SETUP.length, 'the skip list must actually skip');
  assert.equal(robot.requests.length, expected.length,
    `expected ${expected.length} of ${CONNECT_SETUP.length} connect frames on the wire`);
  // Every one of them rode type 5. This is the point of carrying pktType in the
  // table: the mock answers here and would answer nothing for a type-4 copy.
  assert.deepEqual([...new Set(robot.requests.map((r) => r.pktType))], [SWV2_TYPE.P2R_RELIABLE]);
  assert.equal(robot.reliableAcks, expected.length, 'the robot acked every replayed frame');
  for (const f of CONNECT_SETUP) {
    if (!CONNECT_SKIP[key(f)]) continue;
    const hit = robot.requests.filter((r) => r.cmdSet === f.cmdSet && r.cmdId === f.cmdId);
    assert.equal(hit.length, 0, `${key(f)} must never be replayed: ${CONNECT_SKIP[key(f)]}`);
  }
  // Compare the whole ordered sequence, not per-id membership: `00/4f` appears five
  // times with different payloads, so a per-id check cannot tell a replay that
  // dropped one of them from one that reordered them.
  const want = expected.map((f) =>
    `${key(f)}@${f.receiver.toString(16)} ${f.cmdType.toString(16)} ${f.payload}`);
  const got = robot.requests.map((r) =>
    `${key(r)}@${r.receiver.toString(16)} ${r.cmdType.toString(16)} ${r.payload}`);
  assert.deepEqual(got, want, 'the replayed sequence must be the capture sequence');
  // The two telemetry subscriptions are replayed — the 62-byte motion report and
  // the 10 Hz 11-byte push — because they are read-only and they are what the
  // portal's telemetry depends on.
  const addMsg = robot.requests.filter((r) => r.cmdSet === 0x48 && r.cmdId === 0x03);
  assert.equal(addMsg.length, 2);
});

test('a default session sends the enable, then the telemetry subscription, nothing else', async (t) => {
  // The default session used to ask for nothing at all. It now sends two writes,
  // because they are two separate robot-global states and a power cycle clears both:
  // the `3f/09` enable, without which a cold-booted robot answers the stick frame and
  // never moves (NOTES/14 §1.9), and the `48/*` subscription, without which it drives
  // but reports no `48/08` at all (§1.10). "Sends nothing" is no longer the contract,
  // so this pins exactly what it does send, in order.
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2Link({ robotIp: '127.0.0.1', port, ackHz: 10 });
  t.after(() => {
    link.stop();
    robot.close();
  });
  link.on('video', () => {});
  await link.start();
  await wait(300);

  const key = (f: { cmdSet: number; cmdId: number }) =>
    `${f.cmdSet.toString(16).padStart(2, '0')}/${f.cmdId.toString(16).padStart(2, '0')}`;
  const want = ['3f/09', ...CONNECT_SETUP.filter((f) => f.cmdSet === 0x48).map(key)];
  assert.deepEqual(robot.requests.map(key), want,
    'the enable, then the VIRTUAL_BUS subscribe, and nothing else');
  // The subscribe is the 48 frames only. The connect table also carries a camera
  // clock write, a WiFi country-code write and a config write; those stay in the
  // table and off the wire unless --swv2-connect asks for them.
  assert.deepEqual(robot.requests.filter((r) => r.cmdSet !== 0x3f && r.cmdSet !== 0x48), [],
    'the subscribe must not drag the rest of the connect table onto the wire');
  assert.equal(robot.reliableAcks, want.length, 'every write rides type 5 and is acked');
  assert.ok(robot.stickAfterRequests >= want.length,
    'both writes precede the stick stream: a robot deaf until they land');
});
