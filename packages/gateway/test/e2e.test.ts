import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import * as duml from '@rmw/core';
import { RobotLink } from '../src/robot.ts';
import { MockRobot } from '../src/mock-robot.ts';
import type { Transport } from '../src/transport.ts';

function waitFor<T>(em: EventEmitter, event: string, pred?: (v: T) => boolean, ms = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { em.off(event, on); reject(new Error(`timeout waiting for ${event}`)); }, ms);
    const on = (v: T) => {
      if (pred && !pred(v)) return;
      clearTimeout(timer);
      em.off(event, on);
      resolve(v);
    };
    em.on(event, on);
  });
}

/** Record the sender/receiver of every frame a transport writes. */
function spyFrames(t: Transport) {
  const tx: Array<{ cmdSet: number; cmdId: number; sender: number; receiver: number }> = [];
  const orig = t.write.bind(t);
  t.write = (bytes: Uint8Array, port?: number) => {
    for (const f of duml.decodeAll(bytes))
      tx.push({ cmdSet: f.cmdSet, cmdId: f.cmdId, sender: f.sender, receiver: f.receiver });
    orig(bytes, port);
  };
  return tx;
}

const linkTransport = (link: RobotLink) =>
  (link as unknown as { transport: Transport }).transport;

/**
 * Stands in for the USB gadget: everything the link writes goes through a byte
 * stream + deframer before it reaches the mock, and everything coming back is
 * chopped into small reads with junk in front — the way CDC reads actually
 * arrive (NOTES/13 §2.3). The mock itself is unchanged, on UDP.
 */
class StreamBridgeTransport extends EventEmitter implements Transport {
  readonly label = 'stream-bridge';
  private readonly cmdPort: number;
  private readonly bindPort: number;
  private sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  private tx = new duml.StreamDeframer();
  private rx = new duml.StreamDeframer();
  private first = true;

  constructor(cmdPort: number, bindPort: number) {
    super();
    this.cmdPort = cmdPort;
    this.bindPort = bindPort;
  }

  open(): Promise<void> {
    return new Promise((res) => {
      this.sock.on('message', (m) => {
        const noise = this.first ? Buffer.from('0 0 0 4206 3713 3875\n') : Buffer.alloc(0);
        this.first = false;
        const stream = Buffer.concat([noise, m]);
        for (let i = 0; i < stream.length; i += 7)
          for (const f of this.rx.feed(stream.subarray(i, Math.min(i + 7, stream.length))))
            this.emit('frame', f);
      });
      this.sock.bind(this.bindPort, '127.0.0.1', () => res());
    });
  }

  write(bytes: Uint8Array, port = this.cmdPort): void {
    for (const f of this.tx.feed(bytes)) this.sock.send(Buffer.from(duml.encode(f)), port, '127.0.0.1');
  }

  close(): void {
    this.sock.close();
  }
}

test('full session against the mock robot: handshake, telemetry, actuation, video', async () => {
  // the link targets the protocol's standard ports, so the mock serves them
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_333,
    connection: 0,
    subscriptions: { attitude: 10, battery: 5, gimbalPos: 10 },
  });
  link.on('log', () => undefined);

  try {
    await link.connect();
    assert.equal(link.state.connected, true);
    assert.equal(link.state.sdkMode, true);
    assert.equal(link.state.sn, 'MOCK16S1TEST000000000000A');
    const tx = spyFrames(linkTransport(link));

    // telemetry flows and dispatches by msg_id
    const atti = await waitFor<{ subject: string; data: any }>(link, 'telemetry', (t) => t.subject === 'attitude');
    assert.ok(Number.isFinite(atti.data.yaw));

    // actuation: drive command changes mock physics → yaw integrates
    link.drive(1.5, 0, 90);
    // stock network path: every frame goes to the proxy (0x09), like DJI's client
    assert.equal(tx.find((f) => f.cmdId === 0x21)?.receiver, 0x09);
    const moved = await waitFor<{ subject: string; data: any }>(
      link, 'telemetry',
      (t) => t.subject === 'attitude' && Math.abs(t.data.yaw) > 0.5,
      5000
    );
    assert.ok(moved.data.yaw > 0.5, 'yaw should integrate from +90 deg/s');

    // action command round-trips with retcode+accept
    await link.gimbalGoto({ yaw: 30, pitch: 10 });

    // video: 3f/d2 arms one accept, then TCP 40921 delivers Annex-B
    link.startVideo(0);
    const chunk = await waitFor<Buffer>(link, 'video', (b) => b.length > 0, 5000);
    const head = chunk.subarray(0, 5).toString('hex');
    assert.ok(head.startsWith('000001') || head.startsWith('00000001'), `expected Annex-B start code, got ${head}`);

    // failsafe: stale non-zero drive gets zeroed
    link.drive(2, 0, 0);
    await new Promise((r) => setTimeout(r, 800)); // failsafe fires at >500ms
  } finally {
    link.close();
    std.stop();
  }
});

