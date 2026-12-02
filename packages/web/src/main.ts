/**
 * Portal app: wires the gateway connection, video/audio pipelines, input
 * controller, telemetry HUD, and every control panel.
 */
import './styles.css';
import { GatewayConn, type Actuation, type ServerMsg } from './conn.ts';
import { VideoPipeline, AudioPipeline } from './video.ts';
import { InputController } from './input.ts';
import { calibratePad, clearPadCalib, describePadCalib, livePad, savePadCalib } from './padcal.ts';
import { DEFAULT_PADMAP, PAD_ACTIONS, PAD_BUTTONS, savePadMap, type PadAction } from './padmap.ts';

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
  // The 10607 session's own feedback, when the gateway is driving over UDP 10607.
  // `swv2_gimbal` is the 10 Hz push — the only fast telemetry on that transport —
  // so it is what a stick-travel calibration is actually read from.
  const gm = telemetry.swv2_gimbal;
  if (gm) lines.push(`10607 gimbal pitch ${gm.pitchCur.toFixed(1)}°  yaw ${gm.yawCur.toFixed(1)}°  `
    + `chassis ${gm.yawGround.toFixed(1)}°`);
  const sm = telemetry.swv2_motion;
  if (sm) lines.push(`10607 pos ${sm.position.x.toFixed(2)}, ${sm.position.y.toFixed(2)} m  `
    + `vel ${sm.velocityGround.x.toFixed(2)}, ${sm.velocityGround.y.toFixed(2)} m/s`);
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
  renderPadReadout();
}
setInterval(renderHud, 100);

// A live view of the raw drive axes is how a drifting stick gets *seen* rather
// than guessed at: with the pad at rest these numbers should all be 0.00.
function renderPadReadout(): void {
  const el = $<HTMLDivElement>('pad-readout');
  const pad = livePad();
  if (!pad) { el.textContent = 'no pad'; return; }
  const cal = input.padCalib;
  const at = (i: number) => {
    const v = (pad.axes[i] ?? 0) - (cal?.offsets[i] ?? 0);
    return v.toFixed(3);
  };
  el.textContent = `pad raw+offset  L ${at(1)} · ${at(0)}   R ${at(3)} (turn)   dz ${cal ? cal.deadzone.toFixed(2) : '0.12'}`;
}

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

// The `robot` pill is the SDK session, and on current firmware that session can
// never come up — the robot binds no SDK port at all. So it says nothing about
// whether the drive keys do anything. This pill answers the question that
// matters: which transport a command will ride, right now.
let actuation: Actuation = 'none';
function renderActuation(): void {
  const el = $<HTMLSpanElement>('actuation-status');
  el.textContent = actuation === 'sdk' ? 'drive · sdk'
    : actuation === 'swv2' ? 'drive · 10607' : 'no control path';
  el.className = `pill ${actuation === 'none' ? 'off' : 'on'}`;
}

// -------------------------------------------------------------- messages -----

