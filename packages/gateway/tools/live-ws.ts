/**
 * Headless consumer of the gateway's WS wire: proves the browser's media path
 * end to end without a browser. Counts binary tags, then feeds tag 0x00 through
 * the same AnnexBParser the portal runs, so a live robot session shows up as an
 * avcC description + NAL counts instead of a picture.
 *
 *   node tools/live-ws.ts ws://127.0.0.1:8080/ws [seconds]
 */
import WebSocket from 'ws';
import { AnnexBParser, NAL } from '@rmw/core';

const url = process.argv[2] ?? 'ws://127.0.0.1:8080/ws';
const secs = Number(process.argv[3] ?? 15);
const ws = new WebSocket(url);
const parser = new AnnexBParser();
const tags = new Map<number, { n: number; bytes: number }>();
const nals = new Map<number, number>();
let keyFrames = 0;
let chunks = 0;
let firstChunkWasKey = false;
let json = 0;
ws.on('message', (d: Buffer, isBinary: boolean) => {
  if (!isBinary) {
    json++;
    return;
  }
  const tag = d[0]!;
  const t = tags.get(tag) ?? { n: 0, bytes: 0 };
  t.n++;
  t.bytes += d.length - 1;
  tags.set(tag, t);
  if (tag === 0x00) {
    for (const c of parser.push(new Uint8Array(d.subarray(1)))) {
      if (chunks++ === 0) firstChunkWasKey = c.keyFrame;
      if (c.keyFrame) keyFrames++;
      let o = 0;
      while (o + 5 <= c.data.length) {
        const len = ((c.data[o]! << 24) | (c.data[o + 1]! << 16) | (c.data[o + 2]! << 8) | c.data[o + 3]!) >>> 0;
        nals.set(c.data[o + 4]! & 0x1f, (nals.get(c.data[o + 4]! & 0x1f) ?? 0) + 1);
        o += 4 + len;
      }
    }
  }
});
await new Promise<void>((resolve, reject) => {
  ws.on('open', resolve);
  ws.on('error', reject);
});
await new Promise((r) => setTimeout(r, secs * 1000));
ws.close();
console.log('json frames', json);
for (const [tag, t] of tags) console.log(`tag 0x${tag.toString(16).padStart(2, '0')} ${t.n} frames ${t.bytes} B`);
console.log('codec', parser.codec, 'keyFrames', keyFrames);
// Chrome refuses a malformed description with "Failed to parse avcC", so the
// record's exact bytes are part of what a live session has to get right
console.log('avcC', parser.avcC ? Buffer.from(parser.avcC).toString('hex') : null);
// joining mid-GOP is the normal case: the browser must never see a delta first,
// or WebCodecs throws "VideoDecoder needs a key chunk"
console.log('first chunk', chunks, 'was', firstChunkWasKey ? 'a KEY chunk' : 'a DELTA — decoder would throw');
console.log('nal types', [...nals.entries()].map(([k, v]) => `${NAL.SPS === k ? 'SPS' : NAL.PPS === k ? 'PPS' : NAL.SLICE === k ? 'SLICE' : NAL.AUD === k ? 'AUD' : k}=${v}`).join(' '));
