/**
 * `sw_v2_proto` — DJI's reliable-UDP slide-window layer on UDP 10607, the
 * transport the RoboMaster **app** rides (NOTES/14_raw_protocol_spec.md §1.3–§1.4).
 *
 * Why this exists next to the v1 DUML codec in frame.ts: the final public S1
 * firmware binds no network SDK port at all (no UDP 20020/30030, no TCP
 * 40921/40922), so the documented SDK door is simply not open. 10607 is open,
 * keyless, and it carries **the camera**: plaintext Annex-B H.264 at 1280x720,
 * 25 fps, on type-2 packets, from a bare manage handshake. Nothing is installed
 * on the robot and no DJI app has to be connected.
 *
 * Two things a receiver MUST get right, both measured on hardware (§1.4.1):
 *
 *  - **Flow control is a 99-packet stop-and-wait window.** The robot sends 99
 *    type-2 packets and halts. The type-4 ack's channel **slot 0** must carry
 *    the seq_field of the last type-2 packet we received — NOT a copy of the
 *    robot's own slot 0. Echo the robot's values and you get one window, then
 *    silence forever. Our ack *rate* is the throttle: 1 ack/s → 1.0 Mbit/s,
 *    10 ack/s → 2.0 Mbit/s, at the same 25 fps (the encoder spends the extra
 *    bandwidth on bits per frame, not on dropped frames).
 *  - **There is no IDR frame to wait for.** Main@L4.1 with a 45-frame (1.8 s)
 *    rolling intra refresh. Join mid-stream and decode immediately; errors clear
 *    within 1.8 s. Do require SPS/PPS, which the robot re-sends every 45 frames
 *    as a parameter refresh rather than at a keyframe.
 *
 * What this channel is NOT: an SDK door. A `0x3f` RM command sent here is
 * accepted by the transport (no NAK, telemetry keeps flowing) and never answered
 * — checked against receivers 0x09, 0x01, 0x28, 0xa9, 0x07 and 0x03. So the
 * documented command set (`3f/21` velocity, `04/0c` gimbal speed, …) does not
 * work here, and neither does anything else in that family.
 *
 * What it IS: the app's own control channel, and the app actuates the robot with
 * one frame — DUML `00/01`, a 12-byte stick payload (§1.9, `stickPack` below).
 * That is keyless, needs no SDK service, no bridge and nothing installed on the
 * robot, and it rides the same session as the video: a stick frame is a type-4
 * packet, so at 50 Hz it doubles as the flow-control ack. Verified on hardware —
 * the robot drives off a bare manage handshake plus stick frames.
 *
 * This module is pure: builders, parsers, the stick codec and the counter/ack
 * state machine, with no I/O, so the flow-control rule and the stick packing are
 * unit-testable byte-for-byte. The carrier lives in the gateway
 * (`SwV2Link`).
 */
import { crc16 } from './crc.ts';

/** The one port this transport lives on. */
export const SWV2_PORT = 10607;

/**
 * Session link id, the u16 at header offset 2, little-endian on the wire: the
 * app's control link is bytes `44 1d` = 0x1d44, the media link `ec 71` = 0x71ec.
 * The app runs two slide-window sessions on one UDP pair; both carry video, and
 * a bare manage on either is enough for a third party (§1.4).
 *
 * The robot does NOT validate this field — it is an opaque session tag it echoes
 * back. Proof: the Python reference in dji_robomaster_re/tools/sw_v2_client.py
 * has this constant byte-swapped (0x441d, so it puts `1d 44` on the wire) and
 * still streams video, because every packet of our own session agrees with
 * itself. Do not "fix" a client by matching the app's value and then mixing in
 * the other one mid-session: the robot keys its per-link window state on it.
 */
export const SWV2_LINK = 0x1d44;
export const SWV2_LINK_ALT = 0x71ec;

export const SWV2_HDR_LEN = 8;
/** type-2 body prefix: prev | cur | u32 0 | ctr | x, then H.264 bytes. */
export const SWV2_STREAM_HDR_LEN = 12;

/**
 * Measured stop-and-wait credit, in type-2 packets. With no acks at all the
 * robot delivered exactly this many packets in 3.8 s and then went silent for
 * the rest of the session. Kept as a constant because it is the number that
 * explains a stalled client, and the tests assert against it.
 */
export const SWV2_WINDOW = 99;

