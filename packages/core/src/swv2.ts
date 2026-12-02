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
 * work here, and neither does anything else in that family. The exception is the
 * stick command below, which is answered and actuates: it is addressed to the
 * video encoder host (0x09), not to the flight-controller hosts.
 *
 * What it IS: the app's own control channel, and the app actuates the robot with
 * one frame — `SPECIAL / RM_CONTROL` (cmd_set 0x01, cmd_id 0x04), an 11-byte stick
 * payload (§1.9, `stickPack` below). That is keyless, needs no SDK service, no
 * bridge and nothing installed on the robot, and it rides the same session as the
 * video: a stick frame is a type-4 packet, so at 50 Hz it doubles as the
 * flow-control ack. Verified on hardware — the robot drives off a bare manage
 * handshake plus stick frames. It is also a *documented* command: the SDK that
 * ships on the robot names it `DUSS_MB_CMD_SPECIAL_RM_CONTROL`.
 *
 * This module is pure: builders, parsers, the stick codec and the counter/ack
 * state machine, with no I/O, so the flow-control rule and the stick packing are
 * unit-testable byte-for-byte. The carrier lives in the gateway
 * (`SwV2Link`).
 */
import { crc16, crc8 } from './crc.ts';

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
 * the v1 layout in frame.ts by its 10-bit length, its header crc8, and its
 * three-byte command id.
 *
 * The layout is not a guess: the Python SDK that ships on the robot builds these
 * frames itself (`dji_sdk_src/robomaster/duss_event_msg.py:113`), and all 4 199
 * frames of a real app session match it byte-for-byte, crc8 included.  Getting
 * bytes 2 and 3 wrong is what makes this command set look app-proprietary, so
 * every field is spelled out:
 *
 *  0x00 0x55        SOF
 *  0x01 len_lo      \  10-bit total frame length incl. crc16, = 13 + len(payload)
 *  0x02 len_hi      /  bit 2 of 0x02 is bit 8 of the length; bit 3 is a marker
 *                       set on every frame ever captured, which is why this byte
 *                       always reads 0x04 under 256 bytes.  It is NOT a
 *                       protocol/version field.
 *  0x03 crc8        CRC-8 over bytes 0..2 only (same table as v1: reflected
 *                       0x8c, init 0x77).  NOT flags — it is what a decoder
 *                       should check first.
 *  0x04 sender      host id (0x02 = mobile, 0x09 = dji_hdvt_uav, 0x28 = media)
 *  0x05 receiver
 *  0x06 seq u16le
 *  0x08 cmd_type    0x00 REQ | 0x40 REQ+want-ack | 0x80 ACK | 0xc0 ACK+want-ack
 *  0x09 cmd_set     0x00 COMMON, 0x01 SPECIAL, 0x02 CAMERA, 0x07 WIFI,
 *                       0x0a VISION, 0x3f RM, 0x48 VIRTUAL_BUS, …
 *  0x0a cmd_id      the command within that set
 *  0x0b payload
 *  -2 crc16 le      same CRC-16 as v1 (reflected 0x1021, init 0x3692)
 *
 * The three id bytes are the whole story of this protocol: what earlier notes
 * called "`00/01`" or "`40/3f`" was reading (cmd_type, cmd_set) and dropping
 * cmd_id.  Read correctly, the app's traffic *is* the documented SDK command set —
 * the stick frame is SPECIAL/0x04 `RM_CONTROL`, the 1 Hz keepalive is RM/0x04,
 * telemetry pushes are RM/0x12 and RM/0xa5, and so on.  `tools/pcap_cmds.py` in
 * dji_robomaster_re names a whole capture this way.
 */
export interface V2Frame {
  sender: number;
  receiver: number;
  seq: number;
  cmdType: number;
  cmdSet: number;
  cmdId: number;
  payload: Uint8Array;
}

/** Byte 0x02 bit 3: set on every frame in every capture, so it reads as a constant. */
export const V2_LEN_MARKER = 0x04;
export const V2_HDR_LEN = 11;
/** cmd_type values: bit 6 asks for an ack, bit 7 says this frame *is* one. */
export const V2_CMD_TYPE = {
  REQ: 0x00,
  REQ_ACK: 0x40,
  ACK: 0x80,
  ACK_ACK: 0xc0,
} as const;

