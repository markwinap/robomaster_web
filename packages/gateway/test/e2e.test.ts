import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as duml from '@rmw/core';
import { RobotLink } from '../src/robot.ts';
import { MockRobot } from '../src/mock-robot.ts';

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

/** Wrap the link's UDP socket to record the receiver byte of every TX frame. */
function spyReceivers(link: RobotLink) {
  const tx: Array<{ cmdSet: number; cmdId: number; receiver: number }> = [];
  const sock = (link as unknown as { sock: { send: (...a: unknown[]) => unknown } }).sock;
  const orig = sock.send.bind(sock);
  sock.send = (...a: unknown[]) => {
    for (const f of duml.decodeAll(new Uint8Array(a[0] as Buffer)))
      tx.push({ cmdSet: f.cmdSet, cmdId: f.cmdId, receiver: f.receiver });
    return orig(...a);
  };
  return tx;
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
    const tx = spyReceivers(link);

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
    const tx = spyReceivers(link);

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
