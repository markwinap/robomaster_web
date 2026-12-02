import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MANAGE_TAIL,
  STICK_CHANNELS,
  STICK_CMD_ID,
  STICK_CMD_SET,
  STICK_IDLE,
  STICK_MASK_ALL,
  STICK_MASK_TRANSLATE,
  STICK_MASK_TURRET,
  STICK_PAYLOAD_LEN,
  STICK_TRAVEL,
  SWV2_LINK,
  SWV2_PORT,
  SWV2_TYPE,
  SWV2_WINDOW,
  DATA_ANALYSIS_MOTION_LEN,
  SwV2Session,
  buildControl,
  buildManage,
  buildReliable,
  buildStream,
  decodeDataAnalysis,
  decodeGimbalPosition,
  decodeV2All,
  encodeGimbalPosition,
  encodeV2,
  parsePacket,
  seqField,
  seqOf,
  stickMaskOf,
  stickPack,
  stickUnpack,
  sticksEqual,
  sticksFromVector,
  STICK_FULL_SCALE,
  unwrapDelta,
  unwrapSeries,
  type GimbalPosition,
  xor8,
} from '../src/swv2.ts';
import { CONNECT_SETUP, CONNECT_SETUP_SHA } from '../src/connect_setup.ts';
import { ARM_SETUP, ARM_SETUP_SHA } from '../src/arm_setup.ts';
import { AnnexBParser } from '../src/nal.ts';
import { createHash } from 'node:crypto';

/**
 * Every vector below is a byte-for-byte copy of a packet captured on UDP 10607
 * while the DJI app streamed video from a real S1 (dji_robomaster_re
 * NOTES/14_raw_protocol_spec.md §1.3–§1.4). They are the contract: if a change
 * breaks one of these, it breaks the camera.
 */
const unhex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

const V = {
  manage: unhex('3080ec710000002d608f64006400c005140000640064006400c005140000640014006400c00514000064000101040102'),
  manageAck: unhex('0980ec710000001401'),
  control4: unhex(
    '5280441d0000048f30e430e400000000a0eba0eb00000000b0f3b0f3000000003000551804200209b03e00010400000420000108400002109e53551804200209b13e00010400000420000108400002108edd',
  ),
  stream2: unhex(
    'bd80441da8e4022a30e4a8e400000000ec0f07002c071529ca398ae2100b9aa5d072415155407e0a5c1341a65d59ee1b07e07b1b2a9060a53e9c5104debde5b7e2d5342e2b93caa05cddc7073d08dbdd84ea05472d72a9aa1f4b8a848bbfbb1e25fda21e409bc4aadabe69cc4b07a4566755f81db45332e0bbd9bedbbc7482d58de868b8d3f2fc02bbc62bde0eeb89b465d4374fc8602de224c137a795b74b64538670d514242e4528552d2d4aa42dbbcfc18bd0674370000000010910',
  ),
  reliable5: unhex('2480441db8f305b3b0f3b8f30000000033010000551004560209ca3e003f04010101a77d'),
  reply3: unhex(
    '4080ec71688f03b9608f688f0000000001010000552c043628021127c0000100125857303630375f31383630414330310003090b0003090b0001000080003687',
  ),
  telem1: unhex('3a80441d000001e290e4a8e400000000a0eba0eb00000000b0f3b0f3000000001800551804200902768a404808000ac3005700f6ff4600008c4f'),
};

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

// ------------------------------------------------------------------ header --

test('sw_v2 header: XOR8 checksum and the 13-bit counter split', () => {
  assert.equal(SWV2_PORT, 10607);
  for (const v of Object.values(V)) {
    assert.equal((v[1]! & 0xc0) | 0, 0x80, 'bit 7 set, bit 6 clear');
    assert.equal(xor8(v.subarray(0, 7)), v[7]!, `checksum over bytes 0..6 of ${toHex(v.subarray(0, 8))}`);
  }
  // libduml_frwk compares with & 0xfff8 / >> 3 and masks with & 0x1fff.
  assert.equal(seqOf(seqField(0x1fff)), 0x1fff);
  assert.equal(seqField(0x1234, 0x05) & 0x07, 0x05);
  assert.equal(seqOf(0xe4a8), 0x1c95);
});

test('parsePacket rejects non-sw_v2 bytes', () => {
  assert.equal(parsePacket(new Uint8Array(0)), null);
  assert.equal(parsePacket(unhex('551004560209ca3e')), null, 'a bare DUML frame is not a packet');
  assert.equal(parsePacket(unhex('bd00441da8e4022a')), null, 'bad checksum');
});

// ------------------------------------------------------------------ manage --

test('manage request reproduces the app packet byte-for-byte', () => {
  // 0x8f60 is the initial_seq_field the app seeded this session with.
  const mine = buildManage(0x71ec, 0x8f60);
  assert.equal(toHex(mine), toHex(V.manage));
  assert.equal(mine.length, 48);
  assert.equal(MANAGE_TAIL.length, 38);
});

test('manage ack opens the session', () => {
  const p = parsePacket(V.manageAck)!;
  assert.equal(p.linkId, 0x71ec);
  assert.equal(p.type, SWV2_TYPE.MANAGE);
  assert.equal(p.body.length, 1);
  assert.ok(SwV2Session.isManageAck(p));
});

