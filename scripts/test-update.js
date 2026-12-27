// Updates a packaged server and goes back, first as a laptop, then as a machine
// without a screen (a Pi), with throwaway keys, a local stand-in for GitHub, and
// its own ports and folders:
//   node scripts/test-update.js [dist-standalone/rally-gate-…]
// The package must be of a release version; to get one locally, run every build
// step with RALLY_GATE_VERSION=v0.9.0. The keys and addresses are replaced in
// copies of the package, because no setting can change them.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const { rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
/** Any free ones, so that several runs don't meet; set by `main`. */
let ports;
let API;
let GITHUB;
const target = `${windows ? 'windows' : mac ? 'macos' : process.platform}-${process.arch}`;

const root = join(__dirname, '..');
const { isReleaseVersion } = require(join(root, 'packages/shared/dist'));
const dist = join(root, 'dist-standalone');
const pkg = resolve(
  process.argv[2] ??
    join(
      dist,
      readdirSync(dist).find((name) => name.endsWith(target)),
    ),
);
const temp = mkdtempSync(join(tmpdir(), 'rally-gate-update-'));
const home = join(temp, 'home');
let events = join(temp, 'events');
let programDir = windows
  ? join(home, 'Rally Gate')
  : mac
    ? join(home, 'Library/Application Support/Rally Gate')
    : join(home, '.local/share/rally-gate');
const log = [];

const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

const mainJs = (dir) => join(dir, 'app/rally-server/dist/main.js');
const bundle = readFileSync(mainJs(pkg), 'utf8');
const [, builtVersion] = /exports\.VERSION = "([^"]+)"/.exec(bundle);
if (!isReleaseVersion(builtVersion)) {
  throw new Error(`${pkg} is not of a release version`);
}
const [major, minor] = builtVersion.slice(1).split('.').map(Number);
const NEW = `v${major}.${minor + 1}.0`;
const BROKEN = `v${major}.${minor + 2}.0`;

/** The bundle as `version`, asking our server and trusting our key. */
function patched(version) {
  const replace = (text, pattern, to) => {
    assert.equal(text.match(pattern)?.length, 1, `${pattern} in the bundle`);
    return text.replace(pattern, () => to);
  };
  let text = replace(
    bundle,
    /exports\.VERSION = "[^"]+"/g,
    `exports.VERSION = "${version}"`,
  );
  text = replace(
    text,
    /exports\.RELEASE_PUBLIC_KEYS = \[[^\]]*\]/g,
    `exports.RELEASE_PUBLIC_KEYS = [${JSON.stringify(publicPem)}]`,
  );
  text = replace(
    text,
    /https:\/\/api\.github\.com\/repos\/GerritK\/rally-gate\/releases\/latest/g,
    `${GITHUB}/latest`,
  );
  return replace(
    text,
    /(?<=RELEASES_URL = ["'])https:\/\/github\.com\/GerritK\/rally-gate\/releases/g,
    GITHUB,
  );
}

function copyPackage(dir, code) {
  cpSync(pkg, dir, { recursive: true });
  writeFileSync(mainJs(dir), code);
}

/** Packed as package-standalone.js does. */
function archive(version, code) {
  const name = `rally-gate-${version.slice(1)}-${target}`;
  copyPackage(join(temp, name), code);
  const file = join(temp, `${name}.${windows || mac ? 'zip' : 'tar.gz'}`);
  if (mac) {
    const args = ['-c', '-k', '--keepParent', join(temp, name), file];
    execFileSync('ditto', args);
  } else {
    const tar = windows
      ? join(process.env.SystemRoot, 'System32/tar.exe')
      : 'tar';
    const flags = windows ? ['-a', '-cf'] : ['-czf'];
    execFileSync(tar, [...flags, file, '-C', temp, name]);
  }
  return readFileSync(file);
}

/** What GitHub has: the latest release and its files; `slow` never finishes. */
let github = {};
function publish(version, data, { sent = data, slow = false } = {}) {
  const manifest = Buffer.from(
    JSON.stringify({
      version,
      files: [
        {
          target,
          name: 'package',
          size: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
        },
      ],
    }),
  );
  github = {
    '/latest': JSON.stringify({ tag_name: version, body: '- Test: a change' }),
    [`/download/${version}/release.json`]: manifest,
    [`/download/${version}/release.json.sig`]: sign(
      'sha256',
      manifest,
      privateKey,
    ),
    [`/download/${version}/package`]: sent,
    slow,
  };
}
const githubServer = createServer((req, res) => {
  const body = github[req.url];
  if (github.slow && req.url.endsWith('/package')) {
    res.writeHead(200, { 'content-length': body.length });
    res.write(body.subarray(0, body.length / 2));
  } else {
    res.writeHead(body ? 200 : 404).end(body);
  }
});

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
    execFileSync('taskkill', ['/T', '/F', '/PID', String(launcher.pid)]);
  } else {
    // start.js is the shell's exec, its server the one child.
    execFileSync('pkill', ['-KILL', '-P', String(launcher.pid)]);
    launcher.kill('SIGKILL');
  }
  await ended;
  await until('the port is free', () =>
    fetch(`${API}/version`).then(
      () => false,
      () => true,
    ),
  );
}

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function until(what, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const result = await check().catch(() => false);
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out: ${what}`);
}

/** `event`: the open one, null in the lobby. */
const running = (version, event) =>
  until(`${version} with ${event ?? 'the lobby'}`, async () => {
    const is = (await api('/version')).body.version;
    const { body } = await api('/event');
    return is === version && body.file === event;
  });

const current = () =>
  JSON.parse(readFileSync(join(programDir, 'current.json'), 'utf8'));

async function update(version) {
  const { body } = await api('/update/available');
  assert.equal(body.update?.version, version);
  assert.equal((await api('/update', {})).status, 202);
}

const updateError = () =>
  until('the update to fail', async () => (await api('/update')).body.error);

async function step(name, action) {
  const start = Date.now();
  await action();
  console.log(`ok  ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}

async function main() {
  mkdirSync(home);
  mkdirSync(events);
  const listen = (server) =>
    new Promise((done) =>
      server.listen(0, () => done(String(server.address().port))),
    );
  GITHUB = `http://127.0.0.1:${await listen(githubServer)}`;
  const probes = [createServer(), createServer(), createServer()];
  ports = await Promise.all(probes.map(listen));
  await Promise.all(probes.map((p) => new Promise((done) => p.close(done))));
  API = `http://127.0.0.1:${ports[0]}/api`;
  const installed = join(temp, 'installed');
  const good = archive(NEW, patched(NEW));
  const broken = archive(BROKEN, 'process.exit(1);');
  copyPackage(installed, patched(builtVersion));
  const eifel = '2026-01-01 Eifel.rallygate';

  await step('an event on the version from the package', async () => {
    startLauncher(installed);
    await running(builtVersion, null);
    await api('/event', { name: 'Eifel', date: '2026-01-01' });
    await running(builtVersion, eifel);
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
    assert.equal((await api('/update/available')).body.update.version, NEW);
    await api('/rally-info/start', {});
    const refused = await api('/update', {});
    assert.equal(refused.body.code, 'updateWhileRunning');
    await api('/rally-info/close', {});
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
    await update(BROKEN);
    await until(
      'the event to say so',
      async () => (await api('/update')).body.notStarted === BROKEN,
    );
    await running(NEW, eifel);
    assert.deepEqual(current(), before);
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
    githubServer.closeAllConnections();
    githubServer.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 10 });
  });
