/**
 * Portal app: wires the gateway connection, video/audio pipelines, input
 * controller, telemetry HUD, and every control panel.
 */
import './styles.css';
import { GatewayConn, type ServerMsg } from './conn.ts';
import { VideoPipeline, AudioPipeline } from './video.ts';
import { InputController } from './input.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const $btn = (id: string) => $<HTMLButtonElement>(id);

// ------------------------------------------------------------------ state ---

const conn = new GatewayConn();
const canvas = $<HTMLCanvasElement>('video');
const video = new VideoPipeline(canvas, (m) => log('warn', m),
  // this stream carries no IDR, so a decoder that restarts has to be handed the
  // gateway's seed — it will never see a key chunk from the robot itself
  () => conn.send({ c: 'video_seed' }));
const audio = new AudioPipeline();
const input = new InputController((c) => conn.send(c));

const telemetry: Record<string, any> = {};
let robotState: Record<string, unknown> = {};
let videoWasOn = false;

// -------------------------------------------------------------------- log ---

const logEl = $<HTMLPreElement>('log');
function log(level: string, msg: string): void {
  const line = `[${new Date().toLocaleTimeString()}] ${level}: ${msg}`;
  logEl.textContent = (logEl.textContent?.split('\n').slice(-120).join('\n') + '\n' + line).trimStart();
  logEl.scrollTop = logEl.scrollHeight;
}

// ------------------------------------------------------------- telemetry ----

const hud = $<HTMLDivElement>('hud');
function renderHud(): void {
  const a = telemetry.attitude, v = telemetry.velocity, g = telemetry.gimbalPos, b = telemetry.battery;
  const lines: string[] = [];
  if (a) lines.push(`yaw ${a.yaw.toFixed(1)}°  pitch ${a.pitch.toFixed(1)}°  roll ${a.roll.toFixed(1)}°`);
  // no ω here: `velocity.vgz` is a published-but-dead field on fw 00.06.0521 —
  // it read 0.0 through a burst that turned the robot 105°. A HUD value that is
  // always zero is worse than no value, and the commanded vector is already in
  // the drive readout below.
  if (v) lines.push(`vel ${v.vbx.toFixed(2)}, ${v.vby.toFixed(2)} m/s`);
  if (g) lines.push(`turret yaw ${g.yaw.toFixed(1)}°  pitch ${g.pitch.toFixed(1)}°`);
  if (b) lines.push(`battery ${b.percent}%  ${(b.temperature / 10).toFixed(1)}°C`);
  const t = telemetry.tof;
  if (t) lines.push(`tof ${t.sensors.map((s: any) => `${(s.distanceMm / 100).toFixed(2)}m`).join(' · ')}`);
  lines.push(`${video.framesDecoded} frames${video.gaps ? ` · ${video.gaps} gap(s)` : ''}`
    + `${video.decodeErrors ? ` · ${video.decodeErrors} decoder error(s)` : ''}`
    + `${video.seedsRequested ? ` · ${video.seedsRequested} seed(s) requested` : ''}`
    + `${video.paramSwitches ? ` · sets switched in-band ×${video.paramSwitches}` : ''}`
    + `${video.rejected ? ` · ${video.rejected} chunk(s) refused by the browser` : ''}`);
  hud.textContent = lines.join('\n');

  if (b) $<HTMLSpanElement>('battery').textContent = `🔋 ${b.percent}%`;
  if (g) $<HTMLDivElement>('gimbal-readout').textContent = `yaw ${g.yaw.toFixed(1)}° · pitch ${g.pitch.toFixed(1)}°`;
  if (t) $<HTMLDivElement>('tof-readout').textContent =
    `TOF ${t.sensors.map((s: any) => (s.distanceMm / 100).toFixed(2) + 'm').join(' · ')}`;
  if (a) $<HTMLDivElement>('attitude-readout').textContent =
    `attitude yaw ${a.yaw.toFixed(1)}° pitch ${a.pitch.toFixed(1)}° roll ${a.roll.toFixed(1)}°`;
  const d = input.driveVector;
  $<HTMLDivElement>('drive-readout').textContent = `${d[0].toFixed(2)} · ${d[1].toFixed(2)} m/s · ${d[2].toFixed(0)} °/s`;
}
setInterval(renderHud, 100);

let fpsMark = performance.now(), fpsFrames = 0;
setInterval(() => {
  const now = performance.now();
  const fps = ((video.framesDecoded - fpsFrames) / (now - fpsMark)) * 1000;
  $<HTMLSpanElement>('fps').textContent = fps > 0.5 ? `${fps.toFixed(0)} fps` : '';
  fpsMark = now; fpsFrames = video.framesDecoded;
}, 1000);

// ------------------------------------------------------------------ state ----

