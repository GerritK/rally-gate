// Automatic test rig: the real rally-server and real gate-agents, with the
// faults of a rally field injected between them. No hardware, about a minute.
// Usage: npm run test:rig   (after building shared, rally-server and gate)
// Own ports, a throwaway event and no mDNS: safe next to a running server.
const assert = require('assert/strict');
const { execFile, spawn } = require('child_process');
const { randomBytes, randomUUID } = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const Database = require('better-sqlite3');
const mqtt = require('mqtt');
const { canRunPi, createPi } = require('./test-rig-pi.js');

const ROOT = path.resolve(__dirname, '..');
const PORT = 58430;
const MQTT_PORT = 58431;
const API = `http://127.0.0.1:${PORT}/api`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rally-gate-rig-'));
const GATES = [
  'START_A',
  'FINISH_A',
  'STALL',
  'SKEWED',
  'JUST_SET',
  'LOCKED_OUT',
  'LATE',
  'SWITCH_1',
  'SWITCH_2',
];

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A child process whose output is kept for the report of a failed run. */
function launch(name, command, args, options) {
  const child = spawn(command, args, options);
  children.add(child);
  child.log = '';
  child.on('exit', () => children.delete(child));
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (d) => {
      child.log += d;
      fs.appendFileSync(path.join(DIR, `${name}.log`), d);
    });
  return child;
}

const run = (name, script, env, cwd = DIR) =>
  launch(name, process.execPath, [path.join(ROOT, script)], {
    cwd,
    env: { ...process.env, ...env },
  });

