/**
 * Annex-B parser invariants for this stream.
 *
 * Two properties of the S1 encoder (dji_robomaster_re NOTES/14 §1.4.2) decide the
 * shape of everything here:
 *
 * 1. It emits no IDR. What looks like a key frame on the wire is a P-slice
 *    prefixed with SPS+PPS every 45 frames, and no browser will start from one —
 *    Chromium's WebCodecs validator throws on the chunk, Safari's decoder dies
 *    with "Decoder failure". So keyFrame means "this chunk carries a real IDR"
 *    and the gateway supplies the missing one (gateway/src/seed.ts).
 *
 * 2. A picture is split across several slice NALs (3-5 in the live capture) and
 *    every access unit is delimited by an AUD. WebCodecs wants one chunk per
 *    access unit: feeding the extra slices as separate chunks is fatal on both
 *    platform decoders. Verified against the live bytes — one chunk per access
 *    unit decodes 21/21 frames in Chromium and Safari, one chunk per slice
 *    decodes 0 and dies with a decoding error.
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
const SLICE_A = unhex('21b020383529bf029494035a9ffff371c17f6c7014e5e9285949d45f1d2801dc6e9aa10aeecd773c');
const SLICE_B = unhex('21005a302038a94dca854d81988a3e37ad0d66a33b94e78a3f08a8e428a96746275e913d349b8a53');
// the real AUD from that stream: 09 10 00 00 (the 00 00 01 that follows it in the
// capture is the next start code, not part of the AUD)
const AUD = unhex('09100000');
/** an IDR slice, from the gateway's seed fixture (gateway/src/seed.ts) */
const idr = () => unhex('658880400021c94100000300000300000300000300090a09c0');
// AVCDecoderConfigurationRecord for the parameter sets above. Three things are
// pinned here and all three were wrong at some point: 16-bit spsLength/ppsLength
// (the layout ffmpeg emits and the only one Chromium's parser accepts — with ISO
// uint8 lengths it answers isConfigSupported=false and every decode throws
// "Failed to parse avcC"); each parameter set stored whole, nal_unit() header
// byte included, with the length counting it; and no trailing bytes. The header
// byte matters more than it looks: Chromium reads the description's parameter
// sets to classify chunks, and a header-less record makes it reject a real IDR
// with "An EncodedVideoChunk was marked as type `key` but wasn't a key frame".
const AVC_C = unhex('014d6029ffe1001b274d6029da014016e9a808080a000003000200000300781e284540010006280206e04720');

const nal = (...units: Buffer[]) => {
  const parts: Buffer[] = [];
  for (const u of units) parts.push(sc, u);
  // A real stream always has the next start code after the last NAL — the parser
  // holds a trailing unit until it knows where it ends, so end every batch the way
  // the wire does.
  parts.push(sc);
  return new Uint8Array(Buffer.concat(parts));
};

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

test('a slice before the parameter sets is not emit-able at all', () => {
  const p = new AnnexBParser();
  assert.deepEqual(p.push(nal(SLICE_A)), [], 'no codec, no avcC — nothing a decoder could use');
  assert.equal(p.codec, null);
  assert.equal(p.avcC, null);

  const out = p.push(nal(AUD, SPS, PPS, SLICE_A, AUD));
  assert.equal(out.length, 1, 'the stream opens on the first SPS, not on a mid-GOP slice');
  assert.equal(out[0]!.keyFrame, false,
    'SPS-prefixed is not a key frame — this is a P-slice, and no browser starts on it');
  assert.equal(p.codec, 'avc1.4d6029', 'Main @ 4.1, straight off the robot encoder');
  const avcC = p.avcC!;
  assert.equal(Buffer.from(avcC).toString('hex'), AVC_C.toString('hex'),
    'the avcC record the decoder is configured with — byte exact, no trailing bytes');
  assert.equal(avcC.length, 44);
});

