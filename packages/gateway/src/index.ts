#!/usr/bin/env node
/**
 * robomaster-web gateway entry.
 *
 *   node src/index.ts --robot 192.168.2.1 [--conn ap|sta|rndis] [--ws-port 8080]
 *                     [--udp-port 10333] [--web ../web/dist] [--swv2]
 *   node src/index.ts --serial auto        # USB gadget, no network at all
 *                     [--baud 230400] [--ws-port 8080] [--web ../web/dist]
 *
 * Robot addresses: AP mode 192.168.2.1, RNDIS/USB 192.168.42.2, STA — discover
 * via UDP broadcast 40927 (SN string).
 *
 * --serial talks to the robot's USB CDC gadget directly (macOS /dev/cu.usbmodem*,
 * Linux /dev/ttyACM*). That is the one control path every firmware has, so it
 * needs no bridge and no network service; it has no camera stream, so pair it
 * with --swv2 (plus --robot <lan ip>) for video on current firmware.
 *
 * --swv2 is the camera for RECENT firmware. The last public S1 build binds no SDK
 * port at all — no UDP 20020/30030, no TCP 40921/40922 — so the documented media
 * path has nothing to dial. UDP 10607 (the DJI app's own `sw_v2_proto` transport)
 * is open and keyless and serves 720p H.264 plus 40/48 telemetry off a bare
 * manage handshake, with nothing installed on the robot. It carries no actuation,
 * so --swv2 runs beside the normal control transport, not instead of it.
 *   --swv2-ack <hz>   ack rate, the bandwidth throttle: 1 ≈ 1.0 Mbit/s,
 *                     10 ≈ 2.0 Mbit/s, both at 25 fps (measured on hardware)
 *   --swv2-frames     relay raw sw_v2 DUML frames to the browser (debug)
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGateway } from './server.ts';
import { findSerialDevices } from './transport.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
}
function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const connWord = arg('conn', 'ap');
const connection: 0 | 1 | 2 = connWord === 'sta' ? 1 : connWord === 'rndis' ? 2 : 0;

const here = path.dirname(fileURLToPath(import.meta.url));

let serialPath: string | undefined;
const serialArg = arg('serial', '');
if (serialArg) {
  if (serialArg === 'auto') {
    const found = findSerialDevices();
    if (!found.length) {
      console.error('--serial auto: no CDC device in /dev. Plug the USB cable, then retry.');
      process.exit(1);
    }
    serialPath = found[0];
    const others = found.slice(1).filter((p) => !p.endsWith(serialPath!.split('/').pop()!.replace(/^cu\./, 'tty.')));
    if (others.length) console.error(`--serial auto: also saw ${others.join(', ')} — using ${serialPath}`);
  } else {
    serialPath = serialArg;
  }
  console.error(`serial transport: ${serialPath} (no camera over this path)`);
}

const robotIp = arg('robot', process.env.ROBOT_IP ?? '192.168.2.1');
const swV2 = flag('swv2');
if (swV2 && serialPath) {
  // The cable carries control; 10607 is a network port, so the camera still
  // needs the robot's LAN address. This is the pairing current firmware wants:
  // USB control + 10607 camera, with no SDK service anywhere.
  console.error(`--swv2 + --serial: control on the cable, camera from ${robotIp}:10607 — the robot must also be on the network`);
}

const gateway = startGateway({
  robotIp,
  connection,
  clientPort: Number(arg('udp-port', '10333')),
  wsPort: Number(arg('ws-port', '8080')),
  webDist: path.resolve(here, arg('web', '../../web/dist')),
  // --swv2 replaces the TCP 40921 media path, not the control transport: two
  // video sources on one binary tag would interleave two encodes. (A serial
  // transport already arms no media — see RobotLink.canArmMedia.)
  noMedia: flag('no-media') || swV2,
  busBridge: flag('bridge'),
  serialPath,
  serialBaud: Number(arg('baud', '230400')),
  swV2: { enable: swV2, ackHz: Number(arg('swv2-ack', '10')), armMedia: flag('swv2-arm') },
  swV2Frames: flag('swv2-frames'),
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // gateway.close() -> link.close(), which zeroes the latched 3f/21 and 04/0c
    // before the session goes away. Exiting without it leaves the robot driving
    // at the last speed it was told: the FC never times those out, and the
    // session dying on heartbeat silence does not stop them either.
    console.log('\nshutting down');
    try { gateway.close(); } catch { /* already down */ }
    process.exit(0);
  });
}
