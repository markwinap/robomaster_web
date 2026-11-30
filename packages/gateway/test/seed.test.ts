/**
 * The seed: the one IDR this stream does not contain.
 *
 * The S1 encoder never emits an IDR (dji_robomaster_re NOTES/14 §1.4.2) — its GOP
 * is a 45-frame rolling intra refresh, so every chunk on the wire is a P-slice.
 * A browser will not begin with one: Chromium's WebCodecs validator throws on the
 * chunk, Safari's decoder dies with "Decoder failure". The gateway prefixes this
 * fixture so the browser has a legal entry point.
 *
 * It has to come from a real encoder. A hand-written all-I_16x16 zero-residual
 * IDR is legal H.264 — libavcodec decodes it — but Chromium and Safari both
 * decode through VideoToolbox, which answers it with kVTVideoDecoderBadDataErr
 * (-12909). A native probe isolates that: same parameter sets, same robot access
 * units behind the seed, only the IDR differs — hand-written 0 frames, x264 41.
 *
 * Regenerate with tools/make_seed.py (libx264, level=41, bframes=0, keyint=1,
 * scenecut=0, ref=1 — High @ 4.1, which is what libx264 gives by default). The
 * bytes are pinned here because any change to them changes what every browser
 * sees.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AnnexBParser, NAL, ParameterSetTracker } from '@rmw/core';
import { SEED_ANNEXB, SEED_SHA256, SEED_TAIL } from '../src/seed.ts';

const sc = Buffer.from([0, 0, 0, 1]);
/** the AUD the robot writes in front of every access unit */
const AUD = Buffer.from([0x09, 0x10, 0x00, 0x00]);

test('the seed bytes are exactly the fixture they claim to be', () => {
  assert.equal(SEED_ANNEXB.length, 720);
  assert.equal(createHash('sha256').update(SEED_ANNEXB).digest('hex'), SEED_SHA256);
  assert.equal(SEED_SHA256, 'f2d07bc4379c13cdcd3f1e453258905af29dd1ede211a6f0066ca0fed2590a2c');
  // SPS pinned byte for byte: it carries the profile, level and the 1280x720 the
  // browser configures its decoder from
  assert.equal(SEED_ANNEXB.subarray(4, 25).toString('hex'),
    '67641029acb80a00b7420000030002000003006408', 'x264 High @ 4.1 SPS, 21 B');
  assert.equal(SEED_ANNEXB.subarray(25, 34).toString('hex'), '0000000168ee0f2c8b', 'start code + x264 PPS, 5 B');
});

/**
 * The stream's own parameter sets, pinned from the live capture. The seed's are
 * not these — libx264 encodes High @ 4.1, the robot encodes Main @ 4.1 — and that
 * difference is why the gateway sends these behind the seed.
 */
const ROBOT_SPS = Buffer.from('274d6029da014016e9a808080a000003000200000300781e284540', 'hex');
const ROBOT_PPS = Buffer.from('280206e04720', 'hex');
/** one P-slice from the same capture, with no parameter sets of its own */
const ROBOT_SLICE = Buffer.from('21e44ffe8cd94f7fff8ae000007d12', 'hex');

/** Annex-B → the NAL units in it, in order */
const annexBUnits = (b: Buffer): { type: number; nal: Buffer }[] => {
  const out: { type: number; nal: Buffer }[] = [];
  let i = 0;
  while (i < b.length) {
    if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1) {
      let end = i + 4;
      while (end < b.length && !(b[end] === 0 && b[end + 1] === 0 && b[end + 2] === 0 && b[end + 3] === 1)) end++;
      while (end > i + 4 && b[end - 1] === 0) end--; // trailing zero_bytes are padding
      const nal = b.subarray(i + 4, end);
      out.push({ type: nal[0]! & 0x1f, nal });
      i = end;
    } else i++;
  }
  return out;
};

test('the seed is one SPS, one PPS and eight IDR slices', () => {
  const units = annexBUnits(SEED_ANNEXB);
  assert.equal(units.length, 10);
  assert.deepEqual(units.map((u) => u.type),
    [NAL.SPS, NAL.PPS, ...Array(8).fill(NAL.IDR)]);
  assert.equal(units.filter((u) => u.type === NAL.IDR).reduce((n, u) => n + u.nal.length, 0), 654,
    'eight slices, 80-83 B each — an all-intra frame of a black 720p picture');
});

test('the parser frames the seed as one key chunk, which is the whole point', () => {
  const p = new AnnexBParser();
  // Exactly what the gateway puts on the wire: the IDR plus its own AUD, so the
  // seed closes itself instead of waiting for the robot's next boundary. The chunk
  // is not emitted until a start code after that AUD arrives — a NAL is only known
  // to be complete once the next one begins — so the seed goes out with the first
  // robot frame, a few milliseconds later, and still in front of it.
  assert.equal(p.push(Buffer.concat([SEED_ANNEXB, SEED_TAIL])).length, 0,
    'nothing is complete until the next start code');
  const out = p.push(Buffer.concat([sc, AUD, sc, ROBOT_SPS, sc, ROBOT_PPS, sc, ROBOT_SLICE]));
  assert.equal(out.length, 1, 'eight slices, one access unit, one chunk');
  assert.equal(out[0]!.keyFrame, true, 'a real IDR — the only thing a browser will start on');
  assert.equal(out[0]!.codec, 'avc1.641029', 'High @ 4.1, from the seed SPS');
  assert.ok(p.avcC && p.avcC.length > 0, 'the seed alone is enough to configure a decoder');
});