export function isV2Ack(f: V2Frame): boolean {
  return (f.cmdType & 0x80) !== 0;
}

export function encodeV2(f: V2Frame): Uint8Array {
  const len = V2_HDR_LEN + f.payload.length + 2;
  const buf = new Uint8Array(len);
  buf[0] = 0x55;
  buf[1] = len & 0xff;
  buf[2] = ((len >>> 8) & 0x03) | V2_LEN_MARKER;
  buf[3] = crc8(buf, 0, 3);
  buf[4] = f.sender;
  buf[5] = f.receiver;
  buf[6] = f.seq & 0xff;
  buf[7] = (f.seq >>> 8) & 0xff;
  buf[8] = f.cmdType;
  buf[9] = f.cmdSet;
  buf[10] = f.cmdId;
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
    const len = buf[i + 1]! | ((buf[i + 2]! & 0x03) << 8);
    if (len < V2_HDR_LEN + 2 || i + len > buf.length) break;
    const frame = buf.subarray(i, i + len);
    const want = frame[len - 2]! | (frame[len - 1]! << 8);
    if (crc8(frame, 0, 3) !== frame[3]!) break;
    if (crc16(frame, 0, len - 2) !== want) break;
    out.push({
      sender: frame[4]!,
      receiver: frame[5]!,
      seq: frame[6]! | (frame[7]! << 8),
      cmdType: frame[8]!,
      cmdSet: frame[9]!,
      cmdId: frame[10]!,
      payload: frame.subarray(V2_HDR_LEN, len - 2),
    });
    i += len;
  }
  return out;
}

/**
 * The actuation frame: `SPECIAL / RM_CONTROL` (cmd_set 0x01, cmd_id 0x04 =
 * `DUSS_MB_CMD_SPECIAL_RM_CONTROL`), cmd_type REQ, mobile 0x02 → hdvt 0x09, in a
 * **type-4** packet, one frame per stick sample — ~50 Hz while driving, ~11 Hz
 * idle (measured over 2 322 captured frames, 22.6 Hz average). The payload is
 * exactly 11 bytes, an 88-bit little-endian bitfield (NOTES/14 §1.9):
 *
 *   bit 0..1     the engaged-stick mask (see STICK_MASK_* below)
 *   bit 8+11k    channel k, 11 bits, LSB-first, k = 0..6, centre 1024
 *   bit 85       fire trigger: set only while the app's fire button is held
 *   bit 86..87   always zero
 *
 * 2 + 6 spare + 7*11 = 88 bits, which is why the idle constant
 * `0000042000010840000210` has its set bits at 18, 29, 40, 51, 62, 73, 84 —
 * an arithmetic progression step 11, each one the bit-10 of a channel. That is
 * SBUS channel packing, and it matches hdvt's own packer (`FUN_00035e68` builds
 * `(v & 0x7ff) << 0xb` words), so the app sends a compact RC frame and hdvt turns
 * it into chassis and gimbal motion itself.
 *
 * The command id matters: earlier notes called this frame "`00/01`", which was
 * reading (cmd_type, cmd_set) and dropping cmd_id. It is a documented SDK command
 * that the SDK on the robot names, not an app-private one.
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
 *
 * **Bit 85 is the fire button**, which is how the app shoots without sending any
 * shoot command.  Across two app captures: the 323 stick frames of a drive with no
 * firing contain zero bit-85 frames and the robot pushes zero `RM/SHOOT_EVENT`; the
 * 2 322-frame capture that fired contains 155 bit-85 frames in 9 runs and 16
 * `RM/SHOOT_EVENT` (0x3f/0x50, payload `0000803f0100`) pushed back by the robot.
 * 141 of the 155 sit on mask 2 — the right stick, where the app's fire button is —
 * and 101 have every channel centred, i.e. the button pressed with no stick
 * deflection.  `RM/SHOOT_CMD` (0x3f/0x51), the SDK's own shoot command, is sent
 * **zero** times by the app.  Correlation is exact in both directions; one live
 * test is still owed before depending on it.
 */