/** Packet types. Bit 7 distinguishes the manage request/ack family (§1.3). */
export const SWV2_TYPE = {
  MANAGE: 0x00,
  MANAGE_ALT: 0x80,
  R2P_CONTROL: 1, // robot → peer: acks + DUML frames
  R2P_STREAM: 2, // robot → peer: H.264
  R2P_RELIABLE: 3, // robot → peer: response to a type-5 request
  P2R_CONTROL: 4, // peer → robot: ack/keepalive + DUML frames
  P2R_RELIABLE: 5, // peer → robot: reliable request
} as const;

/**
 * QoS/window block every manage request in the capture carries, byte-identical
 * across both links: three 11-byte channel configs (100, 1472 MTU, window 20)
 * plus the trailing flags. See SW_Pro_Gnd_Manage_Send_Req @ 0x54194.
 */
export const MANAGE_TAIL = Uint8Array.from(
  '64006400c005140000640064006400c005140000640014006400c00514000064000101040102'
    .match(/../g)!.map((h) => parseInt(h, 16)),
);

/** SW_CheckSum @ 0x00053e7c: plain XOR of the bytes. */
export function xor8(b: Uint8Array, start = 0, end = b.length): number {
  let x = 0;
  for (let i = start; i < end; i++) x ^= b[i]!;
  return x;
}

/**
 * The u16 at header offset 4: a 13-bit counter in bits 3..15 and 3 flag bits
 * below. libduml_frwk compares these with `& 0xfff8` / `>> 3` and masks
 * differences with `& 0x1fff`, so the counter space is 8192, wrapping mod 8192.
 * The stream's own seq_field advances by exactly 8 per packet — one counter step
 * per packet.
 */
export function seqField(seq13: number, flags = 0): number {
  return ((seq13 & 0x1fff) << 3) | (flags & 0x07);
}

export function seqOf(field: number): number {
  return (field >> 3) & 0x1fff;
}

/** One channel slot of a type-1/type-4 body. */
export interface Channel {
  tx: number;
  rx: number;
  nak: number;
}

export interface SwV2Packet {
  total: number;
  linkId: number;
  seqField: number;
  seq: number;
  seqFlags: number;
  type: number;
  body: Uint8Array;
  /** declared length exceeds the bytes we hold — a short-snaplen capture.
   *  A type-2 packet still yields its `video`; channel/frames parsing is skipped
   *  for the others because their inner length fields can no longer be trusted. */
  truncated: boolean;
  channels?: Channel[];
  dumlLen?: number;
  /** DUML v2 frames carried by a type-1/3/4/5 packet */
  frames?: Uint8Array;
  prevSeqField?: number;
  curSeqField?: number;
  ctr?: number;
  relX?: number;
  /** type-2 only: the 12-byte prefix fields */
  streamCtr?: number;
  streamX?: number;
  /** type-2 only: the Annex-B H.264 bytes, continued across packets */
  video?: Uint8Array;
}

