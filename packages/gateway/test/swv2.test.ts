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
  type Channel,
} from '@rmw/core';
import { MockSwV2Robot, fakeAnnexB } from '../src/mock-swv2.ts';
import { SwV2MediaLink, asciiRun, findParamStart } from '../src/swv2.ts';

const unhex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('sw_v2 link opens the session and keeps the 99-packet window moving', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  const link = new SwV2MediaLink({ robotIp: '127.0.0.1', port, ackHz: 10 });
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
  assert.ok(all.includes(unhex('00000001419a')), 'slice NALs survive the packet split');
  assert.ok(link.stats.videoBytes > 0 && link.stats.rxStream > SWV2_WINDOW);
});

test('the credit guard acks early when the window runs out', async (t) => {
  const robot = new MockSwV2Robot();
  const port = await robot.listen();
  // 1 Hz: the timer alone can only produce a couple of acks here, yet the robot
  // halts at 99 unacked packets, so the guard has to ack on credit exhaustion.
  const link = new SwV2MediaLink({ robotIp: '127.0.0.1', port, ackHz: 1 });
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

test('asciiRun reads the c0/00 camera model past its binary header', () => {
  // byte-exact c0/00 payload body from the capture (NOTES/14 §1.4)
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
  const link = new SwV2MediaLink({ robotIp: '127.0.0.1', port, ackHz: 10 });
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
  const link = new SwV2MediaLink({ robotIp: '127.0.0.1', port, ackHz: 10 });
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
