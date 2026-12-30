# Install the server

The server is the computer that runs the rally. A laptop is the usual choice
and the one Rally Gate is built for first.

## On a laptop

Everything is under
[Releases](https://github.com/GerritK/rally-gate/releases). Nothing else has to
be installed.

**Windows:** download `Rally-Gate-Setup-….exe` and run it. It asks only
whether you want a desktop icon and needs no administrator. After that, **Rally
Gate** is in the Start menu.

**macOS and Linux:** download the package for your system, unzip it, open the
folder and double-click **Rally Gate** (`Rally Gate.command` on macOS,
`rally-gate.sh` on Linux).

A small console window opens, and your browser opens the dashboard.
**Closing the console window stops the server**, so leave it open for the
whole event.

**Windows without installing**, for example from a USB stick: download the file
ending in `windows-x64.zip` instead, unzip it and double-click `Rally Gate.exe`
in the folder. Unzip first: started from inside the zip it fails.

The first start asks a few things once:

- **Windows firewall:** allow it. Without that, gates and tablets can't reach
  the laptop.
- **"Unknown publisher" warnings:** Rally Gate isn't signed yet, neither the setup
  nor the packages. On Windows choose *More info → Run anyway*. On macOS right-click the file and choose
  *Open*; on newer macOS versions allow it under *System Settings → Privacy &
  Security → Open Anyway*.

**From the unzipped folder to the setup:** close Rally Gate, run the setup, then
delete the old folder and your shortcuts to it. Your events are not in that
folder, so they are all still there.

## Choosing an event

Every start begins on the start screen:

- **New**: give the event a name and a date, then *Create and open*.
- **Open file …**: an event file from somewhere else, such as a USB stick. It is
  copied to this computer and opened.
- **Recently opened**: every event on this computer, the last one on top. Click
  one to open it. *Download* and *Delete* are in its ⋮ menu.

To get back here, click the event's name at the top and choose **Close event**.
That doesn't work while a stage is active. Gates keep what they measure until an
event is open again.

One event is one file. *Download* gives you that file: your backup, and the
way to move an event to another laptop. Download it at the end of the day.

After every closed stage the server also saves a copy by itself, on the laptop
under *Documents → Rally Gate → Backups*. Closing the rally saves the final
state and removes the copies of the single stages, but not the ones from before
an [update](#updating). If an event file is broken or
was deleted by mistake, choose the newest copy with **Open file …**. The copies are on the same
disk, so they don't replace the download.

*Delete* keeps an event's copies. To remove everything, choose **Delete with
backups**.

## Opening the dashboard on other devices

Every device on the rally Wi-Fi opens
`http://rally-server.local:57430` in its browser.

- The browser **on the server laptop is always the organiser**. No password.
- Any other device sees only the public page (start lists and results) until
  it logs in. Marshals log in by scanning a printed QR code; see
  [Running an event](running-an-event.md#4-staff-access).
- To be organiser on a second device, set an **organiser password** on the
  laptop under *Setup → Access* and log in with it. That device stays logged in,
  in every event and after a restart, until you tap **Log out** there, block it
  under *Setup → Access* or change the password. Scanning an invitation on it
  replaces the login.

Some older Android phones can't open names ending in `.local`. *Setup →
Access* shows the laptop's address as numbers (like `192.168.1.20`) to use
instead.

## On a Raspberry Pi instead

Possible, but the laptop gets the attention first. You need the 64-bit
Raspberry Pi OS Lite. On a fresh one, logged in over SSH:

```bash
curl -fsSL https://github.com/GerritK/rally-gate/releases/latest/download/install-server-pi.sh | bash
```

It takes a few minutes and ends with a QR code: scan it with a phone on the same
Wi-Fi and set the organiser password, since a Pi has no screen to be "this
computer". The dashboard is then at `http://rally-server.local:57430`, and after
logging in there you create the first event or open a file.

From then on the Pi works like the laptop, with these differences:

- **It starts with the power**, and goes straight back into the event that was
  open, also after a power cut. The start screen appears when you close the event,
  while there is none, or when the event can't be opened.
- **You stay logged in** when you close an event and open another one. Only a
  co-organiser who came in with an invitation is logged out, since invitations
  belong to their event.
- **The copies after every stage** are on the Pi's SD card, in
  `/var/lib/rally-gate-server/events/Backups`, which needs SSH to reach. Download
  the event in the browser as well.
- **Forgotten organiser password:** log in over SSH and run
  `rally-gate-reset-admin`. It shows a new QR code and logs out every device that
  used the old password. No internet needed.

If this Pi ran an older Rally Gate with Docker, the installer stops that one for
good and says so. Its data stays on the Pi, but its event can't be opened in the
new one.

## Updating

Start Rally Gate at home, with internet. On a Raspberry Pi, choose **Close event**
in the menu behind the event's name instead. If there is a newer version, the
start screen shows *0.5.0 available* in the corner. Click it to see what changed,
then **Update**. The page shows the download and comes back by itself
on the new version. Nothing updates without that click, and without internet
you simply see nothing.

- **Keep starting the same Rally Gate as before.** The new version is stored
  separately on the laptop, and the Start menu entry or your old shortcut starts
  it. If you unzipped a package, don't delete that folder.
- **Your events stay.** They are in *Documents → Rally Gate*.
- **Not during a rally:** while the event you had open last is running or has
  an active stage, the update is refused. Open it, close the stage and choose
  *Close rally* under **Setup** first.
- **If the new version doesn't start,** the old one comes back by itself after a
  minute at most and says so. No event was changed.
- **If a download fails,** nothing was changed. Click **Update** again.
- If the page offers **Download** instead of *Update*, that version has to be
  installed by hand. If you used the setup, download the new one, close Rally
  Gate and run it. If you unzipped a package, unzip the new one and use its
  folder instead of the old one, or change to the setup now. You can always
  update this way too.

A Raspberry Pi is away for a minute or two and then back in the event you
closed, on the new version. If that didn't start, it is on the old one, and the
start screen says so when you close the event. Running the installer again
updates the Pi too.

**Back to 0.4.0**, under the version number, returns to the version you had before. The
question before it names the events that have been open in the newer version:
the older one doesn't open those any more, see below. An event created in the
newer version has no such copy, so download it first if you still need it.

The first time a new version opens an event, it saves a copy of it under
*Documents → Rally Gate → Backups*, named like *Eifel - before 0.5.0*. If that
copy can't be saved, for example because the disk is full, the event isn't
opened and the message says why.

An older version doesn't open an event that a newer one has had open. The
message names the version you need. To go on with the older version, choose
**Open the copy**: it holds the event as it was before the newer version, so
nothing entered since then, and appears in the list as an event of its own. After
**Back to**, a Raspberry Pi therefore waits on the start screen with that
button.

## Uninstalling on Windows

Close Rally Gate, then *Settings → Apps → Installed apps → Rally Gate →
Uninstall*. That removes the program and the updates it downloaded. **Your events
stay** in *Documents → Rally Gate*, with the backups and the organiser password;
delete that folder yourself if you want them gone.

Windows also keeps the firewall permission and the three network ports reserved
for Rally Gate. Both do no harm, and removing them needs an administrator, so the
uninstaller leaves them alone. To remove them too, right-click the Start button,
choose *Terminal (Admin)* and paste:

```powershell
Remove-NetFirewallRule -DisplayName rally-gate
foreach ($ip in 'ipv4', 'ipv6') {
  netsh int $ip delete excludedportrange protocol=tcp startport=57430 numberofports=1
  netsh int $ip delete excludedportrange protocol=tcp startport=57431 numberofports=1
  netsh int $ip delete excludedportrange protocol=udp startport=57432 numberofports=1
}
```

If you used the unzipped package instead of the setup, delete its folder. The
updates are in the folder `%LOCALAPPDATA%\Rally Gate`: type that into the address
bar of the Explorer and delete what is in there.
