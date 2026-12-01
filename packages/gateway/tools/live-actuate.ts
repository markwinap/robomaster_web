/**
 * Live actuation probe: proves a command reaches the FC by reading the robot's
 * own telemetry back, not by counting frames that left the socket.
 *
 *   node tools/live-actuate.ts [ws-url] --yes [--rotate <deg/s>] [--seconds <n>]
 *
 * What runs by default is the part that cannot hurt anything: LEDs (no wire
 * echo, so the probe can only report that the robot did not nack them) and a
 * relative gimbal move followed by a recenter, which is verified against the
 * `gimbalPos` push. The chassis stays still unless `--rotate` is given, and
 * even then the robot only turns in place — but it physically turns, so it
 * needs clearance and your eyes on it. Nothing here touches `fire` or `mode`:
 * the blaster is a physical action and the work-mode call changes what the FC
 * accepts afterwards.
 *
 * The safety model in the README is the reason this probe sends its commands
 * the way it does. `3f/21` and `04/0c` are latched and the protocol has no
 * watchdog, so a rotation is a short burst at the portal's 20 Hz followed by an
 * explicit zero — and the gateway's own 500 ms staleness zero is what catches a
 * probe that dies mid-burst.
 */
import WebSocket from 'ws';

const argv = process.argv.slice(2);
const url = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'ws://127.0.0.1:8080/ws';
if (!argv.includes('--yes')) {
  console.log('This sends real commands to a real robot: LEDs, a gimbal move, and\n'
    + 'with --rotate, a chassis rotation. Refusing to run on a guess. Re-run with\n'
    + '--yes once the robot is clear and you are watching it.');
  process.exit(2);
}
const flag = (name: string): number | null => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? null : Number(argv[i + 1]);
};
const rotate = flag('rotate'); // deg/s about z; null = do not move the chassis
const secs = flag('seconds') ?? 1;

/* the gateway forwards the parsed subject payloads, and `esc` carries arrays, so
 * the values are scalars *or* number[] depending on the subject */
type Tel = { subject: string; data: Record<string, number | number[]> };
const ws = new WebSocket(url);
const tel: Tel[] = [];
const nacks: string[] = [];
const warns: string[] = [];
ws.on('message', (d: Buffer, isBinary: boolean) => {
  if (isBinary) return;
  const m = JSON.parse(d.toString()) as Record<string, unknown> & { t: string };
  if (m.t === 'telemetry') tel.push(m as unknown as Tel);
  else if (m.t === 'result' && m.ok === false) nacks.push(String(m.msg));
  else if (m.t === 'log' && m.level === 'warn') warns.push(String(m.msg));
});
await new Promise<void>((resolve, reject) => {
  ws.on('open', resolve);
  ws.on('error', reject);
});
const send = (o: Record<string, unknown>) => ws.send(JSON.stringify(o));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** newest value of a subject, which is what the portal's HUD reads too */
const latest = (subject: string): Record<string, number | number[]> | null => {
  for (let i = tel.length - 1; i >= 0; i--) if (tel[i]!.subject === subject) return tel[i]!.data;
  return null;
};
const f = (v: number | number[] | undefined) =>
  (typeof v === 'number' ? v.toFixed(1) : v === undefined ? '—' : '[…]');
const scalar = (v: number | number[] | undefined): number => (typeof v === 'number' ? v : 0);

/** one step: send, wait, report what the robot says changed */
async function step(name: string, msgs: Record<string, unknown>[], ms: number, subject: string, keys: string[]) {
  const before = latest(subject);
  for (const m of msgs) { send(m); await sleep(30); }
  await sleep(ms);
  const after = latest(subject);
  const d = (k: string) => `${f(before?.[k])} -> ${f(after?.[k])}`;
  console.log(`  ${name.padEnd(30)} ${keys.map((k) => `${k} ${d(k)}`).join('  ')}`);
}

