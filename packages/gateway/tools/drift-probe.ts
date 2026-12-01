/**
 * drift-probe.ts — measure the two drifts that make a stationary robot turn.
 *
 *   node tools/drift-probe.ts [--robot <ip> | --serial auto] [gateway-style
 *                             session flags] [--seconds <n>] [--out <file>]
 *                             [--work-mode-off] [--spin]
 *
 * The symptom this exists to tell apart (NOTES/17): a robot connected to the
 * web controller rotates left (CCW) with no input. Two candidate causes, one
 * per end of the wire:
 *
 *   CLIENT drift — a gamepad stick biased past its deadzone sends a small
 *     non-zero z at 20 Hz. The gateway failsafe never fires because the
 *     keepalive is healthy. Measured in the browser (portal → Gamepad panel →
 *     calibrate), not here.
 *   ROBOT drift — the FC's yaw estimate is gyro-integrated with no zero-rate
 *     correction: a stationary robot's `attitude.yaw` slides at a steady
 *     ~-1.25 deg/s (NOTES/13 §10 row 36). If the FC's velocity loop holds
 *     that estimate, it physically rotates the chassis CCW to chase a heading
 *     that never was lost. This probe measures exactly that.
 *
 * Phases, robot on the floor, unobstructed, nobody touching the sticks:
 *
 *   A quiet        no command at all for --seconds. Baseline: how fast does
 *                  `attitude.yaw` slide, what does the raw `imu.gyro_z` say,
 *                  and what does `esc.rpm` idle at?
 *   B zero-drive   3f/21 (0,0,0) at 20 Hz for --seconds, chassis in SDK work
 *                  mode — the exact state the web controller leaves the FC in.
 *                  If yaw now holds steady while the wheels show a consistent
 *                  signed pattern, the FC is *physically rotating the robot*
 *                  to compensate its own drifting sensor. That is the twitch.
 *   C work-off     (--work-mode-off) 3f/19 back to 0, then quiet again. If the
 *                  rotation stops here, leaving SDK work mode while idle is
 *                  the workaround, and this phase is its acceptance test.
 *   D spin         (--spin) command +30 deg/s for 1.5 s, zero, watch 5 s.
 *                  Post-stop creep or overshoot here sizes the loop's
 *                  compensation; the robot physically turns — give it room.
 *
 * Evidence is `attitude.yaw` + `esc.rpm` + `imu.gyro_z`, never `velocity.vgz`
 * (published-but-dead on 00.06.0521, NOTES/13 §2.3). `imu.gyro_z` is rad/s
 * per the sim cross-check (NOTES/13 §8.2); the probe reports its mean against
 * the fitted yaw slope, and agreement of the two is the unit check.
 *
 * One session per robot: stop the gateway (`npm start`) before running this —
 * the UDP client port and the vbus node are both single-owner.
 */
import fs from 'node:fs';
import { RobotLink } from '../src/robot.ts';
import { findSerialDevices } from '../src/transport.ts';

const argv = process.argv.slice(2);
const arg = (name: string, dflt: string): string => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt;
};
const flag = (name: string): boolean => argv.includes(`--${name}`);

const secs = Math.max(5, Number(arg('seconds', '30')));
const out = arg('out', '');
const serialArg = arg('serial', '');
const serialPath = serialArg === 'auto' ? (findSerialDevices()[0] ?? '') : serialArg;
if (serialArg && !serialPath) {
  console.error('--serial auto: no CDC device in /dev. Plug the USB cable, then retry.');
  process.exit(1);
}

const link = new RobotLink({
  robotIp: arg('robot', process.env.ROBOT_IP ?? '192.168.2.1'),
  connection: arg('conn', 'ap') === 'sta' ? 1 : arg('conn', 'ap') === 'rndis' ? 2 : 0,
  clientPort: Number(arg('udp-port', '10333')),
  serialPath: serialPath || undefined,
  serialBaud: Number(arg('baud', '230400')),
  busBridge: flag('bridge'),
  noMedia: true, // a probe session never arms media; --no-media skips 3f/d2 + TCP dials
  // imu is the whole point: raw gyro rates, the sensor the drift lives in.
  subscriptions: { attitude: 10, imu: 10, esc: 10, chassisMode: 2 },
});

link.on('log', (l: { level: string; msg: string }) => console.log(`  [${l.level}] ${l.msg}`));

// ------------------------------------------------------------------ samples --

type Sample = { subject: string; ts: number; data: Record<string, unknown> };
const samples: Sample[] = [];
link.on('telemetry', (t: Sample) => samples.push(t));