function header(total: number, linkId: number, seq: number, type: number): Uint8Array {
  const h = new Uint8Array(SWV2_HDR_LEN);
  h[0] = total & 0xff;
  h[1] = ((total >>> 8) & 0x3f) | 0x80; // bit 7 set on every packet
  h[2] = linkId & 0xff;
  h[3] = (linkId >>> 8) & 0xff;
  h[4] = seq & 0xff;
  h[5] = (seq >>> 8) & 0xff;
  h[6] = type;
  h[7] = xor8(h, 0, 7);
  return h;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * The manage request — the ONLY packet that makes the robot allocate peer state
 * (SW_Pro_Uav_Manage_Recv_Deal @ 0x54f28 checks len >= 8, the header XOR,
 * `(b[1] & 0xc0) == 0x80`, declared == received length and `(b[6] & 0x7f) == 0`
 * before it creates the 0x94-byte session). Every other type from a peer with no
 * session is dropped silently, which is why raw probes get no reply at all.
 *
 * `initialSeqField` seeds the reliable channel; the robot adopts it as the
 * starting counter of all three channels and answers `09 80 <link> 0000 00 14 01`.
 */
export function buildManage(
  linkId: number,
  initialSeqField: number,
  tail: Uint8Array = MANAGE_TAIL,
  type: number = SWV2_TYPE.MANAGE,
): Uint8Array {
  const payload = new Uint8Array(2 + tail.length);
  payload[0] = initialSeqField & 0xff;
  payload[1] = (initialSeqField >>> 8) & 0xff;
  payload.set(tail, 2);
  return concat([header(SWV2_HDR_LEN + payload.length, linkId, 0, type), payload]);
}

/** Type 1 / 4: n channel slots {tx, rx, nak}, then u16 duml_len, then frames. */
export function buildControl(
  seq: number,
  channels: Channel[],
  frames: Uint8Array = new Uint8Array(0),
  type: number = SWV2_TYPE.P2R_CONTROL,
  linkId: number = SWV2_LINK,
): Uint8Array {
  const body = new Uint8Array(8 * channels.length + 2);
  channels.forEach((c, i) => {
    const o = 8 * i;
    body[o] = c.tx & 0xff;
    body[o + 1] = (c.tx >>> 8) & 0xff;
    body[o + 2] = c.rx & 0xff;
    body[o + 3] = (c.rx >>> 8) & 0xff;
    body[o + 4] = c.nak & 0xff;
    body[o + 5] = (c.nak >>> 8) & 0xff;
    body[o + 6] = (c.nak >>> 16) & 0xff;
    body[o + 7] = (c.nak >>> 24) & 0xff;
  });
  body[8 * channels.length] = frames.length & 0xff;
  body[8 * channels.length + 1] = (frames.length >>> 8) & 0xff;
  return concat([header(SWV2_HDR_LEN + body.length + frames.length, linkId, seq, type), body, frames]);
}

/**
 * Type 3 / 5: one {prev_seq, cur_seq, 0} slot, then u16 ctr + u16 x, then
 * frames. In the capture every P→R type-5 has cur_seq == header seq and
 * prev_seq == header seq - 8, i.e. the counter stepped by one.
 */
export function buildReliable(
  seq: number,
  prevSeq: number,
  ctr: number,
  frames: Uint8Array,
  type: number = SWV2_TYPE.P2R_RELIABLE,
  linkId: number = SWV2_LINK,
  relX = 0,
): Uint8Array {
  const body = new Uint8Array(12);
  const w = (o: number, v: number) => {
    body[o] = v & 0xff;
    body[o + 1] = (v >>> 8) & 0xff;
  };
  w(0, prevSeq);
  w(2, seq);
  w(8, ctr);
  w(10, relX);
  return concat([header(SWV2_HDR_LEN + body.length + frames.length, linkId, seq, type), body, frames]);
}

/**
 * Type 2: the media channel. `prev`/`cur` are the stream channel's counters
 * (cur advances by 8 per packet), then u32 0, u16 ctr, u16 x, then raw H.264.
 *
 * There is NO per-packet framing of the video: a NAL unit runs straight from one
 * packet into the next, so a receiver concatenates `video` in arrival order and
 * feeds it to an incremental Annex-B parser. Parsing each packet on its own
 * loses NALs that straddle the boundary — most of them, at 1 452 B of payload
 * per packet and 5 000–9 000 B per frame.
 */
export function buildStream(
  seq: number,
  prevSeq: number,
  ctr: number,
  video: Uint8Array,
  linkId: number = SWV2_LINK,
  x = 0,
): Uint8Array {
  const body = new Uint8Array(SWV2_STREAM_HDR_LEN + video.length);
  const w = (o: number, v: number) => {
    body[o] = v & 0xff;
    body[o + 1] = (v >>> 8) & 0xff;
  };
  w(0, prevSeq);
  w(2, seq);
  w(8, ctr);
  w(10, x);
  body.set(video, SWV2_STREAM_HDR_LEN);
  return concat([header(SWV2_HDR_LEN + body.length, linkId, seq, SWV2_TYPE.R2P_STREAM), body]);
}

/**
 * Decode one packet, or null if it is not one.
 *
 * A capture whose snaplen is below the wire size yields packets whose declared
 * length exceeds the bytes on disk. Those are still sw_v2 packets — the header
 * checksum covers only the 8-byte header, so it still validates — and they come
 * back with `truncated` set. Rejecting them instead is a real trap: in the app
 * capture 16 613 of 20 779 robot→client packets are truncated 1472-byte type-2
 * packets, and they are the entire video.
 */
export function parsePacket(raw: Uint8Array): SwV2Packet | null {
  if (raw.length < SWV2_HDR_LEN || (raw[1]! & 0xc0) !== 0x80) return null;
  const total = (raw[0]! & 0xff) | ((raw[1]! & 0x3f) << 8);
  if (xor8(raw, 0, 7) !== raw[7]!) return null;
  const seq = raw[4]! | (raw[5]! << 8);
  const type = raw[6]!;
  const body = raw.subarray(SWV2_HDR_LEN);
  const p: SwV2Packet = {
    total,
    linkId: raw[2]! | (raw[3]! << 8),
    seqField: seq,
    seq: seqOf(seq),
    seqFlags: seq & 0x07,
    type,
    body,
    truncated: total !== raw.length,
  };
  if (type === SWV2_TYPE.R2P_STREAM && body.length >= SWV2_STREAM_HDR_LEN) {
    // The stream prefix is fixed-size, so it stays trustworthy even when the
    // datagram was cut; only the payload is short. Salvage it — for a pcap tool
    // these bytes are the video.
    p.prevSeqField = body[0]! | (body[1]! << 8);
    p.curSeqField = body[2]! | (body[3]! << 8);
    p.streamCtr = body[8]! | (body[9]! << 8);
    p.streamX = body[10]! | (body[11]! << 8);
    p.video = body.subarray(SWV2_STREAM_HDR_LEN);
    return p;
  }
  if (p.truncated) return p;

  if (type === SWV2_TYPE.R2P_CONTROL || type === SWV2_TYPE.P2R_CONTROL) {
    if (body.length < 2) return null;
    // The channel count is negotiated, not fixed: 3 is the norm but 4-slot
    // packets exist, and an ack sent before any channel block has been seen
    // carries none at all. Solve for n from the invariant that the declared
    // duml_len equals the bytes left after the length field; prefer a non-zero
    // count, because a 0-slot reading is ambiguous with a channel whose tx
    // happens to equal the frame length.
    let n = -1;
    for (let k = 1; k <= 8; k++) {
      if (body.length < 8 * k + 2) break;
      const declared = body[8 * k]! | (body[8 * k + 1]! << 8);
      if (declared === body.length - 8 * k - 2) {
        n = k;
        break;
      }
    }
    if (n < 0) {
      const declared = body[0]! | (body[1]! << 8);
      if (declared !== body.length - 2) return null;
      n = 0;
    }
    const channels: Channel[] = [];
    for (let i = 0; i < n; i++) {
      const o = 8 * i;
      channels.push({
        tx: body[o]! | (body[o + 1]! << 8),
        rx: body[o + 2]! | (body[o + 3]! << 8),
        nak: body[o + 4]! | (body[o + 5]! << 8) | (body[o + 6]! << 16) | (body[o + 7]! << 24),
      });
    }
    p.channels = channels;
    p.dumlLen = body[8 * n]! | (body[8 * n + 1]! << 8);
    p.frames = body.subarray(8 * n + 2);
  } else if (type === SWV2_TYPE.R2P_RELIABLE || type === SWV2_TYPE.P2R_RELIABLE) {
    if (body.length < 12) return null;
    p.prevSeqField = body[0]! | (body[1]! << 8);
    p.curSeqField = body[2]! | (body[3]! << 8);
    p.ctr = body[8]! | (body[9]! << 8);
    p.relX = body[10]! | (body[11]! << 8);
    p.frames = body.subarray(12);
  }
  return p;
}

/**
 * DUML **v2** frame, the payload class this transport carries — distinct from
 * the v1 layout in frame.ts: no crc8, no attri byte, and a single length byte.
 *
 *  0x00 0x55        SOF
 *  0x01 len         total frame length incl. crc16, = 12 + len(payload)
 *  0x02 0x04        proto
 *  0x03 flags       v1's attri: bit 7 is_ack, bits 4..5 need-ack
 *  0x04 sender      host id (0x02 = mobile, 0x09 = dji_hdvt_uav, 0x28 = media)
 *  0x05 receiver
 *  0x06 seq u16le
 *  0x08 cmd_set
 *  0x09 cmd_id
 *  0x0a payload
 *  -2 crc16 le      same CRC-16 as v1 (reflected 0x1021, init 0x3692)
 */
export interface V2Frame {
  sender: number;
  receiver: number;
  seq: number;
  flags: number;
  cmdSet: number;
  cmdId: number;
  payload: Uint8Array;
}

export const V2_PROTO = 0x04;
export const V2_HDR_LEN = 10;
/** Replies set bit 7; the request's own flags are echoed below it. */
export const V2_FLAG_ACK = 0x80;

export function isV2Ack(f: V2Frame): boolean {
  return (f.flags & V2_FLAG_ACK) !== 0;
}

export function encodeV2(f: V2Frame): Uint8Array {
  const len = V2_HDR_LEN + f.payload.length + 2;
  const buf = new Uint8Array(len);
  buf[0] = 0x55;
  buf[1] = len & 0xff;
  buf[2] = V2_PROTO;
  buf[3] = f.flags;
  buf[4] = f.sender;
  buf[5] = f.receiver;
  buf[6] = f.seq & 0xff;
  buf[7] = (f.seq >>> 8) & 0xff;
  buf[8] = f.cmdSet;
  buf[9] = f.cmdId;
  buf.set(f.payload, V2_HDR_LEN);
  const c = crc16(buf, 0, len - 2);
  buf[len - 2] = c & 0xff;
  buf[len - 1] = (c >>> 8) & 0xff;
  return buf;
}

/** Decode every v2 frame at the head of `buf`; stops at the first bad one. */
export function decodeV2All(buf: Uint8Array): V2Frame[] {
  const out: V2Frame[] = [];
  let i = 0;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0x55) break;
    const len = buf[i + 1]!;
    if (len < V2_HDR_LEN + 2 || i + len > buf.length) break;
    const frame = buf.subarray(i, i + len);
    const want = frame[len - 2]! | (frame[len - 1]! << 8);
    if (crc16(frame, 0, len - 2) !== want) break;
    out.push({
      sender: frame[4]!,
      receiver: frame[5]!,
      seq: frame[6]! | (frame[7]! << 8),
      flags: frame[3]!,
      cmdSet: frame[8]!,
      cmdId: frame[9]!,
      payload: frame.subarray(V2_HDR_LEN, len - 2),
    });
    i += len;
  }
  return out;
}

