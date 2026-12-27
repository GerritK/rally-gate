import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

// deploy/rally-gate-net against a fake nmcli that keeps one radio's state in
// files. On Windows only from Git Bash: a plain `bash` there is WSL's.
const skip = process.platform === 'win32' && !process.env.MSYSTEM;

const NMCLI = `#!/bin/bash
cd "$FAKE"
echo "$*" >>calls
active() { cat active 2>/dev/null; }
case "$*" in
  "-t -f NAME connection show --active") active ;;
  "-g GENERAL.STATE device show wlan0") [ -n "$(active)" ] && echo "100 (connected)" || echo "30 (disconnected)" ;;
  "-g UUID,TYPE connection show") echo "u0:802-11-wireless"; echo "e0:802-3-ethernet"; sed 's/ .*/:802-11-wireless/' saved ;;
  "-g connection.id connection show uuid u0") echo rally-gate-hotspot ;;
  "-g connection.id connection show uuid "*) echo "net \${!#}" ;;
  "-e no -g 802-11-wireless.ssid connection show uuid "*) sed -n "s/^\${!#} //p" saved ;;
  "-e no -g SSID device wifi list --rescan yes ifname wlan0") cat visible ;;
  "connection down rally-gate-hotspot") : >active ;;
  "--wait 30 connection up uuid "*) echo joined >active ;;
  "--wait 30 device wifi connect "*) exit 4 ;;
  "connection delete uuid "*) sed -i "/^\${!#} /d" saved ;;
  "device wifi hotspot "*) echo rally-gate-hotspot >active ;;
esac
`;

let fake: string;
const write = (name: string, text: string) =>
  writeFileSync(join(fake, name), text);
const active = () =>
  existsSync(join(fake, 'active'))
    ? readFileSync(join(fake, 'active'), 'utf8').trim()
    : '';
const calls = () => readFileSync(join(fake, 'calls'), 'utf8');

function net(...args: string[]) {
  const script = join(__dirname, '..', '..', '..', 'deploy', 'rally-gate-net');
  return spawnSync(
    'bash',
    [
      '-c',
      'PATH="$(cd "$FAKE/bin" && pwd):$PATH" exec bash "$0" "$@"',
      script,
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        FAKE: fake.replaceAll('\\', '/'),
        RALLY_GATE_RUN_DIR: fake.replaceAll('\\', '/'),
        GATE_CONFIG_FILE: join(fake, 'gate.env'),
      },
    },
  );
}
/** `times` runs of the timer, each expected to succeed. */
function watchdog(times = 1) {
  for (let i = 0; i < times; i++) {
    const run = net('watchdog');
    assert.equal(run.status, 0, run.stderr);
  }
}

beforeEach(() => {
  fake = mkdtempSync(join(tmpdir(), 'gate-net-'));
  mkdirSync(join(fake, 'bin'));
  const bin = (name: string, text: string) =>
    writeFileSync(join(fake, 'bin', name), text, { mode: 0o755 });
  bin('nmcli', NMCLI);
  bin('flock', '#!/bin/bash\n');
  bin('iw', '#!/bin/bash\ncat "$FAKE/clients"\n');
  write('saved', 'u1 Rally: 1\n');
  write('visible', '');
  write('clients', '');
  write('gate.env', 'HOTSPOT_PASSWORD=club-secret\n');
});
afterEach(() => rmSync(fake, { recursive: true, force: true }));

test(
  'a short dropout leaves the hotspot down, a lasting one raises it',
  { skip },
  () => {
    watchdog(2);
    write('active', 'joined');
    watchdog();
    write('active', '');
    watchdog(2);
    assert.equal(active(), '');
    watchdog();
    assert.equal(active(), 'rally-gate-hotspot');
    assert.match(calls(), /password club-secret/);
  },
);

test(
  'without a saved network the hotspot is up on the first check',
  { skip },
  () => {
    write('saved', '');
    watchdog();
    assert.equal(active(), 'rally-gate-hotspot');
  },
);

test(
  'goes back to a saved network once it is there and nobody is connected',
  { skip },
  () => {
    write('active', 'rally-gate-hotspot');
    watchdog(10);
    assert.equal(active(), 'rally-gate-hotspot', 'network still away');

    write('visible', 'Other\nRally: 1\n');
    write('clients', 'Station 00:11:22:33:44:55 (on wlan0)\n');
    watchdog(12);
    assert.equal(active(), 'rally-gate-hotspot', 'a phone is on it');

    write('clients', '');
    watchdog();
    assert.equal(active(), 'joined');
  },
);

test(
  'a failed join brings the hotspot back on the next check',
  { skip },
  () => {
    write('active', 'rally-gate-hotspot');
    assert.equal(net('join', 'Other', 'wrong-password').status, 4);
    assert.equal(active(), '');
    watchdog();
    assert.equal(active(), 'rally-gate-hotspot');
  },
);

test('a password WPA2 refuses falls back to the default', { skip }, () => {
  write('saved', '');
  for (const password of ['short', 'gate-schlüssel', 'x'.repeat(64)]) {
    write('gate.env', `HOTSPOT_PASSWORD=${password}\n`);
    write('active', '');
    write('calls', '');
    watchdog();
    assert.match(calls(), /password rally-gate\n/);
  }
});

test('reset forgets every network and stays on the hotspot', { skip }, () => {
  write('active', 'joined');
  net('reset');
  // The fake leaves the old network up; NetworkManager drops it.
  assert.equal(readFileSync(join(fake, 'saved'), 'utf8'), '');
  assert.equal(active(), 'rally-gate-hotspot');
});
