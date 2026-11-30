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
  /**
   * The parameter sets this chunk is described by, as a codec string and an avcC
   * record. They belong to the chunk rather than to the parser because a decoder
   * has to be configured with the sets its *first* chunk uses: Chromium checks a
   * key chunk against the description it was configured with, and answers a seed
   * whose parameter sets differ with "An EncodedVideoChunk was marked as type
   * `key` but wasn't a key frame". Later switches ride in-band.
   */
  codec: string;
  description: Uint8Array;
}

/** "avc1.PPCCLL" from an SPS: profile_idc, constraint flags, level_idc */
const codecString = (sps: Uint8Array): string => {
  const h = (n: number) => n.toString(16).padStart(2, '0');
  return `avc1.${h(sps[1]!)}${h(sps[2]!)}${h(sps[3]!)}`;
};

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** Annex-B start codes in order — 3- or 4-byte — with the offset just past each */
function scanStartCodes(b: Uint8Array): { scStart: number; scEnd: number }[] {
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

/**
 * Offset of the first access unit delimiter's start code, or -1.
 *
 * An AUD is the only place a raw Annex-B stream can be cut open safely: everything
 * before it is a complete picture, everything after it starts a new one. Inside a
 * NAL the byte pattern cannot occur by accident — emulation prevention bytes keep
 * `00 00 01` out of NAL payloads — so this needs no full parse.
 */
export function audBoundary(bytes: Uint8Array): number {
  for (let i = 0; i + 4 <= bytes.length; i++) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1 && (bytes[i + 3]! & 0x1f) === NAL.AUD)
      return i;
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1
      && i + 5 <= bytes.length && (bytes[i + 4]! & 0x1f) === NAL.AUD)
      return i;
  }
  return -1;
}

/**
 * The parameter sets a raw Annex-B byte stream declares, tracked without framing
 * pictures. The gateway uses it to follow its own seed with the stream's sets.
 *
 * That is not a nicety. The seed comes from a different encoder, so its SPS and
 * PPS describe a different bitstream: different profile, different reference and
 * frame-number limits, different picture-order-count type. A decoder configured
 * with the seed's sets will decode the seed, and then die on the stream's own
 * slices if they are handed to it while the seed's sets are still in force —
 * measured on the live capture: 192 chunks fed, 0 frames, "Decoding error"; the
 * same stream held until its own sets arrive, 174 chunks, 174 frames, no error.
 * The robot re-sends its sets only every 1.8 s, so waiting for the next one is
 * 1.8 s of black; the gateway has seen them since the session began, so it can
 * put them on the wire immediately.
 */
export class ParameterSetTracker {
  private buf = new Uint8Array(0);
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;

  /** feed the same bytes the browser's parser is fed, in the same order */
  push(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;

    const starts = scanStartCodes(this.buf);
    let completeEnd = 0;
    for (let i = 0; i + 1 < starts.length; i++) {
      const nal = this.buf.subarray(starts[i]!.scEnd, starts[i + 1]!.scStart);
      completeEnd = starts[i + 1]!.scStart;
      const type = nal[0]! & 0x1f;
      if (type === NAL.SPS) this.sps = nal.slice();
      else if (type === NAL.PPS) this.pps = nal.slice();
    }
    this.buf = this.buf.slice(completeEnd);
  }

  /** the sets in force, as Annex-B bytes — what to append after a foreign seed */
  get annexb(): Uint8Array | null {
    if (!this.sps || !this.pps) return null;
    const sc = [0, 0, 0, 1];
    return Uint8Array.from([...sc, ...this.sps, ...sc, ...this.pps]);
  }
}

export class AnnexBParser {
  private buf = new Uint8Array(0);
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  /** parameter sets waiting for the access unit they describe */
  private pending: Uint8Array[] = [];
  /**
   * The access unit being assembled. A picture may be split across several slice
   * NALs — the robot uses 3-5, the gateway's seed uses 8 — and WebCodecs wants
   * one chunk per access unit. Feeding the extra slices as separate chunks is
   * fatal on both platform decoders: verified against the live bytes, one chunk
   * per access unit decodes 21/21 frames in Chromium and Safari, one chunk per
   * slice decodes 0 and dies with a decoding error.
   */
  private group: Uint8Array[] = [];
  private groupPrefix: Uint8Array[] = [];
  private groupKey = false;
  /** the parameter sets the open access unit is described by */
  private groupSps: Uint8Array | null = null;
  private groupPps: Uint8Array | null = null;
  /**
   * Access units discarded because they were never delimited — a client joining
   * mid-picture, or a transport hole. Surfaced in the HUD: a stream that starts
   * with one dropped unit is normal, one that drops units continuously is not.
   */
  droppedUnits = 0;

