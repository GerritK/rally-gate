// Automatic test rig: the real rally-server and real gate-agents, with the
// faults of a rally field injected between them. No hardware, about a minute.
// Usage: npm run test:rig   (after building shared, rally-server and gate)
// Own ports, a throwaway event and no mDNS: safe next to a running server.
const assert = require('assert/strict');
const { spawn } = require('child_process');
const { randomBytes, randomUUID } = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const mqtt = require('mqtt');

const ROOT = path.resolve(__dirname, '..');
const PORT = 58430;
const MQTT_PORT = 58431;
const API = `http://127.0.0.1:${PORT}/api`;
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rally-gate-rig-'));
const GATES = ['START_A', 'FINISH_A', 'STALL', 'SKEWED', 'JUST_SET', 'LOCKED_OUT', 'LATE'];

const children = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A child process whose output is kept for the report of a failed run. */
function run(name, script, env) {
  const child = spawn(process.execPath, [path.join(ROOT, script)], {
    cwd: DIR,
    env: { ...process.env, ...env },
  });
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

async function call(method, url, body) {
  const res = await fetch(API + url, {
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
function link() {
  const pairs = new Set();
  let up = true;
  const server = net.createServer((gate) => {
    if (!up) return gate.destroy();
    const broker = net.connect(MQTT_PORT, '127.0.0.1');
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
      (await call('GET', `/events?gateId=${gateId}`)).sort((a, b) =>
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
      const records = await call('GET', '/events?gateId=LATE');
      assert.deepEqual(
        records.map((r) => r.clockCorrectionMs),
        [0],
      );
    },
};

const keys = Object.fromEntries(
  GATES.map((id) => [id, randomBytes(32).toString('hex')]),
);

async function main() {
  // Paired beforehand, so every agent logs in the way it does at an event.
  fs.writeFileSync(path.join(DIR, 'gate-keys.json'), JSON.stringify({ keys }));
  for (const [id, key] of Object.entries(keys)) {
    fs.mkdirSync(path.join(DIR, id));
    fs.writeFileSync(path.join(DIR, id, 'gate.key'), key);
  }
  const server = run('server', 'apps/rally-server/dist/main.js', {
    DB_TYPE: 'sqlite',
    DB_PATH: path.join(DIR, 'rig.sqlite'),
    CONFIG_DIR: DIR,
    PORT: String(PORT),
    MQTT_PORT: String(MQTT_PORT),
    NTP_PORT: '58432',
    MDNS_DISABLE: '1',
    GATES_AUTO_ACCEPT: '',
    OPEN_BROWSER: '0',
  });
  await until('the server', () => {
    if (server.exitCode !== null) throw new Error('rally-server exited');
    return fetch(`${API}/stages`).then(
      () => true,
      () => false,
    );
  });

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