/**
 * The actuation frame: DUML `00/01`, flags 0x20, mobile 0x02 → hdvt 0x09, in a
 * **type-4** packet, one frame per stick sample — ~50 Hz while driving, ~11 Hz
 * idle (measured over 6 131 captured frames, 22.6 Hz average). The payload is
 * exactly 12 bytes, a 96-bit little-endian bitfield (NOTES/14 §1.9):
 *
 *   bit 0..15    u16: bit 2 always set; bits 8-9 = the engaged-stick mask
 *   bit 16+11k   channel k, 11 bits, LSB-first, k = 0..6, centre 1024
 *   bit 93       valid: set whenever the mask is non-zero, never at mask 0
 *   bit 94..95   always zero
 *
 * 16 + 7*11 + 3 = 96 bits, which is why the idle constant
 * `040000042000010840000210` has its set bits at 2, 26, 37, 48, 59, 70, 81, 92 —
 * an arithmetic progression step 11, each one the bit-10 of a channel. That is
 * SBUS channel packing, and it matches hdvt's own packer (`FUN_00035e68` builds
 * `(v & 0x7ff) << 0xb` words), so the app sends a compact RC frame and hdvt turns
 * it into chassis and gimbal motion itself.
 *
 * **The mask is the actuation gate**, not a status field. Six forced-mask runs
 * judged on telemetry spread: ch1 at mask 0 is dead flat, ch1 at mask 2 (the
 * other stick's bit) is dead, ch6 at mask 1 is dead, mask 3 drives everything.
 * A deflected channel with its mask bit clear never actuates — replaying captured
 * stick bytes at mask 0 reaches the robot, gets answered, and does nothing. Send
 * mask 3 and no client has to track which stick is being held.
 *
 * Channel map, VERIFIED live with the robot on the ground, offsets from centre,
 * full app travel ±660 (observed min 364, max 1684):
 *
 *   ch1 chassis forward   + = forward
 *   ch0 chassis strafe    + = left      (same sign as 3f/21 y)
 *   ch6 chassis yaw       + = clockwise seen from above (3f/21 z negated)
 *   ch4 gimbal pitch      + = head up   (a rate: ±660 held 10 s drives to stops)
 *   ch2, ch3, ch5         never leave centre in the app; never decoded
 *
 * There is no gimbal-yaw channel: the app turns the head by rotating the
 * chassis, which is why ch6 is a chassis axis.
 */