  /** codec string for VideoDecoder config, e.g. "avc1.42e01e" — null until SPS seen */
  get codec(): string | null {
    return this.sps ? codecString(this.sps) : null;
  }

  /** avcC description for the parameter sets in force — null until SPS+PPS seen */
  get avcC(): Uint8Array | null {
    return this.sps && this.pps ? this.record(this.sps, this.pps) : null;
  }

  private cached: { sps: Uint8Array; pps: Uint8Array; rec: Uint8Array } | null = null;

  /** AVCDecoderConfigurationRecord for one pair of parameter sets */
  private record(sps: Uint8Array, pps: Uint8Array): Uint8Array {
    const c = this.cached;
    // The robot re-sends identical sets every 45 frames, so comparing bytes keeps
    // one record alive across the whole stream instead of rebuilding it per frame.
    if (c && sameBytes(c.sps, sps) && sameBytes(c.pps, pps)) return c.rec;
    const s = sps, p = pps; // NAL units incl. their 1-byte header
    // Each parameter set is stored whole, nal_unit() header byte included, and
    // its length field counts that byte. Dropping the header is the mistake to
    // avoid: the record still parses, but Chromium reads the parameter sets out
    // of the description to classify chunks, and a seed whose sets are stored
    // header-less is not recognised — it answers "An EncodedVideoChunk was
    // marked as type `key` but wasn't a key frame". This is what ffmpeg and
    // every MP4 write, and it is the form both platform decoders accept.
    //
    // spsLength/ppsLength are written as 16 bits, which is what ffmpeg writes and
    // the only form this Chromium build's parser accepts — the ISO uint8 form
    // parses as a zero-length SPS there and configure() dies with "Failed to parse
    // avcC". Verified against Chromium: uint8 lengths => isConfigSupported false,
    // uint16 lengths => true, same bytes otherwise.
    // 6-byte header (the last byte is the reserved bits plus the SPS count), then
    // per parameter set: a 16-bit length and the NAL. Built as a list so the byte
    // count cannot drift away from the bytes actually written — a trailing zero
    // here is what makes a decoder reject the record.
    const head = [1, s[1]!, s[2]!, s[3]!, 0xff, 0xe1]; // 0xe1: reserved + 1 SPS
    const spsRec = [s.length >> 8, s.length & 0xff, ...s]; // SPS count is in the header
    const ppsRec = [1, p.length >> 8, p.length & 0xff, ...p]; // 1 PPS
    const rec = Uint8Array.from([...head, ...spsRec, ...ppsRec]);
    this.cached = { sps: s.slice(), pps: p.slice(), rec };
    return rec;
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

  /** Flush the final NAL and the access unit assembled so far. */
  flush(): NalChunk[] {
    const out: NalChunk[] = [];
    if (this.buf.length > 3) {
      const starts = this.findStartCodes(this.buf);
      if (starts.length) this.consume(this.buf.subarray(starts[0]!.scEnd), out);
    }
    this.buf = new Uint8Array(0);
    this.closeGroup(out);
    return out;
  }

  /**
   * Drop the NAL being filled, because the transport says bytes are missing from
   * it. The robot's stream has no retransmission, so a lost packet leaves a hole
   * inside whichever unit was in progress: feeding that to a decoder is a fatal
   * error. The half-assembled access unit around it goes too — one bad slice makes
   * the whole picture undecodable — while the parameter sets already seen stay, so
   * the next unit is still framed and still keyed correctly.
   */
  resync(): void {
    this.buf = new Uint8Array(0);
    this.group = [];
    this.groupPrefix = [];
    this.groupKey = false;
    this.groupSps = null;
    this.groupPps = null;
  }

  private trimNoStartCode(out: NalChunk[]): NalChunk[] {
    if (this.buf.length > 4096) this.buf = this.buf.slice(-4); // garbage pre-roll
    return out;
  }

  private findStartCodes(b: Uint8Array): { scStart: number; scEnd: number }[] {
    return scanStartCodes(b);
  }

