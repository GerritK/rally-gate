// Installs the server with deploy/install-server-pi.sh and puts its systemd unit
// through what a rally does to it: killed, updated, a version that doesn't start,
// back, installed again:
//   node scripts/test-server-pi.js [dist-standalone/rally-gate-…]
// The built package may be of any version: the test makes its own from it.
// It really installs: user, unit, /opt, /var/lib, sysctl, and leaves them there.
// So it runs only in CI, or with TEST_ON_THIS_MACHINE=1 on a Linux machine to throw
// away, and never where a server is installed already.
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync } = require('node:fs');
const { rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const SERVICE = 'rally-gate-server';
const CODE_DIR = `/opt/${SERVICE}`;
const DATA_DIR = `/var/lib/${SERVICE}`;
const UNIT = `/etc/systemd/system/${SERVICE}.service`;
const RESET_ADMIN = '/usr/local/bin/rally-gate-reset-admin';

if (process.platform !== 'linux') throw new Error('Only for Linux');
if (!process.env.CI && process.env.TEST_ON_THIS_MACHINE !== '1') {
  throw new Error('This changes the machine it runs on, see the top of it');
}
for (const path of [CODE_DIR, DATA_DIR, UNIT]) {
  if (existsSync(path)) throw new Error(`${path} exists: not touching it`);
}

const {
  archive,
  patched,
  publish,
  serverAt,
  startGithub,
  step,
  stopGithub,
  until,
} = require('./update-fixture');
const { api, offersGates, running, toLobby, update } = serverAt('http://127.0.0.1:57430/api');

const INSTALLED = 'v1.0.0';
const NEW = 'v1.1.0';
const NEWER = 'v1.2.0';
const BROKEN = 'v1.3.0';
const eifel = '2026-01-01 Eifel.rallygate';
const temp = mkdtempSync(join(tmpdir(), 'rally-gate-pi-'));

const sudo = (...args) => execFileSync('sudo', args, { encoding: 'utf8' });
const show = (property) =>
  execFileSync('systemctl', ['show', '-p', property, '--value', SERVICE], {
    encoding: 'utf8',
  }).trim();
const current = () =>
  JSON.parse(sudo('cat', `${DATA_DIR}/program/current.json`));

/** What a phone on the rally network gets: from localhost everyone is organiser. */
let lan;
let cookie = '';
async function phone(path, body) {
  const res = await fetch(`${lan}/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', cookie },
    body: body && JSON.stringify(body),
  });
  cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  return res.status;
}

/** The address and token of the first setup link in `text`. */
function setupLink(text) {
  const link = /^(http:\S+)\/login\?setup=(\S+)$/m.exec(text);
  assert.ok(link, `no setup link in:\n${text}`);
  return { address: link[1], token: link[2] };
}

function install(file) {
  const { status, stdout, stderr } = spawnSync(
    'bash',
    [join(__dirname, '../deploy/install-server-pi.sh')],
    {
      env: { ...process.env, PACKAGE: file },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 180_000,
    },
  );
  assert.equal(status, 0, `the installer failed:\n${stdout}${stderr}`);
  assert.match(stdout, /^Rally Gate is running .*http:\/\/\S+:57430$/m);
  return stdout;
}

/** `format` of ps for each process of the unit. */
function processes(format) {
  const pids = readFileSync(
    `/sys/fs/cgroup${show('ControlGroup')}/cgroup.procs`,
    'utf8',
  );
  return execFileSync(
    'ps',
    ['-o', `${format}=`, '-p', pids.trim().split('\n').join(',')],
    { encoding: 'utf8' },
  )
    .trim()
    .split('\n');
}
/** The launcher and its server, both the service user's. */
const assertNotRoot = () =>
  assert.deepEqual(processes('user:32'), [SERVICE, SERVICE]);

/** Everything at once, the closest to a power cut without one. */
async function kill() {
  const before = show('InvocationID');
  sudo('systemctl', 'kill', '--signal=SIGKILL', SERVICE);
  await until(
    'systemd to start it again',
    async () =>
      show('ActiveState') === 'active' && show('InvocationID') !== before,
  );
}

const startNumbers = [];
async function addEntry(startNumber) {
  const { status, body } = await api('/entries', {
    startNumber,
    driverFirstName: 'Demo',
    driverLastName: `Driver ${startNumber}`,
  });
  assert.equal(status, 201, JSON.stringify(body));
  startNumbers.push(startNumber);
}
async function assertEntries() {
  const { body } = await api('/entries');
  assert.deepEqual(
    body.map((entry) => entry.startNumber).sort((a, b) => a - b),
    startNumbers,
  );
}

async function main() {
  await startGithub();
  // Its trial takes long enough to be killed in it.
  const slowTrial = `if (process.env.RALLY_GATE_TRIAL)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  ${patched(NEWER)}`;
  const packages = {
    [INSTALLED]: archive(temp, INSTALLED),
    [NEW]: archive(temp, NEW),
    [NEWER]: archive(temp, NEWER, slowTrial),
    [BROKEN]: archive(temp, BROKEN, 'process.exit(1);'),
  };
  const release = (version) =>
    publish(version, readFileSync(packages[version]));
  let token;

  await step('installs, starts and shows the setup link', async () => {
    ({ address: lan, token } = setupLink(install(packages[INSTALLED])));
    await running(INSTALLED, null);
    assert.equal(show('ActiveState'), 'active');
    assert.equal(show('UnitFileState'), 'enabled');
    const page = await (await fetch(`${lan}/setup/stages`)).text();
    assert.match(page, /<div id="app"/);
  });

  await step('nothing of it is in reach of root', async () => {
    assertNotRoot();
    const changeable = sudo(
      ...['find', CODE_DIR, UNIT, RESET_ADMIN, '!', '-type', 'l'],
      ...['(', '!', '-user', 'root', '-o', '-perm', '/022', ')'],
    );
    assert.equal(changeable, '');
    const commands = readFileSync(UNIT, 'utf8').match(/^Exec.*$/gm);
    assert.deepEqual(commands, [
      `ExecStart=${CODE_DIR}/current/app/node ${CODE_DIR}/current/app/start.js`,
    ]);
    const wrapper = readFileSync(RESET_ADMIN, 'utf8');
    assert.ok(
      !wrapper.replace(`EVENTS_DIR=${DATA_DIR}/events`, '').includes(DATA_DIR),
    );
  });

  await step('password over the setup link, then an event', async () => {
    assert.equal(await phone('/update'), 503); // the lobby: not logged in
    assert.equal(
      await phone('/auth/setup', { token, password: 'first-one' }),
      204,
    );
    assert.equal(await phone('/auth/login', { password: 'first-one' }), 200);
    const event = { name: 'Eifel', date: '2026-01-01' };
    assert.equal(await phone('/event', event), 202);
    await running(INSTALLED, eifel);
    assert.equal(await phone('/auth/devices'), 200);
    await addEntry(1);
  });

  await step('killed: back in the event by itself', async () => {
    await addEntry(2);
    await kill();
    await running(INSTALLED, eifel);
    await assertEntries();
    assert.equal(await phone('/auth/devices'), 200); // still logged in
  });

  await step('update, back in the event', async () => {
    release(NEW);
    await toLobby();
    // The phone's login from before the event, no other.
    assert.equal(await phone('/update'), 200);
    const login = cookie;
    cookie = '';
    assert.equal(await phone('/update'), 503);
    cookie = login;
    await update(NEW);
    await running(NEW, eifel);
    await offersGates(NEW);
    assert.deepEqual(current(), { version: NEW, previous: INSTALLED });
    await assertEntries();
    assertNotRoot();
  });

  await step('update, killed during its trial', async () => {
    await addEntry(3);
    release(NEWER);
    await toLobby();
    await update(NEWER);
    await until('the trial', async () =>
      processes('args').some((args) => args.includes('/versions/1.2.0/')),
    );
    sudo('systemctl', 'kill', '--signal=SIGKILL', SERVICE);
    assert.ok(current().restore, 'killed too late for this test');
    await running(NEWER, eifel);
    assert.deepEqual(current(), { version: NEWER, previous: NEW });
    await assertEntries();
  });

  await step("a version that doesn't start is undone", async () => {
    const before = current();
    release(BROKEN);
    await toLobby();
    await update(BROKEN);
    await running(NEWER, eifel);
    assert.deepEqual(current(), before);
    await assertEntries();
    await toLobby();
    assert.equal((await api('/update')).body.notStarted, BROKEN);
  });

  let copy;
  await step('going back, into the copy of the event', async () => {
    assert.equal((await api('/update/back', {})).status, 202);
    const { notOpened } = await until('the refusal', async () => {
      const { body } = await api('/event');
      return body.notOpened && body;
    });
    await running(NEW, null);
    copy = notOpened.params.copy;
    await api('/event/open-copy', { file: eifel });
    await running(NEW, copy);
    await assertEntries();
  });

  await step('rally-gate-reset-admin gives a new setup link', async () => {
    ({ token } = setupLink(
      execFileSync('rally-gate-reset-admin', { encoding: 'utf8' }),
    ));
    assert.equal(await phone('/auth/devices'), 401); // logged out with it
    assert.equal(await phone('/auth/login', { password: 'first-one' }), 401);
    assert.equal(
      await phone('/auth/setup', { token, password: 'second-one' }),
      204,
    );
    assert.equal(await phone('/auth/login', { password: 'second-one' }), 200);
  });

  await step('installing again keeps events and password', async () => {
    // The same package under the newer version an update brought, then a newer one.
    for (const [version, runs] of [
      [INSTALLED, NEW],
      [NEWER, NEWER],
    ]) {
      assert.doesNotMatch(install(packages[version]), /setup=/);
      await running(runs, copy);
      await assertEntries();
      assert.equal(await phone('/auth/devices'), 200); // still logged in
      assert.equal(await phone('/auth/login', { password: 'second-one' }), 200);
      const { body } = await api('/event');
      const files = body.events.map(({ file }) => file).sort();
      assert.deepEqual(files, [copy, eifel].sort());
    }
  });

  await step('stopping it is no failure', async () => {
    sudo('systemctl', 'stop', SERVICE);
    assert.equal(show('ActiveState'), 'inactive');
    assert.equal(show('Result'), 'success');
  });
}

main()
  .then(
    () => console.log('The server on a Pi installs, survives and updates'),
    (err) => {
      const args = ['journalctl', '-u', SERVICE, '-n', '200', '--no-pager'];
      spawnSync('sudo', args, { stdio: 'inherit' });
      console.error(err);
      process.exitCode = 1;
    },
  )
  .finally(async () => {
    stopGithub();
    await rm(temp, { recursive: true, force: true });
  });
