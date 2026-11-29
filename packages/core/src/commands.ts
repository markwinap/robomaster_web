/**
 * Payload builders for every command the portal drives — NOTES/14_raw_protocol_spec.md §6.
 * All integers little-endian (the only big-endian field in the protocol is the
 * TOF distance, which is a telemetry subject, not a command).
 */
import { CMD_SET, PACKID, TARGET_PACKID } from './addressing.ts';

export interface Cmd {
  cmdSet: number;
  cmdId: number;
  /** receiver override — only honoured in raw-bus mode (gateway --bridge);
   *  on the stock network path every frame goes to 0x09 and the proxy
   *  dispatches, exactly like DJI's own client */
  receiver?: number;
  payload: Uint8Array;
}

class W {
  private out: number[] = [];
  u8(v: number) { this.out.push(v & 0xff); return this; }
  i16(v: number) {
    this.out.push(v & 0xff, (v >> 8) & 0xff);
    return this;
  }
  u16(v: number) { return this.i16(v); }
  u32(v: number) {
    this.out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }
  i32(v: number) { return this.u32(v); }
  f32(v: number) {
    const b = new Uint8Array(new Float32Array([v]).buffer);
    this.out.push(...b);
    return this;
  }
  u64(v: bigint) {
    for (let i = 0; i < 8; i++) this.out.push(Number((v >> BigInt(i * 8)) & 0xffn));
    return this;
  }
  bytes(...b: number[]) { this.out.push(...b); return this; }
  build(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- session ---

/** 3f/d1 SDK_MODE_SET — hard prerequisite for actuation on hardware. */
export function sdkMode(enable: boolean): Cmd {
  return { cmdSet: CMD_SET.RM, cmdId: 0xd1, payload: new W().u8(enable ? 1 : 0).build() };
}

/** 3f/d5 HEARTBEAT — send at 1 Hz; 3 s of silence kills the session. */
export function heartbeat(): Cmd {
  return { cmdSet: CMD_SET.RM, cmdId: 0xd5, payload: new Uint8Array(0) };
}

/** 3f/d4 SET_SDK_CONNECTION — sent to proxy port 30030 from the real socket. */
export function sdkConnection(opts: {
  connection: 0 | 1 | 2; // 0 WiFi AP, 1 WiFi STA, 2 RNDIS
  protocol?: 0 | 1; // 0 udp, 1 tcp
  ip?: [number, number, number, number]; // 0,0,0,0 = use datagram source
  port: number; // client listen port, 10100–10500, client must bind it
}): Cmd {
  const ip = opts.ip ?? [0, 0, 0, 0];
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0xd4,
    payload: new W()
      .u8(0) // control, always 0
      .u8(0) // host, always 0
      .u8(opts.connection)
      .u8(opts.protocol ?? 0)
      .bytes(ip[0], ip[1], ip[2], ip[3])
      .u16(opts.port)
      .build(),
  };
}

/** 3f/d2 STREAM_CTRL — ctrl 1 camera-sdk, 2 video, 3 audio. */
export function streamCtrl(
  ctrl: 1 | 2 | 3,
  start: boolean,
  opts: { connection?: 0 | 1; resolution?: 0 | 1 | 2 } = {}
): Cmd {
  const conn = opts.connection ?? 0; // 0 WiFi, 1 RNDIS
  const res = opts.resolution ?? 0; // 0 720p, 1 360p, 2 540p
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0xd2,
    payload: new W().u8(ctrl).u8((conn << 4) | (start ? 1 : 0)).u8(res).build(),
  };
}

// --------------------------------------------------------------- identity ---

/** 00/4f GET_PRODUCT_VERSION — req is odd but constant. */
export function getProductVersion(): Cmd {
  return {
    cmdSet: CMD_SET.COMMON,
    cmdId: 0x4f,
    payload: new W().u8(4).u8(0).u8(0).u8(0).u8(0xff).u8(0xff).u8(0xff).u8(0xff).build(),
  };
}

/** 00/51 GET_SN */
export function getSn(type = 1): Cmd {
  return { cmdSet: CMD_SET.COMMON, cmdId: 0x51, payload: new W().u8(type).build() };
}