await sleep(1200);
console.log(`telemetry subjects: ${[...new Set(tel.map((t) => t.subject))].join(', ')}`);
console.log(`samples before acting: ${tel.length}`);

console.log('LEDs — the robot keeps no LED state on the wire, so "no nack" is the whole claim:');
await step('green steady', [{ c: 'led', r: 0, g: 255, b: 0, effect: 1, compMask: 0x3f, ledMask: 0xff }],
  1500, 'gimbalPos', ['yaw']);
await step('red breath', [{ c: 'led', r: 255, g: 0, b: 0, effect: 4, compMask: 0x3f, ledMask: 0xff }],
  1500, 'gimbalPos', ['yaw']);
await step('gun LED magenta', [{ c: 'gun_led', r: 255, g: 0, b: 255, effect: 1 }], 800, 'gimbalPos', ['yaw']);
await step('LEDs off', [{ c: 'led', r: 0, g: 0, b: 0, effect: 0, compMask: 0x3f, ledMask: 0xff }],
  500, 'gimbalPos', ['yaw']);

console.log('gimbal — verified against the robot’s own gimbalPos push:');
await step('pitch -10 deg relative @30', [{ c: 'gimbal_goto', pitch: -10, relative: true, speed: 30 }],
  1500, 'gimbalPos', ['pitch', 'yaw']);
await step('recenter @30', [{ c: 'gimbal_recenter', speed: 30 }], 2000, 'gimbalPos', ['pitch', 'yaw']);

if (rotate !== null && Number.isFinite(rotate)) {
  // latched command: hold it at the portal's 20 Hz for `secs`, then zero it.
  // One send would work right up until the gateway's staleness zero fired, which
  // is a different robot behaviour than the one being measured.
  //
  // Evidence is `attitude.yaw` and `esc.rpm`, NOT `velocity.vgz`. Measured on
  // fw 00.06.0521: a 90 deg/s burst turned the robot 105 deg (attitude yaw) with
  // wheel rpm peaking at 110, while `velocity.vgz` reported 0.0 through every
  // single sample — the FC publishes that subject but leaves the yaw rate at
  // zero, so it cannot prove or disprove a rotation.
  console.log(`chassis — rotating in place at ${rotate} deg/s for ${secs} s (no translation):`);
  const a0 = latest('attitude')?.yaw;
  const from = tel.length;
  const until = Date.now() + secs * 1000;
  while (Date.now() < until) {
    send({ c: 'drive', x: 0, y: 0, z: rotate });
    await sleep(50);
  }
  send({ c: 'drive', x: 0, y: 0, z: 0 });
  await sleep(1200);
  const a1 = latest('attitude')?.yaw;
  let peakRpm = 0;
  let peakVgz = 0;
  for (let i = from; i < tel.length; i++) {
    const d = tel[i]!.data;
    if (tel[i]!.subject === 'esc') for (const r of d.rpm as number[]) peakRpm = Math.max(peakRpm, Math.abs(r));
    if (tel[i]!.subject === 'velocity') peakVgz = Math.max(peakVgz, Math.abs(d.vgz as number));
  }
  console.log(`  attitude yaw             ${f(a0)} -> ${f(a1)} deg (delta ${f(scalar(a1) - scalar(a0))})`);
  console.log(`  peak |esc rpm|           ${peakRpm}`);
  console.log(`  peak |velocity.vgz|      ${f(peakVgz)} deg/s — 0 here is the robot, not the command`);
} else {
  console.log('chassis — untouched; pass --rotate <deg/s> to test it in place');
}

// always leave the robot stopped, whatever happened above
send({ c: 'stop' });
await sleep(300);
ws.close();
console.log(`telemetry samples seen: ${tel.length}`);
console.log(`nacks: ${nacks.length ? nacks.join(' | ') : 'none'}`
  + `   gateway warnings: ${warns.length ? warns.join(' | ') : 'none'}`);
