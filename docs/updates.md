# Updates

How the server, Pi gates and ESP32 gates get a new version without a terminal,
an SD card or a USB cable.

**Built: steps 1 to 5** of "Getting there": the release, the laptop server, Pi
gates, ESP32 gates and the server on a Pi. Left: removing Docker and Postgres. No release
can be made before the keys exist ("Signing keys"), and what no test can show is in
"To be tried on hardware first".

## What the organiser does

1. **At home, with internet:** start Rally Gate. "Choose an event" says
   *Version 0.5.0 is available*, with what changed. Click **Update**. A minute
   later the same page is back, on 0.5.0.
2. **Gates on, internet or not:** open an event, then **Hardware → Update 4
   gates**. They update one after another, each with its progress in its row.

There is no version to pick, no file to handle and no setting. Doing nothing
is always safe: nothing updates by itself.

## The rules that make it hard to get wrong

| What could go wrong | Why it doesn't |
|---|---|
| An update in the middle of a rally | The server updates only in the lobby (without a screen: under Setup, with no stage active), and not while the last opened event is *Running*. Gates update only while no stage is active |
| Gates have no internet at the track | The server's package contains the gate software of the same version |
| Gate and server versions mixed up | One version number for everything. A gate only ever goes to the server's version |
| A gate goes backwards at another club's older server | Never offered, and the gate refuses. Hardware says "newer than this server" instead |
| The wrong file for a board | The gate reports its board, the server picks the file, the gate checks it again |
| Wi-Fi drops during the transfer | Nothing is touched before the whole file has arrived and is verified. Click again |
| Power cut at any moment | The new version is written beside the old one; switching is one atomic step |
| The new version doesn't start | It has to prove itself, else the old one comes back by itself ("Proving itself") |
| Detections lost in the update | A gate with detections still waiting to be sent refuses; it takes them seconds to deliver |
| A new version damages an event file | It is copied before a new version opens it for the first time ("Event files") |
| Someone on the Wi-Fi pushes their own software | Every file is signed by the release job, and the gate checks that itself |

A refusal always says what to do next ("Close SS2 first"), never just "not
possible".

## One release, one signature

The release job (`standalone.yml`) adds:

- **The gate package** (`rally-gate-<version>-gate-pi.tar.gz`): agent,
  gate-config and its page, already built, bundled as the server is
  (`package-standalone.js`). Its dependencies are plain JavaScript, so one
  package fits every Pi. No `npm ci` or build on the Pi any more, which
  is most of an install's 5–15 minutes.
- **The ESP32 app images** (`rally-gate-<version>-esp32-xiao-s3-update.bin`),
  one per board. Not the merged image that is
  released today: that one covers the gate's key and settings.
- **`release.json`**: version, and for each file its target (`windows-x64`,
  `gate-pi`, `xiao-s3`, …), name, size and SHA-256. Beside it, its signature.

Each server package carries the gate files in `app/gates/`, about 3 MB for the
ESP32 images and 4 MB for the gate package. **It has a `release.json` of its own
there, listing only those three files**, in the same format and signed with the
same key: a package can't contain its own hash, so it can't carry the release's
manifest. The one attached to the release lists every file. Whoever checks a file
looks up its target in whichever manifest came with it.

The format, the version comparison and the check are in `packages/shared`
(`release.ts`, `release-signature.ts`). The signature is the raw DER one over the
exact bytes of `release.json` (`release.json.sig`), so check it before parsing.

**ECDSA P-256**, because Node and the mbedTLS on both ESP32 cores verify it
without a new dependency (Ed25519 is missing in mbedTLS). The private key is a
GitHub Actions secret that only `v*` tags can use. **Two public keys are built
in from the first version**, the second one's private half kept offline: a
lost key would otherwise mean visiting every gate by hand.

Why sign, when the server is already trusted: the package replaces what runs as
root on a Pi. Without a signature, an accepted server, a fake one or a sniffed
config pass (`auth.md`) would be root on every gate. With it, the worst they
can do is install a genuine newer release.