export const STICK_PAYLOAD_LEN = 12;
export const STICK_CENTRE = 1024;
/** Measured app travel, so an offset beyond it is something the robot never saw. */
export const STICK_TRAVEL = 660;
export const STICK_CHANNELS = 7;
export const STICK_MASK_TRANSLATE = 1; // bit0: ch0/ch1 held
export const STICK_MASK_TURRET = 2; // bit1: ch4/ch6 held
export const STICK_MASK_ALL = 3;
/** Send rates the app itself uses for this frame. */
export const STICK_HZ_ACTIVE = 50;
export const STICK_HZ_IDLE = 11;

function unhex(h: string): Uint8Array {
  return Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
}

/** The app's idle constant: every channel centred, mask 0, valid clear. */
export const STICK_IDLE: Uint8Array = unhex('040000042000010840000210');

/** Channel offsets from centre, signed. Sparse: absent or 0 sits at centre. */
export type StickChannels = Record<number, number>;

export interface StickFrame {
  mask: number;
  valid: boolean;
  /** bits 94-95, zero on every captured frame */
  spare: number;
  /** offsets from centre, index = channel */
  offsets: number[];
}

/** The mask a set of offsets implies — what the app sends. */
export function stickMaskOf(ch: StickChannels): number {
  let m = 0;
  if (ch[0] || ch[1]) m |= STICK_MASK_TRANSLATE;
  if (ch[4] || ch[6]) m |= STICK_MASK_TURRET;
  return m;
}

