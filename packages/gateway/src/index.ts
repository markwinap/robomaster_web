#!/usr/bin/env node
/**
 * robomaster-web gateway entry.
 *
 *   node src/index.ts --robot 192.168.2.1 [--conn ap|sta|rndis] [--ws-port 8080]
 *                     [--udp-port 10333] [--web ../web/dist]
 *
 * Robot addresses: AP mode 192.168.2.1, RNDIS/USB 192.168.42.2, STA — discover
 * via UDP broadcast 40927 (SN string).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGateway } from './server.ts';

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

startGateway({
  robotIp: arg('robot', process.env.ROBOT_IP ?? '192.168.2.1'),
  connection,
  clientPort: Number(arg('udp-port', '10333')),
  wsPort: Number(arg('ws-port', '8080')),
  webDist: path.resolve(here, arg('web', '../../web/dist')),
  noMedia: flag('no-media'),
  busBridge: flag('bridge'),
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => { console.log('\nshutting down'); process.exit(0); });
}