conn.onOpen = () => {
  $<HTMLSpanElement>('gw-status').className = 'pill on';
  log('info', 'gateway connected');
  // the gateway defaults every socket to telemetry-on; a saved "off" has to be
  // re-asserted on every (re)connect, or the stream silently comes back
  if (localStorage.getItem('rmw.telemetry.v1') === 'off') conn.send({ c: 'telemetry', on: false });
};
conn.onClose = () => {
  $<HTMLSpanElement>('gw-status').className = 'pill off';
  log('warn', 'gateway disconnected');
};
conn.onVideo = (chunk) => video.push(chunk);
conn.onAudio = (pcm) => audio.push(pcm);
conn.onJson = (m: ServerMsg) => {
  switch (m.t) {
    case 'hello':
      log('info', `gateway → robot ${m.robot.ip}`);
      actuation = m.actuation ?? 'none';
      renderActuation();
      if (actuation === 'none')
        log('warn', 'no actuation path: the SDK session is down and the 10607 stick stream is not open');
      break;
    case 'actuation':
      if (m.via !== actuation)
        log(m.via === 'none' ? 'warn' : 'info', m.via === 'sdk' ? 'commands go via the SDK session'
          : m.via === 'swv2' ? 'commands go via the app stick frame on UDP 10607'
            : 'no actuation path — commands are dropped');
      actuation = m.via;
      renderActuation();
      break;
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

$btn('suspend-toggle').addEventListener('click', () => {
  input.toggleSuspend();
  $btn('suspend-toggle').classList.toggle('active', input.gimbalSuspended);
});

document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((b) =>
  b.addEventListener('click', () => {
    const act = b.dataset['act'];
    if (act === 'stop') input.emergency();
    else if (act === 'recenter') conn.send({ c: 'gimbal_recenter', speed: input.gimbalSpeed });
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
    conn.send({ c: 'gimbal_goto', yaw, pitch, speed: input.gimbalSpeed });
  }));

$btn('fire-gel').addEventListener('click', () => input.fire('gel'));
$btn('fire-ir').addEventListener('click', () => input.fire('ir'));

$<HTMLSelectElement>('mode-select').addEventListener('change', (e) =>
  conn.send({ c: 'mode', mode: Number((e.target as HTMLSelectElement).value) }));

// Speed settings persist between sessions: the sliders are the tuning surface,
// and nobody wants to re-dial them after a refresh. v2: the v1 turret default
// (45 °/s) was far too slow — the wire takes up to 540 — so the key is bumped
// and old saves are dropped rather than pinning everyone back to 45.
const SPEED_KEY = 'rmw.speed.v2';
const speedSliders: Array<[string, (v: number) => void]> = [
  ['speed-limit', (v) => (input.speedLimit = v)],
  ['turn-rate', (v) => (input.turnRate = v)],
  ['min-wz', (v) => (input.minWz = v)],
  ['gimbal-speed', (v) => (input.gimbalSpeed = v)],
  ['boost-factor', (v) => (input.boostFactor = v)],
];
try {
  const saved = JSON.parse(localStorage.getItem(SPEED_KEY) ?? '{}') as Record<string, number>;
  for (const [id, set] of speedSliders) {
    const v = Number(saved[id]);
    if (Number.isFinite(v)) { set(v); $<HTMLInputElement>(id).value = String(v); }
  }
} catch { /* first run */ }
const saveSpeed = () => {
  try {
    localStorage.setItem(SPEED_KEY, JSON.stringify({
      'speed-limit': input.speedLimit, 'turn-rate': input.turnRate,
      'min-wz': input.minWz, 'gimbal-speed': input.gimbalSpeed,
      'boost-factor': input.boostFactor,
    }));
  } catch { /* private mode */ }
};
for (const [id, set] of speedSliders)
  $<HTMLInputElement>(id).addEventListener('input', (e) => {
    set(Number((e.target as HTMLInputElement).value));
    saveSpeed();
  });

// Right-stick mode indicator: the driver must know which job the stick has.
const stickReadout = $<HTMLDivElement>('stick-mode-readout');
const renderStickMode = () => {
  stickReadout.textContent = input.stickTurret
    ? 'right stick: TURRET yaw/pitch — T or the mapped button swaps back to turn'
    : 'right stick: chassis turn — T or a mapped button swaps it to turret';
};
renderStickMode();

// ------------------------------------------------------- gamepad calibration --

const calibReadout = $<HTMLDivElement>('pad-calib-readout');
const dzSlider = $<HTMLInputElement>('pad-deadzone');

function renderCalib(): void {
  const c = input.padCalib;
  calibReadout.textContent = c ? describePadCalib(c) : 'no calibration stored — fixed 0.12 deadzone';
  dzSlider.value = String(c?.deadzone ?? 0.12);
}

async function runPadCalibration(): Promise<void> {
  const btn = $btn('pad-calibrate');
  if (document.visibilityState === 'hidden' || btn.disabled) return; // sampler would measure throttling
  btn.disabled = true;
  try {
    const c = await calibratePad(5, (s) => { btn.textContent = `calibrating… ${s.toFixed(1)} s — hands off`; });
    input.padCalib = c;
    savePadCalib(c);
    log('info', `pad calibrated: ${describePadCalib(c)}`);
    renderCalib();
  } catch (e) {
    log('warn', `calibration failed: ${(e as Error).message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'calibrate — 5 s, sticks at rest';
  }
}

$btn('pad-calibrate').addEventListener('click', () => void runPadCalibration());

$btn('pad-calib-clear').addEventListener('click', () => {
  clearPadCalib();
  input.padCalib = null;
  renderCalib();
  log('info', 'pad calibration cleared — back to the fixed 0.12 deadzone');
});

dzSlider.addEventListener('input', () => {
  const dz = Number(dzSlider.value);
  // Slider override without a measurement: keep any measured offsets, just
  // move the threshold. This is the manual "min values" control.
  input.padCalib = { offsets: input.padCalib?.offsets ?? [], deadzone: dz, padId: input.padCalib?.padId, at: input.padCalib?.at };
  savePadCalib(input.padCalib);
  calibReadout.textContent = `deadzone ${dz.toFixed(2)} (manual)`;
});

renderCalib();

// ---------------------------------------------------------- pad button map --

function renderPadMap(): void {
  const box = $<HTMLDivElement>('pad-map');
  box.textContent = '';
  for (const b of PAD_BUTTONS) {
    const row = document.createElement('label');
    row.className = 'pad-map-row';
    const name = document.createElement('span');
    name.textContent = b.label;
    const sel = document.createElement('select');
    for (const a of PAD_ACTIONS) {
      const o = document.createElement('option');
      o.value = a.id; o.textContent = a.label;
      sel.appendChild(o);
    }
    sel.value = input.padMap[b.index] ?? 'none';
    sel.addEventListener('change', () => {
      input.padMap[b.index] = sel.value as PadAction;
      savePadMap(input.padMap);
      log('info', `${b.label} → ${sel.value}`);
    });
    row.append(name, sel);
    box.appendChild(row);
  }
}
renderPadMap();

$btn('pad-map-reset').addEventListener('click', () => {
  input.padMap = { ...DEFAULT_PADMAP };
  savePadMap(input.padMap);
  renderPadMap();
  log('info', 'pad map reset to defaults');
});

// Pad-mapped actions that the portal also shows as buttons: keep the UI honest.
input.onPadAction = (a) => {
  if (a === 'calibrate') { log('info', 'pad calibration started from pad button'); void runPadCalibration(); }
  else if (a === 'suspend') {
    $btn('suspend-toggle').classList.toggle('active', input.gimbalSuspended);
    log('info', `turret suspend → ${input.gimbalSuspended ? 'on' : 'off'}`);
  } else if (a === 'boost') log('info', `boost → ${input.padBoost ? `on ×${input.boostFactor}` : 'off'}`);
  else if (a === 'stick_mode') {
    renderStickMode();
    log('info', `right stick → ${input.stickTurret ? 'turret' : 'chassis turn'}`);
  }
};

// ------------------------------------------------------- layout / telemetry --

// Panel show/hide, persisted: the right column is long, and a driver who only
// uses pad + drive wants the rest out of the way.
const LAYOUT_KEY = 'rmw.layout.v1';
const PANELS: Array<[string, string]> = [
  ['movement-panel', 'Movement'], ['drive-panel', 'Drive'], ['pad-panel', 'Gamepad'],
  ['padmap-panel', 'Pad buttons'], ['turret-panel', 'Turret'], ['shooter-panel', 'Shooter'],
  ['led-panel', 'Chassis LEDs'], ['sensors-panel', 'Sensors'], ['log-panel', 'Log'],
];
let hiddenPanels: Record<string, boolean> = {};
try { hiddenPanels = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as Record<string, boolean>; } catch { /* first run */ }
const layoutBox = $<HTMLDivElement>('layout-toggles');
for (const [id, label] of PANELS) {
  const row = document.createElement('label');
  row.className = 'check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = !hiddenPanels[id];
  $<HTMLElement>(id).hidden = !!hiddenPanels[id];
  cb.addEventListener('change', () => {
    $<HTMLElement>(id).hidden = !cb.checked;
    hiddenPanels[id] = !cb.checked;
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(hiddenPanels)); } catch { /* private mode */ }
  });
  row.append(cb, document.createTextNode(` ${label}`));
  layoutBox.appendChild(row);
}

// Telemetry stream switch: the gateway stops fanning ~10 Hz of sensor JSON to
// this socket. The robot-side subscriptions stay (the gateway needs them), so
// this is a wire/bandwidth switch for the browser, not a robot-side change.
const TELE_KEY = 'rmw.telemetry.v1';
const teleToggle = $<HTMLInputElement>('telemetry-toggle');
teleToggle.checked = localStorage.getItem(TELE_KEY) !== 'off';
teleToggle.addEventListener('change', () => {
  conn.send({ c: 'telemetry', on: teleToggle.checked });
  try { localStorage.setItem(TELE_KEY, teleToggle.checked ? 'on' : 'off'); } catch { /* private mode */ }
  if (!teleToggle.checked) for (const k of Object.keys(telemetry)) delete telemetry[k];
  log('info', `telemetry stream ${teleToggle.checked ? 'on' : 'off'}`);
});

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
