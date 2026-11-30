/**
 * Annex-B parser invariants for a stream with no IDR frames.
 *
 * The S1 encoder (dji_robomaster_re NOTES/14 §1.4.2) emits no IDR: the only
 * chunks a decoder can resync on are the ones prefixed with SPS+PPS, every 45
 * frames. So the parser must never hand out a slice it cannot describe — a
 * browser that joins mid-GOP would otherwise feed WebCodecs a delta chunk with
 * no key chunk in front of it and throw "VideoDecoder needs a key chunk".
 *
 * Every NAL here is byte-exact from a live 10607 session.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AnnexBParser, NAL } from '../src/nal.ts';

const unhex = (h: string) => Buffer.from(h, 'hex');
const sc = Buffer.from([0, 0, 0, 1]);

// real parameter sets, exactly as the parser splits them from the wire: SPS
// header 0x27 (nal_ref_idc 2), Main @ level 4.1. The zero_bytes Annex-B puts
// before a start code are not part of the NAL, so the SPS is 27 bytes and the
// PPS 6 — pinning the wrong length here is what hid the avcC bug.
const SPS = unhex('274d6029da014016e9a808080a000003000200000300781e284540');
const PPS = unhex('280206e04720');
// byte-exact prefixes of two real slices from that frame group
const SLICE_A = unhex('21b020303529bf023d6806b53fffe7089e58118e99aec08f2b0b9f65fbf8837b962a28a2014b698f');
const SLICE_B = unhex('21005a302030a94dccc19c5778053aac4d9b077a4690d76006e5c9204f0023a9c56d28209efbc9c2');
// the real AUD from that stream: 09 10 00 00 (the 00 00 01 that follows it in the
// capture is the next start code, not part of the AUD)
const AUD = unhex('09100000');
// AVCDecoderConfigurationRecord for the parameter sets above: no trailing bytes,
// or Chrome's VideoDecoder refuses it with "Failed to parse avcC"
const AVC_C = unhex('014d6029ffe11a4d6029da014016e9a808080a000003000200000300781e28454001050206e04720');

const nal = (...units: Buffer[]) => {
  const parts: Buffer[] = [];
  for (const u of units) parts.push(sc, u);
  // A real stream always has the next start code after the last NAL — the parser
  // holds a trailing unit until it knows where it ends, so end every batch the way
  // the wire does.
  parts.push(sc);
  return new Uint8Array(Buffer.concat(parts));
};

test('a slice before the parameter sets is not emit-able at all', () => {
  const p = new AnnexBParser();
  assert.deepEqual(p.push(nal(SLICE_A)), [], 'no codec, no avcC — nothing a decoder could use');
  assert.equal(p.codec, null);
  assert.equal(p.avcC, null);

  const out = p.push(nal(SPS, PPS, SLICE_A));
  assert.equal(out.length, 1, 'the stream opens on the first SPS, not on a mid-GOP slice');
  assert.equal(out[0]!.keyFrame, true);
  assert.equal(p.codec, 'avc1.4d6029', 'Main @ 4.1, straight off the robot encoder');
  const avcC = p.avcC!;
  assert.equal(Buffer.from(avcC).toString('hex'), AVC_C.toString('hex'),
    'the avcC record Chrome configures the decoder with — byte exact, no trailing bytes');
  assert.equal(avcC.length, 40);
});

test('the batch that carries the SPS never starts on a delta', () => {
  // The browser failure this guards: one WS chunk lands with the tail of the old
  // GOP *and* the new parameter sets, so codec + avcC become available while the
  // first parsed NAL is still a delta of the previous GOP.
  const p = new AnnexBParser();
  const out = p.push(nal(SLICE_A, SPS, PPS, SLICE_B));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.keyFrame, true, 'the first chunk a decoder ever sees is a key chunk');
});

test('slices after the first key chunk are deltas, as they should be', () => {
  const p = new AnnexBParser();
  p.push(nal(SPS, PPS, SLICE_A));
  const out = p.push(nal(SLICE_B));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.keyFrame, false);
});

/** the AVCC payloads inside one emitted chunk, in order */
const units = (c: { data: Uint8Array }): Buffer[] => {
  const out: Buffer[] = [];
  const view = new DataView(c.data.buffer, c.data.byteOffset, c.data.byteLength);
  let o = 0;
  while (o + 5 <= c.data.length) {
    const len = view.getUint32(o);
    out.push(Buffer.from(c.data.slice(o + 4, o + 4 + len)));
    o += 4 + len;
  }
  return out;
};

test('resync drops the orphan bytes a dropped packet leaves behind', () => {
  // 10607 has no retransmission, so a lost packet is invisible in the bytes: the
  // hole sits inside a NAL that was split across packets, and the next packet
  // begins mid-unit with no start code. Without a resync those orphan bytes get
  // glued onto the following NAL and the decoder dies — which on this stream
  // costs a whole 1.8 s intra-refresh cycle to recover from.
  const p = new AnnexBParser();
  p.push(nal(SPS, PPS, SLICE_A)); // parameter sets are consumed by this slice
  p.push(new Uint8Array(Buffer.concat([sc, SLICE_B.subarray(0, 12)]))); // its tail is lost
  p.resync();

  const out = p.push(new Uint8Array(Buffer.concat([SLICE_A.subarray(12), sc, SLICE_B, sc])));
  assert.equal(out.length, 1, 'framing resumes at the next start code');
  assert.equal(out[0]!.keyFrame, false, 'a mid-GOP resync does not pretend to be a key chunk');
  assert.deepEqual(units(out[0]!), [SLICE_B], 'byte exact — no orphan bytes glued on the front');
});

test('resync keeps parameter sets that arrived before the hole', () => {
  // Worth pinning: the parameter sets are not poisoned by a hole that lands after
  // them, so the next slice still rides with them and the decoder resyncs on the
  // spot instead of waiting 1.8 s for the next intra refresh.
  const p = new AnnexBParser();
  p.push(nal(SPS, PPS));
  p.push(new Uint8Array(Buffer.concat([sc, SLICE_A.subarray(0, 8)]))); // hole lands here
  p.resync();
  const out = p.push(nal(SLICE_B));
  assert.equal(out[0]!.keyFrame, true, 'still a key chunk — the surviving SPS/PPS describe it');
  assert.deepEqual(units(out[0]!), [SPS, PPS, SLICE_B]);
});

test('AUD and SEI are dropped, and the next SPS re-keys the stream', () => {
  const p = new AnnexBParser();
  assert.equal(p.push(nal(AUD, SPS, PPS, SLICE_A)).length, 1);
  assert.deepEqual(p.push(nal(AUD, SLICE_B)).map((c) => c.keyFrame), [false]);
  const out = p.push(nal(AUD, SPS, PPS, SLICE_A));
  assert.equal(out.length, 1, 'the parameter sets ride along with the slice they precede');
  assert.equal(out[0]!.keyFrame, true, 'rolling intra refresh is the only resync point');
  const types = [];
  const view = new DataView(out[0]!.data.buffer, out[0]!.data.byteOffset, out[0]!.data.byteLength);
  let o = 0;
  while (o + 5 <= out[0]!.data.length) {
    const len = view.getUint32(o);
    types.push(out[0]!.data[o + 4]! & 0x1f);
    o += 4 + len;
  }
  assert.deepEqual(types, [NAL.SPS, NAL.PPS, NAL.SLICE]);
});