function renderState(): void {
  const rs = $<HTMLSpanElement>('robot-status');
  const connected = !!robotState.connected;
  rs.className = `pill ${connected ? 'on' : 'off'}`;
  rs.textContent = connected ? 'robot' : 'robot';
  const id = $<HTMLSpanElement>('robot-id');
  id.textContent = [robotState.sn, robotState.version].filter(Boolean).join(' · ');
  const vt = $btn('video-toggle');
  vt.textContent = robotState.video ? 'stop video' : 'start video';
  vt.classList.toggle('active', !!robotState.video);
  const at = $btn('audio-toggle');
  at.classList.toggle('active', !!robotState.audio);
  // Reset only when video *turns* on. Doing it on every state message would wipe
  // the parser's SPS/PPS and the decoder over and over, and this stream's only
  // key chunks arrive every 1.8 s — the canvas would never get a frame.
  if (robotState.video && !videoWasOn) video.reset();
  videoWasOn = !!robotState.video;
}

// -------------------------------------------------------------- messages -----

conn.onOpen = () => {
  $<HTMLSpanElement>('gw-status').className = 'pill on';
  log('info', 'gateway connected');
};
conn.onClose = () => {
  $<HTMLSpanElement>('gw-status').className = 'pill off';
  log('warn', 'gateway disconnected');
};
conn.onVideo = (chunk) => video.push(chunk);
conn.onAudio = (pcm) => audio.push(pcm);
conn.onJson = (m: ServerMsg) => {
  switch (m.t) {
    case 'hello': log('info', `gateway → robot ${m.robot.ip}`); break;
    case 'state': robotState = { ...robotState, ...m }; renderState(); break;
    case 'telemetry': telemetry[m.subject] = m.data; break;
    case 'log': log(m.level, m.msg); break;
    case 'action': log('info', `action ${m.opcode}`); break;
    case 'hit': log('info', `hit ${m.opcode}`); break;
    case 'video_gap':
      // the gateway already logged the detail; here just drop the poisoned NAL and
      // surface a count, so artifacts have a reason instead of looking random
      video.markGap();
      if (video.gaps === 1 || video.gaps % 20 === 0)
        log('warn', `10607 dropped ${video.gaps} packet(s) — expect brief artifacts`);
      break;
    case 'result': if (!m.ok && m.msg) log('warn', m.msg); break;
  }
};

// ---------------------------------------------------------------- controls ---

$btn('estop').addEventListener('click', () => { input.emergency(); log('warn', 'E-STOP'); });

// A hidden tab cannot maintain the 20 Hz keepalive (browsers throttle background
// timers), so it stops the robot and stops accepting input. Say so: a portal that
// silently ignores the keyboard is indistinguishable from a robot that will not move.
const pausedPill = $<HTMLSpanElement>('input-paused');
input.onPause = (live) => {
  pausedPill.hidden = live;
  log(live ? 'info' : 'warn', live ? 'input live again — tab in foreground'
    : 'input paused: tab is in the background, robot stopped and keepalive released');
};
$btn('video-toggle').addEventListener('click', () =>
  conn.send({ c: 'video', on: !robotState.video, res: $<HTMLSelectElement>('video-res').value }));
$btn('audio-toggle').addEventListener('click', () => {
  const on = !robotState.audio;
  if (on) audio.start(); else audio.stop();
  conn.send({ c: 'audio', on });
});
$btn('photo-btn').addEventListener('click', () => conn.send({ c: 'photo' }));

$btn('suspend-toggle').addEventListener('click', (e) => {
  const on = !$btn('suspend-toggle').classList.contains('active');
  $btn('suspend-toggle').classList.toggle('active', on);
  conn.send({ c: 'gimbal_suspend', on });
  void e;
});

document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) =>
  b.addEventListener('click', () => {
    const act = b.dataset['act'];
    if (act === 'stop') input.emergency();
    else if (act === 'recenter') conn.send({ c: 'gimbal_recenter', speed: 120 });
    else if (act === 'gun-led') {
      const c = hex($<HTMLInputElement>('gun-color').value);
      conn.send({ c: 'gun_led', r: c[0], g: c[1], b: c[2], effect: 1 });
    } else if (act === 'led') {
      const c = hex($<HTMLInputElement>('led-color').value);
      conn.send({
        c: 'led', compMask: 0x3f, ledMask: 0xff,
        effect: Number($<HTMLSelectElement>('led-effect').value),
        r: c[0], g: c[1], b: c[2],
      });
    }
  }));

document.querySelectorAll<HTMLButtonElement>('[data-goto]').forEach((b) =>
  b.addEventListener('click', () => {
    const [yaw, pitch] = b.dataset['goto']!.split(',').map(Number);
    conn.send({ c: 'gimbal_goto', yaw, pitch, speed: 120 });
  }));

$btn('fire-gel').addEventListener('click', () => input.fire('gel'));
$btn('fire-ir').addEventListener('click', () => input.fire('ir'));

$<HTMLSelectElement>('mode-select').addEventListener('change', (e) =>
  conn.send({ c: 'mode', mode: Number((e.target as HTMLSelectElement).value) }));

$<HTMLInputElement>('speed-limit').addEventListener('input', (e) =>
  (input.speedLimit = Number((e.target as HTMLInputElement).value)));

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  conn.send({ c: 'zoom', value: e.deltaY > 0 ? -1 : 1 });
});

const hex = (s: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16)) as [number, number, number];

// ------------------------------------------------------------------- boot ----

if (!video.supported) {
  log('warn', 'WebCodecs unavailable — use Chrome/Edge/Safari 26+ or enable the flag');
}
input.attach(canvas);
conn.connect();
log('info', 'portal ready');
