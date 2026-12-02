/**
 * MockSwV2Robot — a software stand-in for the UDP 10607 `sw_v2_proto` service so
 * the media link can be exercised with no robot on the network.
 *
 * It models the one behaviour that decides whether a third-party client sees a
 * stream or one window of it and then silence (dji_robomaster_re NOTES/14
 * §1.4.1): credit is held in the stream counter, one step per type-2 packet, and
 * the robot may send up to WINDOW packets beyond the counter its last accepted
 * ack carried. It only grants new credit for an ack whose channel slot 0 carries
 * a seq_field it actually sent — not a copy of its own channel slot 0, which is
 * the trap.
 *
 * It also decodes the client's stick frames and reports what they say, so
 * the control path is testable end to end. What it does NOT model is hdvt's motion
 * or its mask gate: the mock never moves, so a test asserts the bytes on the wire,
 * not the behaviour — the gate itself is hardware-measured (NOTES/14 §1.9).
 *
 * Run standalone: `node --experimental-strip-types src/mock-swv2.ts [port]`
 * then point the gateway at it: `node src/index.ts --robot 127.0.0.1 --swv2`
 */
import dgram from 'node:dgram';
import {
  STICK_CMD_ID,
  STICK_CMD_SET,
  SWV2_LINK,
  SWV2_TYPE,
  SWV2_WINDOW,
  buildControl,
  buildReliable,
  buildStream,
  decodeV2All,
  encodeGimbalPosition,
  encodeV2,
  parsePacket,
  seqField,
  stickUnpack,
  type Channel,
  type GimbalPosition,
  type StickFrame,
} from '@rmw/core';

/** A tiny but real Annex-B picture: SPS + PPS + three slices, ~1.2 kB. */
export function fakeAnnexB(): Uint8Array {
  const parts: Uint8Array[] = [
    Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x29, 0xe2, 0x87]),
    Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x3c, 0x80]),
  ];
  for (let i = 0; i < 3; i++) {
    parts.push(Uint8Array.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]), new Uint8Array(400).fill(0x40 + i));
  }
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

export class MockSwV2Robot {
  readonly sock = dgram.createSocket('udp4');
  delivered = 0;
  acks = 0;
  acceptedAcks = 0;
  manageRequests = 0;
  /**
   * Index of one packet to skip, to model a WiFi drop: the stream counter still
   * advances, because the robot does not know the packet went missing and there
   * is no retransmission. That is the only way a client can learn bytes are gone.
   */
  dropAt = -1;
  dropped = 0;
  /** every ack we saw: the stream counter it credited, and our highest sent one */
  ackSlots: { got: number; sentTo: number }[] = [];
  /**
   * What the client's stick frames decode to. The mock does not model hdvt's
   * motion — it models the wire. If these bytes decode as a stick frame with the
   * mask engaged and the channels we asked for, a real robot would have driven,
   * because that is the only thing the robot gets to read.
   */
  stickFrames = 0;
  /** stick frames at mask 0: the app's at-rest frame, which a driver must keep sending */
  atRestFrames = 0;
  /** requests seen before the first stick frame; -1 until a stick frame arrives */
  stickAfterRequests = -1;
  lastStick: StickFrame | null = null;
  readonly stickSenders = new Set<number>();
  readonly stickReceivers = new Set<number>();
  /**
   * Every DUML frame the client sent us, with the sw_v2 packet type it rode.
   * Recorded because the ack rule is a wire fact we measured (§1.10, §9): a frame
   * sent on type 4 is never answered, so a replay that "works" against a mock that
   * ignores the type is not proven to work against the robot.
   */
  readonly requests: {
    pktType: number; cmdType: number; cmdSet: number; cmdId: number;
    sender: number; receiver: number; payload: string;
  }[] = [];
  /** reliable-channel counters, so our type-3 replies sit in the right window */
  private relSeq = 0x100;
  private relPrev = 0xff;
  private relCtr = 1;
  /** type-3 acks we sent, one per reliable request */
  reliableAcks = 0;
  /** the robot's own control-channel slots, which a naive client copies verbatim */
  readonly robotChannels: Channel[] = [
    { tx: 0x1234, rx: 0x1234, nak: 0 },
    { tx: 0x5678, rx: 0x5678, nak: 0 },
    { tx: 0x9abc, rx: 0x9abc, nak: 0 },
  ];
  private peer: { port: number; address: string } | null = null;
  /**
   * Counters are kept unbounded here and mapped to the wire's 13-bit field on
   * the way out, so a long test run wraps exactly like the robot does (the field
   * is a 13-bit counter shifted left 3, wrapping mod 8192 = 1024 packets).
   */
  private streamU = 0x0f80 >> 3;
  private sentU = 0x0f80 >> 3;
  private lastAckedU = 0x0f80 >> 3;
  private timer: NodeJS.Timeout | null = null;
  private readonly paceMs: number;
  private readonly video: Uint8Array;