test('the avcC record reads back as the parameter sets it was built from', () => {
  // A decoder parses this record field by field, so a length off by one is not a
  // cosmetic bug — it silently describes a different stream. Reading the record
  // back is what catches it, and it is what a real decoder does with it.
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS, SLICE_A, AUD));
  const d = p.avcC!;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  assert.equal(dv.getUint8(0), 1, 'configurationVersion');
  assert.equal(dv.getUint8(1), 0x4d, 'profile_idc — Main');
  assert.equal(dv.getUint8(3), 41, 'level_idc — 4.1');
  assert.equal(dv.getUint8(4) & 3, 3, 'lengthSizeMinusOne — 4-byte NAL lengths');
  let o = 5;
  assert.equal(dv.getUint8(o++) & 0x1f, 1, 'one SPS');
  const sl = dv.getUint16(o); o += 2;
  const sps = Buffer.from(d.subarray(o, o + sl)); o += sl;
  assert.equal(dv.getUint8(o++), 1, 'one PPS');
  const pl = dv.getUint16(o); o += 2;
  const pps = Buffer.from(d.subarray(o, o + pl)); o += pl;
  assert.equal(o, d.length, 'the record ends exactly where the last parameter set does');
  assert.equal(sps.toString('hex'), SPS.toString('hex'), 'sps — stored whole, header byte included');
  assert.equal(pps.toString('hex'), PPS.toString('hex'), 'pps — same');
});

test('the slices of one picture come out as one chunk, not several', () => {
  // The property the platform decoders demand. This encoder splits a frame into
  // 3-5 slice NALs; handing them to WebCodecs as separate chunks kills the
  // decoder (0 frames in Chromium and Safari, versus 21 with whole access units).
  const p = new AnnexBParser();
  const out = p.push(nal(AUD, SPS, PPS, SLICE_A, SLICE_B, SLICE_A, AUD));
  assert.equal(out.length, 1, 'one access unit, one chunk');
  assert.deepEqual(units(out[0]!), [SPS, PPS, SLICE_A, SLICE_B, SLICE_A],
    'the parameter sets ride in front of the slices they describe');
});

test('the AUD is the access-unit boundary', () => {
  // The chunk for an access unit comes out when the *next* AUD arrives, because
  // that is the point at which the unit is known to be complete. This encoder
  // writes an AUD in front of every single one (576 AUDs for 576 access units in
  // the capture), so nothing is ever held past its picture.
  const p = new AnnexBParser();
  assert.deepEqual(p.push(nal(AUD, SPS, PPS, SLICE_A)), [], 'still open — no boundary seen yet');
  const out = p.push(nal(AUD, SLICE_B, AUD));
  assert.equal(out.length, 2, 'each AUD closes the unit before it');
  assert.deepEqual(units(out[0]!), [SPS, PPS, SLICE_A]);
  assert.deepEqual(units(out[1]!), [SLICE_B]);
  assert.deepEqual(out.map((c) => c.keyFrame), [false, false]);
});

test('a chunk that lands mid-GOP and carries the next SPS still yields only a delta', () => {
  // One WS chunk lands with the tail of the old GOP *and* the new parameter sets,
  // so codec + avcC become available while the first parsed NAL is still a delta
  // of the previous GOP. The leading slice is unemit-able (no parameter sets yet)
  // and the slice that rides with the new SPS is still a P-slice: on this stream
  // nothing the robot itself sends can start a decoder.
  const p = new AnnexBParser();
  const out = p.push(nal(SLICE_A, SPS, PPS, SLICE_B, AUD));
  assert.equal(out.length, 1, 'the undecodable leading slice is dropped, not fed to the decoder');
  assert.equal(out[0]!.keyFrame, false, 'the rolling intra refresh is not an IDR');
  assert.deepEqual(units(out[0]!), [SPS, PPS, SLICE_B]);
});

test('a client that joins mid-picture drops the fragment it joined into', () => {
  // The case the live run hit: the browser connects while an access unit is half
  // received, so the parser collects the tail of that picture, then the gateway's
  // seed arrives. Emitting the fragment is fatal — it is a picture with no
  // beginning, and the decoder dies on it (this is what produced "Decoding error"
  // on a 4.9 kB key chunk). The seed's parameter sets close it, and the fragment
  // is dropped rather than fed.
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS, SLICE_A)); // half a picture, no boundary after it
  const out = p.push(nal(SPS, PPS, idr(), AUD));
  assert.equal(out.length, 1, 'the fragment is not emitted');
  assert.equal(out[0]!.keyFrame, true, 'what does come out is the seed, on its own');
  assert.deepEqual(units(out[0]!), [SPS, PPS, idr()]);
  assert.equal(p.droppedUnits, 1, 'and the drop is counted, not silent');
});

