/**
 * Gamepad drift calibration — the client half of the twitch investigation
 * (dji_robomaster_re NOTES/17).
 *
 * A stick at rest is not exactly zero. The portal used to hard-code one
 * deadzone (0.12) for every pad on every axis, and a worn stick biased past
 * it sends a small non-zero yaw at 20 Hz forever — a healthy keepalive, so
 * the gateway's staleness failsafe never fires and the robot just turns.
 *
 * This measures the pad instead of guessing: sample the raw axes while the
 * pad lies untouched, take the mean as the per-axis bias (offset), take the
 * worst residual excursion as the noise floor, and derive a deadzone that
 * sits above both. The result persists in localStorage and `input.ts`
 * applies it: subtract the offset, then apply the deadzone.
 */
export interface PadCalib {
  /** per-axis bias to subtract before the deadzone, raw Gamepad API order */
  offsets: number[];
  /** per-axis threshold after offset removal */
  deadzone: number;
  /** what was measured, for the readout */
  axes?: { bias: number; noise: number; worst: number }[];
  padId?: string;
  at?: string;
}

const KEY = 'rmw.pad.calib';

export function loadPadCalib(): PadCalib | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as PadCalib;
    return Array.isArray(c.offsets) && typeof c.deadzone === 'number' ? c : null;
  } catch {
    return null;
  }
}

export function savePadCalib(c: PadCalib): void {
  try { localStorage.setItem(KEY, JSON.stringify(c)); } catch { /* private mode */ }
}

export function clearPadCalib(): void {
  try { localStorage.removeItem(KEY); } catch { /* private mode */ }
}

/** the connected pad the portal drives — same pick rule as input.ts */
export function livePad(): Gamepad | null {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  for (const p of pads) if (p && p.connected) return p;
  return null;
}

/**
 * Sample the pad at rest for `seconds` and turn the samples into a
 * calibration. Throws if no pad is connected. The caller must keep the tab
 * visible — a throttled background sampler measures the throttle, not the
 * stick.
 */
export async function calibratePad(
  seconds = 5,
  onProgress?: (elapsedS: number, samples: number) => void
): Promise<PadCalib> {
  const pad = livePad();
  if (!pad) throw new Error('no gamepad connected');
  const n = pad.axes.length;
  const values: number[][] = Array.from({ length: n }, () => []);
  const t0 = performance.now();
  await new Promise<void>((resolve) => {
    const tick = () => {
      const p = livePad();
      const now = performance.now();
      if (p) p.axes.forEach((v, i) => values[i]!.push(v));
      onProgress?.((now - t0) / 1000, values[0]!.length);
      if (now - t0 >= seconds * 1000) resolve();
      else requestAnimationFrame(tick);
    };
    tick();
  });
  const axes = values.map((v) => {
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
    const worst = Math.max(...v.map((x) => Math.abs(x - mean)));
    return { bias: mean, noise: sd, worst };
  });
  // Deadzone above the worst excursion seen at rest, with a margin for noise
  // the 5 s window did not cover — and never below the old hard-coded 0.12.
  const deadzone = Math.min(0.5, Math.max(0.12,
    Math.ceil(Math.max(...axes.map((a) => a.worst + 3 * a.noise)) * 100) / 100 + 0.02));
  return {
    offsets: axes.map((a) => a.bias),
    deadzone,
    axes,
    padId: pad.id,
    at: new Date().toISOString(),
  };
}

/** one-line summary for the portal readout/log */
export function describePadCalib(c: PadCalib): string {
  if (!c.axes) return `deadzone ${c.deadzone.toFixed(2)} (no axis detail)`;
  const worst = c.axes.reduce((m, a, i) => (Math.abs(a.bias) > Math.abs(c.axes![m]!.bias) ? i : m), 0);
  return `deadzone ${c.deadzone.toFixed(2)} · worst bias axis ${worst} ${c.axes[worst]!.bias.toFixed(3)} `
    + `± ${c.axes[worst]!.noise.toFixed(3)}`;
}