async function call(method, url, body, api = API) {
  const res = await fetch(api + url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

async function until(what, check, timeoutMs = 20_000) {
  const end = performance.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (performance.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
}

/** The Wi-Fi between one gate and the server. */
function link(brokerPort = MQTT_PORT) {
  const pairs = new Set();
  let up = true;
  const server = net.createServer((gate) => {
    if (!up) return gate.destroy();
    const broker = net.connect(brokerPort, '127.0.0.1');
    const pair = { gate, broker, dead: false };
    pairs.add(pair);
    const wire = (from, to) => {
      from.on('data', (d) => pair.dead || to.write(d));
      from.on('error', () => undefined);
      from.on('close', () => {
        to.destroy();
        pairs.delete(pair);
      });
    };
    wire(gate, broker);
    wire(broker, gate);
  });
  return {
    listen: () =>
      new Promise((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve(server.address().port)),
      ),
    cut() {
      up = false;
      for (const { gate } of pairs) gate.destroy();
    },
    restore: () => (up = true),
    /** Out of range: nothing gets through, and nobody is told. */
    stall: () => pairs.forEach((pair) => (pair.dead = true)),
    close: () => {
      server.close();
      for (const { gate } of pairs) gate.destroy();
    },
  };
}

// Loaded into an agent to make its clock wrong, and set right after a while or
// once SKEW_UNTIL_FILE exists.
const SKEW = path.join(DIR, 'skew.js');
fs.writeFileSync(
  SKEW,
  `const RealDate = Date;
const { existsSync } = require('fs');
const { SKEW_MS, SKEW_FOR_MS, SKEW_UNTIL_FILE } = process.env;
let set = false;
const skew = () => {
  set ||= SKEW_UNTIL_FILE ? existsSync(SKEW_UNTIL_FILE) : performance.now() >= +SKEW_FOR_MS;
  return set ? 0 : +SKEW_MS;
};
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [RealDate.now() + skew()])); }
  static now() { return RealDate.now() + skew(); }
};`,
);

const links = [];
async function gate(gateId, wifi = link()) {
  links.push(wifi);
  const port = await wifi.listen();
  const dir = path.join(DIR, gateId);
  return {
    wifi,
    /** Passings of `transponder`, one every `intervalMs`; none without it. */
    start: (transponder, intervalMs, env = {}) => {
      const agent = run(gateId, 'apps/gate/dist/agent/main.js', {
        GATE_ID: gateId,
        GATE_CONFIG_FILE: path.join(dir, 'gate.env'),
        MQTT_HOST: '127.0.0.1',
        MQTT_PORT: String(port),
        ADAPTER: 'simulated',
        TRANSPONDERS: transponder,
        SIMULATE_INTERVAL_MS: intervalMs ? String(intervalMs) : '',
        // Out of reach: this machine's own chrony, which would vouch for the
        // skewed clock, and which an agent tells to look up its server again.
        PATH: DIR,
        ...env,
      });
      /** Each passing: the time the gate gave it, and when it really was. */
      agent.passings = [];
      let rest = '';
      agent.stdout.on('data', (d) => {
        const lines = (rest + d).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          const at = /detection for transponder \S+ at (\S+)/.exec(line);
          if (at) agent.passings.push({ gate: at[1], real: Date.now() });
        }
      });
      return agent;
    },
    records: async () =>
      (await call('GET', `/detections?gateId=${gateId}`)).sort((a, b) =>
        a.eventId < b.eventId ? -1 : 1,
      ),
    /** What the gate still has on disk. */
    waiting: () => fs.readdirSync(path.join(dir, 'outbox')).length,
  };
}

/** No SIGTERM: a power cut gives no chance to tidy up either. */
async function kill(agent) {
  const exited = new Promise((resolve) => agent.once('exit', resolve));
  agent.kill('SIGKILL');
  await exited;
}

const effectiveMs = (record) =>
  Date.parse(record.timestampGate) + record.clockCorrectionMs;

function assertTimes(records, passings) {
  assert.equal(records.length, passings.length);
  records.forEach((record, i) => {
    const offMs = effectiveMs(record) - passings[i].real;
    assert.ok(Math.abs(offMs) < 500, `passing ${i} is ${offMs} ms off`);
  });
}

const scenarios = {
  'Wi-Fi down, finish gate loses power, then both return: the stage time is right':
    async () => {
      const start = await gate('START_A');
      const finish = await gate('FINISH_A');
      const starter = start.start('1', 1000);
      await until('the start', async () => (await start.records())[0]);
      await kill(starter);

      const before = finish.start('1');
      await until('the finish gate', () => before.log.includes('connected'));
      await kill(before);
      finish.wifi.cut();
      const offline = finish.start('1', 1000);
      await until('passings offline', () => offline.passings.length >= 3);
      await kill(offline);
      assert.equal((await finish.records()).length, 0);
      assert.equal(finish.waiting(), offline.passings.length);

      finish.wifi.restore();
      const back = finish.start('1');
      await until('an empty outbox', () => finish.waiting() === 0);
      await kill(back);

      assert.deepEqual(
        (await finish.records()).map((r) => r.timestampGate),
        offline.passings.map((p) => p.gate),
      );
      const [run, ...others] = await call('GET', '/stage-runs?stageId=A');
      assert.equal(others.length, 0);
      assert.equal(
        run.durationMs,
        Date.parse(offline.passings[0].gate) -
          Date.parse(starter.passings[0].gate),
      );
    },

  'Wi-Fi goes silent without a word: noticed, and nothing is lost':
    async () => {
      const stall = await gate('STALL');
      const agent = stall.start('2', 1000);
      await until('a first passing', async () => (await stall.records())[0]);
      stall.wifi.stall();
      await until(
        'the reconnect',
        () => agent.log.split('connected to broker').length > 2,
        40_000,
      );
      await sleep(3000);
      // Taken before the records: later passings may still be on their way.
      const passed = agent.passings.slice(0, -2);
      const records = await stall.records();
      assertTimes(records.slice(0, passed.length), passed);
    },

  'clock 30 s behind, then set while passings come in: every time is right':
    async () => {
      const skewed = await gate('SKEWED');
      const agent = skewed.start('3', 500, {
        NODE_OPTIONS: `--require "${SKEW.replaceAll('\\', '/')}"`,
        SKEW_MS: '-30000',
        SKEW_FOR_MS: '5000',
      });
      await until('passings', () => agent.passings.length >= 14);
      await kill(agent);
      const back = skewed.start('3');
      await until('an empty outbox', () => skewed.waiting() === 0);
      await kill(back);

      const records = await skewed.records();
      assertTimes(records, agent.passings);
      assert.ok(records.some((r) => r.clockCorrectionMs !== 0));
      assert.ok(records.some((r) => r.clockCorrectionMs === 0));
    },

  'clock set in the second after the connect: every time is right':
    async () => {
      const justSet = await gate('JUST_SET');
      const file = path.join(DIR, 'just-set');
      const agent = justSet.start('6', 300, {
        NODE_OPTIONS: `--require "${SKEW.replaceAll('\\', '/')}"`,
        SKEW_MS: '-30000',
        SKEW_UNTIL_FILE: file,
      });
      await until('the connect', () => agent.log.includes('connected to'));
      // Its heartbeat is out, the passings behind it are still held back.
      await sleep(400);
      fs.writeFileSync(file, '');
      const passings = agent.passings.length;
      await until('more', () => agent.passings.length >= passings + 10);
      await kill(agent);
      const back = justSet.start('6');
      await until('an empty outbox', () => justSet.waiting() === 0);
      await kill(back);
      assertTimes(await justSet.records(), agent.passings);
    },

  'clock 2 h behind, refused until it is set: the passings before get their time':
    async () => {
      const locked = await gate('LOCKED_OUT');
      const agent = locked.start('4', 1000, {
        NODE_OPTIONS: `--require "${SKEW.replaceAll('\\', '/')}"`,
        SKEW_MS: String(-2 * 3_600_000),
        SKEW_FOR_MS: '5000',
      });
      await until('the refusal', () => agent.log.includes('server refused'));
      await until('the connect', () => agent.log.includes('connected to'));
      await sleep(3000);
      const passed = agent.passings.slice(0, -2);
      const early = passed.filter((p) => p.real - Date.parse(p.gate) > 60_000);
      assert.ok(early.length >= 2);
      assertTimes((await locked.records()).slice(0, passed.length), passed);
    },

  'heartbeat 15 s late from a gate in sync: its times are left alone':
    async () => {
      const client = mqtt.connect(`mqtt://127.0.0.1:${MQTT_PORT}`, {
        clientId: 'LATE',
        username: 'LATE',
        password: `key:${keys.LATE}`,
      });
      try {
        await new Promise((resolve, reject) => {
          client.once('connect', resolve);
          client.once('error', reject);
        });
        const publish = (kind, body) =>
          client.publishAsync(
            `rally/gates/LATE/${kind}`,
            JSON.stringify(body),
            {
              qos: 1,
            },
          );
        await publish('heartbeat', {
          sentAt: new Date(Date.now() - 15_000).toISOString(),
          ntpSynced: true,
          ntpOffsetMs: 0.4,
        });
        await publish('detections', {
          eventId: randomUUID(),
          gateId: 'LATE',
          transponderId: '5',
          timestampGate: new Date().toISOString(),
          source: 'rig',
        });
      } finally {
        client.end(true);
      }
      const records = await call('GET', '/detections?gateId=LATE');
      assert.deepEqual(
        records.map((r) => r.clockCorrectionMs),
        [0],
      );
    },
};

const keys = Object.fromEntries(
  GATES.map((id) => [id, randomBytes(32).toString('hex')]),
);

/** On `port` and the two after it; `dir` holds the event and the gates' keys. */
async function startServer(name, dir, port, env = {}) {
  const vars = {
    DB_PATH: path.join(dir, 'rig.sqlite'),
    PORT: String(port),
    MQTT_PORT: String(port + 1),
    NTP_PORT: String(port + 2),
    MDNS_DISABLE: '1',
    GATES_AUTO_ACCEPT: '',
    OPEN_BROWSER: '0',
    ...env,
  };
  const server = run(name, 'apps/rally-server/dist/main.js', vars, dir);
  await until('the server', () => {
    if (server.exitCode !== null) throw new Error('rally-server exited');
    return fetch(`http://127.0.0.1:${port}/api/stages`).then(
      () => true,
      () => false,
    );
  });
  return server;
}

/** A server that starts in the lobby, as start.js starts it. */
async function startLobby(name, port, env = {}) {
  const dir = path.join(DIR, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'gate-keys.json'), JSON.stringify({ keys }));
  const server = await startServer(name, dir, port, {
    DB_PATH: '',
    EVENTS_DIR: dir,
    LOBBY: '1',
    ...env,
  });
  return { api: `http://127.0.0.1:${port}/api`, dir, server };
}

/** Its own server: the others need theirs to stay in one event. */
async function switchEvents() {
  const { api, dir, server } = await startLobby('switching', 58450, {
    NO_SCREEN: '1',
    RALLY_GATE_NOT_STARTED: 'v9.9.9',
  });
  const notStarted = async () =>
    (await call('GET', '/update', null, api)).notStarted;
  assert.equal(await notStarted(), 'v9.9.9');

  const gates = await Promise.all(
    ['SWITCH_1', 'SWITCH_2'].map((id) => gate(id, link(58451))),
  );
  const agents = gates.map((g) => g.start('7', 250));

  /** What was open from when on. */
  const opened = [];
  const switchTo = async (url, body) => {
    // An open page must not keep the old event from closing.
    const page = await fetch(`${api}/live`).catch(() => null);
    const askedAt = Date.now();
    const { file } = await call('POST', url, body, api);
    await until(`${file} to be open`, () =>
      call('GET', '/event', null, api).then(
        (event) => event.file === file,
        () => false,
      ),
    );
    await page?.body?.cancel().catch(() => undefined);
    opened.push({ file, askedAt, openAt: Date.now() });
    // Until both gates are back and have sent what they kept meanwhile.
    await until('detections from both gates', async () => {
      const all = await Promise.all(
        gates.map((_, i) =>
          call('GET', `/detections?gateId=SWITCH_${i + 1}`, null, api),
        ),
      );
      return all.every((records) => records.length >= 8);
    });
    return file;
  };
  const first = await switchTo('/event', { name: 'One', date: '2026-01-01' });
  await switchTo('/event', { name: 'Two', date: '2026-01-02' });
  const third = await switchTo('/event', { name: 'Three', date: '2026-01-03' });

  // Closed with the gates connected: they keep their passings until it is open
  // again. Not while a stage is active.
  await call('POST', '/stages', { id: 'A', name: 'A', stageNumber: 1 }, api);
  await call('POST', '/rally-info/start', null, api);
  await call('POST', '/stages/A/activate', null, api);
  await assert.rejects(
    call('POST', '/event/close', null, api),
    /409.*closeStageBeforeSwitch/,
  );
  await call('POST', '/stages/A/close', null, api);
  await call('POST', '/event/close', null, api);
  const inLobby = (event) => event.file === null && event;
  const { events } = await until('the lobby', () =>
    call('GET', '/event', null, api).then(inLobby, () => false),
  );
  assert.deepEqual(
    events.map(({ name, date }) => `${date} ${name}`),
    ['2026-01-03 Three', '2026-01-02 Two', '2026-01-01 One'],
  );
  // Dropped once an event was opened.
  assert.equal(await notStarted(), null);
  await assert.rejects(call('GET', '/entries', null, api), /404|503/);
  await until('passings kept on both gates', () =>
    gates.every((g) => g.waiting() >= 3),
  );
  await call('POST', '/event/open', { file: third }, api);
  await until('the closed event again', () =>
    call('GET', '/event', null, api).then(
      (event) => event.file === third,
      () => false,
    ),
  );

  await Promise.all(agents.map(kill));
  const rest = gates.map((g) => g.start('7'));
  await until('empty outboxes', () => gates.every((g) => g.waiting() === 0));
  await Promise.all(rest.map(kill));
  // Back in an old event: it still has its own, and opens like a new one.
  await call('POST', '/event/open', { file: first }, api);
  await until('the first event again', () =>
    call('GET', '/event', null, api).then(
      (event) => event.file === first,
      () => false,
    ),
  );
  assert.equal(server.exitCode, null);
  await kill(server);

  const stored = opened.flatMap(({ file }, event) => {
    const db = new Database(path.join(dir, file));
    const rows = db
      .prepare('SELECT gateId, rawPayload FROM detection_event_record')
      .all();
    db.close();
    return rows.map(({ gateId, rawPayload }) => ({
      event,
      passing: `${gateId} ${JSON.parse(rawPayload).timestampGate}`,
    }));
  });
  const passings = agents.flatMap((agent, i) =>
    agent.passings.map((p) => ({ ...p, passing: `SWITCH_${i + 1} ${p.gate}` })),
  );
  const found = stored.map((s) => s.passing);
  assert.equal(new Set(found).size, found.length, 'one is in two events');
  // One more may be stored: the kill can come between the outbox and the log.
  for (const { passing, real } of passings) {
    const event = stored.find((s) => s.passing === passing)?.event;
    assert.notEqual(event, undefined, `${passing} is lost`);
    const next = opened[event + 1];
    // Before the first event there is only the lobby; a passing just before a
    // switch may still have been on its way.
    const from = event ? opened[event].askedAt - 500 : 0;
    assert.ok(
      real >= from && real <= (next?.openAt ?? Infinity),
      `${passing} is in ${opened[event].file}`,
    );
  }
}

/** The lobby holds no MQTT port, so another program can take it. */
async function failedSwitch() {
  const { api, server } = await startLobby('failing', 58460);
  const other = net.createServer().listen(58461);
  try {
    await call('POST', '/event', { name: 'One', date: '2026-01-01' }, api);
    await until('the end of the server', () => server.exitCode !== null);
    assert.equal(server.exitCode, 1);
  } finally {
    other.close();
  }
}

/**
 * Its own server, since gates update only while no stage is active. The one
 * version, the accepted key and the gates' port are this build's constants, so
 * they are changed in memory: no setting may do that in the field.
 */
async function updatePackagedGate() {
  const port = 58440;
  const dir = path.join(DIR, 'updates');
  const key = randomBytes(32).toString('hex');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'gate-keys.json'),
    JSON.stringify({ keys: { PACKAGED: key } }),
  );
  await promisify(execFile)(process.execPath, [
    path.join(__dirname, 'package-gate.js'),
  ]);
  const pi = await createPi({
    dir,
    gateId: 'PACKAGED',
    key,
    mqttPort: port + 1,
    launch,
    kill,
  });
  try {
    const preload = path.join(dir, 'server.js');
    fs.writeFileSync(
      preload,
      // Resolved like the server's own import, or it changes another copy.
      `const shared = (file) => require(${JSON.stringify(path.join(ROOT, 'node_modules/@rally-gate/shared/dist/'))} + file);
shared('version').VERSION = 'v0.2.0';
shared('gate-heartbeat').GATE_CONFIG_PORT = ${pi.configPort};
shared('gate-update').GATE_UPDATE_TIMEOUT_MS = 45_000;
shared('release-signature').RELEASE_PUBLIC_KEYS.push(${JSON.stringify(pi.publicKey)});
// Where the package has the server, once node has found the real one.
setImmediate(() => (process.argv[1] = ${JSON.stringify(path.join(dir, 'app/server/dist/main.js'))}));
`,
    );
    const gatesDir = path.join(dir, 'app/gates');
    const server = await startServer('update-server', dir, port, {
      NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"`,
    });
    const api = `http://127.0.0.1:${port}/api`;
    const reports = (version) => async () =>
      (await call('GET', '/gates', null, api)).some(
        (g) => g.id === 'PACKAGED' && g.version === version,
      );
    /** What became of it, once the server and the Pi are both through. */
    const update = async () => {
      const started = await call('POST', '/gate-updates', null, api);
      assert.equal(started.running, true, JSON.stringify(started));
      const { gates } = await until(
        'the end of the update',
        async () => {
          const state = await call('GET', '/gate-updates', null, api);
          return !state.running && !pi.updating() && state;
        },
        90_000,
      );
      assert.equal(pi.pending(), false);
      return gates[0];
    };

    await pi.install('v0.1.0');
    await until('the installed gate', reports('v0.1.0'));

    await pi.release('v0.2.0', gatesDir, { broken: true });
    assert.deepEqual(await update(), {
      gateId: 'PACKAGED',
      status: 'failed',
      error: 'timeout',
    });
    // Tried and undone, not just refused.
    assert.match(pi.updateLog(), /going back to 0\.1\.0\s+running 0\.1\.0/);
    assert.equal(await pi.current(), '0.1.0');
    assert.deepEqual(pi.versions(), ['0.1.0']);
    await until('the old version again', reports('v0.1.0'));

    await pi.release('v0.2.0', gatesDir);
    assert.deepEqual(await update(), { gateId: 'PACKAGED', status: 'updated' });
    assert.equal(await pi.current(), '0.2.0');
    assert.deepEqual(pi.versions(), ['0.1.0', '0.2.0']);
    assert.ok(await reports('v0.2.0')());

    // "Update from file", with no server to log in to.
    await pi.release('v0.3.0', gatesDir);
    const file = await fetch(`${api}/gate-updates/PACKAGED/file`);
    assert.equal(file.status, 200);
    const body = await file.arrayBuffer();
    await kill(server);
    await until('the lost connection', () => !pi.connected());
    const page = `http://127.0.0.1:${pi.configPort}`;
    const sent = await fetch(`${page}/api/update`, { method: 'POST', body });
    assert.deepEqual(await sent.json(), { started: true });
    await until('the new version', () =>
      fetch(`${page}/api/status`).then(
        async (res) => (await res.json()).version === 'v0.3.0',
        () => false,
      ),
    );
    // An open page asks for the status by itself: that proves nothing.
    for (let i = 0; i < 5; i++) {
      await sleep(300);
      await (await fetch(`${page}/api/status`)).text();
    }
    assert.ok(pi.pending() && pi.updating());
    assert.equal((await fetch(page)).status, 200);
    await until('the end of the update', () => !pi.updating());
    assert.equal(pi.pending(), false);
    assert.equal(await pi.current(), '0.3.0');
  } finally {
    pi.close();
  }
}

