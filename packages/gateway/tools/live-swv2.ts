/**
 * Hardware check: drive SwV2MediaLink on its own and record the Annex-B it
 * reassembles, so a live 10607 session can be inspected without a browser.
 * Decode the result with the research repo's `tools/sw_v2_client.py --analyze`.
 *
 *   node tools/live-swv2.ts 192.168.1.172 [seconds] [ackHz] [out.h264]
 */
import { createWriteStream } from 'node:fs';
import { SwV2MediaLink } from '../src/swv2.ts';

const ip = process.argv[2] ?? '192.168.1.172';
const secs = Number(process.argv[3] ?? 20);
const ackHz = Number(process.argv[4] ?? 10);
const out = process.argv[5] ?? '/tmp/live.h264';

const link = new SwV2MediaLink({ robotIp: ip, ackHz });
const sink = createWriteStream(out);
let bytes = 0;
link.on('video', (b: Buffer) => {
  bytes += b.length;
  sink.write(b);
});
link.on('log', (e: { level: string; msg: string }) => console.log(`[${e.level}]`, e.msg));
link.on('state', (s: unknown) => console.log('[state]', JSON.stringify(s)));
link.on('duml', (f: unknown) => console.log('[duml]', JSON.stringify(f).slice(0, 160)));
await link.start();
await new Promise((r) => setTimeout(r, secs * 1000));
const s = link.stats;
link.stop();
sink.end();
console.log(
  `rx ${s.rx} stream ${s.rxStream} video ${s.videoBytes}B (wrote ${bytes}B) ` +
    `acks ${s.acks} credit ${s.credit}`,
);