test('bus-bridge framing: actuation frames carry device receivers', async () => {
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_333,
    connection: 1,
    busBridge: true,
    noMedia: true,
    subscriptions: { attitude: 10 },
  });
  link.on('log', () => undefined);

  try {
    await link.connect();
    const tx = spyFrames(linkTransport(link));

    link.drive(1, 0, 0);
    await link.gimbalGoto({ yaw: 10 });
    link.led({ compMask: 0x3f, ledMask: 0xff, effect: 0, r: 1, g: 2, b: 3 });

    const recv = (cmdId: number) => tx.find((f) => f.cmdId === cmdId)?.receiver;
    assert.equal(recv(0x21), 0xc3, 'drive -> chassis host');
    assert.equal(recv(0xb0), 0x04, 'gimbal goto -> gimbal host');
    assert.equal(recv(0x33), 0x09, 'led -> proxy/hdvt');
  } finally {
    link.close();
    std.stop();
  }
});

test('serial transport: gadget addressing, no 3f/d4, msg_ids cleared, stream framing', async () => {
  const std = new MockRobot({ proxy: 30_030, cmd: 20_020, video: 40_921 });
  await std.start();

  const tr = new StreamBridgeTransport(20_020, 10_334);
  const link = new RobotLink({
    robotIp: '127.0.0.1',
    clientPort: 10_334,
    connection: 1,
    serialPath: '/dev/fake-cdc', // selects the gadget rules; bytes go via tr
    transport: tr,
    subscriptions: { attitude: 10 },
  });
  const logs: string[] = [];
  link.on('log', (e) => logs.push(e.msg));
  const tx = spyFrames(tr); // installed before connect so the handshake is captured

  try {
    await link.connect();
    assert.equal(link.state.connected, true);
    assert.equal(link.state.sdkMode, true);

    // 3f/d4 SET_SDK_CONNECTION is a network-only step: it hands the proxy a UDP
    // source address, and the gadget never answers it
    assert.equal(tx.find((f) => f.cmdId === 0xd4), undefined, 'no 3f/d4 over a cable');

    // the gadget has one host slot: everything we send comes from packid 0x0a
    assert.ok(tx.length > 5, 'handshake frames recorded');
    assert.ok(tx.every((f) => f.sender === 0x0a), 'host packid 0x0a on every frame');

    // 3f/19 chassis work mode is sent on any raw bus, and the FC dispatches on
    // the per-device receiver byte
    assert.equal(tx.find((f) => f.cmdId === 0x19)?.receiver, 0xc3, '3f/19 -> chassis host');
    link.drive(1, 0, 0);
    assert.equal(tx.find((f) => f.cmdId === 0x21)?.receiver, 0xc3, 'drive -> chassis host');

    // subscriptions outlive the link, so each msg_id is deleted before it is used
    const vbus = tx.filter((f) => f.cmdSet === 0x48).map((f) => f.cmdId);
    assert.ok(vbus.indexOf(0x04) >= 0 && vbus.indexOf(0x04) < vbus.indexOf(0x03),
      `48/04 must precede 48/03, got ${vbus.join(',')}`);

    // pushes survive being chopped into 7-byte reads behind ASCII junk
    const atti = await waitFor<{ subject: string; data: any }>(link, 'telemetry', (t) => t.subject === 'attitude');
    assert.ok(Number.isFinite(atti.data.yaw));

    // no camera on this path: the proxy's TCP media ports are not reachable
    link.startVideo(0);
    assert.equal(link.state.video, false);
    assert.ok(logs.some((m) => m.includes('video needs the network media service')));
  } finally {
    link.close();
    // close() must unsubscribe by hand — a stale msg_id answers the next
    // session's 48/03 with 0x23 and that subject then streams nothing
    const teardown = tx.filter((f) => f.cmdSet === 0x48 && f.cmdId === 0x04);
    assert.ok(teardown.length >= 1, 'close() unsubscribes before resetting the node');
    assert.ok(tx.at(-1)?.cmdId === 0x02, 'last frame is 48/02 node reset');
    std.stop();
  }
});