test('link_id is an opaque session tag, not a validated field', () => {
  // The Python reference in dji_robomaster_re uses 0x441d — the byte-swapped app
  // value — and still streams video, so the robot only requires that a session be
  // self-consistent. It echoes the id back on every packet, including the ack.
  const swapped = buildManage(0x441d, 0x8f60);
  assert.equal(toHex(swapped.subarray(2, 4)), '1d44');
  assert.equal(parsePacket(swapped)!.linkId, 0x441d);
  assert.equal(parsePacket(V.manageAck)!.linkId, parsePacket(V.manage)!.linkId);
});

// ------------------------------------------------------- control / reliable --

test('type-4 control packet round-trips, including the negotiated channel count', () => {
  const p = parsePacket(V.control4)!;
  assert.equal(p.type, SWV2_TYPE.P2R_CONTROL);
  assert.equal(p.linkId, SWV2_LINK);
  assert.equal(toHex(V.control4.subarray(2, 4)), '441d', 'link id is little-endian: bytes 44 1d');
  assert.equal(p.seqField, 0, 'the app keeps the control channel’s seq_field at 0');
  assert.equal(p.channels!.length, 3);
  assert.deepEqual(p.channels, [
    { tx: 0xe430, rx: 0xe430, nak: 0 },
    { tx: 0xeba0, rx: 0xeba0, nak: 0 },
    { tx: 0xf3b0, rx: 0xf3b0, nak: 0 },
  ]);
  assert.equal(p.dumlLen, 48);
  assert.equal(toHex(buildControl(p.seqField, p.channels!, p.frames!)), toHex(V.control4));

  // Two DUML v2 frames ride in one packet; both are SPECIAL/RM_CONTROL stick
  // frames with nothing held — the app's at-rest constant.
  const frames = decodeV2All(p.frames!);
  assert.equal(frames.length, 2);
  assert.deepEqual(
    frames.map((f) => [f.cmdType, f.cmdSet, f.cmdId, f.sender, f.receiver]),
    [
      [0x00, 0x01, 0x04, 0x02, 0x09],
      [0x00, 0x01, 0x04, 0x02, 0x09],
    ],
  );
  assert.equal(toHex(frames[0]!.payload), '0000042000010840000210');
});

test('a control packet with no channel slots parses', () => {
  // An ack sent before any type-1 has arrived carries zero slots. Rejecting it
  // would make a client unable to parse its own first acks.
  const pkt = buildControl(0, [], new Uint8Array(0));
  const p = parsePacket(pkt)!;
  assert.equal(p.type, SWV2_TYPE.P2R_CONTROL);
  assert.equal(p.channels!.length, 0);
  assert.equal(p.dumlLen, 0);
  assert.equal(p.frames!.length, 0);
  assert.equal(toHex(buildControl(0, [], new Uint8Array(0))), toHex(pkt));
});

test('type-5 reliable request round-trips', () => {
  const p = parsePacket(V.reliable5)!;
  assert.equal(p.type, SWV2_TYPE.P2R_RELIABLE);
  assert.equal(p.seqField, 0xf3b8);
  assert.equal(p.prevSeqField, 0xf3b0, 'prev = cur - 8, one counter step');
  assert.equal(p.ctr, 0x0133);
  const frames = decodeV2All(p.frames!)!;
  assert.equal(frames.length, 1);
  assert.deepEqual([frames[0]!.cmdType, frames[0]!.cmdSet, frames[0]!.cmdId], [0x00, 0x3f, 0x04],
    'RM/SPECIAL_CONTROL — the app sends this 70 times per session, args 010101');
  assert.equal(toHex(frames[0]!.payload), '010101');
  assert.equal(toHex(buildReliable(p.seqField, p.prevSeqField!, p.ctr!, p.frames!)), toHex(V.reliable5));
});

test('type-3 reply decodes (COMMON/cmd01 buffer name, sent to the media host 0x28)', () => {
  const p = parsePacket(V.reply3)!;
  assert.equal(p.type, SWV2_TYPE.R2P_RELIABLE);
  const [f] = decodeV2All(p.frames!);
  assert.deepEqual([f!.cmdType, f!.cmdSet, f!.cmdId, f!.sender, f!.receiver],
    [0xc0, 0x00, 0x01, 0x28, 0x02], 'cmd_type ACK+want-ack');
  assert.ok(f!.payload.includes(0x57), 'carries the buffer name XW0607_1860AC01');
});

// ------------------------------------------------------------------- video --

test('type-2 packet yields the Annex-B payload after a 12-byte prefix', () => {
  const p = parsePacket(V.stream2)!;
  assert.equal(p.type, SWV2_TYPE.R2P_STREAM);
  assert.equal(p.total, 189);
  assert.equal(p.seqField, 0xe4a8);
  assert.equal(p.prevSeqField, 0xe430);
  assert.equal(p.curSeqField, 0xe4a8);
  assert.equal(p.streamCtr, 0x0fec);
  assert.equal(p.streamX, 0x0007);
  assert.equal(p.video!.length, 189 - 8 - 12);
  assert.equal(toHex(p.video!.subarray(0, 8)), '2c071529ca398ae2');
  assert.equal(p.truncated, false);
});