/**
 * Encode a 12-byte `00/01` stick payload.
 *
 * `mask` defaults to whatever the offsets imply (what the app does); pass
 * `STICK_MASK_ALL` to hold both sticks engaged, which is what a driver should
 * send — hdvt reads the mask, and mask 3 means no channel is ever gated off.
 * `valid` defaults to `mask !== 0`: never set on a mask-0 frame in 6 131
 * captured frames.
 *
 * Offsets are clamped to ±STICK_TRAVEL, deliberately: the wire field is 11 bits,
 * so an unclamped offset wraps through the field and comes out as a deflection in
 * the opposite direction — 2000 becomes a reverse command.
 */
export function stickPack(ch: StickChannels, mask: number | null = null, valid: boolean | null = null): Uint8Array {
  const m = mask === null ? stickMaskOf(ch) : mask & 3;
  const v = valid === null ? m !== 0 : valid;
  let bits = 0x0004n | (BigInt(m) << 8n);
  for (let k = 0; k < STICK_CHANNELS; k++) {
    const want = ch[k] ?? 0;
    const off = Math.max(-STICK_TRAVEL, Math.min(STICK_TRAVEL, Math.round(want)));
    bits |= (BigInt(STICK_CENTRE + off) & 0x7ffn) << (16n + BigInt(11 * k)); // 11-bit field
  }
  if (v) bits |= 1n << 93n;
  const out = new Uint8Array(STICK_PAYLOAD_LEN);
  // little-endian: byte 0 holds bits 0..7. The idle constant starts `04 00`, and
  // the field's shape (bit 2 set, then the channel bits) is only readable this way.
  for (let i = 0; i < STICK_PAYLOAD_LEN; i++) {
    out[i] = Number(bits & 0xffn);
    bits >>= 8n;
  }
  return out;
}

/** Decode a `00/01` payload, or null when it is not one (length is the test). */
export function stickUnpack(payload: Uint8Array): StickFrame | null {
  if (payload.length !== STICK_PAYLOAD_LEN) return null;
  let bits = 0n;
  for (let i = STICK_PAYLOAD_LEN - 1; i >= 0; i--) bits = (bits << 8n) | BigInt(payload[i]!);
  const offsets: number[] = [];
  for (let k = 0; k < STICK_CHANNELS; k++)
    // 0x7ff, not a wider mask: reading past bit 10 of a channel pulls in the next
    // channel's low bits, which is how a centred channel reports a deflection
    offsets.push(Number((bits >> BigInt(16 + 11 * k)) & 0x7ffn) - STICK_CENTRE);
  return {
    mask: Number((bits >> 8n) & 3n),
    valid: ((bits >> 93n) & 1n) === 1n,
    spare: Number((bits >> 94n) & 3n),
    offsets,
  };
}

