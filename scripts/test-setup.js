// Installs, starts, installs again and uninstalls the Windows setup silently, in
// throwaway folders and on its own ports:
//   node scripts/test-setup.js [dist-standalone/Rally-Gate-Setup-….exe]
// Only the Start menu entry and the one under "Installed apps" are the real ones,
// so it refuses to run on a computer where Rally Gate is installed or running.
const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} = require('node:fs');
const { rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const dist = join(__dirname, '../dist-standalone');
const setup = resolve(
  process.argv[2] ??
    join(
      dist,
      readdirSync(dist).find((name) => name.startsWith('Rally-Gate-Setup-')),
    ),
);
const UNINSTALL_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\RallyGate_is1';
const shortcut = join(
  process.env.APPDATA,
  'Microsoft/Windows/Start Menu/Programs/Rally Gate.lnk',
);

const temp = mkdtempSync(join(tmpdir(), 'rally-gate-setup-'));
const app = join(temp, 'installed');
const programDir = join(temp, 'local/Rally Gate');
const events = join(temp, 'events');
const env = {
  ...process.env,
  LOCALAPPDATA: join(temp, 'local'),
  EVENTS_DIR: events,
  OPEN_BROWSER: '0',
};
const exe = (dir) => join(dir, 'Rally Gate.exe');

const registered = () =>
  spawnSync('reg', ['query', UNINSTALL_KEY]).status === 0;
const isRunning = () =>
  execFileSync('tasklist', ['/FI', 'IMAGENAME eq Rally Gate.exe'], {
    encoding: 'utf8',
  }).includes('Rally Gate.exe');

const SILENT = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];
const runSilently = (file, args = []) =>
  spawnSync(file, [...SILENT, ...args], { env, timeout: 120_000 }).status;
const install = (dir) => runSilently(setup, [`/DIR=${dir}`]);
const uninstall = (dir) => runSilently(join(dir, 'unins000.exe'));

async function until(what, check) {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error(`Timed out: ${what}`);
}

let api;
const version = () =>
  fetch(`${api}/version`).then(
    async (res) => (await res.json()).version,
    () => null,
  );

let launcher;
async function start() {
  launcher = spawn(exe(app), [], { env, stdio: 'ignore' });
  await until('the server to answer', version);
}
async function stop() {
  const ended = new Promise((done) => launcher.once('exit', done));
  execFileSync('taskkill', ['/T', '/F', '/PID', String(launcher.pid)]);
  await ended;
  await until('the server to end', () => !isRunning());
}

async function step(name, action) {
  const start = Date.now();
  await action();
  console.log(`ok  ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}

let mayUninstall = false;
async function main() {
  if (registered() || existsSync(shortcut) || isRunning()) {
    throw new Error('Rally Gate is installed or running on this computer');
  }
  mayUninstall = true;
  const probes = [createServer(), createServer(), createServer()];
  const ports = await Promise.all(
    probes.map(
      (p) => new Promise((done) => p.listen(0, () => done(p.address().port))),
    ),
  );
  await Promise.all(probes.map((p) => new Promise((done) => p.close(done))));
  [env.PORT, env.MQTT_PORT, env.NTP_PORT] = ports.map(String);
  api = `http://127.0.0.1:${env.PORT}/api`;

  mkdirSync(join(events, 'Backups'), { recursive: true });
  const kept = ['Eifel.txt', 'open-event.json', 'Backups/Eifel.txt'];
  for (const file of kept) writeFileSync(join(events, file), 'kept');
  const assertEventsKept = () => {
    for (const file of kept) {
      assert.equal(readFileSync(join(events, file), 'utf8'), 'kept');
    }
  };

  let installedVersion;
  await step('installs and starts', async () => {
    assert.equal(install(app), 0);
    assert.ok(existsSync(shortcut) && registered());
    await start();
    installedVersion = await version();
  });

  await step('neither touches a running server', async () => {
    assert.notEqual(install(app), 0);
    assert.notEqual(uninstall(app), 0);
    assert.equal(await version(), installedVersion);
    assert.ok(existsSync(join(app, 'app/web/dist/index.html')));
    await stop();
  });

  await step('installing again replaces the package', async () => {
    writeFileSync(join(app, 'app/old.js'), '');
    writeFileSync(exe(app), 'damaged');
    // An update from before, older than this setup.
    mkdirSync(join(programDir, 'versions/0.0.1/app'), { recursive: true });
    writeFileSync(
      join(programDir, 'current.json'),
      '{"version":"v0.0.1","previous":"v0.0.0"}',
    );
    assert.equal(install(app), 0);
    assert.ok(!existsSync(join(app, 'app/old.js')));
    assert.ok(existsSync(join(programDir, 'versions/0.0.1')));
    await start();
    assert.equal(await version(), installedVersion);
    await stop();
  });

  await step('uninstalling keeps the events', async () => {
    // Even where the updater's folder leads to them.
    symlinkSync(events, join(programDir, 'versions/link'), 'junction');
    assert.equal(uninstall(app), 0);
    // It deletes itself last, after its process has ended.
    await until('the program folder to go', () => !existsSync(app));
    assert.ok(!existsSync(programDir) && !existsSync(shortcut));
    assert.ok(!registered());
    assertEventsKept();
  });

  await step('also when it was installed into their folder', async () => {
    assert.equal(install(events), 0);
    assert.equal(uninstall(events), 0);
    await until('the program to go', () => !existsSync(exe(events)));
    await until(
      'the uninstaller to go',
      () => !existsSync(join(events, 'unins000.exe')),
    );
    assertEventsKept();
  });
}

main()
  .then(
    () => console.log('The setup installs, replaces and uninstalls'),
    (err) => {
      console.error(err);
      process.exitCode = 1;
    },
  )
  .finally(async () => {
    if (launcher?.exitCode === null && !launcher.killed) {
      await stop().catch(() => {});
    }
    if (mayUninstall && registered()) {
      for (const dir of [app, events]) {
        if (existsSync(join(dir, 'unins000.exe'))) uninstall(dir);
      }
    }
    await rm(temp, { recursive: true, force: true, maxRetries: 10 });
  });
