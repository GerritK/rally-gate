# Deployment

`rally-server` runs as the standalone package: SQLite, nothing external to
install, UI in a browser; no Electron.

- **On a laptop**, started by hand. This comes first: most clubs will run the
  event from a laptop they already have. It gets the polish (packages,
  first-start experience, Windows and macOS quirks) and is what a feature is
  tried on first. On Windows it opens its ports in the firewall on first start
  (one UAC prompt), as port rules limited to the local subnet — Windows' own
  "allow node.exe" rule breaks under nvm-windows symlinks.
- **On a Raspberry Pi** without a screen, as a systemd unit ("On a Raspberry
  Pi"). The same package and the same web UI.

The MQTT broker, the time server and mDNS discovery run inside rally-server, so
**a gate never needs to know which kind of machine the server is**. rally-server
also serves the built dashboard on its API port; the frontend calls a relative
`/api`, so nothing needs the server's address at build time.

## Standalone packages

`scripts/package-standalone.js` builds, for the OS it runs on: a Windows `.zip`
with `Rally Gate.exe`, a macOS `.zip` with `Rally Gate.command`, or a Linux
`.tar.gz` with `rally-gate.sh`. For Windows there is also a setup made from the
same package ("The Windows setup"); the `.zip` stays, because updates download
it. CI builds all four,
Linux for x64 and arm64 (`.github/workflows/standalone.yml`, on a `v*` tag or by hand) and starts each
one as a smoke test.

A package is a plain folder of ~100 files (~100MB, most of it the node
binary). The top level holds only the launcher, everything else is in `app/`:
rally-server bundled into one `main.js` by rolldown, better-sqlite3 beside it
as the only `node_modules` entry (a native addon can't be bundled), and the
built dashboard. On Windows the launcher is a Node single executable (SEA): a
copy of node with `start.js` baked in (bundled too, with this package's
version) and our icon and name set by rcedit, so Explorer and Task Manager show
"Rally Gate" instead of a batch file or node.exe. It runs the server as a second process of itself and loads it from
`app/` on disk, which is why the native addon needs no embedding. macOS and
Linux keep a shell script beside `app/node`. The bundle is built from the tsc
output so decorator metadata survives, and with `keepNames` and no minification,
because TypeORM derives table names from entity class names.

Starting it opens a console window (closing it stops the server) and the
dashboard in the browser. The console shows only the dashboard URL, the event
file, warnings and errors (`LOG_LEVEL=warn`; unset it for the full Nest log).
Event files live in `~/Documents/Rally Gate/` (`EVENTS_DIR` overrides the
folder); `DB_PATH` pins one file and turns switching off — see below.

### The Windows setup

`iscc /DVersion=<version> deploy\standalone\setup.iss` (Inno Setup 6) turns the
package in `dist-standalone/` into `Rally-Gate-Setup-<version>.exe`:
a Start menu entry, an optional desktop icon, an uninstaller. It saves the user
the unzipping, and double-clicking the launcher *inside* the zip, where it fails.

- **For the logged-in user, without admin rights**, in
  `%LOCALAPPDATA%\Programs\Rally Gate`. Not in `%LOCALAPPDATA%\Rally Gate`, which
  is the updater's.
- **It brings only the launcher and a first version.** Updates stay as described
  under "Updating" and never run a setup. Windows therefore lists Rally Gate
  without a version number: it would be the first one forever.
- **A newer setup over an older one** replaces the launcher and all of `app/`; it
  is how someone who used the setup gets past `minLauncher`. What the updater has
  installed stays, and the launcher decides as always: a newer version there
  runs on, an older one is passed over and removed after the next update.
- **It refuses while any `Rally Gate.exe` runs**, and so does uninstalling: it
  asks to close it and never closes it itself. By process name, which also finds
  an updated version and one started from an unzipped package.
- **Uninstalling removes** the program and, by name, what the updater writes:
  `versions` and `current.json`. It never looks into `Documents\Rally Gate`. The
  firewall rules and the port reservations stay, since removing them takes admin
  rights; `guide/install.md` "Uninstalling on Windows" says how.
- **`release.json` lists it** as `windows-x64-setup`, so it is signed. A server
  asks for `windows-x64`, the package, and never for this one.

`node scripts/test-setup.js` installs, starts, installs again and uninstalls it
silently in throwaway folders; CI runs it on every build of the packages.

### On a Raspberry Pi

`deploy/install-server-pi.sh` puts the Linux package on a 64-bit Raspberry Pi OS
(Bookworm or newer, which CI tries the package on) or another Debian, as one
systemd unit, `rally-gate-server`. Running it again updates it.

| | |
|---|---|
| `/opt/rally-gate-server/versions/<version>`, `current` | what the installer unpacked: root's, the launcher always runs from here |
| `/var/lib/rally-gate-server/events` | `EVENTS_DIR`: events, backups, `organiser.json`, `gate-keys.json` |
| `/var/lib/rally-gate-server/program` | `RALLY_GATE_PROGRAM_DIR`: `current.json` and the versions updates put there |

- **The package is checked against `release.json`** of the same release, by hash
  only: script, package and manifest come from the same place over HTTPS.
  `PACKAGE=<file>` installs a package from a file instead, unchecked, for
  development and before there is a release.
- **An update can't become root.** The unit runs as the system user
  `rally-gate-server` with `NoNewPrivileges` and may write only below
  `/var/lib/rally-gate-server`. Nothing root runs lies there: the unit and
  `rally-gate-reset-admin` point to `/opt`.
- **`NO_SCREEN=1`** makes it start straight into its event and print the setup QR
  code. **Close event** is its way to the lobby, and so to other events and
  updates.
- **It waits for the network** (`network-online.target`, a minute at most), since
  `rally-server.local` is announced with the addresses it has when it starts.
- **It never gives up:** started again 3 s after every crash. Stopping it isn't a
  failure: `start.js` exits 0 once it was asked to.
- **An installation from before, in Docker,** is stopped and loses its restart
  policy, or it would take the ports at the next boot. Containers, volumes and
  the clone stay.

`node scripts/test-server-pi.js` installs it with the real script, kills, updates,
goes back and installs again; CI runs it on every build of the packages. It changes
the machine for good, so elsewhere only on a Linux machine to throw away.

### Updating

The lobby installs a newer release with one click and goes back to the version
before it. `modules/updates` in rally-server fetches and unpacks,
`deploy/standalone/start.js` (the launcher) picks the version and checks that it
runs. The concept, with the gates' side, is `updates.md`.

**The program the user started is never replaced**: a running exe can't be, and
shortcuts point to it. Newer versions go into a folder per user, not under
`Documents`, which OneDrive often syncs:

```
%LOCALAPPDATA%\Rally Gate\       macOS: ~/Library/Application Support/Rally Gate
  versions\0.5.0\                Linux: ~/.local/share/rally-gate
  current.json
```

- **Asking:** only when an organiser opens the lobby, with 5 s for everything.
  No answer, no newer release, no valid signature or no package for this system
  all mean that the page says nothing. A development build never asks.
- **Installing:** the package is downloaded into memory and checked against the
  signed `release.json` before a byte reaches the disk, unpacked with the OS's
  own tool into `versions/<version>.partial`, renamed once complete. Then
  `current.json` is replaced in one step and the server exits with 75.
- **The accepted keys and the release address are constants**
  (`release-signature.ts`, `release-address.ts`). No setting or environment variable changes them.
- **`current.json`** is `{ version, previous, restore }`. `previous` is what
  "Back to" offers. `restore` is there only while `version` hasn't proved
  itself, and holds the content to put back.
- **The trial:** the launcher starts such a version in the lobby, so no event is
  open, and waits 60 s for `/api/version` to report it. Then it drops `restore`
  and removes every version but this one and the previous. Otherwise it puts
  `restore` back and starts that version in the lobby, which says so
  (`RALLY_GATE_NOT_STARTED`). A power cut in between repeats the trial. A version
  is not blamed while another program holds the port.
- **Without a screen** (`NO_SCREEN=1`) the organiser closes the event first. The
  trial runs in the lobby too; then the launcher ends that server and starts the
  version again, straight into the event. After a trial that failed, the old
  version opens the event, and the lobby says so once it is closed, until
  the next event is opened from there. A power
  cut at any point ends in the event too: before `current.json` is replaced
  nothing has changed, during the trial it is repeated, and after it the version
  starts like any other. On Linux the unpacked files are synced to the disk before
  `current.json` names them.
- **What the trial doesn't show** is a version that runs but can't open this
  event. Then the previous version starts, can't open it either (the newer one
  had it), and waits in the lobby with the copy.
- **The launcher runs the newer of its own version and `current.json`**, so a
  package downloaded by hand wins. A damaged `current.json` or version folder
  counts as none. A version that worked before and doesn't start any more is
  passed over for this start only, and Update installs it again.
- **Back** is the same switch, with the same trial. The version left is
  removed, so the way forward again is Update. The version gone back to refuses
  the event that was open, so without a screen this ends in the lobby, which
  offers the copy ("New / open event").
- **`minLauncher`** in `release.json` newer than the launcher: the lobby links to
  the release instead of offering Update, for the setup or the package.

A launcher stays in use for many versions. What it shares with them is therefore
fixed: exit code 75, `current.json`, `LOBBY`, `NO_SCREEN`, the `RALLY_GATE_*` variables,
`/api/version` and the paths inside a package.

`node scripts/test-update.js` goes through all of it with a real package,
throwaway keys and a local stand-in for GitHub, once as a laptop and once
without a screen. CI runs it on every release.

Nothing is code-signed: Windows SmartScreen and macOS Gatekeeper warn on
first start (macOS: right-click → Open). No Intel Mac build.

## Time sync

Pi gates run chrony with rally-server as their **only** source: `gate-config`
writes `server <MQTT_HOST> port 57432 iburst prefer ...` into
`/run/chrony-rally` and the gate installer comments out Debian's `pool` and DHCP
sources. Only-source rather than preferred, because gates agreeing with *each
other* matters more than being absolutely right — with internet sources in the
mix, chrony marked a laptop server 3.5s off as a falseticker, and gates with and
without internet diverged. ESP32 gates have their own NTP client with the same
policy and no other source (`esp32-gate.md`).

The server side is `NtpService`, an embedded SNTP server on **57432/udp**, not
123, which needs admin rights a double-clicked executable doesn't have. It
stamps with sub-millisecond resolution (`preciseNowMs`): `Date.now()` truncates
to whole milliseconds, as much as an ESP32 gate's whole sync error. It
answers only client-mode packets (modes 6/7 are the classic reflection
amplifier) with a reply the size of the request. A bind failure logs and
continues: a gate without a time source still delivers detections, and the
offset measurement shows the skew.

Check it without a terminal: the Hardware page's clock column should say
"in sync". "Out of sync" means a gate reached the 1000ms correction threshold
or chrony isn't syncing.

## One database = one event

The SQLite file is the event (root `CLAUDE.md`). An `Event` entity would
only pay off with several events live in one server at once, which isn't the
requirement.

### New / open event

The lobby creates, opens, deletes, downloads and imports events; the app bar
always shows which one is open, and its menu closes it (back to the lobby) or
downloads a copy. With `DB_PATH` or without `EVENTS_DIR`, as in `npm run dev:server`, the event is fixed and
both are hidden; `EVENTS_DIR=<folder> npm run dev:server` has them and the lobby.

- **An event is a `.rallygate` file in `EVENTS_DIR`** (a SQLite database
  under our own extension), and the event list is that folder's contents — no
  register that could disagree with the files. The folder's path is shown
  nowhere in the UI, and the console names only the event: staff move events
  with Download and Import, not by hand in the folder.
- **The lobby: starting the package asks which event.** `start.js` passes
  `LOBBY=1` to its first start of the server only, which then boots
  `LobbyModule` instead of `AppModule`: the dashboard, `/api/event` and `/api/update`, no
  database, no MQTT broker, no SNTP. Not with `NO_SCREEN=1`, a machine without
  a screen: it goes straight back into its event, and gets the lobby only while
  the folder is empty or once the event is closed. Picking an event is the usual
  switch (below). Only
  the organiser gets it (this computer's browser, or a login with the organiser
  password, the same one as in an event, `auth.md` "The organiser"); every other
  browser waits on "no event open yet" and opens the event once there is one.
  A gate's detections buffered meanwhile land in the event picked. No lobby
  with `DB_PATH` or without `EVENTS_DIR`.
- **Close event** is the same switch, into the lobby: refused while a stage is
  active, and gates keep their detections until an event is open again.
  `open-event.json` stays, so a power cut on a server without a screen ends in
  the event, not in the lobby.
- **The list is read from the files**, each opened read-only: name, date, place
  and status, whatever version wrote it, its schema left alone. A file that
  can't be read is listed under its file name. The order is the file's time,
  set on opening and closing, since changes move it as well.
- **New never clears anything**: it writes a new file,
  `<date> <name>.rallygate`, fully built (schema and rally details) before
  switching, so a failure leaves the server on the old event. From the lobby
  it holds only the rally details; `synchronize` adds the rest on opening.
- **`open-event.json`** in the folder names the open file. A switch
  boots into it, and a start without the lobby (`NO_SCREEN=1`) reopens it.
  A missing or stale pointer falls back to the most recently changed file; an
  empty folder starts the lobby.
- **Delete is for good**, the file and its `-wal`/`-shm`/`-journal` side
  files, after a confirmation. Never the open event: it has no button, and the
  server refuses (409 `eventIsOpen`). Only names listed in the folder, never a
  path from the request.
- **Download** (organiser only) saves `<date> <name>.rallygate`, the open
  event too: always through SQLite's backup API into a temp file, never a raw
  copy of a file that may be mid-write or have a journal to roll back.
- **A backup after every stage**: closing a stage writes the event to
  `Backups/<event> - <stage> closed <hhmmss>.rallygate` in the same folder,
  through SQLite's backup too. Closing the rally writes
  `<event> - rally closed.rallygate`, with the corrections since, and only once
  that is complete removes the event's stage backups; closing it again after a
  reopen replaces it. Not listed as events; Import brings one back. Delete
  keeps them unless asked ("Delete with backups"), since a wrong Delete is one
  reason to need them, and nothing removes them by age. A failed backup is an
  error in the console and never keeps a stage or the rally from closing. None
  with `DB_PATH`. Same disk, so it doesn't replace Download.
- **The version that last opened an event is stored in the file** (table
  `opened_with`), read before TypeORM connects, because `synchronize` changes
  the tables right then and an older version may not read them afterwards
  (`event-version.ts`). None stored counts as older. Before another version
  opens the file for the first time, it is copied to `Backups/<event> - before
  <version>.rallygate`, with ` (2)` added rather than replacing a copy. If that
  fails, the event isn't opened (500 `eventCopyFailed`). These copies survive
  closing the rally; "Delete with backups" takes them along.
- **An event a newer version had is refused** by Open and Import (409
  `eventNeedsNewerVersion`, or `eventNeedsNewerVersionOrCopy` naming the newest
  copy this version can open). **Open the copy** then puts that copy into the
  folder as an event of its own and opens it; the next time it opens the same
  one, since it holds what was entered since. A start straight into such an event, or one
  whose copy fails, starts the lobby instead, which says why (`notOpened`).
  Only a release refuses: a development build (`v0.4.0-3-gabc1234`, `dev`,
  `unknown`) opens every event, after a copy whenever the version differs. A
  file last opened by a build without a version number is never refused
  either. With `DB_PATH` none of this happens.
- **Import** (organiser only) puts a `.rallygate` file into the folder,
  without opening it; **Open file** in the lobby then opens it like any other. Checked in a temp file before
  it lands there: at most 100 MB (413 `importTooLarge`), a SQLite file with
  Rally Gate's `rally_info` table (400 `importNotAnEvent`). Its name is the
  upload's last segment, cleaned like a new event's. A name already in the
  folder is 409 `eventFileExists`, and the dashboard asks before replacing it
  (with its side files); the open event is never replaced (409
  `eventIsOpen`).
- **What travels with a file**: the event (stages, entries, times, gates, gate
  assignments, invitations and their device logins), but not what is kept per
  computer — a gate's approval and key (`gate-keys.json`), the organiser
  password and its logins (`organiser.json`) and the known hardware (`hardware.json`), so
  gates are paired again on the other computer.
- **Switching boots a new app in the same process.** The DataSource is injected
  into every repository at boot and can't be swapped underneath them, so
  `main.ts` closes the whole Nest app, with its ports, and boots the next one on
  the new file, with the same checks as a start. What `start.js` said about the first
  start (`LOBBY`, `RALLY_GATE_NOT_STARTED`, `RALLY_GATE_TRIAL`,
  `OPEN_BROWSER`) is dropped then. If that boot fails, the process ends with an
  error, as a failed start does. Exit code 75 is only for another version
  ("Updating"). The dashboard polls `GET /api/event` and reloads.
- **Gates reconnect by themselves** after a switch, within seconds. The broker
  acknowledges what it is still storing before it closes, and takes nothing while
  no event listens, so such a passing stays on the gate and lands in the next
  event.
- **Refused while a stage is `ACTIVE`.** Gates publish at QoS 1 on persistent
  sessions, so a detection not acknowledged before the switch is replayed on
  reconnect into the *new* event.
- **Known hardware**: `hardware.json` in the folder remembers every gate this
  computer has seen (id and name — heartbeat, clock offset and capabilities
  stay per event), kept from heartbeats and renames. The Hardware page lists
  them with **Add** (into the open event) and **Forget**. Not copied into a
  new event automatically: the roster should hold only the gates meant for
  this event, so one showing offline there is really missing. Keyed by
  `GATE_ID`, so a gate given a new id is a new entry. First started without
  the file, it is seeded from the open event's gates. A plain file so a club
  can copy it to a second laptop.