test('a short-snaplen capture still parses, flagged truncated', () => {
  // The trap this guards: a 1472-byte type-2 packet cut to 96 bytes has a valid
  // header checksum but declared length > bytes on disk. In the app capture
  // 16 613 of 20 779 robot->client packets are exactly that, and they are the
  // whole video. Dropping them means a black screen.
  const cut = V.stream2.subarray(0, 96);
  const p = parsePacket(cut)!;
  assert.equal(p.type, SWV2_TYPE.R2P_STREAM);
  assert.equal(p.truncated, true);
  assert.equal(p.video!.length, 96 - 20);
});

test('type-2 video has no per-packet framing: a NAL straddles the boundary', () => {
  // 1 452 B of payload per packet vs 5 000–9 000 B per frame, so most NALs span
  // packets. A receiver concatenates `video` in arrival order and feeds an
  // incremental Annex-B parser; parsing each packet alone drops the NALs.
  const sps = unhex('0000000167420029e287');
  const pps = unhex('0000000168ce3c80');
  const slice = new Uint8Array([...unhex('00000001419a'), ...new Uint8Array(60).fill(0xab)]);
  const stream = new Uint8Array([...sps, ...pps, ...slice]);
  const cut = 20; // lands in the middle of the PPS

  const a = parsePacket(buildStream(0x100, 0x0f8, 1, stream.subarray(0, cut)))!;
  const b = parsePacket(buildStream(0x108, 0x100, 2, stream.subarray(cut)))!;
  assert.equal(a.type, SWV2_TYPE.R2P_STREAM);
  assert.equal(b.prevSeqField, a.curSeqField, 'cur advances by 8 per packet');

  const parser = new AnnexBParser();
  const chunks = [...parser.push(a.video!), ...parser.push(b.video!), ...parser.flush()];
  assert.equal(chunks.length, 1, 'one VCL access unit, not two halves');
  assert.equal(chunks[0]!.keyFrame, false,
    'SPS/PPS in front of a P-slice is not a key frame — only an IDR opens a decoder');
  assert.equal(parser.codec, 'avc1.420029');
  assert.ok(parser.avcC);
});

test('telemetry arrives as DUML v2 inside a type-1 packet (VIRTUAL_BUS/DATA_ANALYSIS)', () => {
  const p = parsePacket(V.telem1)!;
  assert.equal(p.type, SWV2_TYPE.R2P_CONTROL);
  const [f] = decodeV2All(p.frames!);
  assert.deepEqual([f!.cmdType, f!.cmdSet, f!.cmdId, f!.sender, f!.receiver],
    [0x40, 0x48, 0x08, 0x09, 0x02], '0x48/0x08 = VIRTUAL_BUS/DATA_ANALYSIS, the 1 Hz and 10 Hz pushes');
  assert.equal(toHex(f!.payload), '000ac3005700f6ff460000', 'cmd_id 08 is part of the header, not the payload');
});

test('v2 frame encode/decode round-trip', () => {
  const f = {
    sender: 0x02, receiver: 0x09, seq: 0x3e8a, cmdType: 0x00, cmdSet: 0x01, cmdId: 0x04,
    payload: unhex('0000042000010840000210'),
  };
  const raw = encodeV2(f);
  assert.equal(raw[0], 0x55);
  assert.equal(raw[1], raw.length, 'length is total incl. crc16, low byte here');
  assert.equal(raw[2] & 0x03, 0, 'high bits of the 10-bit length, zero under 256 bytes');
  assert.equal(raw[2] & 0x04, 0x04, 'bit 3 is the marker every captured frame carries');
  assert.equal(raw[3], 0x20, 'byte 3 is crc8 over bytes 0..2 — the value the app puts there');
  assert.deepEqual([raw[8], raw[9], raw[10]], [0x00, 0x01, 0x04], 'cmd_type, cmd_set, cmd_id');
  const [back] = decodeV2All(raw);
  assert.deepEqual(back, f);
});

/**
 * Real v2 frames lifted out of an app session, one per command the app used.
 * Re-encoding each byte-exactly pins the 10-bit length, the header crc8 and the
 * three id bytes to bytes a robot put on the wire.
 */
const V2_GOLDEN = readFileSync(new URL('./fixtures/v2-golden.txt', import.meta.url), 'utf8')
  .split('\n')
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => {
    const [name, hex] = l.split('\t');
    return { name: name!, hex: hex! };
  });

test('every captured v2 frame decodes and re-encodes byte for byte', () => {
  assert.ok(V2_GOLDEN.length >= 40, `${V2_GOLDEN.length} frames loaded`);
  for (const g of V2_GOLDEN) {
    const raw = unhex(g.hex);
    const frames = decodeV2All(raw);
    assert.equal(frames.length, 1, `${g.name} decodes as exactly one frame`);
    const f = frames[0]!;
    assert.equal(f.cmdType & ~0xc0, 0, `${g.name} cmd_type is one of REQ/REQ_ACK/ACK/ACK_ACK`);
    assert.equal(toHex(encodeV2(f)), g.hex, `${g.name} re-encode`);
  }
  // the stick frame is in there, and it is the app's own bytes
  const stick = V2_GOLDEN.find((g) => g.name === 'type00_set01_id04')!;
  const [f] = decodeV2All(unhex(stick.hex));
  assert.equal(toHex(f!.payload), toHex(STICK_IDLE), 'the captured frame is the at-rest constant');
});

// -------------------------------------------------- flow control (the trap) --

