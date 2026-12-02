/**
 * Hardware check: drive SwV2Link on its own, without a browser or a portal.
 *
 *   node tools/live-swv2.ts 192.168.1.172 [seconds] [ackHz] [out.h264]
 *                                   record the Annex-B it reassembles; decode the
 *                                   result with the research repo's
 *                                   `tools/sw_v2_client.py --analyze`
 *   node tools/live-swv2.ts 192.168.1.172 --drive [--hold 4] [--settle 4]
 *                                   drive the app's own SPECIAL/RM_CONTROL stick frame through
 *                                   one axis per phase and print what went out
 *
 * The drive run is a calibration, not a demo, so it follows the rules the research
 * repo measured with (NOTES/14 §1.9): one axis at a time, a settle gap between
 * phases so the motion can be attributed to one channel, and travel held to ~0.6
 * of full scale (≈ ±400 of ±660). Full travel is unwalkable and too fast to judge
 * by eye — on a normal room floor use `--travel 0.25`. Every phase prints its
 * payload hex, which is the same string `sw_v2_client.py --drive` prints, so the
 * two can be compared byte for byte.
 *
 * Each phase also prints what the robot reported back. Two subscriptions ride
 * `48/08`: the 62-byte motion push carries position (m) and velocity (m/s) at
 * **1 Hz**, the frequency its subscription asks for, so `--hold 4` or more is what
 * makes those numbers worth reading — at 2 s a phase holds ~2 samples. The 11-byte
 * push is `gimbal_pos` at **10 Hz**, so the same 2 s hold is ~20 angle samples, and
 * it is the field the pitch phases command directly. Judge the result by what the
 * robot does during the announced phase and nothing afterwards — the velocity
 * estimate keeps drifting for seconds after a stop, so peak values across a whole
 * run say nothing.
 */
import { createWriteStream } from 'node:fs';
import { STICK_TRAVEL, stickPack, sticksFromVector, type GimbalPosition, type MotionReport, type MotionVector } from '@rmw/core';
import { SwV2Link } from '../src/swv2.ts';

const argv = process.argv.slice(2);
/** flags that take no value, so the next word stays positional */
const BOOL_FLAGS = new Set(['--drive']);
const positional: string[] = [];
const given = new Map<string, string>();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (BOOL_FLAGS.has(a)) continue;
  if (a.startsWith('--')) {
    const next = argv[i + 1];
    given.set(a.slice(2), next && !next.startsWith('--') ? (i++, next) : '');
    continue;
  }
  positional.push(a);
}
const flag = (name: string) => argv.includes(`--${name}`);
const opt = (name: string, dflt: string) => given.get(name) || dflt;

const ip = positional[0] ?? '192.168.1.172';
const secs = Number(positional[1] ?? 20);
const ackHz = Number(positional[2] ?? 10);
const out = positional[3] ?? '/tmp/live.h264';

/**
 * What full stick travel stands for. Defaults are the SDK command maxima = full
 * authority; the phases below are fractions of it, so lowering this lowers
 * everything. It is also passed to the link, so the payloads printed here are the
 * payloads the link sends.
 */
const SCALE = {
  xy: Number(opt('scale-xy', '3.5')),
  z: Number(opt('scale-z', '600')),
  pitch: Number(opt('scale-pitch', '540')),
};
const HOLD = Number(opt('hold', '4'));
const SETTLE = Number(opt('settle', '4'));
/** 0.6 of full travel = ±396 of ±660: fast enough to see, slow enough to judge. */
const TRAVEL = Number(opt('travel', '0.6'));

const link = new SwV2Link({ robotIp: ip, ackHz, stickScale: SCALE });
link.on('log', (e: { level: string; msg: string }) => console.log(`[${e.level}]`, e.msg));
link.on('state', (s: unknown) => console.log('[state]', JSON.stringify(s)));

