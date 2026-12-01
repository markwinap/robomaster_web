/**
 * Gamepad button mapping: standard-mapping button index → action, persisted
 * in localStorage like the pad calibration (padcal.ts).
 *
 * The portal used to hard-wire exactly one button — RT to gel fire — and every
 * other button on the pad was dead. The mapping is by *standard* index, which
 * every modern pad (XInput, DirectInput, DualSense) normalizes to, so a map
 * saved from one pad mostly survives the next one.
 */
export type PadAction =
  | 'none'
  | 'fire_gel'
  | 'fire_ir'
  | 'stop'
  | 'recenter'
  | 'work_cycle'
  | 'work_off'
  | 'work_on'
  | 'suspend'
  | 'calibrate'
  | 'boost'
  | 'stick_mode';

export const PAD_ACTIONS: Array<{ id: PadAction; label: string }> = [
  { id: 'none', label: '—' },
  { id: 'fire_gel', label: 'fire gel (hold)' },
  { id: 'fire_ir', label: 'fire IR (hold)' },
  { id: 'stop', label: 'stop (e-stop)' },
  { id: 'recenter', label: 'recenter turret' },
  { id: 'work_cycle', label: 'work-mode reset (0→1)' },
  { id: 'work_off', label: 'work mode off' },
  { id: 'work_on', label: 'work mode on' },
  { id: 'suspend', label: 'turret suspend toggle' },
  { id: 'calibrate', label: 'calibrate pad' },
  { id: 'boost', label: 'boost toggle (×2)' },
  { id: 'stick_mode', label: 'right stick: turn↔turret' },
];

// Standard Gamepad API button indices, labelled with PS5 / Xbox names.
export const PAD_BUTTONS: Array<{ index: number; label: string }> = [
  { index: 0, label: 'A / ✕' },
  { index: 1, label: 'B / ○' },
  { index: 2, label: 'X / □' },
  { index: 3, label: 'Y / △' },
  { index: 4, label: 'L1 / LB' },
  { index: 5, label: 'R1 / RB' },
  { index: 6, label: 'L2 / LT' },
  { index: 7, label: 'R2 / RT' },
  { index: 8, label: 'Create / Share' },
  { index: 9, label: 'Options / Start' },
  { index: 10, label: 'L3 stick' },
  { index: 11, label: 'R3 stick' },
  { index: 12, label: 'D-pad up' },
  { index: 13, label: 'D-pad down' },
  { index: 14, label: 'D-pad left' },
  { index: 15, label: 'D-pad right' },
  { index: 16, label: 'PS / guide' },
];

const KEY = 'rmw.padmap.v1';

/**
 * Defaults keep the old hard-wired behaviour (R2 fires gel) and add the two
 * actions that earned their keep in the drift hunt: work-mode reset — the
 * verified cure for wheel creep and a drifting yaw estimate (dji_robomaster_re
 * NOTES/17 §6b) — and stop.
 */
export const DEFAULT_PADMAP: Record<number, PadAction> = {
  5: 'stick_mode',
  6: 'fire_ir',
  7: 'fire_gel',
  8: 'work_cycle',
  9: 'stop',
  10: 'recenter',
};

export function loadPadMap(): Record<number, PadAction> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULT_PADMAP };
    const map: Record<number, PadAction> = {};
    for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, PadAction>))
      if (PAD_ACTIONS.some((a) => a.id === v)) map[Number(k)] = v;
    return map;
  } catch {
    return { ...DEFAULT_PADMAP };
  }
}

export function savePadMap(map: Record<number, PadAction>): void {
  try { localStorage.setItem(KEY, JSON.stringify(map)); } catch { /* private mode */ }
}