export function robotModeSet(mode: 0 | 1 | 2): Cmd {
  // 0 free, 1 gimbal-lead, 2 chassis-lead
  return { cmdSet: CMD_SET.RM, cmdId: 0x46, payload: new W().u8(mode).build() };
}

export function robotModeGet(): Cmd {
  return { cmdSet: CMD_SET.RM, cmdId: 0x47, payload: new Uint8Array(0) };
}

/**
 * 3f/19 RM_WORK_MODE_SET (chassis host) — the FC silently drops 3f/20/21 drive
 * frames unless the chassis is in SDK work mode (1). gen-A rm_ctrl.py:355.
 */
export function chassisWorkMode(mode: 0 | 1 | 2 | 3): Cmd {
  // 0 fpv, 1 sdk, 2 chassis-only, 3 goggles
  return { cmdSet: CMD_SET.RM, cmdId: 0x19, receiver: PACKID.chassis, payload: new W().u8(mode).build() };
}

// --------------------------------------------------------------- chassis ----

/**
 * 3f/21 SPEED_SET — x,y m/s ±3.5 (fwd +, left +), z **deg/s** ±600 (CCW +).
 * Fire-and-forget: DJI's own client sends attri 0x00 and awaits no ack.
 */
export function driveSpeed(x: number, y: number, zDegPerSec: number): Cmd {
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0x21,
    receiver: PACKID.chassis, // gen-A rm_module.py:94 — FC dispatches by receiver byte
    payload: new W().f32(clamp(x, -3.5, 3.5)).f32(clamp(y, -3.5, 3.5)).f32(clamp(zDegPerSec, -600, 600)).build(),
  };
}

/**
 * 3f/20 WHEEL_SPEED_SET — rpm ±1000, order RF, LF, LR, RR.
 * Wire packing negates w2/w3 exactly once (user convention: all positive = forward).
 */
export function wheelSpeed(w1: number, w2: number, w3: number, w4: number): Cmd {
  const c = (v: number) => Math.round(clamp(v, -1000, 1000));
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0x20,
    receiver: PACKID.chassis,
    payload: new W().i16(c(w1)).i16(-c(w2)).i16(-c(w3)).i16(c(w4)).build(),
  };
}

/** Affine speed caps for 3f/25 — the most commonly botched fields (§6.7). */
export const encodeVelXyMax = (v: number) => Math.trunc(160 * clamp(v, 0.5, 2) - 70);
export const decodeVelXyMax = (raw: number) => (raw + 70) / 160;
export const encodeAglOmgMax = (w: number) => Math.trunc(clamp(w, 10, 540) * 10);

/** Action push-frequency field: 0/1/2 Hz → 1/5/10 Hz. */
export const pushFreqField = (hz: 1 | 5 | 10) => (hz === 1 ? 0 : hz === 5 ? 1 : 2);

/** 3f/25 POSITION_SET (action). pos in metres (±5.0), yawDeg ±180. */
export function chassisMove(actionId: number, opts: {
  x: number; y: number; yawDeg: number;
  xySpeed?: number; zSpeed?: number;
  cancel?: boolean; pushHz?: 1 | 5 | 10;
}): Cmd {
  const ctrl = (opts.cancel ? 1 : 0) | (pushFreqField(opts.pushHz ?? 5) << 2);
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0x25,
    receiver: PACKID.chassis,
    payload: new W()
      .u8(actionId)
      .u8(ctrl)
      .u8(0) // ctrl_mode constant
      .u8(0) // axis_mode constant
      .i16(Math.round(clamp(opts.x, -5, 5) * 100))
      .i16(Math.round(clamp(opts.y, -5, 5) * 100))
      .i16(Math.round(clamp(opts.yawDeg, -180, 180) * 10))
      .u8(encodeVelXyMax(opts.xySpeed ?? 1))
      .i16(encodeAglOmgMax(opts.zSpeed ?? 60))
      .build(),
  };
}

// --------------------------------------------------------------- gimbal -----

