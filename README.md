# Rally Gate

[rallygate.app](https://rallygate.app)

Timing for **RC rally events**: special stages timed from start to finish gate,
live on a laptop or tablet at the service park, with results and a stage
classification at the end of the day.

It is built for clubs running a small rally on their own ground: no internet,
no timing company, and hardware a club can build and own. Everything runs on
the rally's own closed Wi-Fi.

> **Status: alpha.** Timing works end to end with simulated gates, with a
> light barrier on a gate's GPIO pin and with RC transponders on a loop
> (see [What works today](#what-works-today)). Breaking changes can come with
> any release: an event is copied before a newer version opens it, and an older
> version doesn't open it afterwards. Update between rallies, not during one.
> Don't time a real event without a paper backup.

![Live timing: who's up next, who's on stage, and every time as it comes in](docs/images/live.png)

## How it works

```mermaid
flowchart LR
    subgraph stage["On the stage"]
        S["🚦 Start gate<br/>Pi + light barrier"]
        P["⏱️ Split gate"]
        F["🏁 Finish gate"]
    end
    R["💻 Rally server<br/>laptop or Pi"]
    D["📱 Dashboard<br/>any browser"]
    S & P & F -- "passings over Wi-Fi" --> R
    R -. "clock sync" .-> stage
    R -- "live times, results, PDFs" --> D
```

- **A gate is just a sensor.** It reports "something passed at 10:42:13.412"
  and nothing else. Whether it is the start of stage 1, a split or the finish
  of stage 3 is decided on the server, so the same gate can be moved to
  another stage between runs without touching it.
- **The server does the rally.** You set up stages and assign gates to them;
  when a car passes the start and later the finish, it becomes a stage time.
  Several stages can run at once.
- **Gates find the server by themselves** and take their time from it, so
  setting up on the day means switching things on — no IP addresses, no
  configuring gates per event.
- **Marshals keep control.** Live timing follows the stage in start order:
  who's up next, who's on stage, every passing. A marshal can start or finish
  a car by hand when a gate misses it (marked as hand-timed), correct a time
  or void a run for a re-run. Results update as times come in.
- **One event, one file.** An event is a single file on the server machine:
  copy it to back it up or hand it on. Gates you use regularly are remembered
  and can be picked into the next event.

## What works today

- Stages with start, finish and split gates; stage, split and overall
  classification; DNF/DNS, manual corrections, voided runs and re-runs.
- Entry classes, with rankings per class or combination of classes.
- Results and start lists as PDFs to post or share, every class's ranking
  in one go, on numbered sheets.
- Start lists per stage, ordered by class and start number or by times so
  far, frozen and printed for posting.
- **Start countdown** with start lights and sound on a tablet at the start:
  from a timetable (first start and interval, with Delay and a new slot for a
  late car) or triggered car by car, by a marshal or a pre-start gate. The
  slot is the start time, and a car that leaves early is marked for a
  jump-start penalty.
- Qualifying stages that set the first stage's start order, and a shakedown
  a car drives as often as it likes, its fastest run counting.
- **Light barrier gates**: a Raspberry Pi with a light barrier on a GPIO pin.
  A light barrier can't tell cars apart, so a marshal confirms each passing's
  car on Live timing, which suggests it from the start order. Verified on a Pi
  with an Omron E3Z-T61.
- **RC transponder gates** (RC3/RC4): a Raspberry Pi with an RTL-SDR and a
  loop, decoded by [OpenStint](https://github.com/zsellera/openstint). Each
  passing names its car. Verified on a Pi with a real car through a loop.
- **Both at one gate**: the light barrier takes the time, the loop names the
  car. Not yet tried on hardware.
- Gate clock sync against the server, with offsets shown on the Hardware page.
- A config page on every gate (name, sensor, Wi-Fi); a gate that finds no
  known Wi-Fi opens its own hotspot so you can reach that page.
- Penalties from a catalogue (flat or tiered, per stage or for the rally)
  or as free text, added to the overall.
- Events as files: starting Rally Gate asks which one to continue, open or
  create; download, import and delete them from the dashboard.
- **Logins by role**: the organiser on the server laptop or with a password,
  staff (timing, stage marshals, check-in) joining by a printed QR code. Anyone
  without a login sees a public page with start lists and results. Gates are
  paired once and log in with their own key.

| Results | Entries | Hardware |
|---|---|---|
| [![Overall classification with podium](docs/images/results.png)](docs/images/results.png) | [![Entry list with classes and check-in status](docs/images/entries.png)](docs/images/entries.png) | [![Gates online with clock offsets](docs/images/hardware.png)](docs/images/hardware.png) |
| Overall and stage classification, per class, printable | Cars, classes, transponders, check-in and scrutineering | Every gate's heartbeat and clock sync at a glance |

## Not yet

- **ESP32 NFC check-in gate**: runs on hardware, and a tap is a passing like
  any other, so it times a car at a start or finish. What's missing is
  check-in: a tap doesn't set a car's status yet
  ([docs/esp32-gate.md](docs/esp32-gate.md)).
- Time controls and Parc Fermé.
- Start lights at a gate (the countdown runs on a screen at the start).

What comes when: [docs/development-roadmap.md](docs/development-roadmap.md).

## What you need

- **A server:** a laptop (Windows, macOS on Apple Silicon, or Linux), or a
  Raspberry Pi. The dashboard runs in any browser on the same network.
- **Per gate:** a Raspberry Pi with Raspberry Pi OS Lite and a light barrier
  (Omron E3Z-T61), or an RTL-SDR with a loop for RC transponders
  ([OpenStint](https://github.com/zsellera/openstint)); details in
  [docs/decoder-adapters.md](docs/decoder-adapters.md). A DS3231 RTC module is
  optional and keeps the clock across power cuts.
- **A Wi-Fi network** that the server and all gates join. It does not need
  internet access. Keep it closed: only the server, the gates and staff
  devices on it, participants and spectators on a guest network. Anyone with
  its password can read the timing traffic (see
  [docs/auth.md](docs/auth.md#participants-on-the-timing-wi-fi)).

## Getting started

The **[guide](docs/guide/README.md)** walks through all of it in plain
language: [installing the server](docs/guide/install.md),
[building and connecting gates](docs/guide/gates.md),
[running an event](docs/guide/running-an-event.md), a page
[for marshals](docs/guide/marshals.md) and
[what to do when something goes wrong](docs/guide/troubleshooting.md).

In short:

1. **Server on a laptop:** from
   [Releases](https://github.com/GerritK/rally-gate/releases), download and run
   the setup on Windows; on macOS and Linux unzip the package and double-click
   **Rally Gate**. Nothing else to install. The dashboard opens
   in your browser and asks which event to open or create.
2. **Each gate** (a Raspberry Pi with Raspberry Pi OS Lite):

   ```bash
   curl -fsSL https://github.com/GerritK/rally-gate/releases/latest/download/install-gate-pi.sh | bash
   ```

   It asks for a gate name and nothing about the rally: gates find the server
   by themselves. An ESP32 NFC gate is flashed from the browser at
   [gerritk.github.io/rally-gate](https://gerritk.github.io/rally-gate/).
3. **On the dashboard:** set up stages and assign gates, register the cars,
   pair the gates, print invitations for the marshals, then activate a stage
   and watch the times come in.

A server on a Raspberry Pi (64-bit Raspberry Pi OS Lite) instead of a laptop:

```bash
curl -fsSL https://github.com/GerritK/rally-gate/releases/latest/download/install-server-pi.sh | bash
```

## For developers

npm workspaces monorepo, TypeScript throughout:

| | |
|---|---|
| `apps/rally-server` | NestJS: REST API, embedded MQTT broker, time server, mDNS, SQLite or PostgreSQL |
| `apps/web` | Vue 3 + Vuetify dashboard |
| `apps/gate` | runs on a gate: gate-agent turns sensor readings into detections over MQTT, gate-config is its settings page |
| `packages/shared` | types shared by all apps |
| `packages/ui` | the shared Vuetify theme and styles |

Development needs no hardware:

```bash
npm install
npm run build:shared         # after every change in packages/shared

npm run dev:server           # API on :57430, MQTT on :57431
npm run seed-demo-data       # a demo stage, gates and an entry
npm run simulate -- --gate START_WP1 --transponder 1234567
npm run simulate -- --gate FINISH_WP1 --transponder 1234567
npm run dev:web              # dashboard on :57440
```

`npm run dev:gate-agent` sends continuous simulated detections instead, and
`docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.dev.yml up`
runs the headless stack with simulated gates.

The standalone package is built with Node.js 24:

```bash
npm ci
npm run build:shared
npm run build --workspace=@rally-gate/rally-server --workspace=@rally-gate/web
node scripts/package-standalone.js   # -> dist-standalone/
```

`npm run screenshots` regenerates the images in `docs/images/` from a
throwaway demo event (after building shared, rally-server and web). It needs
Playwright's Chromium (`npx playwright install chromium`), or set
`SCREENSHOT_CHANNEL=msedge` or `chrome` to use an installed browser.

Before changing an area, read its design note — much of the "why" lives
there. [docs/README.md](docs/README.md) lists them all.
[CLAUDE.md](CLAUDE.md) has the commands, the checks CI runs, and the
codebase's standing rules. The original vision document is in
[ideas/](ideas/RC_Rally_Timing_Project_Documentation.md).
