/**
 * Gateway WebSocket client: auto-reconnect, JSON control, binary media demux.
 * Binary frames: [tag][payload] — 0x00 H.264 Annex-B chunk, 0x01 audio s16 PCM.
 */
export type TelemetryMsg = { t: 'telemetry'; subject: string; data: unknown; ts: number };
export type StateMsg = { t: 'state' } & Record<string, unknown>;
export type LogMsg = { t: 'log'; level: string; msg: string; ts: number };
/** which transport a drive command rides: the SDK's 3f/21, the app's stick frame
 *  stick frame on UDP 10607, or nothing — on current firmware 'swv2' is the
 *  only wireless one and 'none' means the drive keys are dead. */
export type Actuation = 'sdk' | 'swv2' | 'none';
export type ServerMsg =
  | TelemetryMsg | StateMsg | LogMsg
  | { t: 'hello'; robot: { ip: string; connection: number }; actuation?: Actuation }
  | { t: 'actuation'; via: Actuation }
  | { t: 'result'; ok: boolean; msg?: string }
  | { t: 'video_gap'; lost: number }
  | { t: 'action' | 'hit'; opcode: string; payload: number[] };

export class GatewayConn {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry = 0;

  onJson: (m: ServerMsg) => void = () => undefined;
  onVideo: (chunk: Uint8Array) => void = () => undefined;
  onAudio: (pcm: Uint8Array) => void = () => undefined;
  onOpen: () => void = () => undefined;
  onClose: () => void = () => undefined;

  connect(): void {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.onOpen();
    };
    ws.onclose = () => {
      this.onClose();
      if (!this.closed) setTimeout(() => this.connect(), Math.min(8000, 500 * 2 ** this.retry++));
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try { this.onJson(JSON.parse(ev.data)); } catch { /* ignore */ }
      } else {
        const buf = new Uint8Array(ev.data as ArrayBuffer);
        if (buf.length === 0) return;
        if (buf[0] === 0x00) this.onVideo(buf.subarray(1));
        else if (buf[0] === 0x01) this.onAudio(buf.subarray(1));
      }
    };
  }

  send(cmd: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(cmd));
  }

  close(): void {
    this.closed = true;
    this.ws?.close();
  }
}
