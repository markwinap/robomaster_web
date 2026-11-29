#!/usr/bin/env node
/**
 * robomaster-web gateway entry.
 *
 *   node src/index.ts --robot 192.168.2.1 [--conn ap|sta|rndis] [--ws-port 8080]
 *                     [--udp-port 10333] [--web ../web/dist]
 *   node src/index.ts --serial auto        # USB gadget, no network at all
 *                     [--baud 230400] [--ws-port 8080] [--web ../web/dist]
 *
 * Robot addresses: AP mode 192.168.2.1, RNDIS/USB 192.168.42.2, STA — discover
 * via UDP broadcast 40927 (SN string).
 *
 * --serial talks to the robot's USB CDC gadget directly (macOS /dev/cu.usbmodem*,
 * Linux /dev/ttyACM*). That is the one control path every firmware has, so it
 * needs no bridge and no network service; it has no camera stream.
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

startGateway({
  robotIp: arg('robot', process.env.ROBOT_IP ?? '192.168.2.1'),
  connection,
  clientPort: Number(arg('udp-port', '10333')),
  wsPort: Number(arg('ws-port', '8080')),
  webDist: path.resolve(here, arg('web', '../../web/dist')),
  noMedia: flag('no-media'),
  busBridge: flag('bridge'),
  serialPath,
  serialBaud: Number(arg('baud', '230400')),
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { console.log('\nshutting down'); process.exit(0); });
}
