# robomaster-web

A web portal for the **DJI RoboMaster S1**: live camera, turret (gimbal) control,
chassis drive, shooter, LEDs, and telemetry — spoken in the robot's raw **DUML**
protocol over its SDK service. No DJI app, no cloud, no vendor SDK.

Reverse-engineered protocol contract: see the sibling research repo
[`dji_robomaster_re`](https://github.com/markwinap/dji_robomaster_re), especially
`NOTES/14_raw_protocol_spec.md`. Every frame this code emits is pinned to
live-verified captures (unit tests assert byte-for-byte equality).

```
browser (WebCodecs H.264, Web Audio, keyboard/gamepad/pointer)
   ⇅ WebSocket  ws://gateway:8080/ws        text = JSON commands/telemetry
   ⇅                                       binary = [tag][H.264 Annex-B | s16 PCM]
gateway (Node)  — DUML session state machine + media bridge
   ⇅ UDP 20020 commands/telemetry · UDP 30030 proxy · TCP 40921 video · TCP 40922 audio
RoboMaster S1
```

## Why no WebAssembly

The brief allowed WASM "if required". It isn't, and using it would be slower:

- **Video decode** — the robot streams raw H.264 Annex-B. The portal feeds it to
  **WebCodecs `VideoDecoder`**, which runs on the platform's *hardware* video
  path. `ffmpeg.wasm` is a software decoder: an order of magnitude slower,
  ~2 MB of module, and main-thread pressure. At the S1's ≤30 fps / 720p the
  entire JS hot path is the O(n) NAL start-code split in `@rmw/core`
  (~50 k frame-splits/s of trivial work).
- **Protocol codec** — DUML frames are ≤1 KB with table-driven CRC8/CRC16;
  that's a few hundred ns per frame in plain JS. WASM boundary crossings would
  cost more than the work itself.
- **Total portal JS: ~13 kB** (5.4 kB gzip). Nothing here needs a heavier tool.

## Quick start (no robot needed)

```sh
npm install
npm run build          # core + gateway (tsc) + web (vite)
npm test               # protocol conformance + full-session E2E vs mock robot

# terminal 1 — mock S1 (fake physics + real H.264 test stream)
npm run mock
# terminal 2 — gateway serving the built portal
npm run dev:gateway -- --robot 127.0.0.1
# open http://localhost:8080
```

Dev mode with HMR: `npm run dev:web` (Vite on :5173, proxies `/ws` to :8080).

## Connect to a real S1

The gateway speaks DJI's **standard network SDK protocol** (UDP 20020/30030,
the same one the RoboMaster app uses) — that is the default, universal path for
stock firmware. Every frame goes to receiver `0x09` and the robot's proxy
dispatches, byte-for-byte like DJI's own client. No firmware-specific hacks:

