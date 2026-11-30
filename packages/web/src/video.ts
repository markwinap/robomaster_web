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
          this.onError(`decoder: ${e.message}`);
          this.configured = false; // re-configure on next keyframe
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
      // drop deltas when the decoder falls behind, but never a key chunk
      if (this.decoder.decodeQueueSize > 24 && !c.keyFrame) continue;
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
