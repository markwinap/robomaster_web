/**
 * Records what a running gateway puts on the wire, for offline replay.
 *
 *   node tools/ws-record.ts [ws-url] [ms] [out.json]
 *
 * The output is a JSON array of hex strings, one per binary frame, in arrival
 * order — the input tools/video-portal-probe.ts takes as its last argument. That
 * is what separates a wire fault from a page fault: the recorded frames are the
 * gateway's real output (real seed framing, real frame boundaries, real order),
 * so if they decode in the probe but not in the portal, the portal is at fault,
 * and if they fail in both, the wire is.
 */
const url = process.argv[2] ?? 'ws://127.0.0.1:8080/ws';
const ms = Number(process.argv[3] ?? 8000);
const outPath = process.argv[4] ?? '/tmp/wire.json';

const frames: string[] = [];
const json: string[] = [];
const ws = new WebSocket(url);
ws.binaryType = 'arraybuffer';
ws.addEventListener('open', () => ws.send(JSON.stringify({ c: 'video', on: true })));
ws.addEventListener('message', (ev) => {
  if (typeof ev.data === 'string') { json.push(ev.data as string); return; }
  const b = Buffer.from(ev.data as ArrayBuffer);
  if (b[0] === 0x00) frames.push(b.subarray(1).toString('hex'));
});
await new Promise((r) => setTimeout(r, ms));
ws.close();

const { writeFileSync } = await import('node:fs');
writeFileSync(outPath, JSON.stringify(frames));
const sizes = frames.slice(0, 4).map((h) => h.length / 2);
console.log(`video frames=${frames.length} first=${sizes.join(',')} B → ${outPath}`);
const state = json.find((s) => s.includes('"t":"state"'));
console.log(`state: ${state ?? 'none'}`);