export const STICK_PAYLOAD_LEN = 11;
export const STICK_CENTRE = 1024;
/** Measured app travel, so an offset beyond it is something the robot never saw. */
export const STICK_TRAVEL = 660;
export const STICK_CHANNELS = 7;
export const STICK_MASK_TRANSLATE = 1; // bit0: ch0/ch1 held
export const STICK_MASK_TURRET = 2; // bit1: ch4/ch6 held
export const STICK_MASK_ALL = 3;
/** The command this payload rides: SPECIAL / RM_CONTROL. */
export const STICK_CMD_SET = 0x01;
export const STICK_CMD_ID = 0x04;
/** Send rates the app itself uses for this frame. Measured off two captures by
 *  the mask byte: 48.4 Hz with a stick engaged, 12.1 Hz at mask 0 (NOTES/14 §1.9,
 *  NOTES/18 §3). 50/11 are within a couple of Hz of that and are what has been
 *  driven on hardware, so they stay. */
export const STICK_HZ_ACTIVE = 50;
export const STICK_HZ_IDLE = 11;

function unhex(h: string): Uint8Array {
  return Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
}

/** The app's idle constant: every channel centred, mask 0, fire clear. */
export const STICK_IDLE: Uint8Array = unhex('0000042000010840000210');

/** Channel offsets from centre, signed. Sparse: absent or 0 sits at centre. */
export type StickChannels = Record<number, number>;

