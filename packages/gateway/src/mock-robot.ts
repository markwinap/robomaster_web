#!/usr/bin/env node
/**
 * Mock RoboMaster S1 — implements the server side of NOTES/14_raw_protocol_spec.md
 * closely enough to exercise the whole portal without hardware:
 *
 *  - UDP 30030 proxy (3f/d4), UDP 20020 command channel, TCP 40921 video
 *  - session: 48/01 pins the push endpoint; 48/03 subscriptions push 48/08 at
 *    the requested rate, dispatched by msg_id
 *  - fake physics: integrates drive/gimbal commands into attitude/esc/gimbal
 *    telemetry so the HUD actually moves
 *  - video: a hand-built baseline H.264 Annex-B stream (SPS/PPS + zero-residual
 *    I_16x16 IDR) re-sent every 200 ms — a real, decodable test pattern
 *
 * Run: node --experimental-strip-types src/mock-robot.ts
 */
import dgram from 'node:dgram';
import net from 'node:net';
import * as duml from '@rmw/core';

// ------------------------------------------------- tiny H.264 bitstream -----

class BitWriter {
  private bits: number[] = [];
  u(n: number, v: number) { for (let i = n - 1; i >= 0; i--) this.bits.push((v >>> i) & 1); return this; }
  ue(v: number) {
    const n = 31 - Math.clz32(v + 1); // floor(log2(v+1))
    for (let i = 0; i < n; i++) this.bits.push(0);
    this.bits.push(1);
    const info = v - ((1 << n) - 1);
    for (let i = n - 1; i >= 0; i--) this.bits.push((info >>> i) & 1);
    return this;
  }
  se(v: number) { return this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
  trailing() {
    this.bits.push(1);
    while (this.bits.length % 8) this.bits.push(0);
    return this;
  }
  toBytes(): Uint8Array {
    const out = new Uint8Array(this.bits.length / 8);
    this.bits.forEach((b, i) => (out[i >> 3] = (out[i >> 3]! | (b << (7 - (i & 7)))) >>> 0));
    return out;
  }
}

/** NAL unit with header + emulation-prevention escaping */
function nalu(nalRefIdc: number, type: number, rbsp: Uint8Array): Uint8Array {
  const out: number[] = [0x80 | ((nalRefIdc & 3) << 5) | (type & 0x1f)];
  let zeros = 0;
  for (const b of rbsp) {
    if (zeros >= 2 && b <= 3) { out.push(0x03); zeros = 0; }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Uint8Array.from(out);
}

const START = Uint8Array.from([0, 0, 0, 1]);

function buildTestStream(): Uint8Array {
  const sps = new BitWriter()
    .u(8, 66).u(8, 0x00).u(8, 10) // baseline, level 1.0
    .ue(0) // seq_parameter_set_id
    .ue(0) // log2_max_frame_num_minus4
    .ue(0) // pic_order_cnt_type
    .ue(0) // log2_max_pic_order_cnt_lsb_minus4
    .ue(1) // max_num_ref_frames
    .u(1, 0) // gaps_in_frame_num_value_allowed_flag
    .ue(0) // pic_width_in_mbs_minus1   -> 16 px
    .ue(0) // pic_height_in_map_units_minus1 -> 16 px
    .u(1, 1) // frame_mbs_only_flag
    .u(1, 1) // direct_8x8_inference_flag
    .u(1, 0) // frame_cropping_flag
    .u(1, 0) // vui_parameters_present_flag
    .trailing()
    .toBytes();

  const pps = new BitWriter()
    .ue(0) // pic_parameter_set_id
    .ue(0) // seq_parameter_set_id
    .u(1, 0) // entropy_coding_mode_flag (CAVLC)
    .u(1, 0) // bottom_field_pic_order_in_frame_present_flag
    .ue(0) // num_slice_groups_minus1
    .ue(0).ue(0) // num_ref_idx defaults
    .u(1, 0).u(1, 0) // weighted pred flags
    .se(0).se(0).se(0) // qp inits
    .u(1, 0) // deblocking_filter_control_present_flag
    .u(1, 0) // constrained_intra_pred_flag
    .u(1, 0) // redundant_pic_cnt_present_flag
    .trailing()
    .toBytes();

  const slice = new BitWriter()
    .ue(0) // first_mb_in_slice
    .ue(7) // slice_type = I
    .ue(0) // pic_parameter_set_id
    .u(4, 0) // frame_num
    .ue(0) // idr_pic_id
    .u(4, 0) // pic_order_cnt_lsb
    .u(1, 0) // no_output_of_prior_pics_flag
    .u(1, 0) // long_term_reference_flag
    .se(0) // slice_qp_delta
    // one macroblock: I_16x16, no residual (zero CBP) → flat gray test frame
    .ue(0) // mb_type
    .ue(0) // intra_chroma_pred_mode
    .se(0) // mb_qp_delta
    .ue(0) // coded_block_pattern
    .trailing()
    .toBytes();

  const parts = [
    START, nalu(3, 7, sps),
    START, nalu(3, 8, pps),
    START, nalu(3, 5, slice),
  ];
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ------------------------------------------------------------- mock state ---

interface Sub { msgId: number; uuid: bigint; freq: number; seq: number }

class MockRobot {
  private proxy = dgram.createSocket('udp4');
  private cmd = dgram.createSocket('udp4');
  private pushEp: { address: string; port: number } | null = null;
  private node = duml.CLIENT_PACKID; // packid registered by 48/01
  private subs: Sub[] = [];
  private sdkMode = false;
  private robotMode = 0;
  private videoArmed = false;
  private videoConn: net.Socket | null = null;
  private videoServer: net.Server;
  private timers: NodeJS.Timeout[] = [];

  // fake physics state
  private vx = 0; private vy = 0; private wz = 0;
  private yaw = 0;
  private gy = 0; private gp = 0; private gr = 0; // gimbal angles
  private gyaw = 0; private gpitch = 0; private groll = 0; // gimbal speeds
  private battery = 87;

  private ports: { proxy: number; cmd: number; video: number };

  constructor(ports: { proxy: number; cmd: number; video: number }) {
    this.ports = ports;
    this.proxy.on('message', (m, r) => this.onCmd(m, r));
    this.cmd.on('message', (m, r) => this.onCmd(m, r));
    this.videoServer = net.createServer((sock) => {
      if (!this.videoArmed) { sock.destroy(); return; }
      this.videoArmed = false;
      this.videoConn = sock;
      const stream = buildTestStream();
      const t = setInterval(() => {
        if (sock.writable) sock.write(stream);
        else clearInterval(t);
      }, 200);
      sock.on('close', () => clearInterval(t));
    });
  }

  start(): Promise<void> {
    return new Promise((res) => {
      let ready = 0;
      const done = () => { if (++ready === 3) { this.startTelemetry(); res(); } };
      this.proxy.bind(this.ports.proxy, '127.0.0.1', done);
      this.cmd.bind(this.ports.cmd, '127.0.0.1', done);
      this.videoServer.listen(this.ports.video, '127.0.0.1', done);
    });
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.proxy.close(); this.cmd.close(); this.videoServer.close();
    this.videoConn?.destroy();
  }

  // ------------------------------------------------------------- framing ---

  private ack(req: duml.Frame, payload: Uint8Array, rinfo: { address: string; port: number }): void {
    const bytes = duml.encode({
      sender: duml.TARGET_PACKID,
      receiver: req.sender,
      seq: req.seq,
      attri: duml.ATTRI_ACK,
      cmdSet: req.cmdSet,
      cmdId: req.cmdId,
      payload,
    });
    const sock = req.cmdId === 0xd4 ? this.proxy : this.cmd;
    sock.send(Buffer.from(bytes), rinfo.port, rinfo.address);
  }

  private push(payload: Uint8Array, seq: number): void {
    if (!this.pushEp) return;
    const bytes = duml.encode({
      sender: duml.TARGET_PACKID,
      receiver: this.node, // whatever 48/01 registered: 0xc9 on the network, 0x0a on the USB gadget
      seq,
      attri: 0x00,
      cmdSet: duml.CMD_SET.VBUS,
      cmdId: 0x08,
      payload,
    });
    this.cmd.send(Buffer.from(bytes), this.pushEp.port, this.pushEp.address);
  }

  // ------------------------------------------------------------ handlers ---

  private onCmd(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    let frames: duml.Frame[];
    try { frames = duml.decodeAll(new Uint8Array(msg)); } catch { return; }
    if (process.env.MOCK_DEBUG) for (const f of frames) console.error('MOCK RX', f.cmdSet.toString(16), f.cmdId.toString(16), 'attri', f.attri.toString(16), 'len', f.payload.length, duml.toHex(f.payload).slice(0, 60));
    for (const f of frames) {
      if (duml.isAck(f)) continue;
      const wantAck = (f.attri & 0x60) !== 0;
      const reply = (payload: Uint8Array) => this.ack(f, payload, rinfo);
      const ok = () => reply(Uint8Array.from([0]));

      const cs = f.cmdSet, id = f.cmdId;
      if (cs === duml.CMD_SET.RM && id === 0xd4) return reply(Uint8Array.from([0, 0])); // accept
      if (cs === duml.CMD_SET.RM && id === 0xd5) return ok();
      if (cs === duml.CMD_SET.RM && id === 0xd1) { this.sdkMode = f.payload[0] === 1; if (!this.sdkMode) this.subs = []; return ok(); }
      if (cs === duml.CMD_SET.RM && id === 0x47) return reply(Uint8Array.from([0, this.robotMode]));
      if (cs === duml.CMD_SET.RM && id === 0x46) { this.robotMode = f.payload[0]!; return ok(); }
      if (cs === duml.CMD_SET.RM && id === 0x19) return ok(); // chassis work mode (bus-bridge path)
      if (cs === duml.CMD_SET.RM && id === 0x21) {
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset);
        this.vx = dv.getFloat32(0, true); this.vy = dv.getFloat32(4, true); this.wz = dv.getFloat32(8, true);
        return wantAck ? ok() : undefined;
      }
      if (cs === duml.CMD_SET.RM && id === 0x20) {
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset);
        this.vx = dv.getInt16(0, true) / 250; // ~rpm→m/s pretend
        return wantAck ? ok() : undefined;
      }
      if (cs === duml.CMD_SET.GIMBAL && id === 0x0c) {
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset);
        this.gyaw = dv.getInt16(0, true); this.groll = dv.getInt16(2, true); this.gpitch = dv.getInt16(4, true);
        return wantAck ? ok() : undefined;
      }
      if (cs === duml.CMD_SET.GIMBAL && id === 0x0d) return ok();
      if (cs === duml.CMD_SET.RM && (id === 0xb0 || id === 0xb2)) {
        if (id === 0xb2) { this.gy = 0; this.gp = 0; this.gr = 0; }
        return reply(Uint8Array.from([0, 0])); // retcode, accept
      }
      if (cs === duml.CMD_SET.RM && (id === 0x51 || id === 0x55 || id === 0x33)) return ok();
      if (cs === duml.CMD_SET.RM && id === 0xd2) {
        if (f.payload[0] === 2 && (f.payload[1]! & 1) === 1) this.videoArmed = true;
        return ok();
      }
      if (cs === duml.CMD_SET.COMMON && id === 0x4f) {
        const p = new Uint8Array(13);
        p[0] = 0; p[9] = 0x21; p[10] = 0x00; p[11] = 6; p[12] = 0; // 0.6.0021
        return reply(p);
      }
      if (cs === duml.CMD_SET.COMMON && id === 0x51) {
        const sn = Buffer.from('MOCK16S1TEST000000000000A');
        const p = new Uint8Array(3 + sn.length);
        p[0] = 0; p[1] = sn.length; p.set(sn, 3);
        return reply(p);
      }
      if (cs === duml.CMD_SET.CAMERA && (id === 0x01 || id === 0x34)) return ok();
      if (cs === duml.CMD_SET.ARM_SUB && id === 0x11) return ok();
      if (cs === duml.CMD_SET.RM && id === 0xb7) return reply(Uint8Array.from([0, 0]));

      if (cs === duml.CMD_SET.VBUS) {
        if (id === 0x01) {
          this.node = f.payload[0]!;
          this.pushEp = { address: rinfo.address, port: rinfo.port };
          return reply(Uint8Array.from([0, this.node]));
        }
        if (id === 0x03) {
          const dv = new DataView(f.payload.buffer, f.payload.byteOffset);
          this.subs.push({
            msgId: f.payload[1]!,
            uuid: dv.getBigUint64(5, true),
            freq: dv.getUint16(13, true),
            seq: f.seq,
          });
          return reply(Uint8Array.from([0, this.node, 0, 0, 0, 0, 0, 0]));
        }
        if (id === 0x04) {
          this.subs = this.subs.filter((s) => s.msgId !== f.payload[2]);
          return ok();
        }
        if (id === 0x02) { this.subs = []; this.pushEp = null; return ok(); }
      }
      return ok(); // ack everything else
    }
  }

