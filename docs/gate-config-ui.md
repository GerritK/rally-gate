# Gate Config UI

gate-config (`apps/gate`, `src/gate-config/` and `web/`): a page on each gate Pi, at
`http://<gate-hostname>.local:57439`, so a marshal can check and reconfigure a
gate without SSH or re-running the installer — or from the link next to an
online gate on the dashboard's Hardware page.

**A separate process from `gate-agent` on purpose**, though the same package.
gate-agent runs under `Restart=always`, so a config that makes it exit becomes
a crash loop — and a UI living inside it would die with the thing it exists to
repair. The ESP32 gate has no second process and accepts the opposite; see
`esp32-gate.md`.

## Configuration

The systemd unit is written by `deploy/setup-gate-pi.sh` and reads
`EnvironmentFile=/etc/rally-gate/gate.env`; gate-config owns that file. The file
is written atomically (temp + rename), because gates lose power for real.

Settable keys are a **whitelist** (`FIELDS` in `src/fields.ts`): the file is
gate-agent's environment, and an arbitrary key would let anyone on the network
set `LD_PRELOAD`. Each field's `group` decides which card it appears in, and
`fields.spec.ts` fails if a group has no card — such a field would be
unreachable with no error. Each field's `default` is what the agent runs with
while it is unset, shown as the field's placeholder.

**Both sides check the file.** gate-agent reads its settings through the same
`FIELDS` (`readSettings`), because `gate.env` can also be edited over SSH. A
value that breaks its rule (but the hotspot password, which only
`rally-gate-net` uses and replaces with the default) stops the agent with `EXIT_CONFIG_INVALID` (3), which
`RestartPreventExitStatus=` keeps from looping; `GET /api/config` returns the
file's own errors with its values, so the page marks that field, and saving
starts the agent again. Running on a default instead would time a rally with a
setting nobody chose.

- **`GATE_ID` is an identity.** The server keys gates, assignments and
  detections on it, so changing it mid-event orphans the old rows. The page warns
  before saving. It does not re-derive the host name.
- **Nothing server-owned is here** — role and stage assignment are the event's
  plan, not the hardware's.

## What the page shows

Status first: gate-agent active/failed, `chronyc tracking`, the Wi-Fi state and
the last 20 journal lines, each probe failing independently. The clock also
shows as a chip, from `chronyc -c tracking` through the same `parseTracking`
(`packages/shared`) as gate-agent's heartbeat, worded and coloured like the
dashboard's. The card order (Status, Network, Settings) is the ESP32 gate's
page's too. "Connected to the broker" is only visible in the log panel: log
text is not an interface, so anything the page reads from gate-agent is a
status file. With OpenStint, the decoder card shows the latest `S` line (noise floor, frames received/decoded, DC
offset) from `/run/rally-gate-agent/openstint-status`, a warning once it is
older than 3 s, and nothing for any other adapter. It polls `/api/decoder` every
second, only while OpenStint is the selected decoder.

## Applying a change

Saving restarts `rally-gate-agent` and updates chrony's source. Privilege comes
from exact sudoers commands, not root, because a session opened in the
power-on window or on the hotspot needs no login, and what this service can do
as root *is* the boundary. Both units run as the system user `rally-gate`, not
as the installing one, which on Raspberry Pi OS may do anything as root. It owns
`/etc/rally-gate`; the code in `/opt/rally-gate` belongs to root (a development clone to the
installing user), so the services can't change it:

```
rally-gate ALL=(root) NOPASSWD: /usr/bin/systemctl restart rally-gate-agent
rally-gate ALL=(root) NOPASSWD: /usr/bin/systemctl poweroff
rally-gate ALL=(root) NOPASSWD: /usr/bin/chronyc reload sources
rally-gate ALL=(root) NOPASSWD: /usr/bin/chronyc refresh
rally-gate ALL=(root) NOPASSWD: /usr/local/sbin/rally-gate-net
rally-gate ALL=(root) NOPASSWD: /usr/bin/systemctl start rally-gate-update
```

**Shut down** (confirmed on the page) exists because pulling power mid-write
can corrupt the SD card. Like every change it needs a session ("Access").
A lost connection afterwards is
reported as expected.

`setup-gate-pi.sh` runs `visudo -c` before it installs the drop-in, since a broken
one locks out sudo.

**Time source follows the server address.** gate-config writes
`/run/chrony-rally/rally-server.sources` (at every start, since `/run` is wiped
on boot, and on every save) and runs `chronyc reload sources`. Not a chrony
restart: that re-arms `makestep` and can step the clock mid-stage — see "Gate
system clock policy" in `decoder-adapters.md`.

**gate-agent runs `chronyc refresh` on every MQTT connect** (same user, so the
rule above covers it). chrony resolves a source name once; if that fails —
the gate booted before the server — it retries only after hours, leaving the
gate unsynced while it times happily. A connect proves the name resolves now,
and also follows the server to a new IP. Refresh only re-resolves; it never
steps the clock.

### Wi-Fi goes through a wrapper, not `nmcli` in sudoers

A sudoers rule for `nmcli` needs a wildcard, and that is a root shell:
`nmcli connection import type openvpn file …` runs the file's up-script as root,
and control of routing/DNS on a gate is a man-in-the-middle on timing. Polkit is
no narrower in capability.