/**
 * 04/0c GIMBAL_EXT_CTRL_ACCEL — direct turret velocity control.
 * i16 yaw/roll/pitch deg/s + u8 ctrl constant 0xdc, byte 7 padding.
 */
export function gimbalSpeed(yaw: number, roll: number, pitch: number): Cmd {
  const c = (v: number) => Math.round(clamp(v, -540, 540));
  return {
    cmdSet: CMD_SET.GIMBAL,
    cmdId: 0x0c,
    receiver: PACKID.gimbal,
    payload: new W().i16(c(yaw)).i16(c(roll)).i16(c(pitch)).u8(0xdc).u8(0).build(),
  };
}

/** 04/0d GIMBAL_SUSPEND_RESUME — magic values are the whole API. */
export function gimbalSuspend(suspend: boolean): Cmd {
  return {
    cmdSet: CMD_SET.GIMBAL,
    cmdId: 0x0d,
    receiver: PACKID.gimbal,
    payload: new W().u16(suspend ? 0x2ab5 : 0x7ef2).build(),
  };
}

/** 3f/b0 GIMBAL_DEGREE_SET (action). Absolute: yaw ±250, pitch [−20,35]. */
export function gimbalGoto(actionId: number, opts: {
  yaw?: number; roll?: number; pitch?: number;
  speed?: number; relative?: boolean;
  cancel?: boolean; pushHz?: 1 | 5 | 10;
}): Cmd {
  let valid = 0;
  if (opts.yaw !== undefined) valid |= 0b001;
  if (opts.roll !== undefined) valid |= 0b010;
  if (opts.pitch !== undefined) valid |= 0b100;
  // coordinate: SDK moveto uses 4 (YCPN), move uses 1 (CUR). 0 (NED) decodes
  // as "fixed" on the robot — gimbal won't move (NOTES/13 §7.1).
  const coordinate = opts.relative ? 1 : 4;
  const spd = Math.round(clamp(opts.speed ?? 60, 0, 540));
  const ctrl = (opts.cancel ? 1 : 0) | (pushFreqField(opts.pushHz ?? 5) << 2);
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0xb0,
    receiver: PACKID.gimbal,
    payload: new W()
      .u8(actionId)
      .u8(ctrl)
      .u8(valid | (coordinate << 3))
      .i16(Math.round((opts.yaw ?? 0) * 10))
      .i16(Math.round((opts.roll ?? 0) * 10))
      .i16(Math.round((opts.pitch ?? 0) * 10))
      .u16(0) // error
      .u16(spd).u16(spd).u16(spd)
      .build(),
  };
}

/** 3f/b2 GIMBAL_RESET_POSITION (action). */
export function gimbalRecenter(actionId: number, speed = 60, cancel = false): Cmd {
  const spd = Math.round(clamp(speed, 0, 540));
  const ctrl = (cancel ? 1 : 0) | (pushFreqField(5) << 2);
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0xb2,
    receiver: PACKID.gimbal,
    payload: new W()
      .u8(actionId).u8(ctrl).u8(0b111)
      .u16(spd).u16(spd).u16(spd)
      .build(),
  };
}

// --------------------------------------------------------------- shooter ----

/** 3f/51 SHOOT_CMD — type 0 gel/water, 1 IR; times 1–15. */
export function fire(type: 'gel' | 'ir', times: number): Cmd {
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0x51,
    receiver: PACKID.blaster, // gun host — rm_module.py:338
    payload: new W().u8(((type === 'ir' ? 1 : 0) << 4) | (clamp(Math.round(times), 1, 15) & 0x0f)).build(),
  };
}

/** 3f/55 GUN_LED_SET. */
export function gunLed(r: number, g: number, b: number, effect = 1): Cmd {
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0x55,
    payload: new W().u8((0 << 4) | effect).u8(r).u8(g).u8(b).u8(1).u16(500).u16(500).build(),
  };
}

// ----------------------------------------------------------------- LEDs -----