  // ----------------------------------------------------------- telemetry ---

  private startTelemetry(): void {
    const tick = setInterval(() => {
      // integrate fake physics
      this.yaw = (this.yaw + this.wz / 50) % 360;
      this.gy += this.gyaw / 50; this.gp += this.gpitch / 50; this.gr += this.groll / 50;
      this.gyaw *= 0.9; this.gpitch *= 0.9; this.groll *= 0.9;
      if (this.battery > 5) this.battery -= 0.002;

      for (const s of this.subs) {
        const body = this.subjectBytes(s.uuid);
        if (!body) continue;
        const p = new Uint8Array(2 + body.length);
        p[0] = 0; p[1] = s.msgId;
        p.set(body, 2);
        this.push(p, s.seq);
      }
    }, 20);
    this.timers.push(tick);
  }

  private subjectBytes(uuid: bigint): Uint8Array | null {
    const f32 = (vals: number[]) => {
      const b = new Uint8Array(vals.length * 4);
      const dv = new DataView(b.buffer);
      vals.forEach((v, i) => dv.setFloat32(i * 4, v, true));
      return b;
    };
    switch (uuid) {
      case duml.SUBJECT.attitude:
        return f32([this.yaw, 0, 0]);
      case duml.SUBJECT.velocity:
        return f32([this.vx, this.vy, this.wz, this.vx, this.vy, this.wz]);
      case duml.SUBJECT.position:
        return f32([0, 0, 0]);
      case duml.SUBJECT.imu:
        return f32([0, 0, 1, 0, 0, this.wz / 57.3]);
      case duml.SUBJECT.battery: {
        const b = new Uint8Array(10);
        const dv = new DataView(b.buffer);
        dv.setUint16(0, 16_400, true);
        dv.setInt16(2, 295, true);
        dv.setInt32(4, -1200, true);
        dv.setUint8(8, Math.round(this.battery));
        return b;
      }
      case duml.SUBJECT.esc: {
        const b = new Uint8Array(36);
        const dv = new DataView(b.buffer);
        const rpm = Math.round(this.vx * 250);
        for (let i = 0; i < 4; i++) {
          dv.setInt16(i * 2, rpm, true);
          dv.setInt16(8 + i * 2, 0, true);
          dv.setUint32(16 + i * 4, Date.now() % 1e9, true);
          dv.setUint8(32 + i, 3);
        }
        return b;
      }
      case duml.SUBJECT.gimbalPos: {
        const b = new Uint8Array(9);
        const dv = new DataView(b.buffer);
        dv.setInt16(0, Math.round(this.gy * 10), true);
        dv.setInt16(2, Math.round(this.gp * 10), true);
        dv.setInt16(4, Math.round(this.gy * 10), true);
        dv.setInt16(6, Math.round(this.gp * 10), true);
        b[8] = 0;
        return b;
      }
      case duml.SUBJECT.tof: {
        const b = new Uint8Array(21);
        for (let i = 0; i < 4; i++) {
          const o = i * 5;
          b[o] = 20; b[o + 1] = 65; b[o + 2] = 0xff;
          new DataView(b.buffer).setUint16(o + 3, 500 + i * 100, false); // BE
        }
        return b;
      }
      case duml.SUBJECT.chassisMode:
        return Uint8Array.from([0, this.vx || this.vy || this.wz ? 5 : 8]);
      default:
        return null;
    }
  }
}

// ------------------------------------------------------------------ main ---

if (import.meta.url === `file://${process.argv[1]}`) {
  const robot = new MockRobot({ proxy: 30030, cmd: 20020, video: 40921 });
  void robot.start().then(() => {
    console.log('mock robot on 127.0.0.1 — proxy :30030, cmd :20020, video :40921');
    console.log('start the gateway with: npm run dev:gateway -- --robot 127.0.0.1');
  });
  process.on('SIGINT', () => { robot.stop(); process.exit(0); });
}

export { MockRobot };