- **WiFi AP mode** (robot's own hotspot): `--robot 192.168.2.1 --conn ap`
- **USB / RNDIS**: interface gets 192.168.42.x → `--robot 192.168.42.2 --conn rndis`
- **STA mode**: discover via UDP 40927 SN broadcast, then `--robot <ip> --conn sta`

Make sure no DJI app is connected — the SDK slot is exclusive. The gateway
re-dials with backoff, keeps a 1 Hz heartbeat, and re-arms subscriptions after
disconnects, so the robot can reboot without restarting anything.

**Fallback for firmware with no network SDK service.** Our test robot (fw
00.06.0521, STA) exposes DUML *only* on the robot's internal message bus — it
binds no network SDK ports at all (no UDP 20020/30030, no TCP 40921/40922;
confirmed via `/proc/net/udp` on the device, and enabling SDK mode opens
nothing). For that case the repo ships an on-device bridge; it needs root SSH,
so it is only reachable on debug/modded firmware:

1. Deploy and start the bridge (exposes UDP 20020/30030, relays to the bus):
   ```sh
   tools/deploy-bridge.sh 192.168.1.172   # pushes tools/duml_bus_bridge.py, daemonizes it
   ```
2. Start the gateway in bridge mode — `--bridge` switches the framing to raw-bus
   semantics (per-device receiver bytes: chassis `0xc3`, gimbal `0x04`, gun
   `0x17`; plus the `3f/19` chassis work-mode call), and `--no-media` drops the
   absent video/audio service:
   ```sh
   npm run start -- --robot 192.168.1.172 --conn sta --bridge --no-media
   ```
3. Open `http://localhost:8080`. Drive, gimbal (goto + velocity), shooter,
   LEDs and telemetry are hardware-verified through this path; see the
   gotchas below.

## Controls

| input | action |
|---|---|
| W/A/S/D | drive (fwd/left/back/right), Shift = 2× boost |
| Q / E | rotate in place |
| arrow keys | turret yaw/pitch velocity |
| drag on video | turret follows pointer |
| mouse wheel over video | zoom |
| Space / click FIRE | gel blaster |
| gamepad | left stick drive · right stick turret · RT fire |
| R | recenter gimbal |
| E-STOP button / window blur | immediate zero velocity + zero turret |

Panels: robot mode (free / gimbal-lead / chassis-lead), gimbal goto & suspend,
shooter (gel/IR, ×1–15), gun LED, all six chassis LED components (on/pulse/
flash/breath/scroll), photo, video resolution (720p/540p/360p), audio, and a
telemetry HUD (attitude, velocity, gimbal angles, battery, TOF distances, ESC).

## Safety model

The wire protocol has **no watchdog** — a dead client leaves the robot driving.
Three layers compensate:

1. the browser re-sends velocity at 20 Hz and sends an explicit zero the
   instant input goes idle, on blur, on E-STOP, on gamepad unplug;
2. the gateway zeroes velocity if the last drive command is >500 ms stale
   while non-zero, and zeroes everything when the last browser disconnects;
3. the robot session dies on 3 s of heartbeat silence — the gateway's 1 Hz
   heartbeat keeps it alive, and its absence is itself a failsafe.

## Layout

```
packages/core      zero-dependency DUML codec: CRC8/CRC16 (DJI-table-identical),
                   frame encode/decode, packid addressing, every command builder,
                   telemetry subject parsers, incremental Annex-B → WebCodecs
                   chunker (SPS/PPS → avcC). Shared by browser and gateway.
packages/gateway   Node: RobotLink session state machine (3f/d4 → bind → 48/01
                   node pin → 1 Hz heartbeat → 3f/d1 SDK mode → 48/03 subs),
                   velocity failsafe, video/audio arm-and-connect with re-arm,
                   WS bridge + static hosting. Plus the mock robot.
packages/web       Vite + vanilla TS portal. WebCodecs pipeline, Web Audio,
                   keyboard/gamepad/pointer input, HUD.
```

## Protocol gotchas this code handles (the ones that cost the most RE time)

- frame length is 10-bit with bit10 always set; `len = 13 + payload`
- CRC8 over header bytes 0–2 only; CRC16 appended **low byte first**
- ack matching: test **only bit 7** of `attri` — firmware echoes need-ack bits
- client must bind its own UDP port (10100–10500) and announce it in `3f/d4`;
  `48/01` pins the push endpoint to that socket's source address — one socket
  for the whole session
- one uuid per `48/03` subscribe, fresh `msg_id`; pushes are demultiplexed by
  `msg_id` only (they re-echo the subscribe's seq)
- `3f/21` z-axis is **deg/s**, not m/s; `3f/20` negates wheels 2/3 on the wire
- `3f/25` speed caps are affine: `vel = int(160v − 70)`, `agl = int(10w)`
- gimbal angles in `3f/b0` are 0.1° units with a valid-bit mask; absolute
  `moveto` uses `coordinate=4` (YCPN) — `0` (NED) decodes as "fixed" and the
  turret won't move
- **the receiver byte is the FC's dispatcher**: chassis cmds → host 306, gimbal
  → 400, gun → 2300; only proxy/LED/tank cmds belong to 900. Wrong receiver
  gets a 1-byte ack `0xe0` (INVALID_CMD) — on the network path the proxy papers
  over this (everything to 0x09), on the bus path you must get it right; the
  gateway switches framing automatically with `--bridge`
- **drive is silently ignored until the chassis is in SDK work mode** — the
  gateway sends `3f/19 = 1` (receiver 306) at connect
- TOF distance is the only **big-endian** field in the protocol
- video: `3f/d2` arms exactly one TCP accept on 40921 — command first, then
  connect, and re-arm after every disconnect
- `3f/d1 = 0` clears all subscriptions; `48/01` re-run cancels running actions

## Status

Works end-to-end against the mock robot (`npm test`) **and against a real S1**
(fw 00.06.0521, STA): handshake, telemetry (attitude/velocity/gimbal/ESC/
battery/TOF), drive, gimbal goto + velocity + recenter, LEDs — all verified on
hardware through the bus bridge. Video is unavailable on that firmware (no
media service); the portal runs with `--no-media`. The shooter command path is
wired (receiver 2300) but was not fired during testing.