test('ack channel slot 0 carries OUR last received stream seq_field, not the robot copy', () => {
  // Measured on hardware (NOTES/14 §1.4.1): the robot sends SWV2_WINDOW type-2
  // packets and stops. Each ack advanced slot 0 by a mean of 97 packets and the
  // beyond-credit slack was exactly 0. Echoing the robot's own slot 0 — which is
  // what a naive client does — yields one window, then silence forever.
  const s = new SwV2Session({ linkId: SWV2_LINK, seq13: 0x100 });
  const robot = parsePacket(V.telem1)!;
  s.onRx(robot);

  const stream = parsePacket(V.stream2)!;
  s.onRx(stream);

  const ack = s.ackPacket(SWV2_LINK);
  const p = parsePacket(ack)!;
  assert.equal(p.type, SWV2_TYPE.P2R_CONTROL);
  assert.equal(p.channels!.length, 3, 'keeps the robot’s channel count');
  assert.equal(p.channels![0]!.tx, 0xe4a8, 'slot 0 tx = last type-2 seq_field');
  assert.equal(p.channels![0]!.rx, 0xe4a8, 'slot 0 rx = same');
  assert.equal(p.channels![1]!.tx, 0xeba0, 'other slots stay the robot’s');
  assert.equal(p.channels![2]!.tx, 0xf3b0);
  assert.equal(p.dumlLen, 0);

  // A second stream packet advances the credit; the counter we send advances by 8.
  s.onRx(parsePacket(V.stream2)!);
  const ack2 = parsePacket(s.ackPacket())!;
  assert.equal(ack2.channels![0]!.tx, 0xe4a8);
  assert.equal(seqOf(ack2.seqField), seqOf(p.seqField) + 1, 'one counter step per packet');
});

test('window credit is the measured 99 packets', () => {
  assert.equal(SWV2_WINDOW, 99);
  const s = new SwV2Session({ linkId: SWV2_LINK, seq13: 1 });
  s.onRx(parsePacket(V.telem1)!);
  for (let i = 0; i < SWV2_WINDOW; i++) s.onRx(parsePacket(V.stream2)!);
  assert.equal(s.credit(), 0, 'credit exhausted — the robot is about to stall');
  s.ackPacket();
  assert.equal(s.credit(), SWV2_WINDOW, 'the ack refills the window');
  assert.equal(s.stats.rxStream, SWV2_WINDOW);
  assert.equal(s.stats.videoBytes, SWV2_WINDOW * (189 - 20));
});

test('manage + ack sequence marks the session open', () => {
  const s = new SwV2Session({ linkId: 0x71ec, seq13: 0x1fef });
  assert.equal(s.open, false);
  const req = parsePacket(s.managePacket())!;
  assert.equal(req.type, SWV2_TYPE.MANAGE);
  assert.equal(req.linkId, 0x71ec);
  s.onRx(parsePacket(V.manageAck)!);
  assert.equal(s.open, true);
});

/**
 * The SPECIAL/RM_CONTROL stick payload — the app's actuation frame (NOTES/14 §1.9).
 *
 * The golden vectors come from `gen_golden_stick.py`, which runs the research
 * repo's `tools/sw_v2_client.py`: that codec round-trips 2 322 of 2 322 stick
 * frames captured from the official app driving a real S1. So these bytes are the
 * robot's own input contract, not a reading of the spec.
 */
const STICK_GOLDEN = readFileSync(new URL('./fixtures/stick-golden.txt', import.meta.url), 'utf8')
  .split('\n')
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => {
    const [name, offsets, hex, mask, fire] = l.split('\t');
    return {
      name: name!,
      channels: Object.fromEntries(
        offsets === '-' ? [] : offsets!.split(',').map((p) => p.split('=')).map(([k, v]) => [Number(k), Number(v)]),
      ) as Record<number, number>,
      hex: hex!,
      mask: Number(mask),
      fire: fire === '1',
    };
  });

test('stick codec reproduces the verified reference on every golden vector', () => {
  assert.ok(STICK_GOLDEN.length >= 60, `${STICK_GOLDEN.length} cases loaded`);
  for (const g of STICK_GOLDEN) {
    // mask/fire are forced from the fixture so the encoder cannot hide a gate
    // decision behind its own default and still match
    const forced = stickPack(g.channels, g.mask, g.fire);
    assert.equal(Buffer.from(forced).toString('hex'), g.hex, `${g.name} encode`);
    assert.equal(forced.length, STICK_PAYLOAD_LEN, `${g.name} length`);
    const back = stickUnpack(unhex(g.hex))!;
    assert.equal(back.mask, g.mask, `${g.name} mask`);
    assert.equal(back.fire, g.fire, `${g.name} fire`);
    assert.equal(back.spare, 0, `${g.name} bits 86-87 must stay clear`);
    const moved = Object.fromEntries([...back.offsets.entries()].filter(([, v]) => v));
    assert.deepEqual(moved, g.channels, `${g.name} decode`);
  }
});