scenarios[
  'switching events and closing one with gates connected: they come back, every passing is in the event it belongs to'
] = switchEvents;
scenarios[
  'an event that cannot be opened after a switch: the server ends, not half of it stays'
] = failedSwitch;

if (canRunPi) {
  scenarios[
    'gate update from the server: a version that does not start is undone, the next one runs, a file works without a server'
  ] = updatePackagedGate;
} else {
  console.log('- gate update: skipped, on Windows it needs Git Bash');
}

async function main() {
  // Paired beforehand, so every agent logs in the way it does at an event.
  fs.writeFileSync(path.join(DIR, 'gate-keys.json'), JSON.stringify({ keys }));
  for (const [id, key] of Object.entries(keys)) {
    fs.mkdirSync(path.join(DIR, id));
    fs.writeFileSync(path.join(DIR, id, 'gate.key'), key);
  }
  await startServer('server', DIR, PORT);

  await call('POST', '/stages', { id: 'A', name: 'A', stageNumber: 1 });
  for (const [gateId, role] of [
    ['START_A', 'stage_start'],
    ['FINISH_A', 'stage_finish'],
  ]) {
    await call('PUT', `/gates/${gateId}`, { name: gateId });
    await call('POST', '/gate-assignments', { gateId, stageId: 'A', role });
  }
  await call('POST', '/entries', {
    startNumber: 1,
    driverFirstName: 'Rig',
    transponders: [{ kind: 'RC', identifier: '1' }],
  });
  await call('POST', '/rally-info/start');
  await call('POST', '/stages/A/activate');

  // At once: each has its own gates, and most of the time is waiting.
  const results = await Promise.allSettled(
    Object.values(scenarios).map((scenario) => scenario()),
  );
  results.forEach(({ status, reason }, i) => {
    console.log(
      `${status === 'fulfilled' ? '✔' : '✖'} ${Object.keys(scenarios)[i]}`,
    );
    if (reason) console.error(reason);
  });
  return results.every((r) => r.status === 'fulfilled');
}

main()
  .catch((err) => {
    console.error(err);
    return false;
  })
  .then(async (ok) => {
    links.forEach((wifi) => wifi.close());
    await Promise.all([...children].map(kill));
    if (ok) fs.rmSync(DIR, { recursive: true, force: true });
    else console.error(`logs: ${DIR}`);
    process.exit(ok ? 0 : 1);
  });