  constructor(video: Uint8Array = fakeAnnexB(), paceMs = 2) {
    this.video = video;
    this.paceMs = paceMs;
  }

  listen(port = 0): Promise<number> {
    return new Promise((resolve) => {
      this.sock.on('message', (b, rinfo) => {
        const p = parsePacket(new Uint8Array(b));
        if (!p || p.linkId !== SWV2_LINK) return;
        this.peer = { port: rinfo.port, address: rinfo.address };
        if (p.type === SWV2_TYPE.MANAGE) {
          this.manageRequests++;
          this.send(manageAck());
          this.send(buildControl(0, this.robotChannels, new Uint8Array(0), SWV2_TYPE.R2P_CONTROL, SWV2_LINK));
          this.pump();
          return;
        }
        if (p.type === SWV2_TYPE.P2R_RELIABLE) {
          // The reliable channel: this is the only place the robot answers, and the
          // reply's cmd_type is the request's with bit 7 set (§9).
          const frames = decodeV2All(p.frames ?? new Uint8Array(0));
          for (const f of frames) {
            this.requests.push({
              pktType: p.type, cmdType: f.cmdType, cmdSet: f.cmdSet, cmdId: f.cmdId,
              sender: f.sender, receiver: f.receiver,
              payload: Buffer.from(f.payload).toString('hex'),
            });
            const ack = encodeV2({
              sender: f.receiver, receiver: f.sender, seq: f.seq,
              cmdType: f.cmdType | 0x80, cmdSet: f.cmdSet, cmdId: f.cmdId,
              payload: new Uint8Array([0]),
            });
            this.send(buildReliable(seqField(this.relSeq), seqField(this.relPrev),
              this.relCtr & 0xffff, ack, SWV2_TYPE.R2P_RELIABLE, SWV2_LINK));
            this.relPrev = this.relSeq;
            this.relSeq = (this.relSeq + 1) & 0x1fff;
            this.relCtr = (this.relCtr + 1) & 0xffff;
            this.reliableAcks++;
          }
          return;
        }
        if (p.type === SWV2_TYPE.P2R_CONTROL) {
          this.acks++;
          // A stick frame rides a type-4 packet too — that is the protocol, the
          // actuation frame doubles as the ack — so read it here rather than
          // treating every type-4 as a bare ack.
          for (const f of decodeV2All(p.frames ?? new Uint8Array(0))) {
            if (f.cmdSet === STICK_CMD_SET && f.cmdId === STICK_CMD_ID) {
              const st = stickUnpack(f.payload);
              if (!st) continue;
              this.stickFrames++;
              // How many requests had already landed when the first stick frame
              // arrived. Ordering is part of the actuation contract: a stick frame
              // sent before the `3f/09` enable is answered and ignored (NOTES/14
              // §1.9), so a port that arms after driving silently does nothing.
              if (this.stickAfterRequests < 0) this.stickAfterRequests = this.requests.length;
              this.stickSenders.add(f.sender);
              this.stickReceivers.add(f.receiver);
              this.lastStick = st;
              if (st.mask === 0) this.atRestFrames++;
              continue;
            }
            this.requests.push({
              pktType: p.type, cmdType: f.cmdType, cmdSet: f.cmdSet, cmdId: f.cmdId,
              sender: f.sender, receiver: f.receiver,
              payload: Buffer.from(f.payload).toString('hex'),
            });
          }
          const field = p.channels?.[0]?.tx ?? -1;
          // Read the ack in our own counter space: the nearest value to our last
          // ack whose 13-bit field matches, which is how the robot must do it.
          const got = this.lastAckedU + ((((field >> 3) & 0x1fff) - (this.lastAckedU & 0x1fff)) & 0x1fff);
          this.ackSlots.push({ got, sentTo: this.sentU });
          const credit = got - this.lastAckedU;
          if (credit > 0 && credit <= SWV2_WINDOW) {
            this.lastAckedU = got;
            this.acceptedAcks++;
            this.pump();
          }
        }
      });
      this.sock.bind(port, '127.0.0.1', () => resolve(this.sock.address().port));
    });
  }