Versions compare as the git tag: `v1.2.3`, or `v1.2.3-rc.1` (also `alpha`,
`beta`) before it. The release job refuses any other tag. A development build (`v0.4.0-3-gabc1234`,
`dev`) has no signed files, so it neither offers nor receives updates.

### Signing keys

Made once, by hand. Without both public keys and the secret, nothing verifies
and the release job fails. In an empty folder outside the repository (PowerShell;
`openssl` comes with Git for Windows):

```powershell
$env:Path += ";C:\Program Files\Git\usr\bin"
openssl ecparam -name prime256v1 -genkey -noout -out main.pem
openssl pkey -in main.pem -pubout -out main.pub.pem
openssl ecparam -name prime256v1 -genkey -noout -out reserve.pem
openssl pkey -in reserve.pem -pubout -out reserve.pub.pem
```

1. Both `.pub.pem` files, main first, as template strings into
   `RELEASE_PUBLIC_KEYS` (`packages/shared/src/release-signature.ts`), and commit.
2. The main key as a secret of the environment `release`, which only `v*` tags may
   use:

   ```powershell
   '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}' | gh api -X PUT repos/GerritK/rally-gate/environments/release --input -
   gh api -X POST repos/GerritK/rally-gate/environments/release/deployment-branch-policies -f "name=v*" -f type=tag
   Get-Content -Raw main.pem | gh secret set RELEASE_SIGNING_KEY --env release --repo GerritK/rally-gate
   ```

3. `reserve.pem` onto two offline media, then delete it from the computer. It is
   the only way out if the main key is lost: set the secret to it, and every
   gate accepts the next release.

## Server on a laptop

**The program the user double-clicks is never replaced.** On Windows a running
exe can't be, and shortcuts point to it. `start.js` is already a supervisor
that starts the server as a child and restarts it on exit code 75; it only
learns to start the child from somewhere else:

```
%LOCALAPPDATA%\Rally Gate\          (macOS: ~/Library/Application Support/Rally Gate,
  versions\0.5.0\                    Linux: ~/.local/share/rally-gate)
  versions\0.4.0\                   the previous one, kept
  current.json                      which one runs
```

Not in `Documents/Rally Gate`: OneDrive often syncs that folder.

1. The lobby asks GitHub for the latest release, with a short timeout. No
   answer means no internet, and the page says nothing. Pre-releases don't
   show up. Only the organiser's page asks; nothing about the club is sent.
2. **Update** downloads the package, checks signature and hash, and unpacks it
   with what the OS brings (`tar.exe`, `ditto`, `tar`, as the packaging does)
   into a temporary folder that is renamed when complete.
3. The server writes `current.json` (temp file, then rename) and exits with 75.
   The launcher starts the new version's own node with the new server, **into
   the lobby**. No event is open there, so a version that fails never touched
   one.
4. The dashboard waits and reloads, as it does on an event switch.

The launcher takes the newer of its own version and `current.json`, so a
package downloaded by hand still works. Versions older than the previous one are
deleted once the new one has proved itself.

The firewall rule names ports, not a program, so there is no new UAC prompt.
A file the server downloads itself carries no "from the internet" mark, so
SmartScreen and Gatekeeper should stay quiet; **to be tried on both**.

The launcher itself stays at the version first downloaded. If a release ever
needs a newer one, `release.json` says so (`minLauncher`) and the lobby shows
the download link instead of the button. On Windows a setup installs the
launcher (`deployment-modes.md` "The Windows setup"); updates never run it.

### Event files

Built; the details are in `deployment-modes.md` "New / open event".

`synchronize` changes an event's tables as soon as a new version opens it, and
the old version may not be able to read it afterwards. So the version that last
opened an event is stored in it, read before TypeORM touches the file:

- **Opened by a newer version for the first time:** first a copy to
  `Backups/<event> - before 0.5.0.rallygate`. If the copy fails, the event
  isn't opened.