test('a seed that lands mid-picture stays alone in its chunk', () => {
  // The regression that killed the live session: a browser joins while an access
  // unit is half received, so the parser is holding robot slices when the seed
  // arrives. Without the seed's own AUD — and without the parser refusing to mix
  // an IDR with slices already collected — the result is one chunk holding two
  // parameter sets and two pictures, and both platform decoders reject it.
  const p = new AnnexBParser();
  p.push(Buffer.concat([sc, AUD, sc, ROBOT_SPS, sc, ROBOT_PPS, sc, ROBOT_SLICE]));
  const out = p.push(Buffer.concat([SEED_ANNEXB, SEED_TAIL, sc, ROBOT_SPS, sc, ROBOT_PPS, sc,
    ROBOT_SLICE, sc, AUD, sc]));
  assert.equal(out.length, 2, 'the seed, then the next whole robot unit — the half unit in between is dropped');
  assert.deepEqual(out.map((c) => c.keyFrame), [true, false]);
  assert.equal(p.droppedUnits, 1, 'the fragment the client joined into is counted, not fed to the decoder');
});

test('the seed frame carries the stream’s own parameter sets behind the IDR', () => {
  // The bug this pins: the seed is High @ 4.1 and the stream is Main @ 4.1, so a
  // robot slice that arrives while the seed's sets are still in force is described
  // by sets it was not encoded with, and the decoder dies on it. Measured on the
  // live capture: 192 chunks fed that way, 0 frames, "Decoding error"; the same
  // stream held until its own sets arrive, 174 chunks, 174 frames, no error.
  // The gateway therefore follows every seed with the sets it has been tracking.
  const p = new AnnexBParser();
  const seedFrame = Buffer.concat([SEED_ANNEXB, SEED_TAIL, sc, ROBOT_SPS, sc, ROBOT_PPS]);
  const [seed] = p.push(seedFrame);
  assert.equal(seed.codec, 'avc1.641029', 'the seed is described by the seed’s own sets');

  // a robot access unit with no parameter sets of its own — most of them have none,
  // the encoder re-sends sets only every 45 frames
  const [unit] = p.push(Buffer.concat([sc, AUD, sc, ROBOT_SLICE, sc, AUD, sc]));
  assert.equal(unit.codec, 'avc1.4d6029', 'the robot slice is described by the stream');
  assert.notDeepEqual(unit.description, seed.description);
});

test('the parameter-set tracker follows sets split across frames', () => {
  const t = new ParameterSetTracker();
  const frame = Buffer.concat([sc, ROBOT_SPS, sc, ROBOT_PPS, sc, AUD, sc, ROBOT_SLICE, sc]);
  t.push(frame.subarray(0, 20));
  assert.equal(t.annexb, null, 'a partial set is not a set');
  t.push(frame.subarray(20));
  assert.equal(Buffer.from(t.annexb!).toString('hex'),
    '00000001' + ROBOT_SPS.toString('hex') + '00000001' + ROBOT_PPS.toString('hex'),
    'complete, start-coded, and the bytes the stream sent');

  // slices in between must not disturb what is in force
  t.push(Buffer.concat([sc, AUD, sc, ROBOT_SLICE, sc]));
  assert.equal(Buffer.from(t.annexb!).toString('hex'),
    '00000001' + ROBOT_SPS.toString('hex') + '00000001' + ROBOT_PPS.toString('hex'));
});

test('seed then robot bytes: the seed opens the stream, the robot continues it', () => {
  // This is the exact order the gateway puts on the wire. The robot's own units
  // are deltas — its "key" frames are the rolling intra refresh, which no browser
  // will start from — so the seed is what makes the first one decodable.
  const sps = Buffer.from('274d6029da014016e9a808080a000003000200000300781e284540', 'hex');
  const pps = Buffer.from('280206e04720', 'hex');
  const slice = Buffer.from('21e44ffe8cd94f7fff8ae000007d12', 'hex');

  const p = new AnnexBParser();
  const first = p.push(Buffer.concat([SEED_ANNEXB, sc, AUD, sc, sps, sc, pps, sc, slice, sc, AUD, sc]));
  assert.equal(first.length, 2, 'the seed and the first robot access unit both frame out');
  assert.deepEqual(first.map((c) => c.keyFrame), [true, false],
    'the seed is the entry point; everything the robot sends is a delta');
  assert.equal(p.codec, 'avc1.4d6029', 'the robot sets take over in-band, one frame later');
});