/** samples collected since the mark, for one subject */
const since = (mark: number, subject: string) =>
  samples.filter((s) => s.ts >= mark && s.subject === subject);

/** least-squares slope of a (possibly wrapped) degree series, deg/s */
function slope(subject: string, key: string, mark: number): { rate: number; n: number; span: number } {
  const pts: [number, number][] = [];
  let prev = 0;
  let unwrapped = 0;
  for (const s of since(mark, subject)) {
    const v = s.data[key] as number;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (pts.length) {
      let d = v - prev;
      while (d > 180) d -= 360;
      while (d < -180) d += 360;
      unwrapped += d; // only the wrap-corrected delta accumulates: the series
    } else unwrapped = v; // itself is carried forward, never re-added (2x bug)
    prev = v;
    pts.push([(s.ts - mark) / 1000, unwrapped]);
  }
  if (pts.length < 4) return { rate: NaN, n: pts.length, span: 0 };
  const n = pts.length;
  const mx = pts.reduce((a, p) => a + p[0], 0) / n;
  const my = pts.reduce((a, p) => a + p[1], 0) / n;
  let num = 0, den = 0;
  for (const [x, y] of pts) { num += (x - mx) * (y - my); den += (x - mx) ** 2; }
  return { rate: den ? num / den : NaN, n, span: pts[n - 1]![0] - pts[0]![0] };
}

/** mean + stddev of a float field, and of imu gyro_z converted to deg/s */
function stats(subject: string, key: string, mark: number, scale = 1) {
  const v = since(mark, subject).map((s) => (s.data[key] as number) * scale)
    .filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return { mean: NaN, sd: NaN, n: 0 };
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
  return { mean, sd, n: v.length };
}

/** esc: signed mean rpm per wheel (wire order RF, LF, LR, RR, user sign
 *  convention: all positive = forward) and the p95 of |rpm| overall */
function escStats(mark: number) {
  const sums = [0, 0, 0, 0], n = [0, 0, 0, 0];
  const abs: number[] = [];
  for (const s of since(mark, 'esc')) {
    const rpm = s.data.rpm as number[];
    for (let i = 0; i < 4; i++) { sums[i]! += rpm[i]!; n[i]!++; abs.push(Math.abs(rpm[i]!)); }
  }
  abs.sort((a, b) => a - b);
  return {
    perWheel: sums.map((s, i) => (n[i] ? s / n[i]! : NaN)),
    idleP95: abs.length ? abs[Math.floor(abs.length * 0.95)]! : NaN,
    n: abs.length / 4,
  };
}

const f = (v: number | undefined, d = 2) => (v === undefined || Number.isNaN(v) ? '   —' : v.toFixed(d));

function reportPhase(name: string, mark: number) {
  const yaw = slope('attitude', 'yaw', mark);
  const gyro = stats('imu', 'gyroZ', mark, 180 / Math.PI); // rad/s → deg/s
  const acc = stats('imu', 'accZ', mark);
  const esc = escStats(mark);
  const rows = {
    name, seconds: secs,
    yawRateDps: yaw.rate, yawSamples: yaw.n,
    gyroZDps: gyro.mean, gyroZSd: gyro.sd,
    accZ: acc.mean,
    escPerWheel: esc.perWheel, escIdleP95Rpm: esc.idleP95, escSamples: esc.n,
  };
  console.log(`  ${name.padEnd(12)} yaw slope ${f(rows.yawRateDps)} deg/s   `
    + `gyro_z ${f(rows.gyroZDps)} deg/s (sd ${f(rows.gyroZSd)})   `
    + `acc_z ${f(rows.accZ, 3)} g   esc p95 ${f(rows.escIdleP95Rpm, 0)} rpm`);
  console.log(`${' '.repeat(16)}esc signed mean (RF LF LR RR): `
    + rows.escPerWheel.map((w) => f(w, 1).padStart(6)).join(' '));
  return rows;
}

// ------------------------------------------------------------------- run ----

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log(`drift probe: ${secs} s per phase — robot on the floor, sticks untouched, gateway stopped`);
await link.connect();

const phases: Record<string, unknown>[] = [];

// A — quiet: the sensor's own drift, with nothing commanded at all.
console.log('\nphase A  quiet — no command sent');
let mark = Date.now();
await sleep(secs * 1000);
const A = reportPhase('quiet', mark);
phases.push(A);

// B — zero-drive: the web controller's idle state. 3f/21 (0,0,0) at 20 Hz,
// chassis still in SDK work mode (connect() armed 3f/19=1). This is where a
// heading-hold that chases its own drift shows up as wheel motion.
console.log('\nphase B  zero-drive — 3f/21 (0,0,0) at 20 Hz, SDK work mode ON');
mark = Date.now();
{
  const until = mark + secs * 1000;
  while (Date.now() < until) {
    link.drive(0, 0, 0);
    await sleep(50);
  }
}
const B = reportPhase('zero-drive', mark);
phases.push(B);

