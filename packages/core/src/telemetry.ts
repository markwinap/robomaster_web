/**
 * Telemetry subject uuids + parsers — NOTES/14_raw_protocol_spec.md §6.8/§7.
 * All fifteen layouts VERIFIED by dual-implementation cross-check.
 * Push body = 48/08 payload after the 2-byte sub_mode/msg_id header.
 */

export const SUBJECT = {
  velocity: 0x0002_0009_49a4_009cn,
  position: 0x0002_0009_eeb7_cecen,
  attitude: 0x0002_0009_6b98_6306n,
  imu: 0x0002_0009_a798_5b8dn,
  esc: 0x0002_0009_c14c_b7c5n,
  battery: 0x0002_0009_6862_229fn,
  chassisMode: 0x0002_0009_4fcb_1146n,
  sbus: 0x0002_0009_8822_3568n,
  servo: 0x0002_0009_5f00_59e7n,
  arm: 0x0002_0009_26ab_d64dn,
  gripper: 0x0002_0009_124d_156an,
  gimbalPos: 0x0002_0009_f79b_3c97n,
  tof: 0x0002_0009_86e4_c05an,
  saStatus: 0x0002_0009_4a2c_6d55n,
  pinboard: 0x0002_0009_eebb_9ffcn,
} as const;

export type SubjectName = keyof typeof SUBJECT;

/** uuid → name, for dispatching pushes. */
export const SUBJECT_BY_UUID = new Map<bigint, SubjectName>(
  Object.entries(SUBJECT).map(([name, uuid]) => [uuid, name as SubjectName])
);

function f32s(b: Uint8Array, off: number, n: number): number[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: number[] = [];
  for (let i = 0; i < n; i++) out.push(dv.getFloat32(off + i * 4, true));
  return out;
}

export interface Velocity { vgx: number; vgy: number; vgz: number; vbx: number; vby: number; vbz: number }
export interface Attitude { yaw: number; pitch: number; roll: number }
export interface Position { x: number; y: number; yaw: number }
export interface Imu { accX: number; accY: number; accZ: number; gyroX: number; gyroY: number; gyroZ: number }
export interface Battery { adc: number; temperature: number; current: number; percent: number }
export interface Esc { rpm: number[]; angle: number[]; timestamp: number[]; state: number[] }
export interface GimbalPos { yawGround: number; pitchGround: number; yaw: number; pitch: number; returnCenter: boolean; optionMode: number }
export interface Tof { sensors: { cmdId: number; direct: number; flag: number; distanceMm: number }[] }
export interface ChassisMode { misCurType: number; sdkCurType: number }
export interface SaStatus { flags: Record<string, boolean> }

const SA_BITS = [
  'static', 'upHill', 'downHill', 'onSlope', 'isPickUp', 'slip', 'impactX', 'impactY',
  'impactZ', 'rollOver', 'hillStatic',
] as const;

/** Parse a subject body (after the 2-byte vbus push header). */
export function parseSubject(name: SubjectName, b: Uint8Array): unknown {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  switch (name) {
    case 'velocity': {
      const v = f32s(b, 0, 6);
      return { vgx: v[0]!, vgy: v[1]!, vgz: v[2]!, vbx: v[3]!, vby: v[4]!, vbz: v[5]! } satisfies Velocity;
    }
    case 'attitude': {
      const v = f32s(b, 0, 3);
      return { yaw: v[0]!, pitch: v[1]!, roll: v[2]! } satisfies Attitude;
    }
    case 'position': {
      const v = f32s(b, 0, 3);
      return { x: v[0]!, y: v[1]!, yaw: v[2]! } satisfies Position; // yaw unreliable (§7 #2)
    }
    case 'imu': {
      const v = f32s(b, 0, 6);
      return { accX: v[0]!, accY: v[1]!, accZ: v[2]!, gyroX: v[3]!, gyroY: v[4]!, gyroZ: v[5]! } satisfies Imu;
    }
    case 'battery':
      return {
        adc: dv.getUint16(0, true),
        temperature: dv.getInt16(2, true),
        current: dv.getInt32(4, true),
        percent: dv.getUint8(8),
      } satisfies Battery;
    case 'esc': {
      const rpm: number[] = [], angle: number[] = [], timestamp: number[] = [], state: number[] = [];
      for (let i = 0; i < 4; i++) {
        rpm.push(dv.getInt16(0 + i * 2, true));
        angle.push(dv.getInt16(8 + i * 2, true));
        timestamp.push(dv.getUint32(16 + i * 4, true));
        state.push(dv.getUint8(32 + i));
      }
      return { rpm, angle, timestamp, state } satisfies Esc;
    }
    case 'gimbalPos': {
      const flags = dv.getUint8(8);
      return {
        yawGround: dv.getInt16(0, true) / 10,
        pitchGround: dv.getInt16(2, true) / 10,
        yaw: dv.getInt16(4, true) / 10,
        pitch: dv.getInt16(6, true) / 10,
        returnCenter: ((flags >> 2) & 1) === 1,
        optionMode: flags & 0b01,
      } satisfies GimbalPos;
    }
    case 'tof': {
      const sensors = [];
      for (let i = 0; i < 4; i++) {
        const o = i * 5;
        // the ONLY big-endian field in the whole protocol (§7 #13)
        sensors.push({
          cmdId: dv.getUint8(o),
          direct: dv.getUint8(o + 1),
          flag: dv.getUint8(o + 2),
          distanceMm: dv.getUint16(o + 3, false),
        });
      }
      return { sensors } satisfies Tof;
    }
    case 'chassisMode':
      return { misCurType: dv.getUint8(0), sdkCurType: dv.getUint8(1) } satisfies ChassisMode;
    case 'saStatus': {
      const b0 = dv.getUint8(0), b1 = dv.getUint8(1);
      const flags: Record<string, boolean> = {};
      SA_BITS.forEach((k, i) => (flags[k] = i < 8 ? ((b0 >> i) & 1) === 1 : ((b1 >> (i - 8)) & 1) === 1));
      return { flags } satisfies SaStatus;
    }
    default:
      return undefined; // sbus/servo/arm/gripper/pinboard: not surfaced by the portal UI yet
  }
}
