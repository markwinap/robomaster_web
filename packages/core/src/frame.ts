/**
 * DUML v1 frame codec — NOTES/14_raw_protocol_spec.md §2.
 *
 *  0x00  0x55              SOF
 *  0x01  len_lo       \    total frame length incl. header and crc16, 10 bits,
 *  0x02  len_hi(2b)   /    bit10 always set; len = 13 + len(payload)
 *  0x03  crc8                over bytes 0x00..0x02
 *  0x04  sender packid
 *  0x05  receiver packid
 *  0x06  seq_lo
 *  0x07  seq_hi
 *  0x08  attri
 *  0x09  cmd_set
 *  0x0a  cmd_id
 *  0x0b… payload
 *  -2,-1 crc16 (lo byte first)
 */
import { crc8, crc16 } from './crc.ts';

export const SOF = 0x55;
export const HEADER_LEN = 11;
export const TRAILER_LEN = 2;

/** attri bits — §2. Only cipher id 0 has ever been observed on the wire. */
export const ATTRI_ACK = 0x80; // bit7 is_ack (replies)
export const ATTRI_ACK_ON_FINISH = 0x40; // need-ack 01: ack when finished
export const ATTRI_ACK_IMMEDIATE = 0x20; // need-ack 10: ack immediately
export const ATTRI_ACK_BOTH = 0x60;

export interface Frame {
  sender: number;
  receiver: number;
  seq: number;
  attri: number;
  cmdSet: number;
  cmdId: number;
  payload: Uint8Array;
}

export function isAck(f: Frame): boolean {
  // Rule (§2): test ONLY bit 7 — firmware ACKs carried attri 0xc0 while the
  // sim answers the same request with 0x80; never compare the whole byte.
  return (f.attri & ATTRI_ACK) !== 0;
}

/** Reference client counts 10000..20000 and wraps. */
export class Seq {
  private n = 10_000;
  next(): number {
    const v = this.n;
    this.n = this.n >= 20_000 ? 10_000 : this.n + 1;
    return v;
  }
}

export function encode(f: Frame): Uint8Array {
  const len = 13 + f.payload.length;
  const buf = new Uint8Array(len);
  buf[0] = SOF;
  buf[1] = len & 0xff;
  buf[2] = ((len >>> 8) & 0x03) | 0x04; // bit10 always set
  buf[3] = crc8(buf, 0, 3);
  buf[4] = f.sender;
  buf[5] = f.receiver;
  buf[6] = f.seq & 0xff;
  buf[7] = (f.seq >>> 8) & 0xff;
  buf[8] = f.attri;
  buf[9] = f.cmdSet;
  buf[10] = f.cmdId;
  buf.set(f.payload, 11);
  const c = crc16(buf, 0, len - 2);
  buf[len - 2] = c & 0xff;
  buf[len - 1] = (c >>> 8) & 0xff;
  return buf;
}

export class FrameError extends Error {}

/**
 * Decode one frame from the head of `buf`. Returns the frame and the number of
 * bytes consumed, or null when more bytes are needed (UDP datagrams arrive
 * whole, but the same parser is reused for stream framing in tests).
 */
export function decode(
  buf: Uint8Array,
  offset = 0
): { frame: Frame; consumed: number } | null {
  if (buf.length - offset < HEADER_LEN + TRAILER_LEN) return null;
  if (buf[offset] !== SOF) throw new FrameError(`bad SOF 0x${buf[offset]?.toString(16)}`);
  const len = ((buf[offset + 1]! | (buf[offset + 2]! << 8)) & 0x3ff) >>> 0;
  if (len < 13 || len > 1024) throw new FrameError(`bad length ${len}`);
  if (buf.length - offset < len) return null;
  if (crc8(buf, offset, offset + 3) !== buf[offset + 3]) throw new FrameError('bad crc8');
  const got = (buf[offset + len - 2]! | (buf[offset + len - 1]! << 8)) >>> 0;
  const want = crc16(buf, offset, offset + len - 2);
  if (got !== want) throw new FrameError(`bad crc16 (got 0x${got.toString(16)} want 0x${want.toString(16)})`);
  return {
    frame: {
      sender: buf[offset + 4]!,
      receiver: buf[offset + 5]!,
      seq: (buf[offset + 6]! | (buf[offset + 7]! << 8)) >>> 0,
      attri: buf[offset + 8]!,
      cmdSet: buf[offset + 9]!,
      cmdId: buf[offset + 10]!,
      payload: buf.slice(offset + 11, offset + len - 2),
    },
    consumed: len,
  };
}

/**
 * Split a UDP receive buffer into frames. A single datagram may carry several
 * frames (the firmware batches pushes); bad frames are skipped byte-by-byte.
 */
export function decodeAll(buf: Uint8Array): Frame[] {
  const out: Frame[] = [];
  let off = 0;
  while (off < buf.length) {
    try {
      const r = decode(buf, off);
      if (!r) break;
      out.push(r.frame);
      off += r.consumed;
    } catch {
      off++; // resync: hunt for the next SOF
    }
  }
  return out;
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}