test('the at-rest payload is the app’s own idle constant, byte for byte', () => {
  // This is the frame the old code called a device-version poll. It is the stick
  // frame with nothing held, and the app never stops sending it.
  assert.equal(Buffer.from(stickPack({})).toString('hex'), '0000042000010840000210');
  assert.equal(Buffer.from(STICK_IDLE).toString('hex'), '0000042000010840000210');
  const at = stickUnpack(STICK_IDLE)!;
  assert.equal(at.mask, 0);
  assert.equal(at.fire, false, 'never set without the fire button in 2 322 captured frames');
  assert.deepEqual(at.offsets, new Array(STICK_CHANNELS).fill(0), 'every channel centred');
  // the bit-10 arithmetic progression that gives the constant its shape: 8 + 11k
  const set: number[] = [];
  for (let i = 0; i < STICK_PAYLOAD_LEN * 8; i++) if ((STICK_IDLE[i >> 3]! >> (i & 7)) & 1) set.push(i);
  assert.deepEqual(set.filter((b) => b >= 8), [18, 29, 40, 51, 62, 73, 84],
    'one bit per channel, step 11 — SBUS channel packing');
});

test('the mask is derived from the offsets, as the app does', () => {
  assert.equal(stickMaskOf({}), 0);
  assert.equal(stickMaskOf({ 1: 1 }), STICK_MASK_TRANSLATE, 'forward stick');
  assert.equal(stickMaskOf({ 0: -1 }), STICK_MASK_TRANSLATE, 'strafe is the same stick');
  assert.equal(stickMaskOf({ 4: 1 }), STICK_MASK_TURRET);
  assert.equal(stickMaskOf({ 6: -1 }), STICK_MASK_TURRET, 'chassis yaw rides the turret stick');
  assert.equal(stickMaskOf({ 1: 1, 4: 1 }), STICK_MASK_ALL);
  // the gate, restated as a codec fact: deflected bytes with the bit clear are a
  // frame the robot reads and ignores
  const gated = stickUnpack(stickPack({ 1: 660 }, 0))!;
  assert.equal(gated.offsets[1], 660, 'the deflection is on the wire…');
  assert.equal(gated.mask, 0, '…and the gate says it does not count');
});

test('offsets past the app’s travel clamp rather than wrapping through the field', () => {
  // The 11-bit field wraps: the research tool, which replays captures and never
  // invents values, sends {1: 2000} as `0100841e00010840000210` — ch1 = -48, a
  // reverse command born from a caller bug. A driver must not do that, so this
  // port clamps to ±660 (robomaster_3ds/src/swv2.c does the same). Pinned
  // here so the divergence from the tool is on the record.
  assert.equal(Buffer.from(stickPack({ 1: 2000 })).toString('hex'), Buffer.from(stickPack({ 1: 660 })).toString('hex'));
  assert.equal(Buffer.from(stickPack({ 1: -9000 })).toString('hex'), Buffer.from(stickPack({ 1: -660 })).toString('hex'));
  assert.equal(stickUnpack(stickPack({ 4: -5000 }))!.offsets[4], -STICK_TRAVEL);
});

test('a command vector lands on the measured channels, with the yaw sign flipped', () => {
  // NOTES/14 §1.9 channel map, each axis confirmed by driving it on hardware;
  // NOTES/14 §1.11 for the scale, measured by holding each channel and reading the
  // robot's own gimbal_pos push. Pinning the numbers here is deliberate: the SDK
  // wire maxima this constant used to carry (3.5 m/s, 600 deg/s, 540 deg/s) are
  // wrong for the stick path by 5x / 2.2x / 26x, and a silent revert re-breaks it.
  assert.deepEqual(STICK_FULL_SCALE, { vx: 0.65, strafe: 0.15, wz: 273, pitch: 21 });
  assert.deepEqual(sticksFromVector({ vx: 0.65 }), { 1: 660 }, 'forward is ch1');
  assert.deepEqual(sticksFromVector({ vx: -0.65 }), { 1: -660 });
  assert.deepEqual(sticksFromVector({ vy: 0.15 }), { 0: 660 }, 'left is ch0, same sign as 3f/21 y');
  assert.deepEqual(sticksFromVector({ wz: 273 }), { 6: -660 }, 'CCW is ch6 negative — the app turns the chassis');
  assert.deepEqual(sticksFromVector({ pitch: 21 }), { 4: 660 }, 'head up is ch4');
  assert.deepEqual(sticksFromVector({}), {}, 'a zero command is centred, not absent-and-stale');
  assert.deepEqual(sticksFromVector({ vx: 0.325 }), { 1: 330 }, 'half scale is half travel');
  // strafing is its own axis: 4x weaker than forward at the same travel, so one
  // shared xy scale would make a left command crawl. Absent, it falls back to vx.
  assert.deepEqual(sticksFromVector({ vy: 0.3 }, { strafe: 0.3 }), { 0: 660 });
  assert.deepEqual(sticksFromVector({ vy: 0.65 }, { vx: 0.65 }), { 0: 660 });
  // a gentler full scale is a per-link choice, and it scales linearly
  assert.deepEqual(sticksFromVector({ vx: 1.5 }, { vx: 1.5 }), { 1: 660 });
  assert.deepEqual(sticksFromVector({ vx: 1.5 }, { vx: 3.0 }), { 1: 330 });
  // beyond full scale saturates instead of overflowing the 11-bit field: the portal
  // pad is calibrated in SDK units, so a full stick means "full authority" here
  assert.deepEqual(sticksFromVector({ vx: 3.5 }), { 1: 660 }, 'over-scale saturates');
  assert.deepEqual(sticksFromVector({ wz: -600 }), { 6: 660 });
  // and the whole point of the map: one vector, both sticks engaged
  const both = sticksFromVector({ vx: 0.65, wz: 273 });
  assert.deepEqual(both, { 1: 660, 6: -660 });
  assert.equal(stickMaskOf(both), STICK_MASK_ALL);
});

