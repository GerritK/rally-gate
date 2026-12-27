# Architecture

The pipeline and "gates are dumb" are in the root `CLAUDE.md` "Architecture".

The broker runs in-process rather than as a separate Mosquitto, so standalone
mode has nothing external to install.

## Gate discovery & heartbeat

- `gate-agent` publishes a heartbeat every `HEARTBEAT_INTERVAL_MS` (15s) with
  `sentAt`, `capabilities` (the adapter it runs), `version`,
  `board` (`pi`, `xiao-s3`, `xiao-c5`; absent when the agent doesn't run on a
  Raspberry Pi), and its NTP state
  (`ntpSynced`, `ntpOffsetMs`: the RMS offset from `chronyc -c tracking`, or
  the same figure from the ESP32 firmware; absent when it can't be read, which the dashboard shows as unknown, not unsynced). Only a paired gate gets past
  the broker's login (`auth.md` "Gates"), and its first heartbeat creates the
  `Gate` row. Gates can also be added by hand on the Hardware page; the real
  gate behind one still needs pairing.
- Online/offline is `now - lastHeartbeatAt > 30s`
  (`HEARTBEAT_ONLINE_THRESHOLD_MS`). *Ready* is online and chrony not reported
  unsynced; Live timing shows each gate of the selected stage on a line in
  course order with its state.
- **No decoder status in the heartbeat.** `BeamAdapter` and `OpenStintAdapter`
  exit the process when their decoder process (gpiomon, openstint_rtlsdr) dies,
  so a dead decoder already reads as an offline gate.
- `Gate.address` is the remote address of the gate's MQTT connection, stored
  per heartbeat — observed rather than reported, because a gate on Wi-Fi,
  Ethernet and its own hotspot can't know which address the rally network
  reaches. The Hardware page links an online gate's gate-config through it.
- **Versions are the git build, not `package.json`** (all `0.0.1`, never
  bumped). `packages/shared`'s build writes `git describe --tags --always
  --dirty` into `dist/version.js` as `VERSION`, so every app that builds shared
  carries it with no runtime `git` and nothing to resolve in the standalone
  bundle. Docker has no `.git`, so compose passes `RALLY_GATE_VERSION` as a
  build arg (`install-server-pi.sh` sets it); without it the version reads
  `unknown`. The Hardware page flags a gate whose version differs from the
  server's.
- **`GATE_ID` should carry a club prefix** (`CLUB_START_WP1`). The server
  enforces no format, and two clubs' gates on one network with the same id
  would silently merge into one `Gate` row.
- **The Pi's host name is derived from `GATE_ID`, not equal to it.** Host names
  allow only letters, digits and hyphens, so `CLUB_START_WP1` becomes
  `club-start-wp1.local`; the verbatim id is a name avahi refuses to publish.
  The installer offers the rename. `gate-config` does not re-derive it when
  `GATE_ID` changes there — the gate then keeps its old `.local` name.

## Clock offset

A stage time is `finish.timestampGate - start.timestampGate`: two timestamps
from two separate Pis. **What matters is that the two clocks agree**, not that
either is right. Left alone they don't — a bare Pi crystal drifts ~1.5s over an
event day, and a Pi with no RTC boots with the time of its last shutdown —
against winning margins of tenths of a second, and nothing about that failure is
visible.

Two mechanisms with different jobs:

1. **Real sync is NTP.** Pi gates run chrony, ESP32 gates their own client
   (`firmware/esp32-gate/src/clock.cpp`), against rally-server's embedded SNTP
   server as their only source — see `deployment-modes.md` "Time sync".
2. **Measured offset, for visibility and gross failures.** `GatesService`
   stores `arrivedAt - sentAt` of each heartbeat as `Gate.clockOffsetMs`
   (positive = gate behind). The Hardware page shows it, amber past 250ms, red
   once it is being corrected. Next to it, the gate's own NTP report
   (synced, and the RMS of its round-trip offsets) — that is how anyone
   notices sync *isn't* working.

**Deadband, not always-correct.** The measurement is one-way, so it is offset
plus network latency and cannot separate the two; correcting below that would
make a well-synced pair worse. `clockCorrectionMs` (`shared`) applies the
offset only past `CLOCK_CORRECTION_THRESHOLD_MS` (1000ms), and never to a gate
whose NTP report says it is in sync: there a large offset means the heartbeat
was delivered late over bad Wi-Fi, not that the clock is wrong.

**A clock set mid-event.** A Pi gate stores each detection with both its clocks
(`apps/gate/src/agent/outbox.ts`). If the wall clock was set after the passing,
the time moves along when the detection is sent; if the gate also rebooted in
between, the time is lost and it goes out as `timeUnknown` (`event-model.md`).
A heartbeat always goes ahead of detections on a clock that was just set, so
the server never corrects them by the old offset. A clock more than about a
minute off is refused at login; the agent then has chrony look up the server
again, which sets it.

**Correction happens at ingest, on the server**, never on the gate: the gate's
clock never jumps mid-stage, it works before chrony's first sync, and
`timestampGate` stays raw with the applied amount stored as
`DetectionEventRecord.clockCorrectionMs` — effective time is always
`timestampGate + clockCorrectionMs`, so any run can be recomputed.

## Server discovery

`DiscoveryService` advertises `_rally-gate._tcp` over mDNS as
**`rally-server.local`** (`MDNS_HOST` to override, `MDNS_DISABLE=1` to turn
off). Gates use the *name*, not a service browse: gate-agent (MQTT) and chrony
(time) both resolve it through plain `getaddrinfo`, so there is no discovery
code on the gate at all. That needs `avahi-daemon` + `libnss-mdns`, which the
gate installer installs and checks with `getent hosts`.

- Only reachable LAN IPv4 addresses are advertised. bonjour-service would
  announce every address, and nss-mdns picks one, so a Hyper-V switch or
  link-local address on a Windows laptop sent gates somewhere unreachable.
  Virtual adapters are filtered by name (a heuristic, see the `ponytail:` note).
- …and answers are *sent* on the first of those addresses. Filtering the
  records alone isn't enough: multicast-dns otherwise sends from whichever
  adapter Node lists first, which on a laptop with Hyper-V is the vEthernet
  switch — the answer is correct and never reaches the LAN, so gates fail with
  `ENOTFOUND rally-server.local` while the server log says it is advertising.
- A typed `MQTT_HOST` still wins, for networks that block multicast.
- Headless mode runs rally-server with `network_mode: host`, because a bridged
  container can't multicast to the LAN. Consequences in `deploy/CLAUDE.md`.
- The name is fixed, so two rally-servers on one network collide; `MDNS_HOST`
  is the escape hatch.

## Gate assignment: plan vs. live

One physical gate serves several stages in different roles (gate 7: start of
SS1, finish of SS2), one `GateAssignment` per (gate, stage); the model is in
the root `CLAUDE.md` "Architecture".

- **Activation is per stage.** `POST /stages/:id/activate` flips all of that
  stage's assignments to `active` in one transaction; a marshal thinks "SS2 is
  running", and per-assignment toggles left stages half-active. Exactly one
  assignment per gate is active, and that is what `applyRules` looks up.
- **Gate conflict:** if one of the stage's gates is active for another stage,
  activate 409s with `{ conflictingStageIds }`. `?force=true` **closes** the
  other stage first — merely deactivating it would leave its `STARTED` runs
  stranded forever, since their finish gate is gone. This is a confirmation
  prompt, not a lock.
- **`Stage.status` and `GateAssignment.active` both exist on purpose.** `active`
  is the per-gate fact the hot path indexes by; `Stage.status`
  (`NOT_STARTED` → `ACTIVE` → `CLOSED`) is the per-stage summary the dashboard
  reads. Deriving one from the other would create a `GatesModule` ↔
  `StagesModule` cycle, so `StagesService` keeps them in step at every
  transition.
- **No standalone deactivate.** Gates only turn off through close, so there is
  no "gates off but stage open" state that looks resumable.
- **Closing is terminal.** Activate 409s on a `CLOSED` stage, so new detections
  can't mutate results already being reported. Fixes after close go through the
  stage-run correction endpoints.
- `applyRules` checks both `GateAssignment.active` and `Stage.status`: they are
  written in separate steps, and a detection in between is stored untimed
  rather than attached to a dormant stage.

## No server → gate commands

Everything is gate → server. Gate health comes from the heartbeat; "shut down
all gates" is rally-server calling each online gate's gate-config
`POST /api/power-off` over the observed `Gate.address`, and "Update gates" sends
one gate after the other its file by `POST /api/update` (`updates.md`). A gate is
done when its heartbeat carries the new version, not when it accepted the file.

**Decoders run all the time, never only during a live stage.** A lost or late
"start" leaves a gate silently deaf mid-stage — drivers with no time — while a
stray passing costs nothing: `applyRules` already stores it untimed, and recon
passings double as a gate test.

**One planned exception, for display only: start lights.** Not built, and
the hardware is undecided. The server would publish a retained
`rally/gates/<gateId>/countdown` with `{ goAt, startNumber }` to a stage's
start gate, cleared on cancel, and the gate runs its lights against its own
synced clock, so network jitter never shifts green. The reason for the rule
doesn't apply: a lost message leaves the lights dark, but the start time is
the slot on the server (`event-model.md` "Start slots"), so no time is lost.
Nothing that times a car ever depends on a message to the gate.
