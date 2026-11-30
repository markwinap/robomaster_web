/**
 * Video pipeline: gateway binary chunks → Annex-B parse → WebCodecs
 * VideoDecoder (hardware path) → canvas.
 *
 * WebCodecs is the optimized choice here: decoding runs on the platform's
 * hardware video path, which beats any WASM software decoder (ffmpeg.wasm)
 * by an order of magnitude. The only JS work is the O(n) NAL split in @rmw/core.
 */
import { AnnexBParser, type NalChunk } from '@rmw/core';

export class VideoPipeline {
  private parser = new AnnexBParser();
  private decoder: VideoDecoder | null = null;
  private configured = false;
  /** the codec string the decoder is configured for, tracked for the log line */
  private codec: string | null = null;
  /**
   * WebCodecs refuses a delta chunk with no key chunk in front of it, and this
   * encoder emits no IDR at all (dji_robomaster_re NOTES/14 §1.4.2) — its GOP is
   * a rolling intra refresh, so every chunk the robot sends is a delta. The only
   * key chunk on the wire is the seed the gateway puts in front of the stream.
   * So after a configure, a reset or a decoder error we drop deltas until a seed
   * arrives, and we ask the gateway for one rather than wait forever.
   */
  private waitingForKey = true;
  framesDecoded = 0;
  /** chunks handed to the decoder — the difference against framesDecoded is the stall */
  framesFed = 0;
  /** when the last frame came out, so a stall is measured rather than assumed */
  private lastFrameAt = performance.now();
  /** transport holes the gateway told us about, i.e. dropped 10607 packets */
  gaps = 0;
  /** decoder instances that died — each one costs a seed round trip to recover */
  decodeErrors = 0;
  /** chunks the browser refused to even queue, i.e. its key-frame validator said no */
  rejected = 0;
  /** seeds we have asked for, so a stall is diagnosable */
  seedsRequested = 0;
  /** in-band parameter-set switches seen (the seed's sets differ from the robot's) */
  paramSwitches = 0;
  /** the chunk most recently handed to the decoder, for diagnosing its errors */
  private lastFed: { bytes: number; key: boolean; queue: number } | null = null;
  private lastSeedRequested = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private onError: (msg: string) => void,
    /** asks the gateway for the IDR this stream does not carry */
    private requestSeed: () => void = () => undefined
  ) {}

  get supported(): boolean {
    return typeof VideoDecoder !== 'undefined';
  }

  reset(): void {
    this.parser = new AnnexBParser();
    this.configured = false;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = null;
  }

  /**
   * The gateway says the transport dropped packets, so the Annex-B bytes it just
   * sent have a hole in them. Drop the unit the hole landed in: a corrupt NAL is
   * fatal to the decoder instance, and recovering from that costs a seed round
   * trip. The decoder itself keeps its state — the gateway puts a fresh seed in
   * front of the bytes that follow the hole, which refreshes the picture.
   */
  markGap(): void {
    this.parser.resync();
    this.gaps++;
  }

  /** re-enter the stream: the decoder is gone, so the next chunk must be a seed */
  private waitForSeed(why: string): void {
    this.configured = false;
    this.waitingForKey = true;
    this.askForSeed(why);
  }

  /** rate limited: a stall re-asks at most twice a second, not 25 times a second */
  private askForSeed(why: string): void {
    const now = performance.now();
    if (now - this.lastSeedRequested < 500) return;
    this.lastSeedRequested = now;
    this.seedsRequested++;
    this.requestSeed();
    this.onError(`video: ${why} — asked the gateway for its seed (#${this.seedsRequested})`);
  }

  push(chunk: Uint8Array): void {
    if (!this.supported) return;
    for (const c of this.parser.push(chunk)) {
      // The decoder is configured from the first chunk's own parameter sets. It
      // has to be that chunk: Chromium checks a key chunk against the description
      // it was configured with, so configuring with the robot's sets and then
      // feeding the gateway's seed answers "An EncodedVideoChunk was marked as
      // type `key` but wasn't a key frame".
      if (!this.configured) this.configure(c);
      if (!this.decoder || this.decoder.state !== 'configured') break;
      if (c.codec !== this.codec) {
        // The robot re-sends its sets every 1.8 s and the seed's differ; both
        // platform decoders follow sets that arrive in-band, and reconfiguring
        // mid-stream would demand a key chunk this stream does not produce. Said
        // once, because this happens on every stream and is not a fault.
        this.paramSwitches++;
        if (this.paramSwitches === 1)
          this.onError(`video: parameter sets switched in-band ${this.codec} → ${c.codec}; `
            + 'decoder left configured, as both platform decoders follow in-band sets');
        this.codec = c.codec;
      }
      if (this.waitingForKey) {
        if (!c.keyFrame) continue;
        this.waitingForKey = false;
      }
      // Backpressure: dropping a delta out of the middle of a GOP breaks the
      // reference chain, and the next delta then refers to a frame the decoder
      // never saw — which is what makes a decoder die. So drop, and then drop
      // everything until the next seed.
      if (this.decoder.decodeQueueSize > 24 && !c.keyFrame) {
        this.waitForSeed('decoder queue backed up');
        break;
      }
      this.lastFed = { bytes: c.data.length, key: c.keyFrame, queue: this.decoder.decodeQueueSize };
      try {
        this.decoder.decode(new EncodedVideoChunk({
          type: c.keyFrame ? 'key' : 'delta',
          timestamp: performance.now() * 1000,
          data: c.data,
        }));
        this.framesFed++;
      } catch (e) {
        // A throw out of decode() is the browser's own validator, not a codec
        // failure, and it is fatal in a way the error callback never recovers
        // from. With the gateway's seed in front of the stream it should not
        // happen at all, so say what is actually missing instead of blaming the
        // browser 25 times a second.
        this.rejected++;
        if (this.rejected === 1)
          this.onError(`browser refused the stream: ${(e as Error).message} — the gateway seed `
            + 'did not reach the decoder. Check the gateway log for the 10607 session.');
        this.waitForSeed('chunk refused');
        return;
      }
    }
    // Starved: chunks have been fed and nothing comes out. This must not be
    // `framesDecoded === 0` alone — a hardware decoder holds a few frames before
    // its first output, so that test fires on every healthy stream and re-seeds a
    // stream that is working. A seed that lands mid-GOP is harmless on its own
    // (the robot writes an AUD in front of every access unit, which closes the
    // unit before it), but two seeds with no robot bytes between them are one
    // corrupt access unit, so ask only when the stream really has stopped.
    if (this.configured && this.framesFed > 0) {
      const since = performance.now() - this.lastFrameAt;
      if (this.framesDecoded === 0 || (since > 1000 && (this.decoder?.decodeQueueSize ?? 0) === 0))
        this.askForSeed(this.framesDecoded === 0 ? 'no frame decoded yet' : `no frame for ${(since / 1000).toFixed(1)} s`);
    }
  }

  private configure(c: NalChunk): void {
    this.decoder = new VideoDecoder({
      output: (frame) => this.render(frame),
      error: (e) => {
        this.decodeErrors++;
        // Chrome's own message is the useless "Decoder failure", so pin down the
        // input that produced it: a gap count says transport, a queue size says
        // backpressure, and a key flag says whether resyncing even helped.
        const fed = this.lastFed
          ? `last chunk ${this.lastFed.bytes} B ${this.lastFed.key ? 'key' : 'delta'}, `
            + `queue ${this.lastFed.queue}`
          : 'nothing fed yet';
        this.onError(`decoder: ${e.message} (${fed}; ${this.gaps} gap(s), `
          + `${this.decodeErrors} error(s))`);
        this.waitForSeed('decoder died');
      },
    });
    this.decoder.configure({ codec: c.codec, description: c.description, optimizeForLatency: true });
    this.codec = c.codec;
    this.configured = true;
    this.waitingForKey = true;
    this.lastFrameAt = performance.now(); // the stall clock starts at the configure
  }

  private render(frame: VideoFrame): void {
    const ctx = this.canvas.getContext('2d');
    if (ctx) {
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
      }
      ctx.drawImage(frame, 0, 0);
    }
    this.framesDecoded++;
    this.lastFrameAt = performance.now();
    frame.close();
  }

  close(): void {
    this.reset();
  }
}

/** Audio: 48 kHz mono s16 chunks → Web Audio source graph. */
export class AudioPipeline {
  private ctx: AudioContext | null = null;
  private nextTime = 0;

  start(): void {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48_000 });
      this.nextTime = this.ctx.currentTime;
    }
    void this.ctx.resume();
  }

  stop(): void {
    void this.ctx?.suspend();
  }

  push(pcm: Uint8Array): void {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const s16 = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
    const f32 = new Float32Array(s16.length);
    for (let i = 0; i < s16.length; i++) f32[i] = s16[i]! / 32768;
    const buf = this.ctx.createBuffer(1, f32.length, 48_000);
    buf.copyToChannel(f32, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    // schedule gaplessly; drift-correct when behind
    this.nextTime = Math.max(this.nextTime, this.ctx.currentTime + 0.02);
    src.start(this.nextTime);
    this.nextTime += buf.duration;
  }
}