test('an IDR never shares a chunk with slices already collected', () => {
  // Two pictures in one chunk, or worse one chunk carrying the seed's parameter
  // sets and the robot's slices, is what killed the live session. An IDR starts a
  // picture and a P-slice can never continue an IDR one.
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS, SLICE_A)); // open P unit
  const out = p.push(nal(idr(), SLICE_B, AUD));
  assert.equal(out.length, 3, 'the P unit closes before the IDR, and the P-slice after the IDR starts a third');
  assert.deepEqual(out.map((c) => c.keyFrame), [false, true, false]);
  assert.deepEqual(units(out[1]!), [idr()], 'the IDR stands alone');
});

test('only an IDR access unit is a key chunk', () => {
  const idr = unhex('658880400021c94100000300000300000300000300090a09c0');
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS, SLICE_A, AUD));
  const out = p.push(nal(AUD, idr, AUD));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.keyFrame, true, 'an actual IDR — what the gateway seed supplies');
  assert.equal(p.push(nal(AUD, SLICE_B, AUD))[0]!.keyFrame, false, 'and the units after it are deltas');
});

test('slices after the first unit are deltas, as they should be', () => {
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS, SLICE_A, AUD));
  const out = p.push(nal(SLICE_B, AUD));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.keyFrame, false);
});

test('resync drops the orphan bytes a dropped packet leaves behind', () => {
  // 10607 has no retransmission, so a lost packet is invisible in the bytes: the
  // hole sits inside a NAL that was split across packets, and the next packet
  // begins mid-unit with no start code. Without a resync those orphan bytes get
  // glued onto the following NAL and the decoder dies.
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS, SLICE_A)); // parameter sets are consumed by this unit
  p.push(new Uint8Array(Buffer.concat([sc, SLICE_B.subarray(0, 12)]))); // its tail is lost
  p.resync();

  const out = p.push(new Uint8Array(Buffer.concat([SLICE_A.subarray(12), sc, SLICE_B, sc])));
  assert.deepEqual(out, [], 'framing resumes at the next start code, and the unit stays open');
  const done = p.push(nal(AUD));
  assert.equal(done.length, 1);
  assert.equal(done[0]!.keyFrame, false, 'a mid-GOP resync does not pretend to be a key chunk');
  assert.deepEqual(units(done[0]!), [SLICE_B], 'byte exact — no orphan bytes glued on the front');
});

test('resync drops the half-assembled unit but keeps the parameter sets', () => {
  // Worth pinning: the parameter sets are not poisoned by a hole that lands after
  // them, so the next slice still rides with them and the decoder resyncs on the
  // spot instead of waiting 1.8 s for the next intra refresh. The half-received
  // picture goes, though — one corrupt slice makes the whole unit undecodable.
  const p = new AnnexBParser();
  p.push(nal(AUD, SPS, PPS));
  p.push(new Uint8Array(Buffer.concat([sc, SLICE_A.subarray(0, 8)]))); // hole lands here
  p.resync();
  const out = p.push(nal(SLICE_B, AUD));
  assert.equal(out.length, 1, 'the broken unit is not emitted');
  assert.deepEqual(units(out[0]!), [SPS, PPS, SLICE_B]);
});

test('AUD and SEI are dropped, and the next SPS rides with the unit it precedes', () => {
  const sei = unhex('0605800000000000');
  const p = new AnnexBParser();
  assert.equal(p.push(nal(AUD, SPS, PPS, SLICE_A)).length, 0, 'the unit is still open');
  const out = p.push(nal(AUD, sei, SLICE_B, AUD));
  assert.equal(out.length, 2, 'both units close; the SEI belongs to no chunk');
  assert.deepEqual(units(out[0]!), [SPS, PPS, SLICE_A]);
  assert.deepEqual(units(out[1]!), [SLICE_B], 'the SEI is dropped, not glued onto the slice');
  const next = p.push(nal(AUD, SPS, PPS, SLICE_A, AUD));
  assert.equal(next.length, 1, 'the parameter sets ride along with the unit they precede');
  assert.equal(next[0]!.keyFrame, false, 'the rolling intra refresh is a P-slice, not an entry point');
  assert.deepEqual(units(next[0]!), [SPS, PPS, SLICE_A]);
});
