/**
 * Frame boundaries on a byte-stream carrier — NOTES/13_wire_driver_guide.md §2.3.
 *
 * UDP hands the parser one whole message per datagram, so `decodeAll` can be
 * stateless. The USB CDC gadget (and any UART) is a bare byte stream instead,
 * and two things happen there that a datagram parser cannot survive:
 *
 *  - the first bytes after opening the port are the tail of a frame the robot
 *    was already writing — VERIFIED, the robot pushes DUML before the host
 *    sends anything, so a partial frame is normal and not corruption;
 *  - the robot occasionally writes plain ASCII status text into the same
 *    stream — VERIFIED, e.g. "0 0 0 0 ... 4206 3713", which is junk to us.
 *
 * So this class keeps a buffer, finds SOF, and resyncs one byte at a time past
 * anything that does not decode, without tearing down the session.
 */
import { decode, SOF } from './frame.ts';
import type { Frame } from './frame.ts';

/** Longest buffer worth holding: the frame codec caps a frame at 1024 bytes. */
const MAX_PENDING = 1024;

export interface DeframerStats {
  /** bytes fed in total */
  bytes: number;
  /** frames decoded */
  frames: number;
  /** bytes skipped while resyncing — junk, not lost frames, if frames keep flowing */
  junk: number;
}

export class StreamDeframer {
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private s: DeframerStats = { bytes: 0, frames: 0, junk: 0 };

  get stats(): DeframerStats {
    return { ...this.s };
  }

  /** Bytes held back because they look like the start of an unfinished frame. */
  get pending(): number {
    return this.buf.length;
  }

  clear(): void {
    this.buf = new Uint8Array(0);
  }

  feed(chunk: Uint8Array): Frame[] {
    this.s.bytes += chunk.length;
    if (this.buf.length) {
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
    } else {
      this.buf = chunk;
    }

    const out: Frame[] = [];
    let off = 0;
    while (off < this.buf.length) {
      if (this.buf[off] !== SOF) {
        off++;
        this.s.junk++;
        continue;
      }
      let r: { frame: Frame; consumed: number } | null;
      try {
        r = decode(this.buf, off);
      } catch {
        // bad length or a failed CRC: this SOF was junk, hunt for the next one
        off++;
        this.s.junk++;
        continue;
      }
      if (!r) break; // header says more bytes are coming — wait for the next read
      out.push(r.frame);
      this.s.frames++;
      off += r.consumed;
    }

    // Copy anything retained: callers reuse their read buffer, and a partial
    // frame that aliases it would be overwritten by the next read.
    const rest = this.buf.subarray(off);
    this.buf = rest.length ? new Uint8Array(rest) : new Uint8Array(0);
    // A plausible-but-never-completing header cannot outgrow the codec's own
    // limit, but keep a hard ceiling so a stuck stream cannot leak memory.
    if (this.buf.length > MAX_PENDING) {
      this.s.junk += this.buf.length - MAX_PENDING;
      this.buf = this.buf.slice(this.buf.length - MAX_PENDING);
    }
    return out;
  }
}
