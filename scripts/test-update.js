// Updates a packaged server and goes back, first as a laptop, then as a machine
// without a screen (a Pi), with throwaway keys, a local stand-in for GitHub, and
// its own ports and folders:
//   node scripts/test-update.js [dist-standalone/rally-gate-…]
// The package must be of a release version; to get one locally, run every build
// step with RALLY_GATE_VERSION=v0.9.0.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
} = require('node:fs');
const { rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { isReleaseVersion } = require('../packages/shared/dist');
const {
  archive,
  builtVersion,
  copyPackage,
  listen,
  publish,
  serverAt,
  startGithub,
  step,
  stopGithub,
  until,
} = require('./update-fixture');

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
/** Any free ones, so that several runs don't meet; set by `main`. */
let ports;
let API;
let api;
let offersGates;
let running;
let toLobby;
let update;
const temp = mkdtempSync(join(tmpdir(), 'rally-gate-update-'));
const home = join(temp, 'home');
let events = join(temp, 'events');
let programDir = windows
  ? join(home, 'Rally Gate')
  : mac
    ? join(home, 'Library/Application Support/Rally Gate')
    : join(home, '.local/share/rally-gate');
const log = [];

if (!isReleaseVersion(builtVersion)) {
  throw new Error(`${builtVersion} is not a release version`);
}
const [major, minor] = builtVersion.slice(1).split('.').map(Number);
const NEW = `v${major}.${minor + 1}.0`;
const BROKEN = `v${major}.${minor + 2}.0`;

let launcher;
function startLauncher(dir, env = {}) {
  const command = windows
    ? 'Rally Gate.exe'
    : mac
      ? 'Rally Gate.command'
      : 'rally-gate.sh';
  launcher = spawn(join(dir, command), [], {
    env: {
      ...process.env,
      LOCALAPPDATA: home,
      HOME: home,
      EVENTS_DIR: events,
      OPEN_BROWSER: '0',
      PORT: ports[0],
      MQTT_PORT: ports[1],
      NTP_PORT: ports[2],
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  launcher.stdout.on('data', (data) => log.push(data));
  launcher.stderr.on('data', (data) => log.push(data));
}

/** The launcher and its server at once, as a power cut or Task Manager. */
async function killLauncher() {
  const ended = new Promise((done) => launcher.once('exit', done));
  if (windows) {
    // 255: the server ended by itself in between, as it does for an update.
    const args = ['/T', '/F', '/PID', String(launcher.pid)];
    const { status, stderr } = spawnSync('taskkill', args, {
      encoding: 'utf8',
    });
    assert.ok(status === 0 || status === 255, `taskkill: ${status} ${stderr}`);
  } else {
    // start.js is the shell's exec, its server the one child. Stopped first, or
    // it could start the next server in between; between two it has none (1).
    launcher.kill('SIGSTOP');
    const args = ['-KILL', '-P', String(launcher.pid)];
    const { status, stderr } = spawnSync('pkill', args, { encoding: 'utf8' });
    launcher.kill('SIGKILL');
    assert.ok(status === 0 || status === 1, `pkill: ${status} ${stderr}`);
  }
  await ended;
  await until('the port is free', () =>
    fetch(`${API}/version`).then(
      () => false,
      () => true,
    ),
  );
}

const current = () =>
  JSON.parse(readFileSync(join(programDir, 'current.json'), 'utf8'));

const updateError = () =>
  until('the update to fail', async () => (await api('/update')).body.error);

async function main() {
  mkdirSync(home);
  mkdirSync(events);
  await startGithub();
  const probes = [createServer(), createServer(), createServer()];
  ports = await Promise.all(probes.map(listen));
  await Promise.all(probes.map((p) => new Promise((done) => p.close(done))));
  API = `http://127.0.0.1:${ports[0]}/api`;
  ({ api, offersGates, running, toLobby, update } = serverAt(API));
  const installed = join(temp, 'installed');
  const good = readFileSync(archive(temp, NEW));
  const broken = readFileSync(archive(temp, BROKEN, 'process.exit(1);'));
  copyPackage(installed, builtVersion);
  const eifel = '2026-01-01 Eifel.rallygate';

  await step('an event on the version from the package', async () => {
    startLauncher(installed);
    await running(builtVersion, null);
    await api('/event', { name: 'Eifel', date: '2026-01-01' });
    await running(builtVersion, eifel);
    await offersGates(builtVersion);
  });

  await step('refused while that rally is running', async () => {
    await api('/rally-info/start', {});
    await killLauncher();
    publish(NEW, good);
    startLauncher(installed);
    await running(builtVersion, null);
    assert.equal((await api('/update/available')).body.update.version, NEW);
    const refused = await api('/update', {});
    assert.equal(refused.body.code, 'updateWhileRunning');
    await api('/event/open', { file: eifel });
    await running(builtVersion, eifel);
    await api('/rally-info/close', {});
    await killLauncher();
    startLauncher(installed);
    await running(builtVersion, null);
  });

  await step('a tampered package is refused', async () => {
    const tampered = Buffer.from(good);
    tampered[tampered.length >> 1] ^= 1;
    publish(NEW, good, { sent: tampered });
    await update(NEW);
    assert.equal((await updateError()).code, 'updateNotGenuine');
    assert.ok(!existsSync(programDir));
  });

  await step('killed during the download', async () => {
    publish(NEW, good, { slow: true });
    await update(NEW);
    await until(
      'half the download',
      async () => (await api('/update')).body.progress?.percent >= 40,
    );
    await killLauncher();
    assert.ok(!existsSync(programDir));
    startLauncher(installed);
    await running(builtVersion, null);
  });

  await step('update', async () => {
    publish(NEW, good);
    await update(NEW);
    await running(NEW, null);
    await until('its proof', async () => !current().restore);
    assert.deepEqual(readdirSync(join(programDir, 'versions')), [NEW.slice(1)]);
  });

  await step('switching events, and the next start, stay on it', async () => {
    await api('/event/open', { file: eifel });
    await running(NEW, eifel);
    await offersGates(NEW);
    await killLauncher();
    startLauncher(installed);
    await running(NEW, null);
  });

  await step("a version that doesn't start is rolled back", async () => {
    const before = current();
    publish(BROKEN, broken);
    await update(BROKEN);
    await until(
      'the lobby to say so',
      async () => (await api('/update')).body.notStarted === BROKEN,
    );
    await running(NEW, null);
    assert.deepEqual(current(), before);
  });

  await step('going back, and switching events afterwards', async () => {
    const { previous } = (await api('/update')).body;
    assert.deepEqual(previous, { version: builtVersion, events: [eifel] });
    assert.equal((await api('/update/back', {})).status, 202);
    await running(builtVersion, null);
    await until(
      'the other version to be removed',
      async () => readdirSync(join(programDir, 'versions')).length === 0,
    );
    const refused = await api('/event/open', { file: eifel });
    assert.equal(refused.body.code, 'eventNeedsNewerVersionOrCopy');
    await api('/event', { name: 'Harz', date: '2026-01-02' });
    await running(builtVersion, '2026-01-02 Harz.rallygate');
    await killLauncher();
  });

  // As the unit of install-server-pi.sh starts it, in empty folders.
  events = join(temp, 'pi-events');
  programDir = join(temp, 'pi-program');
  const startPi = () =>
    startLauncher(installed, {
      NO_SCREEN: '1',
      EVENTS_DIR: events,
      RALLY_GATE_PROGRAM_DIR: programDir,
    });

  await step('no screen: refused while the open event is in use', async () => {
    startPi();
    await running(builtVersion, null);
    await api('/event', { name: 'Eifel', date: '2026-01-01' });
    await running(builtVersion, eifel);
    publish(NEW, good);
    await api('/rally-info/start', {});
    await toLobby();
    assert.equal((await api('/update/available')).body.update.version, NEW);
    const refused = await api('/update', {});
    assert.equal(refused.body.code, 'updateWhileRunning');
    await api('/event/open', { file: eifel });
    await running(builtVersion, eifel);
    await api('/rally-info/close', {});
    await toLobby();
  });

  await step('no screen: update, with the power cut in its trial', async () => {
    await update(NEW);
    await until('the switch', async () => current().restore);
    await killLauncher();
    assert.ok(current().restore, 'killed too late for this test');
    startPi();
    await running(NEW, eifel);
    assert.deepEqual(current(), { version: NEW, previous: builtVersion });
  });

  await step('no screen: the next start goes into the event', async () => {
    await killLauncher();
    startPi();
    await running(NEW, eifel);
  });

  await step("no screen: back in the event if it doesn't start", async () => {
    const before = current();
    publish(BROKEN, broken);
    await toLobby();
    await update(BROKEN);
    await running(NEW, eifel);
    assert.deepEqual(current(), before);
    await toLobby();
    assert.equal((await api('/update')).body.notStarted, BROKEN);
  });

  await step('no screen: going back, into the copy of the event', async () => {
    assert.equal((await api('/update/back', {})).status, 202);
    const { notOpened } = await until('the refusal', async () => {
      const { body } = await api('/event');
      return body.notOpened && body;
    });
    await running(builtVersion, null);
    assert.equal(notOpened.code, 'eventNeedsNewerVersionOrCopy');
    await api('/event/open-copy', { file: eifel });
    await running(builtVersion, notOpened.params.copy);
  });
}

main()
  .then(
    () => console.log('Updates and going back work with the package'),
    (err) => {
      console.error(log.join(''));
      console.error(err);
      process.exitCode = 1;
    },
  )
  .finally(async () => {
    if (launcher?.exitCode === null) await killLauncher().catch(() => {});
    stopGithub();
    await rm(temp, { recursive: true, force: true, maxRetries: 10 });
  });