if (flag('drive')) {
  // One axis per phase, neutral in between. Order matters: the yaw pair is last of
  // the chassis set because a rotation leaves the robot pointing somewhere new and
  // every later phase is then judged from a new heading.
  const phases: [string, MotionVector][] = [
    ['forward', { vx: TRAVEL * SCALE.xy }],
    ['reverse', { vx: -TRAVEL * SCALE.xy }],
    ['strafe left', { vy: TRAVEL * SCALE.xy }],
    ['strafe right', { vy: -TRAVEL * SCALE.xy }],
    ['yaw cw', { wz: -TRAVEL * SCALE.z }],
    ['yaw ccw', { wz: TRAVEL * SCALE.z }],
    ['pitch up', { pitch: TRAVEL * SCALE.pitch }],
    ['pitch down', { pitch: -TRAVEL * SCALE.pitch }],
  ];
  await link.start();
  console.log(`session open on ${ip}:10607 — ${phases.length} phases, ${HOLD}s hold, ${SETTLE}s settle`);
  console.log(`travel ${TRAVEL} of full scale = ±${Math.round(TRAVEL * STICK_TRAVEL)} counts, `
    + `scale ${SCALE.xy} m/s / ${SCALE.z} deg/s / ${SCALE.pitch} deg/s`);
  // 48/08 motion reports arrive at the 1 Hz the subscription asked for, so a
  // 2 s hold yields ~2 samples: enough to say "this phase moved the robot", not
  // enough to fit a gain. Pass --hold 4 or more when the numbers are the point.
  const motion: MotionReport[] = [];
  link.on('motion', (m: MotionReport) => motion.push(m));
  // The 11-byte 48/08 push is gimbal_pos at 10 Hz, so a 2 s hold is ~20 angle
  // samples instead of ~2. It is the only fast feedback on the wire, and the
  // pitch phases below are judged by it, not by the 1 Hz position estimate.
  const gimbal: GimbalPosition[] = [];
  link.on('gimbal', (g: GimbalPosition) => gimbal.push(g));
  const f2 = (n: number) => n.toFixed(2);
  let i = 0;
  for (const [label, v] of phases) {
    const ch = sticksFromVector(v, SCALE);
    const from = motion.length;
    const gFrom = gimbal.length;
    process.stdout.write('\x07'); // bell: the phase boundary should be obvious without watching the terminal
    console.log(`>>> ${++i}/${phases.length}  ${label.padEnd(12)} ${HOLD}s   `
      + `ch ${Object.entries(ch).map(([k, n]) => `${k}=${n}`).join(' ') || 'centred'}   `
      + `[${Buffer.from(stickPack(ch, 3)).toString('hex')}]`);
    link.drive(v.vx ?? 0, v.vy ?? 0, v.wz ?? 0);
    link.gimbalSpeed(v.pitch ?? 0);
    await new Promise((r) => setTimeout(r, HOLD * 1000));
    link.stopAll();
    await new Promise((r) => setTimeout(r, SETTLE * 1000));
    const win = motion.slice(from);
    if (!win.length) {
      console.log('      48/08: no motion report in this window');
      continue;
    }
    const first = win[0]!;
    const last = win[win.length - 1]!;
    const peak = (pick: (m: MotionReport) => { x: number; y: number }) =>
      Math.max(...win.map((m) => Math.max(Math.abs(pick(m).x), Math.abs(pick(m).y))));
    console.log(`      48/08 x${win.length}  pos Δ ${f2(last.position.x - first.position.x)} `
      + `${f2(last.position.y - first.position.y)} m   peak |v| ${f2(peak((m) => m.velocityGround))} m/s `
      + `ground, ${f2(peak((m) => m.velocityBody))} m/s body`);
    const gwin = gimbal.slice(gFrom);
    if (gwin.length) {
      const g1 = gwin[0]!;
      const g2 = gwin[gwin.length - 1]!;
      const span = (pick: (g: GimbalPosition) => number) => {
        const vals = gwin.map(pick);
        return Math.max(...vals) - Math.min(...vals);
      };
      console.log(`      gimbal_pos x${gwin.length}  pitch ${f2(g1.pitchCur)} -> ${f2(g2.pitchCur)} deg `
        + `(Δ ${f2(g2.pitchCur - g1.pitchCur)}, span ${f2(span((g) => g.pitchCur))})   `
        + `yaw ${f2(g1.yawCur)} -> ${f2(g2.yawCur)} (span ${f2(span((g) => g.yawCur))})   `
        + `chassis yaw ${f2(g1.yawGround)} -> ${f2(g2.yawGround)}`);
    }
  }
  const s = link.stats;
  link.stop();
  console.log(`done: ${s.sticks} stick frames sent, ${s.acks} acks, ${s.rxStream} stream packets, `
    + `${s.videoBytes}B video, ${motion.length} motion reports — the robot should be standing `
    + 'still and level');
  if (!motion.length)
    console.log('note: no 62-byte 48/08 push at all, so nothing here is measured — check the '
      + 'arm sequence subscribed (48/01 + 48/03, NOTES/14 §1.10)');
  process.exit(0);
}

const sink = createWriteStream(out);
let bytes = 0;
link.on('video', (b: Buffer) => {
  bytes += b.length;
  sink.write(b);
});
link.on('duml', (f: unknown) => console.log('[duml]', JSON.stringify(f).slice(0, 160)));
await link.start();
await new Promise((r) => setTimeout(r, secs * 1000));
const s = link.stats;
link.stop();
sink.end();
console.log(
  `rx ${s.rx} stream ${s.rxStream} video ${s.videoBytes}B (wrote ${bytes}B) ` +
    `acks ${s.acks} sticks ${s.sticks} credit ${s.credit}`,
);
