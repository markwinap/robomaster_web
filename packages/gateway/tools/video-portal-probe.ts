/**
 * Portal-exact replay probe: same frames, same parser, same decoder calls.
 *
 *   node tools/video-portal-probe.ts <capture.h264> <out.html> [wire.json] [probe-base.html]
 *
 * `probe-base.html` defaults to portal-probe-base.html beside this tool: the
 * portal's own decode path — configure from the first chunk, then feed, with the
 * portal's timestamp expression — plus a second variant that refuses to feed any
 * slice described by the seed's parameter sets. With the gateway fixed that
 * variant holds nothing (held=0); if it ever holds again, the seed frame stopped
 * carrying the stream's own sets.
 *
 * With `wire.json` (a JSON array of hex strings, one per binary WS frame, as
 * tools/ws-record.ts captures them from a running gateway) the frames are the
 * gateway's real output rather than a reconstruction: real seed framing, real
 * frame boundaries, real order. That is what separates "the wire is wrong" from
 * "the portal's page code is wrong".
 *
 * video-seed-probe.ts collects every parsed chunk and hands the browser a flat
 * list to feed. That passed, while the live portal died on its first chunk, so
 * what is left is the shape of the real path: the seed arriving as its own WS
 * frame, robot bytes arriving as 400 B frames, the decoder configured from the
 * first chunk, and the timestamps the portal puts on chunks. This writes a page
 * that replays exactly that, in three variants, so the difference shows up as a
 * frame count rather than as an argument.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { AnnexBParser, ParameterSetTracker } from '@rmw/core';
import { SEED_ANNEXB, SEED_TAIL } from '../src/seed.ts';

const capture = readFileSync(process.argv[2]!);
const outPath = process.argv[3] ?? 'portalprobe.html';
const basePath = process.argv[5];
const wirePath = process.argv[4];

/** the mock/robot sends 400 B of payload per sw_v2 packet; the gateway relays as it reassembles */
const FRAME = 400;

type Chunk = { hex: string; key: boolean; codec: string; description: string };

/** one bundle = the WS frames in arrival order, exactly as the portal receives them */
function frames(): { frames: string[]; chunks: Chunk[] } {
  let out: string[];
  if (wirePath) {
    out = JSON.parse(readFileSync(wirePath, 'utf8')) as string[];
  } else {
    // The gateway's real seed frame: the IDR, its own AUD, and the stream's own
    // parameter sets behind it. broadcastVideo feeds the tracker before it seeds,
    // so the sets in that frame are the ones the slices that follow use.
    const sets = new ParameterSetTracker();
    sets.push(capture.subarray(0, FRAME));
    out = [Buffer.concat([SEED_ANNEXB, SEED_TAIL, sets.annexb!]).toString('hex')];
    for (let o = 0; o < capture.length; o += FRAME)
      out.push(Buffer.from(capture.subarray(o, o + FRAME)).toString('hex'));
  }
  // what the parser makes of those frames, for reference
  const parser = new AnnexBParser();
  const chunks: Chunk[] = [];
  for (const f of out)
    for (const c of parser.push(Buffer.from(f, 'hex')))
      chunks.push({ hex: Buffer.from(c.data).toString('hex'), key: c.keyFrame, codec: c.codec, description: Buffer.from(c.description).toString('hex') });
  return { frames: out, chunks };
}

const { frames: wsFrames, chunks } = frames();

// The parser is inlined rather than imported: the probe page is a classic script
// with no module loader, and the parser's source is the thing under test, so it
// goes in verbatim — compiled with the esbuild that vite already depends on, so
// the bytes the browser runs are the bytes in packages/core/src/nal.ts.
import { transformSync } from 'esbuild';
const parserJs = transformSync(readFileSync(new URL('../../core/src/nal.ts', import.meta.url), 'utf8'), {
  loader: 'ts', format: 'esm', target: 'es2022',
}).code
  // a classic script has no module syntax, and `export` is the only thing in the
  // emitted ESM that a classic script rejects — class and const declarations are
  // global to the script either way
  .replace(/^export /gm, '');

// NB: a string replacement would interpret `$&` in the JSON payload as a special
// pattern and corrupt the data — hex runs contain both. Use a function.
const html = readFileSync(basePath ?? new URL('./portal-probe-base.html', import.meta.url), 'utf8').replace('const log = (m)', () => `${parserJs}\nconst FRAMES = ${JSON.stringify(wsFrames)};
const CHUNKS = ${JSON.stringify(chunks.slice(0, 4))};
const log = (m)`);
writeFileSync(outPath, html);
console.log(`frames=${wsFrames.length} firstFrames=${wsFrames.slice(0, 3).map((f) => f.length / 2).join(',')} B`);
console.log(`first chunks: ${chunks.slice(0, 3).map((c) => `${c.codec} ${c.hex.length / 2} B key=${c.key}`).join(' | ')}`);
console.log(`descriptions: ${[...new Set(chunks.slice(0, 4).map((c) => c.description))].join(' ')}`);
console.log(`wrote ${outPath}`);
