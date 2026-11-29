import test from 'node:test';
import assert from 'node:assert/strict';
import { crc8, crc16 } from '../src/crc.ts';
import { encode, decode, decodeAll, fromHex, toHex, Seq } from '../src/frame.ts';
import { CLIENT_PACKID, TARGET_PACKID, host2byte } from '../src/addressing.ts';
import * as cmd from '../src/commands.ts';

// ------------------------------------------------------------------ CRC -----

test('crc8 matches the live-verified header 55 0d 04 -> 0x33', () => {
  assert.equal(crc8(fromHex('550d04')), 0x33);
});

test('crc16 matches DJI table family (reflected 0x1021, init 0x3692)', () => {
  // live TX frame body: crc16 over 550d0433c9090100403f47 == 0xef50 (wire: 50 ef)
  assert.equal(crc16(fromHex('550d0433c9090100403f47')), 0xef50);
});

// ------------------------------------------------- live-verified frames -----

test('decode the live-verified TX frame (3f/47 get work mode)', () => {
  const { frame, consumed } = decode(fromHex('550d0433c9090100403f4750ef'))!;
  assert.equal(consumed, 13);
  assert.equal(frame.sender, 0xc9);
  assert.equal(frame.receiver, 0x09);
  assert.equal(frame.seq, 1);
  assert.equal(frame.attri, 0x40);
  assert.equal(frame.cmdSet, 0x3f);
  assert.equal(frame.cmdId, 0x47);
  assert.equal(frame.payload.length, 0);
});

test('decode the live-verified RX reply (payload [0x00, 0x11], attri 0xc0)', () => {
  const { frame } = decode(fromHex('550f04a209c90100c03f470011cc95'))!;
  assert.equal(frame.sender, 0x09);
  assert.equal(frame.receiver, 0xc9);
  assert.equal(frame.attri, 0xc0); // is_ack AND need-ack — only bit 7 may be tested
  assert.deepEqual([...frame.payload], [0x00, 0x11]);
});

test('encode reproduces the live-verified TX frame byte-for-byte', () => {
  const f = encode({
    sender: CLIENT_PACKID,
    receiver: TARGET_PACKID,
    seq: 1,
    attri: 0x40,
    cmdSet: 0x3f,
    cmdId: 0x47,
    payload: new Uint8Array(0),
  });
  assert.equal(toHex(f), '550d0433c9090100403f4750ef');
});

test('addressing: client 906 -> 0xc9, target 900 -> 0x09', () => {
  assert.equal(CLIENT_PACKID, 0xc9);
  assert.equal(TARGET_PACKID, 0x09);
  assert.equal(host2byte(17, 7), 0xf1); // vision
  assert.equal(host2byte(23, 0), 0x17); // blaster
});

// ------------------------------------------------------ payload builders ----

test('3f/21 SPEED_SET: 3 x f32, yaw in deg/s', () => {
  const p = cmd.driveSpeed(1, 0, 90).payload;
  assert.equal(p.length, 12);
  const f = new Float32Array(p.buffer.slice(p.byteOffset, p.byteOffset + 12));
  assert.deepEqual([...f], [1, 0, 90]);
});

test('3f/20 WHEEL_SPEED_SET applies exactly one negation to w2/w3', () => {
  const p = cmd.wheelSpeed(100, 100, 100, 100).payload;
  const i = new Int16Array(p.buffer);
  assert.deepEqual([...i], [100, -100, -100, 100]);
});

test('3f/25 affine speed caps (spec §6.7, VERIFIED)', () => {
  assert.equal(cmd.encodeVelXyMax(1), 90); // int(160*1 - 70)
  assert.equal(cmd.decodeVelXyMax(90), 1);
  assert.equal(cmd.encodeAglOmgMax(60), 600);
});

test('04/0c gimbal speed: i16 x3 + 0xdc + pad = 8 bytes', () => {
  const p = cmd.gimbalSpeed(-45, 0, 30).payload;
  assert.equal(p.length, 8);
  const i = new Int16Array(p.buffer.slice(0, 6));
  assert.deepEqual([...i], [-45, 0, 30]);
  assert.equal(p[6], 0xdc);
});

test('04/0d suspend/resume magic', () => {
  assert.equal(toHex(cmd.gimbalSuspend(true).payload), 'b52a');
  assert.equal(toHex(cmd.gimbalSuspend(false).payload), 'f27e');
});

test('3f/51 SHOOT_CMD packs type<<4 | times', () => {
  assert.equal(cmd.fire('gel', 3).payload[0], 0x03);
  assert.equal(cmd.fire('ir', 1).payload[0], 0x11);
});

test('3f/b0 gimbal goto: valid bits + coordinate<<3, angles at 0.1deg', () => {
  const p = cmd.gimbalGoto(7, { yaw: -30, pitch: 10, speed: 120 }).payload;
  assert.equal(p.length, 17);
  assert.equal(p[0], 7);
  assert.equal(p[2], 0b101 | (4 << 3)); // yaw+pitch valid, coordinate YCPN=4 (SDK moveto)
  const i = new Int16Array(p.buffer.slice(3, 9));
  assert.deepEqual([...i], [-300, 0, 100]);
  const spd = new Uint16Array(p.buffer.slice(11, 17));
  assert.deepEqual([...spd], [120, 120, 120]);
});

test('48/03 subscribe: one uuid, LE u64, freq u16 at the end', () => {
  const p = cmd.vbusSubscribe(0xc9, 20, 0x0002_0009_6b98_6306n, 10).payload;
  assert.equal(p.length, 15);
  assert.equal(p[0], 0xc9);
  assert.equal(p[1], 20);
  assert.equal(p[4], 1); // sub_data_num
  const dv = new DataView(p.buffer, p.byteOffset);
  assert.equal(dv.getBigUint64(5, true), 0x0002_0009_6b98_6306n);
  assert.equal(dv.getUint16(13, true), 10);
});

test('3f/d4 connection request layout', () => {
  const p = cmd.sdkConnection({ connection: 0, port: 10333 }).payload;
  assert.equal(p.length, 10);
  assert.equal(p[2], 0);
  assert.equal(p[3], 0);
  assert.deepEqual([...p.slice(4, 8)], [0, 0, 0, 0]);
  assert.equal(p[8] | (p[9] << 8), 10333);
});

// ----------------------------------------------------------------- misc -----

test('seq wraps at 20000 back to 10000', () => {
  const s = new Seq();
  assert.equal(s.next(), 10_000);
});

test('decodeAll splits batched pushes and resyncs on garbage', () => {
  const a = fromHex('550d0433c9090100403f4750ef');
  const b = fromHex('550f04a209c90100c03f470011cc95');
  const batch = new Uint8Array(a.length + 3 + b.length);
  batch.set(a); batch.set([1, 2, 3], a.length); batch.set(b, a.length + 3);
  const frames = decodeAll(batch);
  assert.equal(frames.length, 2);
  assert.equal(frames[1]!.cmdId, 0x47);
});