test('stickPacket puts the frame on the wire exactly as the app does', () => {
  const s = new SwV2Session({ linkId: SWV2_LINK, seq13: 0x1fef });
  s.onRx(parsePacket(V.manageAck)!);
  s.onRx(parsePacket(V.telem1)!); // the robot's channel slots
  s.onRx(parsePacket(V.stream2)!); // one packet of window debt
  const robot = parsePacket(V.stream2)!;
  const raw = s.stickPacket({ 1: 660, 6: -660 });
  const p = parsePacket(raw)!;
  assert.equal(p.type, SWV2_TYPE.P2R_CONTROL, 'actuation rides the same type-4 as the acks');
  assert.equal(p.seqField & ~0x1fff, 0, 'header seq_field stays 0, as on every captured stick packet');
  assert.equal(p.channels!.length, 3, 'the ack slots go out with it — the frame IS an ack');
  assert.equal(p.channels![0]!.tx, robot.seqField, 'slot 0 is the stream counter we last received');
  const frames = decodeV2All(p.frames!);
  assert.equal(frames.length, 1);
  assert.deepEqual({ type: frames[0]!.cmdType, set: frames[0]!.cmdSet, id: frames[0]!.cmdId },
    { type: 0x00, set: STICK_CMD_SET, id: STICK_CMD_ID },
    'SPECIAL/RM_CONTROL, plain REQ — what the SDK on the robot calls the stick command');
  assert.equal(frames[0]!.sender, 0x02, 'mobile');
  assert.equal(frames[0]!.receiver, 0x09, 'dji_hdvt_uav, the process that turns sticks into motion');
  assert.equal(Buffer.from(frames[0]!.payload).toString('hex'), '0300a4340001084000b205');
  // default gate is both sticks engaged: the one setting that can never gate a
  // command off, so no client has to track which stick the user is holding
  assert.equal(stickUnpack(frames[0]!.payload)!.mask, STICK_MASK_ALL);
  // and it pays for the window, which is why 50 Hz of it never starves the video
  assert.equal(s.credit(), SWV2_WINDOW, 'the frame paid for the debt the session had');
  assert.equal(s.stats.acks, 1, 'counted as the ack it is');
  s.onRx(parsePacket(V.stream2)!);
  assert.equal(s.credit(), SWV2_WINDOW - 1, 'the next stream packet spends one');
  s.stickPacket({});
  assert.equal(s.credit(), SWV2_WINDOW, 'and the next stick frame pays it back');
});

test('the app’s captured type-4 control packet decodes as a stick frame', () => {
  // V.control4 is a real app→robot packet from the capture. Its two DUML frames
  // are at-rest stick frames — proof the codec reads live traffic, not just the
  // vectors it was generated from.
  const p = parsePacket(V.control4)!;
  const frames = decodeV2All(p.frames!);
  assert.equal(frames.length, 2);
  for (const f of frames) {
    assert.deepEqual({ type: f.cmdType, set: f.cmdSet, id: f.cmdId },
      { type: 0x00, set: STICK_CMD_SET, id: STICK_CMD_ID });
    const st = stickUnpack(f.payload)!;
    assert.equal(st.mask, 0);
    assert.equal(st.fire, false);
    assert.deepEqual(st.offsets, new Array(STICK_CHANNELS).fill(0));
  }
});

test('sticksEqual treats centred and absent as the same command', () => {
  assert.ok(sticksEqual({}, { 1: 0 }));
  assert.ok(sticksEqual({ 1: 5 }, { 1: 5, 4: 0 }));
  assert.ok(!sticksEqual({ 1: 5 }, { 1: 6 }));
  assert.ok(!sticksEqual({}, { 4: 1 }));
});

test('the captured 62-byte DATA_ANALYSIS push decodes as position + velocity', () => {
  // Real 48/08 push from an app session (dji_robomaster_re captures/app_all.pcap).
  const pay = Buffer.from('0001b52ee500aefcffff5200c2fe814200000000000001040011'
    + 'b71a0bbe80c583bd0000000022e0f0b9c82f9639000000009d289cb92a0cedb900000000', 'hex');
  assert.equal(pay.length, DATA_ANALYSIS_MOTION_LEN);
  const m = decodeDataAnalysis(pay)!;
  assert.equal(m.subMode, 0);
  assert.equal(m.msgId, 1);
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-3, `${a} vs ${b}`);
  near(m.position.x, -0.1358);
  near(m.position.y, -0.0643);
  near(m.velocityGround.x, -0.0005);
  near(m.velocityGround.y, 0.0003);
  near(m.velocityBody.x, -0.0003);
  near(m.velocityBody.y, -0.0005);
  // The off-by-one trap, on a second frame from the same capture: reading one
  // byte late (the pre-correction table, which counted cmd_id as payload byte 0)
  // is not a small error, it is noise.
  const pay2 = Buffer.from('0001b02ee50089fcffff52005e00824200000000000001040011'
    + 'ea130bbed9ca83bd0000000004b09438281ffeb800000000dae000390a4b8e3800000000', 'hex');
  const m2 = decodeDataAnalysis(pay2)!;
  near(m2.position.x, -0.1358);
  const late = new DataView(pay2.buffer, pay2.byteOffset, pay2.byteLength).getFloat32(27, true);
  assert.ok(Math.abs(late) > 1e6, `late read looked sane: ${late}`);
  // And the structural signature that pins the alignment: the third component of
  // each vector is exactly zero, in every frame of the capture.
  const view = new DataView(pay2.buffer, pay2.byteOffset, pay2.byteLength);
  assert.equal(view.getFloat32(34, true), 0);
  assert.equal(view.getFloat32(46, true), 0);
  assert.equal(view.getFloat32(58, true), 0);
});