- **Opened by an older version:** refused, naming the version it needs and the
  copy to import.

"Finish a rally on the version you started it with" stops being something to
remember: a running rally blocks the update.

### Going back

The lobby offers **Back to 0.4.0** while that version is still there. Events
opened since then need their copy: the confirmation lists them, and opening one
offers **Open the copy**. A bad
release is withdrawn by marking it as a pre-release on GitHub: it is no longer
offered to anyone.

## Gates: how an update gets there

The server pushes it to `POST /api/update?t=<pass>` on the gate's config page
(57439), signed with the gate's key like "Shut down all gates". So "No server →
gate commands" (`architecture.md`) stays as it is, and an unpaired gate gets
nothing. The gate checks the pass, the signature, the version (newer than its
own), the file for its board, that nothing is waiting to be sent and the space;
then it takes the file and checks its hash. An ESP32 recognises another board's
file by its size, since the server's manifest lists every board.

**One gate at a time, and the first failure stops the rest.** The first gate is
the test for all others. A gate counts as done when its heartbeat arrives with the
new version, not when it accepted the file.

While a gate updates, activating a stage that uses it is refused ("CLUB_START_1
is updating, about a minute"). That ends with the gate's success or failure, and
after 5 minutes at the latest: a hung update must never block a stage.

The heartbeat carries `board` (`pi`, `xiao-s3`, `xiao-c5`), and from a Pi also
`systemLevel` ("On a Pi"), so the dashboard knows both before it offers anything.

**What is sent** is one body, `application/octet-stream`, the same for every kind
of gate, all numbers big-endian:

| Bytes | |
|---|---|
| 4 | `RGU1` |
| 2 | length of the signature |
| 4 | length of the manifest |
| … | `release.json.sig`, then `release.json`, both as in `app/gates/` |
| rest | the file the manifest lists for this gate's board |

The gate reads the body to its end even when it already knows it will refuse:
closing early would lose the answer. Then it answers

- 200 `{ "started": true }`: complete, hash and signature right, restart follows;
- 403 `{ "error": "locked" }`: no pass, as for every change;
- 409 `{ "error": … }`: `notNewer`, `waitingDetections`, `systemLevel`, `busy`;
- 400 `{ "error": … }`: `invalid` (format, signature, hash), `wrongBoard`;
- 507 `{ "error": "noSpace" }`.

The same endpoint is an **Update from file** button on the gate's own page, for a
gate that can't reach its server: a phone on the emergency Wi-Fi is enough. The
file is exactly that body, downloaded from the gate's page on the dashboard.

### On a Pi

```
/opt/rally-gate/versions/0.5.0/
/opt/rally-gate/versions/0.4.0/     the previous one, kept
/opt/rally-gate/current             a symlink, replaced atomically
/opt/rally-gate/system-level        what the installer has set up, see below
/opt/rally-gate/source/             a development clone instead of a version
```

gate-config stores the upload and starts `rally-gate-update.service`, one fixed
command in sudoers without arguments. That unit runs as root and trusts nothing it
is handed: it copies the upload to a folder only root can write, verifies it
**there**, unpacks it, moves the symlink and restarts both services. `rally-gate`
still can't change the code it runs.

**The package brings its own setup script** (`deploy/setup-gate-pi.sh`) for units, sudoers, `rally-gate-net`
and the beep command; the installer calls the same one. Otherwise an update
would run new code under old units. Going back runs the old version's script.

What the script can't bring is anything from apt: a new Node major, OpenStint,
a system package. The package names the **system level** it needs, an integer
raised with such a change (`deploy/gate-system-level`, `systemLevel` in
`release.json`). If the gate's is lower, Hardware says "Needs the
installer once, with internet", with the command, and offers no button. That
should stay rare, so the gate code keeps running on the Node version of the
oldest supported level.

chrony is never restarted by an update: that re-arms `makestep`.

### On an ESP32

The partition table already has two 3 MB app slots. The firmware writes the
upload into the unused one and hashes it on the way, checks the signature, and
only then selects that slot. Key, Wi-Fi and stored detections are in other
partitions and stay. Reading tags pauses during the transfer, which is one more
reason for "no active stage".

Detections stored by another firmware layout (`DETECTION_MAGIC`) are
unreadable, which is why "nothing waiting to be sent" is a condition and not
advice.

## Proving itself

Whoever starts the new version waits for it to work, and goes back otherwise:

| | Good when | Otherwise |
|---|---|---|
| Laptop | the new server answers `/api/version` with its version within 60 s | the launcher restores `current.json` and starts the old one; the lobby says so |
| Pi gate | gate-config answers and the broker accepted the login within 3 min | the unit moves the symlink back and runs the old setup script. A marker file makes this survive a power cut: the unit checks it at boot |
| ESP32 | the broker accepted the login within 3 min | the firmware restarts, and the bootloader takes the old slot, as it does after any restart before that point: a crash, a power cut, a saved setting |

**A gate only has to do what it could do before.** The login is asked of a gate
that was logged in when the update was sent. One that wasn't (updated from a file
over its emergency Wi-Fi, with no server around) also keeps the new version once
somebody opens its page again (`GET /`) within the 3 minutes, and the page asks for
that. Otherwise every update from a file would undo itself. Merely running is not
enough: a gate nobody can reach has to go back. The old version records which of
the two applies, together with the update; without that record the login is
required.

