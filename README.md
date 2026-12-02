# robomaster-web

A web portal for the **DJI RoboMaster S1**: live camera, turret (gimbal) control,
chassis drive, shooter, LEDs, and telemetry — spoken in the robot's raw **DUML**
protocol, over its network SDK service or straight down the USB cable. No DJI
app, no cloud, no vendor SDK.

Reverse-engineered protocol contract: see the sibling research repo
[`dji_robomaster_re`](https://github.com/markwinap/dji_robomaster_re), especially
`NOTES/14_raw_protocol_spec.md`. Every frame this code emits is pinned to
live-verified captures (unit tests assert byte-for-byte equality).

```
browser (WebCodecs H.264, Web Audio, keyboard/gamepad/pointer)
   ⇅ WebSocket  ws://gateway:8080/ws        text = JSON commands/telemetry
   ⇅                                       binary = [tag][H.264 Annex-B | s16 PCM]
gateway (Node)  — DUML session state machine + media bridge
   ⇅ UDP 20020/30030 · TCP 40921/40922    network SDK service (older firmware)
   ⇅ or UDP 20020/30030 from the bus bridge   recent firmware binds no SDK port
   ⇅ or one serial line, /dev/cu.usbmodem* the robot's USB gadget — no network
RoboMaster S1
```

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

The gateway speaks DJI's **standard network SDK protocol** (UDP 20020/30030) —
the documented SDK service, and the only network door that carries the `0x3f`
command set this portal needs. Every frame goes to receiver `0x09` and the
robot's proxy dispatches, byte-for-byte like DJI's own client. No
firmware-specific hacks:

- **WiFi AP mode** (robot's own hotspot): `--robot 192.168.2.1 --conn ap`
- **USB / RNDIS**: interface gets 192.168.42.x → `--robot 192.168.42.2 --conn rndis`
- **STA mode**: discover via UDP 40927 SN broadcast, then `--robot <ip> --conn sta`.
  Do **not** use `ping` to tell whether the robot is up — this firmware answers no
  ICMP at all, so a 100 %-loss ping is compatible with a robot that is streaming
  video. The SN advertisement is the liveness test:

  ```sh
  # prints e.g. <- ('192.168.1.172', 56789) '159CG9B00504BN'
  ../dji_robomaster_re/tools/probe_robot_surface.py bcast
  ```

Make sure no DJI app is connected — the SDK slot is exclusive. The gateway
re-dials with backoff, keeps a 1 Hz heartbeat, and re-arms subscriptions after
disconnects, so the robot can reboot without restarting anything.

### USB cable, no network at all (works on every firmware)

The S1's USB-C port enumerates as a CDC-ACM gadget and speaks DUML on it
directly — no bridge, no root, no network service, nothing installed on the
robot. This is the one control path that every firmware has:

```sh
npm run start -- --serial auto            # or --serial /dev/cu.usbmodem1405
```

macOS shows it as `/dev/cu.usbmodem*`, Linux as `/dev/ttyACM*`. The gateway
configures the port raw 8N1 with `stty` and frames DUML out of the byte stream
itself. Two things differ from the network path, and the gateway handles both:

- the gadget has **one host slot**, node id 1000 / packid `0x0a` — the network
  client's `0xc9` is ignored there, so every frame is sent from `0x0a`;
- it is a **stream**, not datagrams, so a frame can arrive split across reads
  and the robot mixes plain ASCII status text into it. The deframer resyncs on
  the `0x55` SOF and skips the junk.

The gadget never carries the media service, so `--serial` implies `--no-media`:
everything except the camera works. Verified on hardware: telemetry at 10 Hz
(attitude / gimbal / ESC / velocity / TOF / battery), gimbal goto and recenter,
drive, LEDs.

### Fallback for firmware with no network SDK service

Our test robot (fw 00.06.0521, STA) exposes DUML *only* on the robot's internal
message bus — it binds no network SDK ports at all (no UDP 20020/30030, no TCP
40921/40922; confirmed via `/proc/net/udp` on the device, and enabling SDK mode
opens nothing). The reason is a config gap, not a handshake or a crypto problem:
`dji_hdvt_uav`'s `rm_sdk_proxy.cpp` only enables an SDK channel after
`duss_mb_find_route_item(prot, port)`, and the shipped `dji.json` declares **no
route item for 20020/30030 at all**. There is no client-side workaround — the
door is simply not open. The USB path above is the recommended answer; if you
have root SSH, the repo also ships an on-device bridge:

> **Why not just use the port the DJI app uses?** The app does not use the SDK
> ports at all — it rides UDP **10607**, DJI's `sw_v2_proto` slide-window
> transport (`NOTES/14` §1.3 of the research repo, with a working client in
> `tools/sw_v2_client.py`). That channel is real, keyless and open to any host
> that sends its manage request, and it is where the app's own control lives:
> `00/01` is not a version poll, it is the **stick frame**, and sending it moves
> the robot — `NOTES/14` §1.9 of the research repo has the frame, the
> engaged-stick gate and the channel map. A `0x3f` RM command sent there is
> still dead:
> accepted by the transport and never answered — checked against receivers
> `0x09`, `0x01`, `0x28`, `0xa9`, `0x07` and `0x03`. So the documented SDK
> commands still need the bridge or the cable, but the app's frame does not, and
> that makes 10607 the only wireless, keyless, nothing-installed control path on
> current firmware. It carries the camera too — see below.

### Camera and control on firmware with no media service: `--swv2`

That same UDP **10607** answers a bare `sw_v2_proto` manage request with the
camera: **1280x720 25 fps plaintext H.264** (Main@L4.1) plus `40/48` telemetry
pushes, with no key, no app connected, nothing installed on the robot and no
root. And the same session carries the app's `00/01` stick frame, so on firmware
where the SDK binds nothing, it is also how the robot is driven. The gateway
takes it beside whatever control transport you are on:

```sh
npm run start -- --robot 192.168.1.172 --conn sta --bridge --swv2
```

| flag | meaning |
|---|---|
| `--swv2` | take video + `40/48` telemetry from UDP 10607, and drive the robot there when no SDK session is up |
| `--swv2-ack <hz>` | ack rate, 2–20, default 10 — **this is the bandwidth throttle**: 1 Hz ≈ 1.0 Mbit/s, 10 Hz ≈ 2.0 Mbit/s, both at 25 fps |
| `--swv2-arm` | also open the app's second link (`0x71ec`) and arm the media host, which returns the `c0/00` camera capability report (model `W0607_1860AC01`); not needed for video |
| `--swv2-connect` | replay the official app's connect sequence (generated `CONNECT_SETUP` table, 36 frames) after the manage ack. **Not** what enables actuation — that is `--swv2-arm`, sent by default; the arm frame lands ~30 s into the app's session, outside this sequence. Kept for experiments. Frames that write the clock, WiFi country code, config file, sound, zoom or the SDK service are skipped — see `CONNECT_SKIP` |
| `--no-swv2-arm` | do not send the actuation enable on connect. The link otherwise sends `40/3f/09` + the 236-byte parameter write (generated `ARM_SETUP` table): a freshly powered-on robot answers the stick frame and never moves without it, and a power cycle clears it again |
| `--no-swv2-subscribe` | do not send the telemetry subscription on connect. The link otherwise replays the `48/01` + `48/04`/`48/03` VIRTUAL_BUS frames out of `CONNECT_SETUP` (and nothing else from that table), which is what makes `48/08` — position, velocity, `gimbal_pos` — arrive at all. It is a **separate robot-global state** from the enable and a power cycle clears both, so the verified cold-boot recipe is manage → `3f/09` → subscribe → sticks |
| `--swv2-frames` | relay the raw DUML v2 frames to the browser for debugging |
| `--no-swv2-drive` | keep the stick stream off: camera only, actuation left to the SDK path |
| `--swv2-stick-hz <hz>` | stick frame rate while driving, default 50 — the app's own rate. `dji_hdvt_uav` holds an expiring stick state, so a slow send reads as neutral |
| `--swv2-stick-scale <m/s>` | what full forward travel (ch1) stands for. Default **0.65 m/s, measured on hardware** — the SDK's 3.5 m/s wire maximum is ~5x too high for this path. A request past full scale saturates at full travel |
| `--swv2-stick-scale-y <m/s>` | same for strafing (ch0), default **0.15**. Its own flag because strafing is ~4x weaker than forward at equal travel, with a wide deadband: 25% travel does nothing at all |
| `--swv2-stick-scale-z <deg/s>` | same for chassis yaw (ch6), default **273 deg/s**, measured — and non-linear, since 25% travel is already 132 deg/s |
| `--swv2-stick-scale-pitch <deg/s>` | same for gimbal pitch (ch4), default **21 deg/s**, measured. The gimbal stops near +39 deg, so a held command goes quiet there — that is the stop, not a lost link |

The control path is the app's frame, not a re-interpretation of it: `00/01` to
`dji_hdvt_uav` (`0x09`) with both sticks engaged (byte-1 bits 8–9 = 3, the gate
that decides which channel group hdvt reads — send 3 and no client has to track
which stick the user holds), 11-bit channels at ±660 counts around centre 1024.
Measured on hardware: ch1 forward, ch0 strafe left, ch6 yaw clockwise, ch4 gimbal
pitch up. There is **no gimbal-yaw channel** — the app turns the head by rotating
the chassis, so a `gimbal_speed` yaw command has no counterpart here and is
dropped. One session does all three jobs: the stick frames are type-4 packets, so
they double as the flow-control acks that keep the video window sliding, and
driving never starves the camera. `stop()` sends an explicit at-rest frame rather
than relying on silence, because nothing on this transport says what hdvt does
with a stick state it stops receiving.

Routing is per command, not per session: a `drive` uses the SDK `3f/21` when an
SDK session is up and the stick frame when it is not, and `stop` clears both. The
`hello` frame tells the browser which carrier is live (`actuation: sdk | swv2 |
none`).

`--swv2` implies `--no-media` (one source for the browser's video tag) and pairs
with `--serial`, which is the configuration current firmware actually wants:
control on the USB cable, camera over the network, no SDK service anywhere.

```sh
npm run start -- --robot 192.168.1.172 --conn sta --serial auto --swv2
```

No robot on hand? The same mock protocol models the flow control, so the whole
path is testable offline:

```sh
npm run mock:swv2                                  # terminal 1
npm run start -- --robot 127.0.0.1 --swv2          # terminal 2
```

To check a real robot without opening a browser, two headless probes ship with
the gateway — the first drives the media link alone and records the Annex-B, the
second consumes the WebSocket exactly like the portal does:

```sh
npm run live:swv2 -- 192.168.1.172 20 10 /tmp/live.h264
npm run live:ws   -- ws://127.0.0.1:8080/ws 15
npm run live:stick -- 192.168.1.172 --hold 4 --settle 4
```

`live:stick` is the same probe in drive mode: it runs the stick stream against
hardware one axis at a time, with a settle gap between phases so the motion can
be attributed to one channel, and travel held to ~0.6 of full scale — full ±660
counts is unwalkable and too fast to judge by eye. Every phase prints its payload
hex, which is the same string the research repo's `sw_v2_client.py --drive`
prints, so the two can be compared byte for byte. Judge the result by what the
robot does *during* the announced phase and nothing afterwards: rotation
telemetry keeps drifting for seconds after a stop, so a peak over a whole run
says nothing. That run is also how the stick scale gets calibrated — the default
is full authority, not a measurement.

Actuation is checked the same way, and the probe reads the robot's telemetry back
instead of trusting acks — `3f/21` is never ACKed at all. It refuses to run
without `--yes`, because it moves a physical robot: LEDs, a relative gimbal move
plus recenter, and with `--rotate <deg/s>` a chassis rotation in place.

```sh
npm run live:actuate -- ws://127.0.0.1:8080/ws --yes --rotate 20 --seconds 1
```

When the robot moves in a way nobody is commanding, the gateway can print the
wire itself. All three taps are env-gated and off by default:

```sh
RMW_TAP_OUT=1 RMW_TAP_IN=1 RMW_TAP_WS=1 npm run start -- --serial auto --swv2
```

`RMW_TAP_OUT` prints every DUML frame the gateway sends (opcode, seq, payload
hex), `RMW_TAP_IN` every unsolicited frame it receives, `RMW_TAP_WS` every
command a browser sends. Timestamps are on all three, which is what makes a
timing fault visible: a portal that should send `3f/21` at 20 Hz and instead
sends three frames, a gap, three more, is a throttled page, not a confused FC.

When the transport looks clean and the portal still shows nothing, split the two
possible faults: record the exact binary frames a running gateway puts on the
WebSocket, then replay them through the portal's own parser and decoder in a
headless browser. Frames that decode in the probe but not in the portal are a
portal fault; frames that fail in both are a wire fault.

```sh
npm run wire:record  -- ws://127.0.0.1:8080/ws 8000 /tmp/wire.json
npm run probe:portal -- /tmp/live.h264 /tmp/probe.html /tmp/wire.json
```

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
| E-STOP button / window blur / tab hidden | immediate zero velocity + zero turret |

A hidden tab is not a controller: while the page is in the background the portal
stops the robot, refuses keyboard and gamepad input, and shows an *input paused*
pill. It resumes when the tab comes back to the foreground.

The top bar also carries a **`drive · sdk` / `drive · 10607` / `no control path`**
pill: which transport a command will ride. The `robot` pill is the SDK session,
and on current firmware that session can never come up, so the actuation pill is
the one that says whether the keys do anything. On the 10607 path there is no
gimbal-yaw channel — the app turns the head by rotating the chassis — so turret
yaw (arrow left/right, gamepad right stick x) is dropped rather than folded into
chassis yaw; drive, chassis rotation and gimbal pitch all work.

Panels: robot mode (free / gimbal-lead / chassis-lead), gimbal goto & suspend,
shooter (gel/IR, ×1–15), gun LED, all six chassis LED components (on/pulse/
flash/breath/scroll), photo, video resolution (720p/540p/360p), audio, and a
telemetry HUD (attitude, velocity, gimbal angles, battery, TOF distances, ESC).

## Safety model

The wire protocol has **no watchdog** — a dead client leaves the robot driving.
`3f/21` (chassis) and `04/0c` (turret) are both latched: the FC keeps running at
whatever speed it was last told, forever (`NOTES/13` §5.1). That latch even
outlives the session: SIGKILL the gateway mid-command and a fresh session 13 s
later still reported the wheels turning (−35 rpm on all four, `esc`) — the
session dying on heartbeat silence clears nothing. Four layers compensate:

1. the browser re-sends **both** velocities at 20 Hz while input is active and
   sends an explicit zero the instant input goes idle, on blur, on E-STOP, on
   gamepad unplug, and on `visibilitychange` — a hidden tab is disabled outright
   and shows a red *input paused* pill, because a background page cannot hold a
   20 Hz keepalive (browsers clamp background timers); a turret want also expires
   after 120 ms, so a pointer that stops moving stops the turret rather than
   driving it into its endstop;
2. the gateway zeroes velocity and turret speed if the last command of either is
   >500 ms stale while non-zero, and zeroes everything when the last browser
   disconnects;
3. the gateway zeroes anything latched **on its own way out** — `close()`, and
   SIGINT/SIGTERM in `index.ts` — since layer 4 does not do it for it;
4. the robot session dies on 3 s of heartbeat silence, which stops telemetry and
   SDK mode but, as measured above, **not** a latched speed.

A client that cannot keep up is not allowed to drive at all: three staleness
zeroes inside 3 s locks non-zero `3f/21` out for 2 s and says so in the log.
Zeroes are never refused, so a laggy client can always stop the robot.

Send-on-change is not enough for either channel, and getting that wrong is
visible: the command dies 500 ms after it is sent, so the robot lurches on every
input change and stops again — a chassis that looks like it is twitching to one
side. That is not a hypothetical: it is exactly what a hidden portal tab holding
`Q` does, and the tap output shows it as three `3f/21` frames with `z=60.0`
(`000000000000000000007042`), a gateway zero, then three more. The portal's drive
readout shows the vector being sent, which is how you tell a stuck key from a
stuck robot.

## Layout

```
packages/core      zero-dependency DUML codec: CRC8/CRC16 (DJI-table-identical),
                   frame encode/decode, stream deframer for byte-stream carriers
                   (SOF resync), packid addressing, every command builder,
                   telemetry subject parsers, incremental Annex-B → WebCodecs
                   chunker (SPS/PPS → avcC). Plus the `sw_v2_proto` (UDP 10607)
                   packet codec, DUML v2 frame codec and the slide-window
                   session state machine. Shared by browser and gateway.
packages/gateway   Node: RobotLink session state machine (3f/d4 → bind → 48/01
                   node pin → 1 Hz heartbeat → 3f/d1 SDK mode → 48/03 subs),
                   over a Transport seam — UdpTransport (network SDK) or
                   SerialTransport (USB gadget, stty raw 8N1 + fs reads, no
                   native dependency). SwV2Link: the 10607 camera +
                   telemetry + app stick-frame carrier, with the ack window that
                   keeps it flowing and the 50 Hz stick stream that drives the
                   robot. Velocity failsafe, video/audio arm-and-connect with
                   re-arm, WS bridge + static hosting. Plus both mock robots.
packages/web       Vite + vanilla TS portal. WebCodecs pipeline, Web Audio,
                   keyboard/gamepad/pointer input, HUD.
```

## Protocol gotchas this code handles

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
  gateway sends `3f/19 = 1` (receiver 306) at connect, on **every** transport.
  It used to be bus-only, because DJI's own client never sends it over the
  network path and `3f/46` was assumed to cover it; on the USB gadget that
  assumption measured false — a session with `3f/d1 = 1` and no `3f/19` moved
  nothing through a 25 deg/s `3f/21` burst. Note the robot still reports
  `chassisMode {sdkCurType: 0}` afterwards, so that subject is not a usable
  confirmation either
- **the HUD's `ω` is always 0.0 on this firmware** — it comes from
  `velocity.vgz`, the dead field above. The drive readout beside it shows the
  vector being *commanded*, which is the one to trust; `attitude.yaw` also drifts
  ~1.25 °/s on a still robot, so neither number is a heading
- **`velocity.vgz` is dead on fw 00.06.0521**: the subject is published at 10 Hz
  with every field present, but the yaw rate stays `0.0` while the robot turns —
  a 90 deg/s `3f/21` burst moved `attitude.yaw` 105° and peaked `esc.rpm` at 110
  with `vgz` at zero throughout. Prove chassis motion with `esc.rpm` and
  `attitude.yaw`, never with `velocity` (`tools/live-actuate.ts --rotate`)
- **`3f/21` and `04/0c` are latched and never timed out by the robot**: it drives
  at the last speed it was told, forever (`NOTES/13` §5.1 — DJI's `timeout=` on
  `drive_speed` is a *client-side* timer). So a client must keep the command
  alive. A send-on-change client either leaves the robot turning, or trips the
  gateway's 500 ms failsafe and then re-latches on the next input change — which
  looks like a chassis twitching to one side
- TOF distance is the only **big-endian** field in the protocol
- video: `3f/d2` arms exactly one TCP accept on 40921 — command first, then
  connect, and re-arm after every disconnect
- `3f/d1 = 0` clears all subscriptions; `48/01` re-run cancels running actions
- **subscriptions outlive the link** (verified on the USB channel): a `msg_id`
  left bound from a previous run answers the next `48/03` with retcode `0x23`
  and that subject then streams nothing, so every subscribe is preceded by a
  `48/04` delete for that `msg_id`
- **`action_id` (byte 0 of `3f/b0`/`3f/b2`) is a task handle, not a counter**:
  reusing one the FC still holds open acks `retcode 0 accept 0` and executes
  nothing, so each command takes a fresh id. `3f/b2` also latches
  `gimbal_pos` flag bit 2 (`return_center`) and the FC then ignores new
  `3f/b0`s — the gateway clears it with a `3f/b2` cancel before the next goto.
  Keep absolute yaw targets inside ±150° of centre
- USB/serial only: the host is node **1000 / packid `0x0a`** (the gadget's one
  host slot), `3f/d4` is skipped because it is a network-only step the gadget
  never answers, and the stream carries occasional plain-ASCII status text the
  deframer reports as `UNSYNCED` — that is not corruption

And for the 10607 `sw_v2_proto` media and control carrier:

- **flow control is a 99-packet stop-and-wait window**: the robot sends 99
  type-2 packets and goes silent. Our type-4 ack's **channel slot 0** must carry
  the `seq_field` of the last type-2 packet *we received* (it advances by 8 per
  packet, in 13-bit counter space). Copying the robot's own slot 0 — the obvious
  guess — buys credit exactly once and then the stream dies; the gateway's mock
  robot reproduces that trap so the rule stays tested. The ack *rate* is the
  throttle and the encoder rate-controls to it: 4 442 B/frame at 1 ack/s vs
  8 868 B/frame at 10 ack/s, both at 25 fps
- **type-2 video has no per-packet framing at all**: body is
  `u16 prev | u16 cur | u32 0 | u16 ctr | u16 x` then raw Annex-B that simply
  continues in the next packet, so NAL units straddle packet boundaries. The
  gateway concatenates, the browser's `AnnexBParser` splits
- **the encoder emits no IDR frames**: 45-frame rolling intra refresh, with
  SPS/PPS (headers `0x27`/`0x28` — `nal_ref_idc` 0, not the usual `0x67`) every
  1.8 s. Every chunk on the wire is a P-slice, and no browser will begin with
  one: Chromium's WebCodecs validator throws on the chunk, Safari's decoder dies
  with `Decoder failure`. So the gateway supplies the missing random-access
  point — one IDR from a real encoder, prefixed to the stream (`gateway/src/
  seed.ts`) — and the browser's `keyFrame` means only "this chunk carries a real
  IDR". A hand-written IDR is legal H.264 and libavcodec decodes it, but both
  browsers decode through VideoToolbox, which answers `kVTVideoDecoderBadDataErr`
  (-12909); same parameter sets, same robot access units behind it, only the IDR
  differs: hand-written 0 frames, libx264 41
- **a seeded stream needs the stream's own parameter sets behind the seed**: the
  seed is libx264 High@4.1, the robot encodes Main@4.1, and a robot slice fed
  while the seed's sets are in force is described by sets it was not encoded
  with. Measured on the live capture: 192 chunks fed that way, 0 frames,
  `Decoding error`; the same stream with its own sets in front of them, 174
  chunks, 174 frames, no error. The gateway tracks the stream's sets
  (`ParameterSetTracker`) and appends them to every seed frame, then drops
  through the next AUD — the seed lands in the middle of a picture, and Annex-B
  gives the browser no way to know, so the picture's tail would otherwise be
  parsed as part of the PPS in front of it
- **one chunk per access unit, delimited by the AUD** the encoder writes in
  front of every picture (576 AUDs for 576 units). A picture is 3–5 slice NALs
  and WebCodecs wants them in one chunk: feeding the extra slices as separate
  chunks is fatal on both platform decoders — verified against the live bytes,
  grouped 21 frames, split 0 frames plus `Decoding error.`
- **`avcC` must be the shape ffmpeg writes, not the shape the spec describes**:
  16-bit `spsLength`/`ppsLength`, and each record *includes* its `nal_unit()`
  header byte, which the length counts. The spec-shaped 8-bit record gives
  `isConfigSupported=false`; a header-less record gives `An EncodedVideoChunk
  was marked as type key but wasn't a key frame`
- `link_id` is an **opaque tag the robot echoes and never validates** — the
  reference client's `LINK_ID = 0x441d` is byte-swapped against the app's wire
  `44 1d` and still streams, because the session is only self-consistent
- **the robot is silent, not absent**: it answers no ICMP, so `ping` shows 100 %
  loss even while 10607 is serving video. Its SN broadcast on UDP 40927 is the
  only unprompted advertisement, and it is what STA discovery keys on
- **the stream counter is the only loss signal**: no retransmission, no CRC over
  the body, and because NALs straddle packets a dropped packet leaves a hole
  *inside* a unit — nothing in the bytes gives it away. The gateway compares the
  13-bit stream counter (one step per packet), logs gaps, and tells the browser,
  which drops the poisoned unit rather than feeding it to the decoder. Measured
  over a live 2.0 Mbit/s session: no gaps, so a `decoder:` warning in the portal
  is backpressure or a bad description, not the WiFi

And for control on that same carrier:

- **`00/01` is the actuation frame, not a version poll.** The all-centre stick
  set is what an idle app sends, which is why it looked like a poll. Payload is a
  12-byte little-endian bitfield: `0x0004 | (mask & 3) << 8`, channel *k* at bit
  `16 + 11k` (11 bits, centre 1024), bit 93 valid, bits 94–95 zero. The codec
  round-trips 6 131 of 6 131 `00/01` frames captured from the official app
- **byte-1 bits 8–9 are the actuation gate**, not a status field: they select
  which channel group `dji_hdvt_uav` reads. Six forced-mask runs on telemetry
  spread settled it — ch1 with mask 0 dead, ch1 with mask 2 dead, ch6 with mask 1
  dead, mask 3 drives everything. The gateway always sends 3, so no client has to
  track which stick the app is holding
- **the channel map is measured, not inferred**: ch1 forward, ch0 strafe left,
  ch6 yaw clockwise-from-above (the sign of `3f/21`/`21` z negated), ch4 gimbal
  pitch up. ch2/ch3/ch5 are never deflected by the app and stay undecoded. There
  is no gimbal-yaw channel at all
- **stick frames are type-4 packets, so they are also the acks.** One session
  carries control, telemetry and video; the 50 Hz stream pays for the 99-packet
  window and the timer acks become redundant. `SwV2Session.stickPacket()` counts
  itself as an ack for exactly that reason — a client that did not would
  over-send against its own credit guard. The flip side is bandwidth: the ack
  rate is the encoder's throttle, so driving raises the video bitrate. The
  gateway keeps its timer acks anyway, so `--swv2-ack` stays meaningful, and the
  effective cadence while driving is `ackHz + stickHz`
- **the stick state expires**, so ~50 Hz while driving and ~11 Hz at rest, and
  `stop()` sends an explicit at-rest frame instead of trusting silence
- **two telemetry subscriptions share `48/08`**, told apart by `msg_id` and length:
  the 62-byte motion report (position m, velocity m/s) at **1 Hz**, and the 11-byte
  `gimbal_pos` (four angles at 0.1°) at **10 Hz**. They arrive because the link asked:
  the `48/01`/`48/04`/`48/03` frames go out on connect (`--no-swv2-subscribe` to
  suppress), and that subscription is a robot-global state a power cycle clears, so a
  client that never sends it sees no `48/08` at all. The 1 Hz report is additionally
  **condition-gated** — it appeared in the first runs of a boot and then stopped while
  `gimbal_pos` kept flowing — so a missing motion report is not a fault, and a gimbal
  calibration must be read off the 10 Hz series. That one is also the angle `ch4`
  commands, and its `yaw_ground` wraps at ±180°, so differencing it needs the wrap
  corrected (`unwrapDelta`) — an uncorrected yaw rate under-reports a spin by whole
  revolutions. The HUD shows both as `swv2_motion` / `swv2_gimbal`
- **the codec clamps, the research tool wraps.** Offsets beyond ±660 are clamped
  here; `sw_v2_client.py` wraps them into the 11-bit field instead. The golden
  vectors deliberately contain only in-travel cases and the divergence is pinned
  in a test that quotes the tool's wrapped bytes

## Status

Works end-to-end against the mock robot (`npm test`) **and against a real S1**
(fw 00.06.0521, STA). Two transports are hardware-verified: the bus bridge over
the network, and the USB gadget with `--serial` — handshake, telemetry
(attitude/velocity/gimbal/ESC/battery/TOF at 10 Hz), and actuation. On the cable
that actuation was re-proven command by command against the robot's own
telemetry rather than against acks: `gimbal_goto` pitch −10° relative moved
`gimbalPos.pitch` −3.4° → −13.4° and `gimbal_recenter` brought it back, a
`3f/21` burst turned `attitude.yaw` 105° with `esc.rpm` peaking at 110, and
`3f/20` wheel targets of 60 rpm produced 88 rpm against an idle baseline of
under 20. LEDs (steady / breath / scroll / gun LED) were sent and never nacked,
which is the whole claim available: the robot keeps no LED state on the wire.
Two prerequisites fell out of that run and are now in the gateway unconditionally:
`3f/19` chassis work mode on every transport, and the knowledge that
`velocity.vgz` reports 0.0 even while the robot turns. Video is unavailable on
that firmware's SDK ports, so control runs with `--no-media` and the camera comes
from `--swv2`.

The 10607 camera path is hardware-verified with the reference client in the
research repo (four 20 s sessions, 566 decoded frames, flow control measured
packet by packet) and pinned byte-for-byte here: a 28 kB video window cut from a
live session replays through `SwV2Link` into `AnnexBParser` in the test
suite, against a mock that enforces the same 99-packet window the robot does.
The gateway's own carrier has since run on that robot: 3 804 stream packets /
5.1 MB in 20 s (~2.0 Mbit/s at 10 acks/s), and the recorded Annex-B decodes to
576 frames, Main@L4.1, no IDR, intra refresh every 45 frames. End to end through
the WebSocket with `--serial auto --swv2` and a headless client: 3 379 tag `0x00`
frames / 4.7 MB in 15 s (~2.4 Mbit/s), `avc1.4d6029`, and the first chunk a key
chunk — the gateway's seed, since nothing the robot sends can open a decoder.
The portal itself now renders that session: 442 frames in 15 s with live
telemetry beside it, one WiFi gap (9 packets) survived, and the seed → stream
parameter-set switch logged once. The same recorded wire decodes in both
platform decoders — 179 chunks fed, 179 frames, no errors, Chromium and Safari
27.2. The shooter command path is wired (receiver 2300) but was not fired during
testing.

The control surface then had a safety pass, prompted by the chassis twitching left
on its own. The cause was a hidden portal tab: a background page cannot hold the
20 Hz keepalive (browsers clamp its timers), so its `3f/21` frames arrived in
bursts of three with the gateway's staleness zero between them — a lurch, a stop,
a lurch. The portal now stops the robot and refuses input while hidden (with an
*input paused* pill), the gateway locks out a client that trips staleness three
times in three seconds, and the gateway zeroes latched velocities on its own way
out. That last one was measured necessary rather than assumed: SIGKILLing the
gateway mid-command left the robot turning — `esc.rpm` ≈ −35 on all four wheels —
when a fresh session opened 13 s later.

The same 10607 session now carries control as well: the app's own `00/01` stick
frame, so on firmware that binds no SDK port the gateway drives the robot
wirelessly with nothing installed on it. The frame is hardware-verified — the
research repo's client moved the robot with it (ch1/ch0/ch6/ch4, settled by six
forced-mask runs on telemetry spread) and the codec here reproduces its bytes on
64 golden vectors — and the gateway's routing is mock-verified end to end: a
portal `drive` with no SDK session up lands as a 50 Hz stick stream, the
deadzone floors drift-sized vectors back to the at-rest frame, and `stop`
centres it. What has not been re-run since the port is the live drive from the
gateway itself: `npm run live:stick -- <robot ip>` on a powered robot, which is
also the run that turns the default stick scale into a measurement.