// C — work-mode-off: take the chassis out of the mode that runs the FC's yaw
// loop, then repeat the quiet measurement. Rotation gone here = the idle
// work-mode release is the fix, and this phase is its acceptance test.
if (flag('work-mode-off')) {
  console.log('\nphase C  work-off — 3f/19 = 0 (fpv), then quiet again');
  await link.setWorkMode(0).catch((e) => console.log(`  [warn] 3f/19=0: ${(e as Error).message}`));
  await sleep(1000);
  mark = Date.now();
  await sleep(secs * 1000);
  const C = reportPhase('work-off', mark);
  phases.push(C);
  await link.setWorkMode(1).catch(() => undefined); // leave the session as we found it
}

// D — spin: command a rotation, stop, and watch what the loop does after the
// command is gone. Post-stop creep in the spin direction = the loop is still
// correcting; creep back through zero and past = overshoot, a limit cycle,
// and "twitching" rather than a smooth crawl.
if (flag('spin')) {
  console.log('\nphase D  spin — +30 deg/s for 1.5 s, then zero, then watch');
  const until = Date.now() + 1500;
  while (Date.now() < until) {
    link.drive(0, 0, 30);
    await sleep(50);
  }
  link.drive(0, 0, 0);
  mark = Date.now();
  await sleep(5000);
  const D = reportPhase('post-spin', mark);
  phases.push(D);
}

link.stopAll();
await sleep(300);

// ------------------------------------------------------------- verdict ------

const drift = A.yawRateDps;
const chase = B.yawRateDps;
const escB = (B.escPerWheel as number[]).map((w) => Math.abs(w));
const wheelsBusy = Math.max(...escB) > Math.max(20, (A.escIdleP95Rpm as number) * 2);

console.log('\nverdict');
if (Number.isFinite(drift) && Math.abs(drift) > 0.3)
  console.log(`  sensor drift: attitude.yaw slides at ${f(drift)} deg/s with nothing commanded `
    + `(SDK work mode; the pushed imu.gyro_z reads ~0 there — the raw bias, ${f(A.gyroZDps)} deg/s, `
    + 'shows up only in the work-off phase, VERIFIED 2026-11-30)');
else
  console.log('  sensor drift: attitude.yaw is steady in phase A — this unit shows no measurable zero-rate drift');

if (Number.isFinite(chase) && Number.isFinite(drift) && Math.abs(drift) > 0.3) {
  if (Math.abs(chase) < Math.abs(drift) * 0.4 && wheelsBusy)
    console.log('  heading hold: CONFIRMED — with z=0 commanded the yaw reading holds while the wheels '
      + 'keep a signed pattern: the FC is rotating the robot to chase its own drifting estimate. '
      + 'That is the CCW creep. Rerun with --work-mode-off to test the idle-release workaround.');
  else if (Math.abs(chase - drift) < Math.abs(drift) * 0.4 && !wheelsBusy)
    console.log('  heading hold: not active — yaw keeps sliding at the phase-A rate and the wheels stay idle. '
      + 'The robot is not chasing the drift; look at the client end (gamepad calibration).');
  else
    console.log('  heading hold: inconclusive from these numbers — check the signed esc means against the '
      + 'CCW pattern (RF/LF/LR/RR = + - - +) and rerun longer.');
}

// the raw bias lives in the work-off phase's gyro mean (SDK mode pushes a
// looped signal, not the raw gyro) — take the worst magnitude seen anywhere
const gyroBias = Math.max(...phases.map((p) => Math.abs(p.gyroZDps as number)).filter(Number.isFinite));
const zFloor = Math.max(2, Math.ceil(gyroBias * 2));
console.log(`  suggested command floor: --drive-deadzone-z ${zFloor} (deg/s) — twice the measured gyro bias (${f(gyroBias)}), `
  + 'and never below 2; anything smaller is indistinguishable from drift on the wire');
console.log(`  suggested motion threshold: esc |rpm| > ${Math.max(20, Math.ceil(A.escIdleP95Rpm as number) * 2)} `
  + '(twice the idle p95) before calling the robot moved');

if (out) {
  fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), secs, phases, samples }, null, 2));
  console.log(`\nsamples written: ${out} (${samples.length} rows)`);
}

link.close(); // zeroes anything latched, unsubscribes, drops SDK mode
process.exit(0);
