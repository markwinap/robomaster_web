#!/usr/bin/env node
/**
 * robomaster-web gateway entry.
 *
 *   node src/index.ts --robot 192.168.2.1 [--conn ap|sta|rndis] [--ws-port 8080]
 *                     [--udp-port 10333] [--web ../web/dist] [--swv2]
 *   node src/index.ts --serial auto        # USB gadget, no network at all
 *                     [--baud 230400] [--ws-port 8080] [--web ../web/dist]
 *   node src/index.ts --tcp listen[:22351]  # wireless DUML route, robot dials us
 *   node src/index.ts --tcp 192.168.2.1    # wireless DUML route, we dial the robot
 *
 * Robot addresses: AP mode 192.168.2.1, RNDIS/USB 192.168.42.2, STA — discover
 * via UDP broadcast 40927 (SN string).
 *
 * --serial talks to the robot's USB CDC gadget directly (macOS /dev/cu.usbmodem*,
 * Linux /dev/ttyACM*). That is the one control path every firmware has, so it
 * needs no bridge and no network service; it has no camera stream, so pair it
 * with --swv2 (plus --robot <lan ip>) for video on current firmware.
 *
 * --tcp carries the same DUML frame stream over WiFi on the bus router's
 * wireless pc route: dji.json `mb_route_table.system.31` (TCP 22350) ships with
 * status 0, and flipping it to 1 via a patched copy on /data makes dji_sys
 * speak plain DUML there — no SDK proxy, no ports 20020/30030 (NOTES/16).
 * `--tcp listen` is the resilient direction: the route points its
 * remote_address at this host and the robot's wl client redials after restarts.
 * Pair with --swv2 for the camera, like --serial.
 *
 * --swv2 is the camera AND the control path on RECENT firmware. The last public S1
 * build binds no SDK port at all — no UDP 20020/30030, no TCP 40921/40922 — so the
 * documented media path has nothing to dial and the documented commands have
 * nowhere to go. UDP 10607 (the DJI app's own `sw_v2_proto` transport) is open and
 * keyless: a bare manage handshake serves 720p H.264 plus VIRTUAL_BUS telemetry,
 * and the app's own `SPECIAL / RM_CONTROL` stick frame drives the chassis and
 * gimbal — nothing installed
 * on the robot, no key, no SDK service. So --swv2 alone is a complete setup.
 *   --swv2-ack <hz>   ack rate, the bandwidth throttle: 1 ≈ 1.0 Mbit/s,
 *                     10 ≈ 2.0 Mbit/s, both at 25 fps (measured on hardware)
 *   --swv2-frames     relay raw sw_v2 DUML frames to the browser (debug)
 *   --no-swv2-drive   keep the stick stream off: camera only, actuation left to
 *                     the SDK session / cable / bridge. Use when both paths are up
 *                     and you want 10607 to stay a passive listener.
 *   --swv2-stick-hz <hz>    stick frame rate while driving, default 50 — the rate
 *                     the app itself uses. Rate is not cosmetic: hdvt holds a stick
 *                     state that expires, so a slow send reads as "not driving".
 *   --swv2-stick-scale <m/s>  what full forward travel (ch1, ±660) stands for.
 *                     Default 0.65 — measured on hardware, not the 3f/21 wire
 *                     maximum (3.5), which is ~5x too high for this path
 *                     (NOTES/14 §1.11). Raise it to make the stick feel twitchy:
 *                     a request past full scale saturates at full travel.
 *   --swv2-stick-scale-y <m/s>  same for strafing (ch0), default 0.15. Its own
 *                     flag because strafing is ~4x weaker than forward at equal
 *                     travel and has a wide deadband — 25% travel does nothing.
 *   --swv2-stick-scale-z <deg/s>  same for chassis yaw (ch6), default 273.
 *                     Measured, and non-linear: 25% travel is already 132 deg/s.
 *   --swv2-stick-scale-pitch <deg/s>  same for gimbal pitch (ch4), default 21.
 *                     The gimbal stops at about +39 deg, so a held pitch command
 *                     goes quiet there — that is the stop, not a lost link.
 *   --no-swv2-arm     do not send the actuation enable (`40/3f/09` + the 236-byte
 *                     parameter write) on connect. Off by default only for
 *                     experiments: a freshly powered-on robot answers the stick
 *                     frame and never moves without it (NOTES/14 §1.9).
 *   --no-swv2-subscribe
 *                     do not send the `48/01`/`48/04`/`48/03` telemetry subscription
 *                     on connect. It is a separate robot-global state from the enable
 *                     and a power cycle clears both, so without it a freshly booted
 *                     robot drives but reports no `48/08` at all (NOTES/14 §1.10).
 *
 * --drive-deadzone-xy <m/s> / --drive-deadzone-z <deg/s> put a floor under
 * every 3f/21: a vector smaller than that is stick or gyro drift, not intent
 * (a stationary S1's own yaw estimate drifts at ~1.25 deg/s — NOTES/13 §10
 * row 36). Both default to 0 = off; run `npm run drift` in the gateway to
 * measure what your robot and your gamepad justify.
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

// --tcp: the wireless DUML route (patched dji.json pc/3, TCP 22350). Same frame
// stream as --serial, over WiFi. `--tcp listen[:port]` binds the port and waits
// for the robot to dial it — the resilient direction, because the robot's wl
// client reconnects on its own after a gateway restart. `--tcp <host[:port]>`
// dials the robot's stock-shaped listener instead.
let tcpOpt: { host?: string; port: number; listen?: boolean } | undefined;
const tcpArg = arg('tcp', '');
if (tcpArg) {
  if (serialPath) {
    console.error('--tcp and --serial are mutually exclusive: both are raw control streams.');
    process.exit(1);
  }
  const portOf = (s: string, dflt: number) => (s ? Number(s) : dflt);
  if (tcpArg.startsWith('listen')) {
    tcpOpt = { port: portOf(tcpArg.slice('listen'.length).replace(/^:/, ''), 22351), listen: true };
    console.error(`tcp transport: listening on :${tcpOpt.port} for the robot to dial (route pc/3 remote_address must be this host)`);
  } else {
    const [host, port] = tcpArg.split(':');
    tcpOpt = { host: host || robotIp, port: portOf(port ?? '', 22350) };
    console.error(`tcp transport: dialing ${tcpOpt.host}:${tcpOpt.port} (route pc/3 must be status 1 on the robot)`);
  }
}

const swV2 = flag('swv2');
if (swV2 && serialPath) {
  // The cable carries control; 10607 is a network port, so the camera still
  // needs the robot's LAN address. This is the pairing current firmware wants:
  // USB control + 10607 camera, with no SDK service anywhere.
  console.error(`--swv2 + --serial: control on the cable (the 10607 stick stream is the fallback `
    + `while it is down), camera from ${robotIp}:10607 — the robot must also be on the network`);
}

const gateway = startGateway({
  robotIp,
  connection,
  clientPort: Number(arg('udp-port', '10333')),
  wsPort: Number(arg('ws-port', '8080')),
  // A passed --web is relative to the caller's cwd (shell intuition); only the
  // default is relative to this file. Resolving a passed path against `here`
  // is how `--web ../web/dist` silently lands on a nonexistent directory and
  // the server falls back to its one-line text page.
  webDist: arg('web', '') ? path.resolve(process.cwd(), arg('web', '')) : path.resolve(here, '../../web/dist'),
  // --swv2 replaces the TCP 40921 media path, not the control transport: two
  // video sources on one binary tag would interleave two encodes. (A serial
  // transport already arms no media — see RobotLink.canArmMedia.)
  noMedia: flag('no-media') || swV2,
  busBridge: flag('bridge'),
  serialPath,
  serialBaud: Number(arg('baud', '230400')),
  tcp: tcpOpt,
  // Command floor for every 3f/21: vectors below these sizes are stick/gyro
  // drift, not intent. Off by default; tools/drift-probe.ts measures the
  // numbers that justify turning it on (NOTES/17).
  driveDeadzone: {
    xy: Number(arg('drive-deadzone-xy', '0')),
    z: Number(arg('drive-deadzone-z', '0')),
  },
  swV2: {
    enable: swV2,
    ackHz: Number(arg('swv2-ack', '10')),
    armMedia: flag('swv2-arm'),
    connectReplay: flag('swv2-connect'),
    arm: !flag('no-swv2-arm'),
    subscribe: !flag('no-swv2-subscribe'),
    drive: !flag('no-swv2-drive'),
    stickHz: Number(arg('swv2-stick-hz', '50')),
    stickScale: {
      vx: Number(arg('swv2-stick-scale', '0.65')),
      strafe: Number(arg('swv2-stick-scale-y', '0.15')),
      wz: Number(arg('swv2-stick-scale-z', '273')),
      pitch: Number(arg('swv2-stick-scale-pitch', '21')),
    },
  },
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