export interface StickFrame {
  mask: number;
  /** bit 85 — the app's fire button */
  fire: boolean;
  /** bits 86-87, zero on every captured frame */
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
 * Encode an 11-byte SPECIAL/RM_CONTROL stick payload.
 *
 * `mask` defaults to whatever the offsets imply (what the app does); pass
 * `STICK_MASK_ALL` to hold both sticks engaged, which is what a driver should
 * send — hdvt reads the mask, and mask 3 means no channel is ever gated off.
 * `fire` is bit 85 and defaults to false: the app only sets it while its fire
 * button is held.
 *
 * Offsets are clamped to ±STICK_TRAVEL, deliberately: the wire field is 11 bits,
 * so an unclamped offset wraps through the field and comes out as a deflection in
 * the opposite direction — 2000 becomes a reverse command.
 */
export function stickPack(ch: StickChannels, mask: number | null = null, fire = false): Uint8Array {
  const m = mask === null ? stickMaskOf(ch) : mask & 3;
  let bits = BigInt(m);
  for (let k = 0; k < STICK_CHANNELS; k++) {
    const want = ch[k] ?? 0;
    const off = Math.max(-STICK_TRAVEL, Math.min(STICK_TRAVEL, Math.round(want)));
    bits |= (BigInt(STICK_CENTRE + off) & 0x7ffn) << (8n + BigInt(11 * k)); // 11-bit field
  }
  if (fire) bits |= 1n << 85n;
  const out = new Uint8Array(STICK_PAYLOAD_LEN);
  // little-endian: byte 0 holds bits 0..7. The idle constant starts `00 00 04`,
  // and the field's shape (mask, then the channel bits) is only readable this way.
  for (let i = 0; i < STICK_PAYLOAD_LEN; i++) {
    out[i] = Number(bits & 0xffn);
    bits >>= 8n;
  }
  return out;
}

/** Decode a SPECIAL/RM_CONTROL payload, or null when it is not one (length is the test). */
export function stickUnpack(payload: Uint8Array): StickFrame | null {
  if (payload.length !== STICK_PAYLOAD_LEN) return null;
  let bits = 0n;
  for (let i = STICK_PAYLOAD_LEN - 1; i >= 0; i--) bits = (bits << 8n) | BigInt(payload[i]!);
  const offsets: number[] = [];
  for (let k = 0; k < STICK_CHANNELS; k++)
    // 0x7ff, not a wider mask: reading past bit 10 of a channel pulls in the next
    // channel's low bits, which is how a centred channel reports a deflection
    offsets.push(Number((bits >> BigInt(8 + 11 * k)) & 0x7ffn) - STICK_CENTRE);
  return {
    mask: Number(bits & 3n),
    fire: ((bits >> 85n) & 1n) === 1n,
    spare: Number((bits >> 86n) & 3n),
    offsets,
  };
}

/**
 * What a full stick deflection (±660) actually buys, measured on the robot
 * (NOTES/14 §1.11): each channel held at fixed travel on a clear floor, read back
 * from the robot's own 10 Hz `gimbal_pos` push, translation by tape measure.
 *
 * These replace the SDK command maxima this constant used to carry (3f/21:
 * ±3.5 m/s, ±600 deg/s; 04/0c speed: 0-540 deg/s). Those are the **wired SDK**
 * path's wire maxima and were never checked against the stick frame; on this path
 * they are wrong by ~5x on translation, 2.2x on yaw and 26x on gimbal pitch.
 *
 * Two shape facts the numbers force:
 *  - `strafe` (ch0) is not a scaled copy of `vx` (ch1). The same travel gives ~4x
 *    less motion at full deflection and *nothing* at 25%, so that axis has a wide
 *    deadband. The app never sends ch0 alone above 27 counts — it drives by mixing
 *    ch0 with ch1 instead of strafing.
 *  - yaw is non-linear: 25% travel is 132 deg/s, 100% is 273 deg/s. A linear scale
 *    anchored at full travel therefore under-commands at mid-stick.
 *
 * Measured under the config our own `3f/09` arm write applies, one floor surface,
 * standing starts, 2-4 s holds; the translation figures are eyeball estimates (±20%).
 */
export const STICK_FULL_SCALE = { vx: 0.65, strafe: 0.15, wz: 273, pitch: 21 };

/** A command in the portal's units: m/s forward, m/s left, deg/s CCW, deg/s up. */
export interface MotionVector {
  vx?: number;
  vy?: number;
  wz?: number;
  pitch?: number;
}

/** Stick scale in the portal's units. `strafe` covers ch0; `vx` covers ch1. */
export interface StickScale {
  vx?: number;
  strafe?: number;
  wz?: number;
  pitch?: number;
}

/**
 * Command vector → stick offsets, on the verified channel map. Note the yaw sign
 * flip: 3f/21 z is CCW-positive, ch6 is clockwise-positive.
 *
 * A request beyond full scale saturates at full travel rather than overflowing the
 * 11-bit field: the portal's pad is calibrated in the SDK's ±3.5 m/s, so a full
 * stick on the sw_v2 path is a ratio of ~5 and simply means "full authority".
 */
export function sticksFromVector(
  v: MotionVector,
  scale: StickScale = STICK_FULL_SCALE,
): StickChannels {
  const vx = scale.vx ?? STICK_FULL_SCALE.vx;
  const strafe = scale.strafe ?? vx;
  const wz = scale.wz ?? STICK_FULL_SCALE.wz;
  const pitch = scale.pitch ?? STICK_FULL_SCALE.pitch;
  const ch: StickChannels = {};
  const put = (k: number, ratio: number) => {
    const r = Math.max(-1, Math.min(1, ratio));
    const off = Math.round(r * STICK_TRAVEL);
    if (off) ch[k] = off;
  };
  put(1, (v.vx ?? 0) / vx);
  put(0, (v.vy ?? 0) / strafe);
  put(6, -(v.wz ?? 0) / wz);
  put(4, (v.pitch ?? 0) / pitch);
  return ch;
}

/** True when two channel sets encode the same motion (0 and absent are equal). */
export function sticksEqual(a: StickChannels, b: StickChannels): boolean {
  for (let k = 0; k < STICK_CHANNELS; k++) if ((a[k] ?? 0) !== (b[k] ?? 0)) return false;
  return true;
}

/**
 * VIRTUAL_BUS/DATA_ANALYSIS (`0x48`/`0x08`) — the motion feedback this transport
 * gives back. VERIFIED on the wire plus the on-robot SDK's own parsing.
 *
 * The push is `u8 sub_mode, u8 msg_id` then the subscribed records **in
 * subscription order**. The app subscribes five subjects at 1 Hz; three are named
 * in the SDK's own uuid table (`battery_info`, `ns_pos`, `ns_vel`) and the record
 * sizes (10 + 14 + 12 + 24 = 60) put `ns_pos` at payload offset 26 and `ns_vel`
 * at 38. That is the only alignment in the 62-byte payload that yields sane
 * floats across a whole capture, and the third component of each vector is
 * exactly 0.0 in every frame. Reading one byte late returns denormals and 1e+16
 * garbage, which is the trap: these offsets are payload-relative, cmd_id
 * excluded. See `dji_robomaster_re/NOTES/14_raw_protocol_spec.md` §1.10.
 */
export const DATA_ANALYSIS_MOTION_LEN = 62;
/**
 * The other `48/08` subscription: `gimbal_pos`, 11 bytes, arriving at 10 Hz.
 * Same command id, different `msg_id` — see `decodeGimbalPosition`.
 */
export const DATA_ANALYSIS_GIMBAL_LEN = 11;

/**
 * The rate the `gimbal_pos` subscription asks for and the robot delivers —
 * measured at 10.3 Hz over 82 pushes on a live session (NOTES/14 §1.10). It is
 * the clock for turning a sample count into a duration: the 62-byte motion push
 * is only 1 Hz and is condition-gated, so this is the series to time a turn with.
 */
export const GIMBAL_PUSH_HZ = 10;

export interface MotionReport {
  /** subscription mode / message handle echoed by the push header */
  subMode: number;
  msgId: number;
  /** ns_pos — metres in the robot's own frame, origin wherever it started */
  position: { x: number; y: number };
  /** ns_vel[0:12] — velocity in the ground frame, m/s */
  velocityGround: { x: number; y: number };
  /** ns_vel[12:24] — velocity in the body frame, m/s */
  velocityBody: { x: number; y: number };
}

/** Decode a 62-byte DATA_ANALYSIS push, or null when it is not one. */
export function decodeDataAnalysis(payload: Uint8Array): MotionReport | null {
  if (payload.length < DATA_ANALYSIS_MOTION_LEN) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const f32 = (off: number) => view.getFloat32(off, true);
  return {
    subMode: payload[0]!,
    msgId: payload[1]!,
    position: { x: f32(26), y: f32(30) },
    velocityGround: { x: f32(38), y: f32(42) },
    velocityBody: { x: f32(50), y: f32(54) },
  };
}

/**
 * `gimbal_pos`, the other thing that rides `48/08`: 11 bytes, `u8 sub_mode=0`,
 * `u8 msg_id=0x0a`, then four `i16` LE angles at 0.1° and a flags byte. Field
 * order is the on-robot SDK's own (`rm_ctrl.py:4276-4277`), and it is VERIFIED
 * causally: driving `ch4` moved `pitchCur` from -13.7° to +36.6° in ~0.3 s while
 * `pitchGround` tracked it and `yawGround` held.
 *
 * This is the feedback worth closing a loop with. The 62-byte motion report
 * arrives at 1 Hz, so a 2 s calibration phase is two samples; this arrives at
 * 10 Hz, so the same phase is twenty — and it is gimbal angle, which is what
 * `ch4` commands directly. The robot sends it unprompted; nothing has to
 * subscribe (NOTES/14 §1.10).
 *
 * `flags` stays raw on purpose. Only 0 and 2 have ever been seen and they toggle
 * at push rate, so the `(return_center<<2)|option_mode` reading in NOTES/14 §7
 * is **unconfirmed** — do not branch on it.
 */
export interface GimbalPosition {
  /** Chassis yaw in the ground frame, degrees. Tracks the chassis, not the gimbal. */
  yawGround: number;
  /** Gimbal pitch in the chassis frame, degrees. What `ch4` commands. */
  pitchCur: number;
  /** Gimbal yaw in the chassis frame, degrees. */
  yawCur: number;
  /** Gimbal pitch in the ground frame, degrees. */
  pitchGround: number;
  flags: number;
}

const GIMBAL_ANGLE_SCALE = 1 / 10;

export function decodeGimbalPosition(payload: Uint8Array): GimbalPosition | null {
  if (payload.length < DATA_ANALYSIS_GIMBAL_LEN) return null;
  if (payload[0] !== 0x00 || payload[1] !== 0x0a) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const deg = (off: number) => view.getInt16(off, true) * GIMBAL_ANGLE_SCALE;
  return {
    yawGround: deg(2),
    pitchCur: deg(4),
    yawCur: deg(6),
    pitchGround: deg(8),
    flags: payload[10]!,
  };
}

/** Encode a `gimbal_pos` body — the mock robot uses it to exercise the decoder. */
export function encodeGimbalPosition(g: GimbalPosition): Uint8Array {
  const out = new Uint8Array(DATA_ANALYSIS_GIMBAL_LEN);
  out[0] = 0x00;
  out[1] = 0x0a;
  const view = new DataView(out.buffer);
  const put = (off: number, deg: number) =>
    view.setInt16(off, Math.round(deg / GIMBAL_ANGLE_SCALE), true);
  put(2, g.yawGround);
  put(4, g.pitchCur);
  put(6, g.yawCur);
  put(8, g.pitchGround);
  out[10] = g.flags & 0xff;
  return out;
}

/**
 * Wrap-corrected delta between two consecutive readings of a ±180° angle, in
 * degrees. `yawGround` is reported as a signed i16 at 0.1° and wraps at ±180, so
 * a plain subtraction across the wrap reports a ~360° jump — and a rate computed
 * from that is wrong by a whole turn. This is not hypothetical: an early chassis
 * yaw measurement read 39.5 deg/s this way when the true figure was ~131 deg/s
 * (retracted in NOTES/14 §1.11).
 *
 * Only valid between samples that are close together relative to the range,
 * which is what a 10 Hz push gives: at 0.1° resolution and a measured 273 deg/s
 * top rate, consecutive samples are ~27° apart.
 */
export function unwrapDelta(prev: number, next: number): number {
  let d = next - prev;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/**
 * A ±180° angle series as a continuous, unwrapped series: each sample is the
 * previous one plus the wrap-corrected delta. Use this before differencing or
 * spanning — `max - min` of the raw series is ~360 on a robot that barely turned
 * if it happened to straddle the wrap.
 */
export function unwrapSeries(values: readonly number[]): number[] {
  const out: number[] = [];
  let acc = 0;
  for (const [i, v] of values.entries()) {
    if (i === 0) acc = v;
    else acc += unwrapDelta(values[i - 1]!, v);
    out.push(acc);
  }
  return out;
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
   *
   * `cmdType` defaults to REQ_ACK (0x40) — what the app uses for everything it
   * expects an answer to. The stick frame is the exception: it is plain REQ.
   */
  request(cmdSet: number, cmdId: number, payload: Uint8Array = new Uint8Array(0),
          opts: { receiver?: number; sender?: number; reliable?: boolean; linkId?: number;
                  cmdType?: number } = {}): Uint8Array {
    const frame = encodeV2({
      sender: opts.sender ?? 0x02,
      receiver: opts.receiver ?? 0x09,
      seq: this.frameSeq++ & 0xffff,
      cmdType: opts.cmdType ?? V2_CMD_TYPE.REQ_ACK,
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
   * One stick sample on the wire: SPECIAL/RM_CONTROL in a type-4 packet, the same
   * shape the official app sends — header seq_field 0, the channel slots as
   * `ackChannels` puts them, so this packet IS an ack. A driver that streams it at
   * 50 Hz never has to send a separate ack, and the window never stalls.
   *
   * `mask` defaults to `STICK_MASK_ALL`: the mask is the actuation gate, and
   * holding both sticks engaged is the only setting that can never gate a channel
   * off (see the §1.9 gate table).  `fire` is bit 85, the app's fire button.
   */
  stickPacket(channels: StickChannels,
              opts: { mask?: number; receiver?: number; fire?: boolean } = {}): Uint8Array {
    const pkt = this.request(STICK_CMD_SET, STICK_CMD_ID,
      stickPack(channels, opts.mask ?? STICK_MASK_ALL, opts.fire ?? false),
      { receiver: opts.receiver ?? 0x09, cmdType: V2_CMD_TYPE.REQ });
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