If the Wi-Fi drops in just those minutes, a good version is undone. That is the
right way round: the gate works, and the button is still there.

On the ESP32 this is the bootloader's own rollback, which both Arduino cores
ship enabled. The firmware has to override `verifyRollbackLater()`; the default
marks every image good at boot, before our code runs.

## What must never change again

An old gate has to be able to receive the new version from a new server. These
are therefore fixed from the first version with updates, as the exception to
"no backwards compatibility" in the root `CLAUDE.md`:

- the gate's broker login and the config pass,
- the heartbeat's `version`, `board` and `systemLevel`,
- the detection: new fields only. After "Back to 0.4.0" the gates are newer than
  their server, and must keep timing,
- `POST /api/update`, its body and its answers,
- the format of `release.json` and the signature; new fields only.

`npm run test:rig` updates a gate package from the server just built, once with
success and once with a package that doesn't start; `scripts/test-update.js` does
the same with the packaged laptop server, in the release job, and
`scripts/test-server-pi.js` with the installed one of a Pi. **Once a release
exists whose gates can be updated, the rig has to start from that one**: only
that shows that an old gate still understands a new server. What a Pi's update
fixes on the gate itself is listed in `deploy/CLAUDE.md`.

## Server on a Pi

**The Pi runs the standalone package too, and Docker and Postgres go.** They
date from before the package existed; what they still gave the Pi, a start at
boot and after a crash, systemd does as well. In return the Pi updates exactly
like the laptop and gets what it lacks today: *New event*, *Open*, *Import*,
*Download* and the backup after every stage.

Built; how it is set up is in `deployment-modes.md` "On a Raspberry Pi". What it
has that the laptop doesn't:

- a package for Linux arm64, and an installer that unpacks it and writes one
  systemd unit;
- **a start without the lobby** (`NO_SCREEN=1`): after a power cut the Pi goes
  straight back into its event;
- the update button under Setup as well, since nobody passes the lobby there.
  It restarts into the lobby for the check and then opens the event again;
- **the organiser's setup QR code in the lobby too:** a new Pi has no event and no
  browser of its own, so without it nobody could log in to create the first one;
- `rally-gate-reset-admin`.

The unit and the launcher come only from the installer, as on the laptop from a
new download.

`scripts/test-server-pi.js` stands in for the trial event on a real Pi, since
there is none for the server yet: CI runs the real installer and unit on an arm64
Ubuntu, kills the whole unit in an open event and during an update's trial, and
goes through an update, one that doesn't start, going back and installing again.
What it can't show is in "To be tried on hardware first".