So `deploy/rally-gate-net` has four subcommands — `join`, `scan`, `reset`,
`watchdog` —
and **every `nmcli` argument is a literal except the SSID and Wi-Fi password**.
The hotspot password is read from `gate.env` by the wrapper, never passed in, so
the grant can't raise an AP with a password only the caller knows. Keep it that
way: a subcommand passing a property name through would undo all of this.

`device status` runs unprivileged. The scan goes through the wrapper (`scan`)
although it only reads: unprivileged, nmcli cannot trigger a rescan and returns
the stale cache — on a connected gate, just the current network. `join` rescans
before connecting for the same reason, since `wifi connect` only finds an SSID
that is in that cache. Neither forces a rescan while the hotspot is up: that
drops the radio for seconds, disconnecting a marshal who is on it.

## Hotspot fallback

A gate that can reach no Wi-Fi raises `rally-gate-<hostname>` (WPA2,
`HOTSPOT_PASSWORD`, default `rally-gate` — predictable on purpose, it goes on a
sticker). `rally-gate-hotspot.timer` runs `rally-gate-net watchdog` 30s after
boot and every 30s; it raises the hotspot after three checks in a row without a
network, so neither a slow association nor a router restarting brings it up. A
gate with no saved network has nothing to wait for and gets it on the first.

**It goes back by itself.** Every 5 minutes, if networks are saved and no phone
is on the hotspot (`iw … station dump`), the watchdog takes it down, scans, and
joins a saved network it sees, else raises it again without the sound. The
radio can't scan reliably while serving, hence the gap of some seconds.

- **`join` takes the hotspot down first and never restores it on failure** —
  the watchdog does on its next run. One recovery path for every failure. A lock
  keeps the watchdog from raising it in the middle of a join.
- The hotspot has `autoconnect no`, or it races the saved Wi-Fi at boot.
- **Reset Wi-Fi** (`reset`) forgets every saved Wi-Fi network, then raises the
  hotspot. Forgetting, because a saved network in range autoconnects again at
  boot. Confirmed on the page first.
- A lost connection during a join or reset is reported as expected, not failed:
  over the hotspot, the reply has no route back.
- **Captive portal:** on the hotspot every DNS name resolves to the gate
  (`address=/#/10.42.0.1` in NetworkManager's dnsmasq), and gate-config answers
  port 80 (`CAPTIVE_PORT`, via `CAP_NET_BIND_SERVICE`) with a redirect to 57439,
  so a phone opens the page by itself.
- Known ceiling: a phone that stays on the hotspot keeps the gate there.

## Updates

`POST /api/update` takes the body of `docs/updates.md` "What is sent", from the
server or from **Update from file** in the Status card. The checks before the
file arrives are `receiveUpdate` in `src/update/update-package.ts`: it writes to
disk as it reads, and reads to the end even when it refuses. Accepted, the file
lies in `/etc/rally-gate/update.bin` and gate-config starts
`rally-gate-update.service`.

**That file is untrusted again from there on**, since `rally-gate` can write it.
`deploy/rally-gate-update` runs as root: it copies the file to
`/opt/rally-gate/update`, checks it with the running version's code and keys
(`verify-cli.ts`, root's files), and takes neither an argument nor a setting.
Then it unpacks, switches `current`, runs that version's setup script, restarts
both services and waits up to 3 minutes for proof:

- gate-config answers with the new version, and
- the broker accepted the new agent's login. A gate that wasn't logged in when
  the update came (Update from file on the emergency Wi-Fi) may show instead
  that somebody still reaches it: `GET /`, served by the new gate-config. The
  page reloads itself for that. Its polling of `/api` doesn't count.

Whether it was logged in is `server-connected` in the agent's runtime directory,
which goes with the connection (`server-reached` stays, for the power-on window).
It is recorded in `update/pending`; without an answer the login is required. The
page view is `/etc/rally-gate/page-opened` with the version that served it,
written only while `pending` exists and removed before each update. `rally-gate`
could forge it, which only keeps a version whose signature was right.

Otherwise it switches back and runs the old setup script. `update/pending` names
both versions from before the switch until one is proven, and
`rally-gate-update-check.service` looks for it at every start, so a power cut
ends in one whole version. What resumes is the copy of the script that began
(`update/updater`), never the one that came with the version on trial. Only the
previous version is kept.

Tested with a power cut at every command (`gate-update.spec.ts`), and as a whole
by `npm run test:rig`. While an update installs or is on trial, the next one gets
409 `busy`. 500 `notStarted` with `detail` means systemd refused to start the unit.

## Access

The rules are in `docs/auth.md` "gate-config". One Express middleware in
`src/gate-config/main.ts` decides it, the signing is in `access.ts`.
`GET /api/config` leaves the hotspot password out without a session. The Wi-Fi client password never touches
`gate.env` — NetworkManager stores it, and gate-config can't read it back.

## Build and testing

Vue + Vuetify through `packages/ui`, like `apps/web`. Part of the
release's gate package, already built. Only a development install builds it on
the gate, without `vue-tsc`, which runs a Pi out of memory.

OS calls: `apps/gate/CLAUDE.md`. `rally-gate-net` is tested against a fake
`nmcli` (`gate-net.spec.ts`), so its decisions are covered and NetworkManager's
own behaviour is not. `fields.ts`, `config-file.ts` and `network.ts` are unit-tested, including injection
cases. On a real
Pi everything above is verified except the captive portal redirect, the return
to a saved network and the `rally-gate` user.