  private consume(nal: Uint8Array, out: NalChunk[]): void {
    if (nal.length < 2) return;
    const type = nal[0]! & 0x1f;
    // Parameter sets interrupted the picture being assembled. On this stream that
    // only happens when a client joins (or resyncs) part way through an access
    // unit, because the encoder always writes AUD → SPS → PPS → slices in that
    // order at a unit boundary. A unit with no boundary on either side is a
    // fragment: handing one to a decoder is fatal, and the gateway has just put a
    // seed in front of these bytes anyway, so the fragment is dropped and the
    // count is kept for the HUD.
    if (type === NAL.SPS) { this.dropGroup(); this.sps = nal.slice(); this.holdSet(nal); return; }
    if (type === NAL.PPS) { this.dropGroup(); this.pps = nal.slice(); this.holdSet(nal); return; }
    // The AUD delimits access units, and this encoder writes one in front of every
    // single one (576 AUDs for 576 access units in the live capture), so it is the
    // boundary signal the grouping relies on.
    if (type === NAL.AUD) { this.closeGroup(out); return; }
    if (type === NAL.SEI) return;

    const isVcl = type === NAL.SLICE || type === NAL.IDR;
    if (!isVcl) return;
    // Hold slices until the parameter sets that describe them are known. A VCL
    // chunk before an SPS+PPS is undecodable by definition — there is no avcC to
    // configure a decoder with, and WebCodecs rejects a delta chunk that has no
    // key chunk in front of it.
    if (!this.sps || !this.pps) return;

    // An IDR cannot share a picture with slices already collected: first_slice_
    // mb_in_picture says where a picture starts, and a second IDR is a new
    // picture. Without this the gateway's seed would be appended to whatever unit
    // was open when it arrived — one chunk holding two parameter sets and two
    // pictures, which both platform decoders reject.
    if (type === NAL.IDR && this.group.length && !this.groupKey) this.closeGroup(out);

    // A picture is one slice type throughout: an IDR picture cannot be followed by
    // P-slices in the same unit. This is the other half of keeping the gateway's
    // seed alone in its own access unit — the seed is also written with a trailing
    // AUD (SEED_TAIL) so it closes itself rather than waiting for the robot's next
    // AUD, which would let the robot's slices join it first.
    if (type === NAL.SLICE && this.groupKey) this.closeGroup(out);

    if (this.group.length === 0) {
      this.groupPrefix = this.pending;
      this.pending = [];
      this.groupSps = this.sps;
      this.groupPps = this.pps;
    }
    this.group.push(nal);
    // Only an actual IDR is an entry point. This encoder's SPS-prefixed access
    // units are P-slices from its rolling intra refresh, and a browser will not
    // start from one: Chromium's WebCodecs validator throws on the chunk and
    // Safari's decoder dies with "Decoder failure". The gateway supplies the
    // missing IDR instead (gateway/src/seed.ts), so keyFrame here means "a decoder
    // can legally begin with this chunk" and nothing else.
    if (type === NAL.IDR) this.groupKey = true;
  }

  /**
   * Keep one parameter set per type waiting for the access unit it describes. The
   * newest is the one in force, and a chunk that carried the same SPS twice would
   * just be wasted bytes in front of it — which is what happens after the gateway's
   * seed, whose frame carries the stream's sets and the robot then writes its own
   * again in front of the next picture.
   */
  private holdSet(nal: Uint8Array): void {
    const type = nal[0]! & 0x1f;
    for (let i = this.pending.length - 1; i >= 0; i--)
      if ((this.pending[i]![0]! & 0x1f) === type) { this.pending[i] = nal; return; }
    this.pending.push(nal);
  }

  /** discard an access unit that was never delimited — see consume */
  private dropGroup(): void {
    if (this.group.length === 0) return;
    this.droppedUnits++;
    this.group = [];
    this.groupPrefix = [];
    this.groupKey = false;
    this.groupSps = null;
    this.groupPps = null;
  }

  /** emit the access unit assembled so far as one chunk */
  private closeGroup(out: NalChunk[]): void {
    if (this.group.length === 0) return;
    const nalus = [...this.groupPrefix, ...this.group];
    const key = this.groupKey;
    const sps = this.groupSps, pps = this.groupPps;
    this.group = [];
    this.groupPrefix = [];
    this.groupKey = false;
    this.groupSps = null;
    this.groupPps = null;

    let size = 0;
    for (const n of nalus) size += 4 + n.length;
    const data = new Uint8Array(size);
    let o = 0;
    for (const n of nalus) {
      new DataView(data.buffer).setUint32(o, n.length, false);
      data.set(n, o + 4);
      o += 4 + n.length;
    }
    // The chunk carries its own description because the decoder has to be
    // configured with the parameter sets its first chunk uses.
    out.push({ data, keyFrame: key, codec: codecString(sps!), description: this.record(sps!, pps!) });
  }
}