  /**
   * Refill the paced sender. Credit is the robot's, the clock is the network's:
   * packets leave at ~`paceMs` apart (default ~500/s, real hardware does ~190/s)
   * while credit remains, so a client that only acks on a timer still has to
   * ack often enough to keep the window open — a synchronous burst would let it
   * ack once per window and hide the difference.
   */
  private pump(): void {
    if (!this.peer || this.timer) return;
    this.timer = setInterval(() => {
      if (this.streamU + 1 - this.lastAckedU <= SWV2_WINDOW) this.sendOne();
    }, this.paceMs);
  }

  private sendOne(): void {
    if (!this.peer) return;
    const chunk = 400;
    const cycles = Math.max(1, Math.ceil(this.video.length / chunk));
    const off = (this.delivered % cycles) * chunk;
    const prev = seqField(this.streamU & 0x1fff);
    this.streamU++;
    this.sentU = this.streamU;
    if (this.delivered === this.dropAt) {
      // the counter moves but the bytes do not — exactly what a lost packet looks
      // like on a transport with no retransmission
      this.dropped++;
      this.delivered++;
      return;
    }
    const body = this.video.subarray(off, Math.min(off + chunk, this.video.length));
    this.send(buildStream(seqField(this.streamU & 0x1fff), prev, this.delivered & 0xffff, body, SWV2_LINK));
    this.delivered++;
  }

  /**
   * Push a real 48/08 DATA_ANALYSIS motion report, the way the robot does at
   * 1 Hz. The payload is the 62-byte body behind the v2 header, cmd_id excluded.
   */
  pushMotion(payload: Uint8Array): void {
    this.pushDataAnalysis(payload);
  }

  /**
   * Push a real 48/08 `gimbal_pos` report the way the robot does at 10 Hz: same
   * command id, 11-byte body, `msg_id` 0x0a. The robot sends both subscriptions
   * without the client ever subscribing, so a client that ignores this one is
   * ignoring the only fast feedback on the wire.
   */
  pushGimbal(g: GimbalPosition): void {
    this.pushDataAnalysis(encodeGimbalPosition(g));
  }

  private pushDataAnalysis(payload: Uint8Array): void {
    const frame = encodeV2({
      sender: 9, receiver: 2, seq: 0, cmdType: 0x00, cmdSet: 0x48, cmdId: 0x08, payload,
    });
    this.send(buildControl(seqField(this.streamU & 0x1fff), this.robotChannels, frame,
      SWV2_TYPE.R2P_CONTROL, SWV2_LINK));
  }

  private send(pkt: Uint8Array): void {
    if (!this.peer) return;
    this.sock.send(pkt, this.peer.port, this.peer.address);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sock.close();
  }
}

/** The robot's 9-byte answer to a manage request, on the client's link. */
function manageAck(): Uint8Array {
  const body = new Uint8Array([0x01]);
  const h = new Uint8Array(8);
  h[0] = 8 + body.length;
  h[1] = 0x80;
  h[2] = SWV2_LINK & 0xff;
  h[3] = (SWV2_LINK >>> 8) & 0xff;
  h[6] = SWV2_TYPE.MANAGE;
  h[7] = Array.from(h.subarray(0, 7)).reduce((a, b) => a ^ b, 0);
  return new Uint8Array([...h, ...body]);
}

// ------------------------------------------------------------------ main ---

if (import.meta.url === `file://${process.argv[1]}`) {
  const robot = new MockSwV2Robot();
  void robot.listen(Number(process.argv[2] ?? 10607)).then((port) => {
    console.log(`mock sw_v2 robot on udp 127.0.0.1:${port}`);
    console.log('start the gateway with: npm run dev:gateway -- --robot 127.0.0.1 --swv2');
  });
  setInterval(() => console.log(`delivered ${robot.delivered}, acks ${robot.acks} (${robot.acceptedAcks} granted)`), 5000);
  process.on('SIGINT', () => { robot.close(); process.exit(0); });
}