test('the 11-byte DATA_ANALYSIS push is a gimbal_pos report, not a motion report', () => {
  // Same command id, different subscription. It was 'not characterised' until the
  // on-robot SDK's own field order plus our own driving pinned it (NOTES/14 §1.10).
  const pay = Buffer.from('000a6dfcf8000700f10002', 'hex');
  assert.equal(decodeDataAnalysis(pay), null);
  const g = decodeGimbalPosition(pay)!;
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  near(g.yawGround, -91.5);
  near(g.pitchCur, 24.8);
  near(g.yawCur, 0.7);
  near(g.pitchGround, 24.1);
  assert.equal(g.flags, 2);
});

test('gimbal_pos decodes the angles a real drive produced, at 10 Hz scale', () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  // At rest (dji_robomaster_re tel_idle.pcap): the robot sits level.
  const rest = decodeGimbalPosition(Buffer.from('000a060000000000f6ff02', 'hex'))!;
  near(rest.yawGround, 0.6);
  near(rest.pitchCur, 0);
  near(rest.yawCur, 0);
  near(rest.pitchGround, -1);
  // Mid-drive, before the gimbal command lands (calib.pcap): the chassis has been
  // turned 71.9 deg and the gimbal is pitched down.
  const before = decodeGimbalPosition(Buffer.from('000acf0277fff5ff71ff02', 'hex'))!;
  near(before.yawGround, 71.9);
  near(before.pitchCur, -13.7);
  near(before.pitchGround, -14.3);
  // 0.3 s later, with ch4 held: pitch_cur has swung to +36.6 deg and pitch_ground
  // follows it, which is the causal link that names these fields.
  const after = decodeGimbalPosition(Buffer.from('000aa3026e01d9ff620100', 'hex'))!;
  near(after.pitchCur, 36.6);
  near(after.pitchGround, 35.4);
  near(after.yawGround, 67.5);
  near(after.yawCur, -3.9);
  // A 62-byte motion push is not a gimbal report, and a short frame is neither.
  assert.equal(decodeGimbalPosition(Buffer.from('0001b52ee500aefcffff5200', 'hex')), null);
  assert.equal(decodeGimbalPosition(Buffer.from('000a0600', 'hex')), null);
});

test('encodeGimbalPosition round-trips every angle the robot reports', () => {
  const cases: GimbalPosition[] = [
    { yawGround: 0, pitchCur: 0, yawCur: 0, pitchGround: 0, flags: 0 },
    { yawGround: -172.0, pitchCur: 36.6, yawCur: -230.6, pitchGround: 35.5, flags: 2 },
    { yawGround: 169.2, pitchCur: -19.7, yawCur: 242.5, pitchGround: -21.3, flags: 0 },
  ];
  for (const g of cases) {
    const back = decodeGimbalPosition(encodeGimbalPosition(g))!;
    assert.equal(back.flags, g.flags);
    // Compared field by field with a tolerance, not deepEqual: 0.1 deg is not
    // exact in binary, so -230.6 comes back as -230.60000000000002.
    for (const k of ['yawGround', 'pitchCur', 'yawCur', 'pitchGround'] as const) {
      assert.ok(Math.abs(back[k] - g[k]) < 1e-9, `${k}: ${back[k]} vs ${g[k]}`);
    }
  }
  // 0.1 deg resolution: the wire cannot carry more, so a finer input is rounded.
  const fine = decodeGimbalPosition(encodeGimbalPosition(
    { yawGround: 0.04, pitchCur: 0, yawCur: 0, pitchGround: 0, flags: 0 }))!;
  assert.equal(fine.yawGround, 0);
});

test('yawGround wraps at ±180 and must be unwrapped before it is differenced', () => {
  // NOTES/14 §1.11. This is not a corner case: the first chassis-yaw rate we
  // published, 39.5 deg/s, was this bug — a plain subtraction across the wrap
  // turned a ~131 deg/s turn into a number 3x too small, and the retraction is
  // recorded in the note rather than quietly rewritten.
  assert.equal(unwrapDelta(179.5, -179.5), 1);
  assert.equal(unwrapDelta(-179.5, 179.5), -1);
  assert.equal(unwrapDelta(170, -170), 20);
  assert.equal(unwrapDelta(-170, 170), -20);
  // No wrap, no correction.
  assert.equal(unwrapDelta(10, 12), 2);
  assert.equal(unwrapDelta(12, 10), -2);
  // Exactly on the boundary is ambiguous by construction; the convention is the
  // positive branch, and callers only ever feed samples ~27 deg apart.
  assert.equal(unwrapDelta(0, 180), 180);

  // A real turn through the wrap: 10 Hz samples of a chassis spinning at
  // ~131 deg/s are ~13 deg apart, so the series must stay continuous.
  const raw = [168.2, 174.9, 179.8, -176.1, -169.4, -162.7];
  const unwrapped = unwrapSeries(raw);
  assert.equal(unwrapped.length, raw.length);
  assert.equal(unwrapped[0], 168.2);
  for (let i = 1; i < unwrapped.length; i++) {
    const step = unwrapped[i]! - unwrapped[i - 1]!;
    assert.ok(step > 0 && step < 20, `step ${step} at ${i}: series jumped`);
  }
  // Total turn ≈ 29 deg. The raw series would report a 356 deg span instead.
  assert.ok(Math.abs((unwrapped[5]! - unwrapped[0]!) - 29.1) < 1e-9,
    `${unwrapped[5]! - unwrapped[0]!}`);
  assert.equal(Math.max(...raw) - Math.min(...raw), 355.9,
    'this is the trap: the raw span is a whole turn on a robot that turned 66 deg');
});

