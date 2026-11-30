/**
 * Video pipeline: gateway binary chunks → Annex-B parse → WebCodecs
 * VideoDecoder (hardware path) → canvas.
 *
 * WebCodecs is the optimized choice here: decoding runs on the platform's
 * hardware video path, which beats any WASM software decoder (ffmpeg.wasm)
 * by an order of magnitude. The only JS work is the O(n) NAL split in @rmw/core.
 */
import { AnnexBParser } from '@rmw/core';

export class VideoPipeline {
  private parser = new AnnexBParser();
  private decoder: VideoDecoder | null = null;
  private configured = false;
  /**
   * WebCodecs refuses a delta chunk with no key chunk before it, and this stream
   * has no IDR frames — the only key chunks are the ones the parser prefixes with
   * SPS+PPS, every 1.8 s. So after a configure, a reset or a decoder error we
   * drop deltas until one of those arrives.
   */
  private waitingForKey = true;
  framesDecoded = 0;
  /** transport holes the gateway told us about, i.e. dropped 10607 packets */
  gaps = 0;
  /** decoder instances that died — each one costs an intra-refresh cycle to recover */
  decodeErrors = 0;
  /** the chunk most recently handed to the decoder, for diagnosing its errors */
  private lastFed: { bytes: number; key: boolean; queue: number } | null = null;
  private lastKeyRequested = 0;

  constructor(
    private canvas: HTMLCanvasElement,
    private onError: (msg: string) => void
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
   * fatal to the decoder instance, and recovering from that costs a whole
   * intra-refresh cycle on a stream with no IDR frames.
   */
  markGap(): void {
    this.parser.resync();
    this.gaps++;
  }

  push(chunk: Uint8Array): void {
    if (!this.supported) return;
    const nalChunks = this.parser.push(chunk);
    if (nalChunks.length === 0) return;

    if (!this.configured) {
      const codec = this.parser.codec;
      const description = this.parser.avcC;
      if (!codec || !description) return; // wait for SPS+PPS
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
            + `${this.decodeErrors} error(s)) — waiting for the next SPS`);
          this.configured = false; // re-configure on next keyframe
          this.waitingForKey = true;
        },
      });
      this.decoder.configure({ codec, description, optimizeForLatency: true });
      this.configured = true;
      this.waitingForKey = true;
    }

    for (const c of nalChunks) {
      if (!this.decoder || this.decoder.state !== 'configured') break;
      if (this.waitingForKey) {
        if (!c.keyFrame) continue;
        this.waitingForKey = false;
      }
      // Backpressure: dropping a delta out of the middle of a GOP breaks the
      // reference chain, and the next delta then refers to a frame the decoder
      // never saw — which is what makes a decoder die. So drop, and then drop
      // everything until the next SPS-prefixed chunk and resync there.
      if (this.decoder.decodeQueueSize > 24 && !c.keyFrame) {
        this.waitingForKey = true;
        continue;
      }
      this.lastFed = { bytes: c.data.length, key: c.keyFrame, queue: this.decoder.decodeQueueSize };
      this.decoder.decode(new EncodedVideoChunk({
        type: c.keyFrame ? 'key' : 'delta',
        timestamp: performance.now() * 1000,
        data: c.data,
      }));
    }
    // ask the gateway to re-arm the stream if we've been starved
    if (performance.now() - this.lastKeyRequested > 3000 && this.framesDecoded === 0) {
      this.lastKeyRequested = performance.now();
    }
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