What goes, in one commit:

- both compose files, both Dockerfiles, the `headless-stack` CI job;
- `DB_TYPE` and the Postgres branches, the `pg` driver, and the rule that every
  column type must work in both databases;
- "headless" as a mode in every document ("Documents to bring up to date").

Nothing converts a Postgres event into an event file: so far all data is test
data. This is a reason to do it before the first real event.

## Getting there

Each step is useful alone and is its own piece of work:

1. **Release:** gate package, ESP32 app images, signed `release.json`; the
   server package carries them. The Pi installer uses the gate package, which
   already makes installing faster.
2. **Laptop:** launcher, lobby, copies of event files. First, because a gate
   only ever follows its server.
3. **Pi gates,** with the Hardware page.
4. **ESP32 gates:** the same button, only the firmware side is new.
5. **Server on a Pi** with the standalone package.
6. **Remove Docker and Postgres.**

**One last update by hand:** what is installed today can't receive updates. Each
laptop needs one download (on Windows the setup), each Pi (gate or server) one run of the installer and
each ESP32 one flash over USB.

### Documents to bring up to date

The other documents describe what is built, so they change **in the commit that
builds the step**, not before. A step isn't done while one of them still
describes the old way:

| Step | Documents |
|---|---|
| every step | `docs/guide/`, `development-roadmap.md`, and this file, from concept to what was built |
| 1 Release | `deploy/CLAUDE.md`, `deployment-modes.md`, `esp32-gate.md` "Installing" |
| 2 Laptop | `deployment-modes.md` "Standalone packages" and "New / open event", `api.md`, `guide/install.md` "Updating", the alpha note in `README.md` and in the release notes (`standalone.yml`) |
| 3 Pi gates | `gate-config-ui.md`, `auth.md`, `architecture.md`, `api.md`, `apps/gate/CLAUDE.md`, `deploy/CLAUDE.md`, `guide/gates.md` |
| 4 ESP32 gates | `esp32-gate.md` (OTA, flash budget), `firmware/esp32-gate/CLAUDE.md`, `guide/gates.md` |
| 5 Server on a Pi | `deployment-modes.md`, `auth.md` (setup QR code, `reset-admin`), `deploy/CLAUDE.md`, `README.md`, `guide/install.md` "On a Raspberry Pi instead" |
| 6 No Docker, no Postgres | root `CLAUDE.md`, `README.md`, `apps/rally-server/CLAUDE.md`, `deploy/CLAUDE.md`, `docs/README.md`, `deployment-modes.md`, `architecture.md`, `auth.md`, `decoder-adapters.md`, `development-roadmap.md` |

At the end of step 6, `git grep -iE "docker|postgres|headless"` finds nothing
outside `ideas/`, which stays as it was, and this file. That includes comments
in the code.

## To be tried on hardware first

- Windows (SmartScreen, Smart App Control, virus scanners) and macOS starting a
  program that Rally Gate downloaded itself, and the setup downloaded from GitHub.
- ESP32 receiving 1.5 MB over weak Wi-Fi, and its rollback: pull the power
  during the transfer and right after the restart, on both boards.
- A Pi gate's rollback, with the power pulled at the same points.
- The server on a real Pi (`scripts/test-server-pi.js` covers the rest): the power
  pulled in an open event and during an update, which a killed process doesn't
  show because the kernel still writes its files to the SD card; the installer on
  Raspberry Pi OS itself; `rally-server.local` from a phone and a gate on a Wi-Fi.

## Left out on purpose

- **Automatic updates**, also "only at night": a version nobody chose, on the
  morning of the rally.
- **Choosing a version or a pre-release channel.** A download by hand does it.
- **Updating Raspberry Pi OS** or apt packages from the dashboard.
- **Updating the server from a USB stick:** the new package itself is that.
- **Partial downloads:** 50 MB at home, a few MB to a gate.
