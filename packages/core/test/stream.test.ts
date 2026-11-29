import test from 'node:test';
import assert from 'node:assert/strict';
import { encode, fromHex, toHex } from '../src/frame.ts';
import { StreamDeframer } from '../src/stream.ts';
import { HOST_PACKID } from '../src/addressing.ts';

/**
 * Frames recorded on the USB CDC channel of a stock S1 (fw 00.06.0521) —
 * NOTES/13_wire_driver_guide.md §2.3. Sender 0x0a is the gadget's only host
 * slot; the network client's 0xc9 is ignored there.
 */
const CDC_SDK_ON = '550e04660a090100403fd101f1bf'; // 3f/d1 SDK mode on, from host 1000
const CDC_GIMBAL_GOTO = '551e048a0a041700403fb001042107010000000000003c0000003c00bfb9';

test('USB gadget host slot is packid 0x0a (host 1000)', () => {
  assert.equal(HOST_PACKID, 0x0a);
});

test('the CDC frames recorded on hardware round-trip through the codec', () => {
  const d = new StreamDeframer();
  const [a] = d.feed(fromHex(CDC_SDK_ON));
  assert.equal(a.sender, HOST_PACKID);
  assert.deepEqual([a.cmdSet, a.cmdId, a.attri], [0x3f, 0xd1, 0x40]);
  assert.equal(toHex(encode(a)), CDC_SDK_ON);

  const [b] = d.feed(fromHex(CDC_GIMBAL_GOTO));
  assert.deepEqual([b.cmdSet, b.cmdId, b.receiver], [0x3f, 0xb0, 0x04]);
  assert.equal(b.payload.length, 17);
  assert.equal(d.stats.frames, 2);
  assert.equal(d.stats.junk, 0);
});

test('a frame split across reads is reassembled', () => {
  const raw = fromHex(CDC_GIMBAL_GOTO);
  const d = new StreamDeframer();
  assert.deepEqual(d.feed(raw.subarray(0, 9)), []);
  assert.equal(d.pending, 9);
  const frames = d.feed(raw.subarray(9));
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.cmdId, 0xb0);
  assert.equal(d.pending, 0);
});

test('the tail of a frame already in flight at open is skipped, not fatal', () => {
  const raw = fromHex(CDC_SDK_ON);
  const d = new StreamDeframer();
  const frames = d.feed(raw.subarray(6)); // half a frame, then a whole one
  frames.push(...d.feed(raw));
  assert.equal(frames.length, 1);
  assert.ok(d.stats.junk > 0, 'the partial run counts as junk');
});

test('plain ASCII the robot mixes into the stream is skipped', () => {
  const status = new TextEncoder().encode('0 0 0 0 4206 3713 3875 4317 4632 4192\n');
  const d = new StreamDeframer();
  const frames = d.feed(Uint8Array.from([...status, ...fromHex(CDC_SDK_ON)]));
  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.cmdId, 0xd1);
});

test('a corrupt frame is resynced past, the next one still decodes', () => {
  const good = fromHex(CDC_SDK_ON);
  const bad = Uint8Array.from(good);
  bad[bad.length - 1] ^= 0xff; // break crc16
  const d = new StreamDeframer();
  const frames = d.feed(Uint8Array.from([...bad, ...good]));
  assert.equal(frames.length, 1);
  assert.equal(d.stats.junk, bad.length);
});

test('a retained partial frame survives the caller reusing its read buffer', () => {
  // the serial read loop hands the deframer a view of one reused buffer; if the
  // deframer kept a view of it, the next read would corrupt the partial frame
  const raw = Uint8Array.from(fromHex(CDC_GIMBAL_GOTO));
  const buf = new Uint8Array(32);
  const d = new StreamDeframer();
  buf.set(raw.subarray(0, 12));
  assert.deepEqual(d.feed(buf.subarray(0, 12)), []);
  buf.fill(0); // caller clobbers the buffer it handed us
  buf.set(raw.subarray(12), 0);
  const frames = d.feed(buf.subarray(0, raw.length - 12));
  assert.equal(frames.length, 1);
  assert.equal(toHex(encode(frames[0]!)), toHex(raw));
});

test('junk that never forms a frame cannot grow the buffer without bound', () => {
  const d = new StreamDeframer();
  for (let i = 0; i < 40; i++) d.feed(new Uint8Array(512).fill(0x55)); // SOF forever
  assert.ok(d.pending <= 1024, `pending grew to ${d.pending}`);
  assert.equal(d.stats.frames, 0);
});
