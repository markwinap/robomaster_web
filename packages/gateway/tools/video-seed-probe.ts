/**
 * Replay a real 10607 capture through the gateway's video path and the portal's
 * parser, and write a page that decodes it with WebCodecs.
 *
 *   node tools/video-seed-probe.ts <capture.h264> <out.html> [probe-base.html]
 *
 * live_ts.h264 is a live capture; this replays it the way server.ts does — the
 * seed as the first binary frame, then the robot's Annex-B in packet-sized
 * chunks — through the real AnnexBParser, and records what the browser then hands
 * VideoDecoder. So the seed, the parser's access-unit grouping and the platform
 * decoder are all exercised on live bytes rather than a hand-built bundle.
 *
 * The second bundle is the negative control: the same capture with no seed, i.e.
 * what shipped before. It must not decode.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { AnnexBParser } from '@rmw/core';
import { SEED_ANNEXB } from '../src/seed.ts';

const capture = readFileSync(process.argv[2]!);
const outPath = process.argv[3] ?? 'e2eprobe.html';
const basePath = process.argv[4] ?? 'bundle_probe.html';

/** one WS frame is roughly one 10607 packet's worth of video payload */
const PACKET = 1452;

type Chunk = { hex: string; key: boolean };

/** what the portal does: one parser, fed the binary frames in arrival order */
function replay(seed: boolean): { codec: string | null; description: string | null; chunks: Chunk[] } {
  const parser = new AnnexBParser();
  const chunks: Chunk[] = [];
  let codec: string | null = null;
  let description: string | null = null;
  if (seed) feed(SEED_ANNEXB);
  for (let o = 0; o < capture.length; o += PACKET)
    feed(new Uint8Array(capture.subarray(o, o + PACKET)));
  for (const c of parser.flush()) chunks.push({ hex: Buffer.from(c.data).toString('hex'), key: c.keyFrame });

  function feed(bytes: Uint8Array): void {
    for (const c of parser.push(bytes)) {
      // the portal configures once, from the first chunk it is handed — that is
      // the description this records
      if (description === null) {
        codec = c.codec;
        description = Buffer.from(c.description).toString('hex');
      }
      chunks.push({ hex: Buffer.from(c.data).toString('hex'), key: c.keyFrame });
    }
  }
  return { codec, description, chunks };
}

const bundles = { seeded: replay(true), noseed: replay(false) };
// NB: a string replacement would interpret `$&` in the JSON payload as a special
// pattern and corrupt the data — hex runs contain both. Use a function.
const html = readFileSync(basePath, 'utf8').replace('const log = (m)', () => `const BUNDLES = ${JSON.stringify(bundles)};\nconst log = (m)`);
writeFileSync(outPath, html);

for (const [name, b] of Object.entries(bundles)) {
  const bytes = b.chunks.reduce((n, c) => n + c.hex.length / 2, 0);
  const keys = b.chunks.filter((c) => c.key).length;
  console.log(`${name}: codec=${b.codec} description=${((b.description ?? '').length / 2) || 0} B `
    + `chunks=${b.chunks.length} key=${keys} total=${bytes} B`);
}
console.log(`wrote ${outPath}`);