/**
 * Full-scale command that a full stick deflection (±660) stands for. These are
 * the wire maxima of the equivalent SDK commands (3f/21: ±3.5 m/s, ±600 deg/s;
 * 04/0c speed: 0-540 deg/s), NOT a measured stick-to-m/s calibration: the stick
 * frame is a position-style input and hdvt never reports the speed it wanted, so
 * the only honest scale is full authority. Override per link for a gentler one —
 * the portal already caps its own stick at 1.5 m/s.
 */
export const STICK_FULL_SCALE = { xy: 3.5, z: 600, pitch: 540 };

/** A command in the portal's units: m/s forward, m/s left, deg/s CCW, deg/s up. */
export interface MotionVector {
  vx?: number;
  vy?: number;
  wz?: number;
  pitch?: number;
}

/**
 * Command vector → stick offsets, on the verified channel map. Note the yaw sign
 * flip: 3f/21 z is CCW-positive, ch6 is clockwise-positive.
 */
export function sticksFromVector(
  v: MotionVector,
  scale: { xy?: number; z?: number; pitch?: number } = STICK_FULL_SCALE,
): StickChannels {
  const xy = scale.xy ?? STICK_FULL_SCALE.xy;
  const z = scale.z ?? STICK_FULL_SCALE.z;
  const pitch = scale.pitch ?? STICK_FULL_SCALE.pitch;
  const ch: StickChannels = {};
  const put = (k: number, ratio: number) => {
    const off = Math.round(ratio * STICK_TRAVEL);
    if (off) ch[k] = off;
  };
  put(1, (v.vx ?? 0) / xy);
  put(0, (v.vy ?? 0) / xy);
  put(6, -(v.wz ?? 0) / z);
  put(4, (v.pitch ?? 0) / pitch);
  return ch;
}

/** True when two channel sets encode the same motion (0 and absent are equal). */
export function sticksEqual(a: StickChannels, b: StickChannels): boolean {
  for (let k = 0; k < STICK_CHANNELS; k++) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  return true;
}

/**
 * The slide-window session state: our counters, the robot's channel slots, and
 * the stream counter we must ack. Pure — hand it packets, ask it for bytes to
 * send. `SwV2Link` in the gateway is one carrier for it.
 */
export class SwV2Session {
  readonly linkId: number;
  /** our 13-bit send counter for the reliable/control channels */
  private seq13: number;
  private prevSeqField: number;
  private ctr: number;
  private frameSeq = 0;
  /** the seq_field of the last type-2 packet received, per link — the credit */
  private readonly rxStream = new Map<number, number>();
  /** the robot's own channel slots, echoed into slots 1..n of our acks */
  private robotChannels: Channel[] = [];
  private manageSeqField: number;
  private opened = false;

  readonly stats = {
    rx: 0,
    rxStream: 0,
    videoBytes: 0,
    acks: 0,
    /** type-2 packets received since the last ack: the window we are spending */
    sinceAck: 0,
  };

  constructor(opts: { linkId?: number; seq13?: number } = {}) {
    this.linkId = opts.linkId ?? SWV2_LINK;
    const seed = opts.seq13 ?? Math.max(1, Math.floor(Math.random() * 0x2000));
    this.manageSeqField = seqField(seed);
    this.seq13 = (seed + 1) & 0x1fff;
    this.prevSeqField = this.manageSeqField;
    this.ctr = (seed >> 3) & 0xffff;
  }

  get open(): boolean {
    return this.opened;
  }

  /** The packet that opens the session; see buildManage. */
  managePacket(): Uint8Array {
    return buildManage(this.linkId, this.manageSeqField);
  }

  /** True for the robot's 9-byte type-0 answer to a manage request. */
  static isManageAck(p: SwV2Packet): boolean {
    return p.type === SWV2_TYPE.MANAGE && p.body.length === 1 && p.body[0] === 0x01;
  }

  /**
   * Feed one received packet. Records the robot's channel slots and, for a
   * type-2 packet, its seq_field — which is what the next ack must carry.
   */
  onRx(p: SwV2Packet): void {
    this.stats.rx++;
    if (SwV2Session.isManageAck(p)) this.opened = true;
    if (p.channels) this.robotChannels = p.channels;
    if (p.type === SWV2_TYPE.R2P_STREAM) {
      this.rxStream.set(p.linkId, p.seqField);
      this.stats.rxStream++;
      this.stats.sinceAck++;
      if (p.video) this.stats.videoBytes += p.video.length;
    }
  }