/** 3f/33 SYSTEM_LED_SET — one opcode for every RGB LED on the robot. */
export function systemLed(opts: {
  compMask: number; // bit0 bottom back … bit5 top right; 0x3f = all
  ledMask?: number; // 0xff = all individual LEDs (gimbal LEDs)
  effect: 0 | 1 | 2 | 3 | 4 | 5; // off on pulse flash breath scrolling
  r: number; g: number; b: number;
  t1?: number; t2?: number;
}): Cmd {
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0x33,
    payload: new W()
      .u32(opts.compMask)
      .i16(opts.ledMask ?? 0xff)
      .u8((0 << 4) | opts.effect)
      .u8(opts.r).u8(opts.g).u8(opts.b)
      .u8(1) // loop — ignored by hardware and sim, both force true
      .i16(opts.t1 ?? 500)
      .i16(opts.t2 ?? 500)
      .build(),
  };
}

// --------------------------------------------------------------- camera -----

export function takePhoto(): Cmd {
  return { cmdSet: CMD_SET.CAMERA, cmdId: 0x01, payload: new Uint8Array(0) };
}

/** 02/34 SET_ZOOM_PARAM — i16 value at offset 4. */
export function setZoom(value: number, enable = true, digital = 1): Cmd {
  return {
    cmdSet: CMD_SET.CAMERA,
    cmdId: 0x34,
    payload: new W().u8(((enable ? 1 : 0) << 3) | digital).u8(0).u8(0).u8(0).i16(Math.round(value)).build(),
  };
}

// ------------------------------------------------- arm / gripper / servo ----

/** 33/11 GRIPPER_CTRL — receiver is the chassis host, and the payload embeds
 *  the gripper packid. */
export function gripperCtrl(control: 0 | 1 | 2, power = 50): Cmd {
  return {
    cmdSet: CMD_SET.ARM_SUB,
    cmdId: 0x11,
    receiver: PACKID.chassis,
    payload: new W().u8(PACKID.gripper).u8(control).u16(power).build(),
  };
}

/** 3f/b7 SERVO_ANGLE_TASK (action) — servo host byte inside the payload. */
export function servoAngle(actionId: number, servoId: number, angle: number, cancel = false): Cmd {
  return {
    cmdSet: CMD_SET.RM,
    cmdId: 0xb7,
    payload: new W()
      .u8(actionId)
      .u8((cancel ? 1 : 0) | (pushFreqField(5) << 2))
      .u8(PACKID.servo(servoId))
      .i32(Math.round(angle))
      .build(),
  };
}

// ------------------------------------------------------------- virtual bus --

/** 48/01 VBUS_ADD_NODE — pins the push endpoint to this datagram's source. */
export function vbusAddNode(nodeId: number): Cmd {
  return { cmdSet: CMD_SET.VBUS, cmdId: 0x01, payload: new W().u8(nodeId).u32(0x0300_0000).build() };
}

/** 48/02 VBUS_NODE_RESET — tears down the whole session. */
export function vbusNodeReset(nodeId: number): Cmd {
  return { cmdSet: CMD_SET.VBUS, cmdId: 0x02, payload: new W().u8(nodeId).build() };
}

/**
 * 48/03 VBUS_ADD_MSG (subscribe). Send exactly ONE uuid per request with a
 * fresh msg_id — extra uuids are silently dropped by both server ends.
 */
export function vbusSubscribe(nodeId: number, msgId: number, uuid: bigint, freqHz: number): Cmd {
  return {
    cmdSet: CMD_SET.VBUS,
    cmdId: 0x03,
    payload: new W()
      .u8(nodeId)
      .u8(msgId)
      .u8(0b10) // flags: bit1 stop_when_disconnect
      .u8(0) // sub_mode 0 = periodic
      .u8(1) // sub_data_num — always 1
      .u64(uuid)
      .u16(freqHz)
      .build(),
  };
}

/** 48/04 VBUS_DEL_MSG — note: starts with sub_mode, unlike 48/03. */
export function vbusUnsubscribe(nodeId: number, msgId: number): Cmd {
  return { cmdSet: CMD_SET.VBUS, cmdId: 0x04, payload: new W().u8(0).u8(nodeId).u8(msgId).build() };
}

export { TARGET_PACKID };
