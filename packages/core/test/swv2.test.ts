import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MANAGE_TAIL,
  SWV2_LINK,
  SWV2_PORT,
  SWV2_TYPE,
  SWV2_WINDOW,
  SwV2Session,
  buildControl,
  buildManage,
  buildReliable,
  buildStream,
  decodeV2All,
  encodeV2,
  parsePacket,
  seqField,
  seqOf,
  xor8,
} from '../src/swv2.ts';
import { AnnexBParser } from '../src/nal.ts';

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

  // Two DUML v2 frames ride in one packet; both are 00/01 keepalives.
  const frames = decodeV2All(p.frames!);
  assert.equal(frames.length, 2);
  assert.deepEqual(
    frames.map((f) => [f.cmdSet, f.cmdId, f.sender, f.receiver]),
    [
      [0x00, 0x01, 0x02, 0x09],
      [0x00, 0x01, 0x02, 0x09],
    ],
  );
  assert.equal(toHex(frames[0]!.payload), '040000042000010840000210');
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
  assert.deepEqual([frames[0]!.cmdSet, frames[0]!.cmdId], [0x00, 0x3f]);
  assert.equal(toHex(frames[0]!.payload), '04010101');
  assert.equal(toHex(buildReliable(p.seqField, p.prevSeqField!, p.ctr!, p.frames!)), toHex(V.reliable5));
});

test('type-3 reply decodes (00/3f buffer name, sent to the media host 0x28)', () => {
  const p = parsePacket(V.reply3)!;
  assert.equal(p.type, SWV2_TYPE.R2P_RELIABLE);
  const [f] = decodeV2All(p.frames!);
  assert.deepEqual([f!.cmdSet, f!.cmdId, f!.sender, f!.receiver], [0xc0, 0x00, 0x28, 0x02]);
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

test('telemetry arrives as DUML v2 inside a type-1 packet (40/48)', () => {
  const p = parsePacket(V.telem1)!;
  assert.equal(p.type, SWV2_TYPE.R2P_CONTROL);
  const [f] = decodeV2All(p.frames!);
  assert.deepEqual([f!.cmdSet, f!.cmdId, f!.sender, f!.receiver], [0x40, 0x48, 0x09, 0x02]);
  assert.equal(toHex(f!.payload), '08000ac3005700f6ff460000');
});

test('v2 frame encode/decode round-trip', () => {
  const f = { sender: 0x02, receiver: 0x09, seq: 0x3e8a, flags: 0x20, cmdSet: 0x00, cmdId: 0x01, payload: unhex('040000042000010840000210') };
  const raw = encodeV2(f);
  assert.equal(raw[0], 0x55);
  assert.equal(raw[1], raw.length, 'single length byte, total incl. crc16');
  const [back] = decodeV2All(raw);
  assert.deepEqual(back, { ...f });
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