test('arm setup table matches the C port byte for byte', () => {
  // The actuation enable (NOTES/14 §1.9). Generated from the app's own session by
  // tools/gen_arm_setup.py, so the TS and C ports can only drift apart by
  // regenerating one and not the other — and a robot that will not drive is the
  // symptom of that, which is far too indirect to leave to chance.
  assert.equal(ARM_SETUP.length, 1);
  const [f] = ARM_SETUP;
  assert.equal(f!.cmdType, 0x40);
  assert.equal(f!.cmdSet, 0x3f);
  assert.equal(f!.cmdId, 0x09);
  assert.equal(f!.receiver, 0x09, 'hdvt, the same receiver the stick frames go to');
  assert.equal(f!.pktType, 0x05, 'the reliable channel: type 4 is never acked');
  assert.equal(f!.payload.length / 2, 236);
  // The payload digest, independent of the table digest: the frame the app sent.
  assert.equal(createHash('sha256').update(Buffer.from(f!.payload, 'hex'))
    .digest('hex').slice(0, 12), '57d6861d558c');
  assert.equal(ARM_SETUP_SHA,
    '69db32773c5c56b274fa4327daf6baa263cb7b50013835eb262cb8252e919193');
  // Re-derive the digest from the table, so a hand-edit cannot keep the old hash.
  const text = ARM_SETUP.map((g) =>
    `pkt=${g.pktType.toString(16).padStart(2, '0')} ` +
    `${g.cmdType.toString(16).padStart(2, '0')} ` +
    `${g.cmdSet.toString(16).padStart(2, '0')}/${g.cmdId.toString(16).padStart(2, '0')} ` +
    `dst=${g.receiver.toString(16).padStart(2, '0')} pay=${g.payload}`
  ).join('\n') + '\n';
  assert.equal(createHash('sha256').update(text).digest('hex'), ARM_SETUP_SHA);
});

test('connect setup table matches the C port byte for byte', () => {
  // The table is generated from a capture of the official app, so both ports can
  // drift from each other only by regenerating one and not the other. The digest
  // is over the canonical text in tools/gen_connect_setup.py, which includes the
  // sw_v2 packet type each frame rode -- the frame alone does not say whether the
  // robot will ever ack it.
  assert.equal(CONNECT_SETUP.length, 36);
  assert.equal(CONNECT_SETUP.reduce((n, f) => n + (f.payload.length / 2), 0), 488);
  assert.equal(
    CONNECT_SETUP_SHA,
    'e654df4373dbdf0f60b699dda74d84f438acedad4220b87ab14bdb7ed0bd9a23',
  );
  // Re-derive the digest from the table itself, so a hand-edit of the table cannot
  // keep the old constant and pass.
  const text = CONNECT_SETUP.map((f) =>
    `pkt=${f.pktType.toString(16).padStart(2, '0')} ` +
    `${f.cmdType.toString(16).padStart(2, '0')} ` +
    `${f.cmdSet.toString(16).padStart(2, '0')}/${f.cmdId.toString(16).padStart(2, '0')} ` +
    `dst=${f.receiver.toString(16).padStart(2, '0')} pay=${f.payload}`
  ).join('\n') + '\n';
  assert.equal(createHash('sha256').update(text).digest('hex'), CONNECT_SETUP_SHA);
  // Every connect frame the app sent rode the reliable channel. This is the fact
  // that makes the replay work: a type-4 copy of the same frame is never acked.
  assert.deepEqual([...new Set(CONNECT_SETUP.map((f) => f.pktType))],
                   [SWV2_TYPE.P2R_RELIABLE]);
  // The two frames that arm the telemetry pushes, spelled out because NOTES/14 §1.10
  // depends on them: msg_id 1 (5 uuids, 1 Hz, the 62-byte motion report) and
  // msg_id 0x0a (1 uuid, 10 Hz, the 11-byte push).
  const addMsg = CONNECT_SETUP.filter((f) => f.cmdSet === 0x48 && f.cmdId === 0x03);
  assert.equal(addMsg.length, 2);
  assert.equal(Buffer.from(addMsg[0].payload, 'hex').readUInt8(1), 0x01);
  assert.equal(Buffer.from(addMsg[1].payload, 'hex').readUInt8(1), 0x0a);
  assert.equal(Buffer.from(addMsg[1].payload, 'hex').readUInt16LE(
    addMsg[1].payload.length / 2 - 2), 10);
});