  /**
   * Channel slots for our acks — the flow control, and the thing that stalls a
   * third-party client after ~100 packets if it is wrong.
   *
   * Slot 0 is NOT a copy of the robot's slot 0: it is the seq_field of the last
   * type-2 packet we received on that link, in both the tx and rx half. Slots
   * 1..n stay the robot's own values, which is what the app does. Measured:
   * beyond-credit slack is exactly 0 (strict stop-and-wait) and each ack
   * advanced slot 0 by a mean of 97 packets.
   */
  ackChannels(linkId: number = this.linkId): Channel[] {
    const ch = this.robotChannels.map((c) => ({ ...c }));
    const rx = this.rxStream.get(linkId);
    if (ch.length && rx !== undefined) {
      ch[0]!.tx = rx;
      ch[0]!.rx = rx;
    }
    return ch;
  }

  /** The keepalive/ack packet. Send it at a steady rate: it is the throttle. */
  ackPacket(linkId: number = this.linkId): Uint8Array {
    const pkt = buildControl(seqField(this.seq13), this.ackChannels(linkId), undefined, SWV2_TYPE.P2R_CONTROL, linkId);
    this.seq13 = (this.seq13 + 1) & 0x1fff;
    this.stats.acks++;
    this.stats.sinceAck = 0;
    return pkt;
  }

  /**
   * Carry a DUML v2 request to the robot. The app puts ordinary requests in
   * type-4 packets with header seq_field 0 and the channel slots as above;
   * type-5 is rarer (62 of 26 336 packets) and carries the buffer-name traffic.
   */
  request(cmdSet: number, cmdId: number, payload: Uint8Array = new Uint8Array(0),
          opts: { receiver?: number; sender?: number; reliable?: boolean; linkId?: number } = {}): Uint8Array {
    const frame = encodeV2({
      sender: opts.sender ?? 0x02,
      receiver: opts.receiver ?? 0x09,
      seq: this.frameSeq++ & 0xffff,
      flags: 0x20,
      cmdSet,
      cmdId,
      payload,
    });
    const linkId = opts.linkId ?? this.linkId;
    if (opts.reliable) {
      const sf = seqField(this.seq13);
      const pkt = buildReliable(sf, this.prevSeqField, this.ctr, frame, SWV2_TYPE.P2R_RELIABLE, linkId);
      this.prevSeqField = sf;
      this.seq13 = (this.seq13 + 1) & 0x1fff;
      this.ctr = (this.ctr + 1) & 0xffff;
      return pkt;
    }
    return buildControl(0, this.ackChannels(linkId), frame, SWV2_TYPE.P2R_CONTROL, linkId);
  }

  /**
   * One stick sample on the wire: `00/01` in a type-4 packet, the same shape the
   * official app sends — header seq_field 0, the channel slots as `ackChannels`
   * puts them, so this packet IS an ack. A driver that streams it at 50 Hz never
   * has to send a separate ack, and the window never stalls.
   *
   * `mask` defaults to `STICK_MASK_ALL`: the mask is the actuation gate, and
   * holding both sticks engaged is the only setting that can never gate a channel
   * off (see the §1.9 gate table).
   */
  stickPacket(channels: StickChannels, opts: { mask?: number; receiver?: number } = {}): Uint8Array {
    const pkt = this.request(0x00, 0x01, stickPack(channels, opts.mask ?? STICK_MASK_ALL),
      { receiver: opts.receiver ?? 0x09 });
    // It went out carrying `ackChannels`, so the robot credits it: this send IS an
    // ack. Counting it keeps the credit guard from paying twice — at 50 Hz of
    // stick frames the timer acks are redundant, which is why the app's own
    // driving session needed no separate ack cadence at all.
    this.stats.acks++;
    this.stats.sinceAck = 0;
    return pkt;
  }

  /** Credit we still hold before the robot must stop, in type-2 packets. */
  credit(linkId: number = this.linkId): number | undefined {
    const rx = this.rxStream.get(linkId);
    if (rx === undefined) return undefined;
    return SWV2_WINDOW - this.stats.sinceAck;
  }
}
