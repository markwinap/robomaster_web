/**
 * Incremental H.264 Annex-B parser → WebCodecs chunks.
 *
 * The robot streams a raw NAL stream with no container (spec §8). This parser
 * consumes arbitrary TCP chunks, splits NAL units on start codes, and emits
 * length-prefixed (AVCC) chunks with the keyFrame flag set, plus the avcC
 * description built from the SPS/PPS seen in-band.
 *
 * This is the only hot binary path in the browser; it is O(n) over bytes with
 * no allocation per byte. (WebCodecs itself decodes on the hardware path —
 * see README for why WASM is not used.)
 */

export const NAL = {
  SLICE: 1,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
} as const;

export interface NalChunk {
  /** AVCC: 4-byte big-endian length + NAL units, concatenated */
  data: Uint8Array;
  keyFrame: boolean;
}

export class AnnexBParser {
  private buf = new Uint8Array(0);
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private description: Uint8Array | null = null;
  /** pending parameter sets, flushed with the next VCL NAL */
  private pending: Uint8Array[] = [];
  private pendingKey = false;

  /** codec string for VideoDecoder config, e.g. "avc1.42e01e" — null until SPS seen */
  get codec(): string | null {
    if (!this.sps) return null;
    const h = (n: number) => n.toString(16).padStart(2, '0');
    return `avc1.${h(this.sps[1]!)}${h(this.sps[2]!)}${h(this.sps[3]!)}`;
  }

  /** avcC description for VideoDecoder config — null until SPS+PPS seen */
  get avcC(): Uint8Array | null {
    if (this.description) return this.description;
    if (!this.sps || !this.pps) return null;
    const s = this.sps, p = this.pps; // NAL units incl. their 1-byte header
    // The record holds the NAL *payloads*, not the Annex-B headers, so the size
    // must subtract them: over-allocating leaves trailing zero bytes, and Chrome
    // rejects the record outright ("Failed to parse avcC").
    const d = new Uint8Array(5 + 1 + 1 + (s.length - 1) + 1 + 1 + (p.length - 1));
    let o = 0;
    d[o++] = 1;
    d[o++] = s[1]!; // profile_idc
    d[o++] = s[2]!; // constraint flags
    d[o++] = s[3]!; // level_idc
    d[o++] = 0xff; // 6 bits reserved + 0b11 NAL length size 4
    d[o++] = 0xe1; // 3 bits reserved + 1 SPS
    d[o++] = (s.length - 1) & 0xff;
    d.set(s.subarray(1), o); o += s.length - 1;
    d[o++] = 1; // 1 PPS
    d[o++] = (p.length - 1) & 0xff;
    d.set(p.subarray(1), o);
    this.description = d;
    return d;
  }

  push(chunk: Uint8Array): NalChunk[] {
    // append to the working buffer
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;

    const out: NalChunk[] = [];
    const starts = this.findStartCodes(this.buf);
    if (starts.length === 0) return this.trimNoStartCode(out);

    let completeEnd = 0;
    for (let i = 0; i + 1 < starts.length; i++) {
      const nal = this.buf.subarray(starts[i]!.scEnd, starts[i + 1]!.scStart);
      completeEnd = starts[i + 1]!.scStart;
      this.consume(nal, out);
    }
    this.buf = this.buf.slice(completeEnd); // keep the trailing partial NAL
    return out;
  }

  /** Flush the final NAL at end of stream. */
  flush(): NalChunk[] {
    const out: NalChunk[] = [];
    if (this.buf.length > 3) {
      const starts = this.findStartCodes(this.buf);
      if (starts.length) this.consume(this.buf.subarray(starts[0]!.scEnd), out);
    }
    this.buf = new Uint8Array(0);
    return out;
  }

  /**
   * Drop the NAL being filled, because the transport says bytes are missing from
   * it. The robot's stream has no retransmission, so a lost packet leaves a hole
   * inside whichever unit was in progress: feeding that to a decoder is a fatal
   * error, and on a stream with no IDR frames an error costs a whole intra-refresh
   * cycle. Parameter sets already seen stay, so the next unit is still framed and
   * still keyed correctly.
   */
  resync(): void {
    this.buf = new Uint8Array(0);
  }

  private trimNoStartCode(out: NalChunk[]): NalChunk[] {
    if (this.buf.length > 4096) this.buf = this.buf.slice(-4); // garbage pre-roll
    return out;
  }

  private findStartCodes(b: Uint8Array): { scStart: number; scEnd: number }[] {
    const res: { scStart: number; scEnd: number }[] = [];
    let i = 0;
    while (i + 3 <= b.length) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) {
        res.push({ scStart: i, scEnd: i + 3 });
        i += 3;
      } else if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && i + 4 <= b.length && b[i + 3] === 1) {
        res.push({ scStart: i, scEnd: i + 4 });
        i += 4;
      } else i++;
    }
    return res;
  }

  private consume(nal: Uint8Array, out: NalChunk[]): void {
    if (nal.length < 2) return;
    const type = nal[0]! & 0x1f;
    if (type === NAL.SPS) { this.sps = nal.slice(); this.pending.push(nal); this.pendingKey = true; return; }
    if (type === NAL.PPS) { this.pps = nal.slice(); this.pending.push(nal); return; }
    if (type === NAL.AUD || type === NAL.SEI) return;

    const isVcl = type === NAL.SLICE || type === NAL.IDR;
    if (!isVcl) return;
    // Hold slices until the parameter sets that describe them are known. A VCL
    // chunk before an SPS+PPS is undecodable by definition — there is no avcC to
    // configure a decoder with, and WebCodecs rejects a delta chunk that has no
    // key chunk in front of it. So a stream joined mid-GOP starts at the next
    // SPS, which on this encoder is the 1.8 s rolling intra refresh.
    if (!this.sps || !this.pps) return;

    const nalus = [...this.pending, nal];
    const key = this.pendingKey || type === NAL.IDR;
    this.pending = [];
    this.pendingKey = false;

    let size = 0;
    for (const n of nalus) size += 4 + n.length;
    const data = new Uint8Array(size);
    let o = 0;
    for (const n of nalus) {
      new DataView(data.buffer).setUint32(o, n.length, false);
      data.set(n, o + 4);
      o += 4 + n.length;
    }
    out.push({ data, keyFrame: key });
  }
}
