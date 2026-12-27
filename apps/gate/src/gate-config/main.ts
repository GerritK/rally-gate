import { GATE_CONFIG_PORT, parseTracking, VERSION } from '@rally-gate/shared';
import express from 'express';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { statfs } from 'fs/promises';
import { createServer } from 'http';
import { uptime } from 'os';
import { dirname, join } from 'path';
import { readSystemLevel } from '../agent/board';
import { fieldDescriptors, GateConfig, isFieldName, validate } from '../fields';
import {
  GATE_KEY_PATH,
  OUTBOX_DIR,
  PAGE_OPENED_FILE,
  SERVER_REACHED_FILE,
  UPDATE_FILE,
  UPDATE_PENDING_FILE,
} from '../paths';
import { receiveUpdate, refusalStatus } from '../update/update-package';
import {
  newSession,
  POWER_ON_WINDOW_MS,
  SESSION_COOKIE,
  SESSION_LIFETIME_MS,
  validPass,
  validSession,
} from './access';
import { readConfig, writeConfig } from './config-file';
import { readDecoderStatus } from './decoder-status';
import { parseDeviceStatus, parseWifiList, validateWifi } from './network';
import {
  agentActive,
  applyTimeSource,
  clockTracking,
  clockTrackingCsv,
  networkStatus,
  powerOff,
  recentLog,
  restartAgent,
  resetWifi,
  startUpdate,
  updateActive,
  wifiJoin,
  wifiScan,
} from './system';

const PORT = Number(process.env.GATE_CONFIG_PORT ?? GATE_CONFIG_PORT);

// NetworkManager's address for a shared connection, the gate's own hotspot
// (install-gate-pi.sh).
const HOTSPOT_ADDRESS = '10.42.0.1';
const LOOPBACK = new Set(['127.0.0.1', '::1']);

let gateKey: string | null = null;
/** The agent creates it on its first start; until then nothing can open a session. */
function readGateKey(): string | null {
  try {
    gateKey ??= readFileSync(GATE_KEY_PATH, 'utf8').trim();
  } catch {
    // Not created yet.
  }
  return gateKey;
}

let powerOnWindowClosed = false;
/** Latched: the agent's runtime directory, and the marker with it, goes when the agent restarts. */
function powerOnWindowOpen(): boolean {
  powerOnWindowClosed ||=
    uptime() * 1000 > POWER_ON_WINDOW_MS || existsSync(SERVER_REACHED_FILE);
  return !powerOnWindowClosed;
}

function cookieValue(req: express.Request, name: string): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return '';
}

const app = express();

/**
 * Who may change anything (`docs/auth.md` "gate-config"): the gate's own
 * hotspot, the gate itself, anyone in the power-on window, and on the rally
 * Wi-Fi a session opened with the server's pass (`?t=`). Everyone else reads
 * the status and gets 403 for every change.
 */
app.use((req, res, next) => {
  const key = readGateKey();
  const pass = typeof req.query.t === 'string' ? req.query.t : '';
  const local = (req.socket.localAddress ?? '').replace(/^::ffff:/, '');
  const remote = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const session = !!key && validSession(key, cookieValue(req, SESSION_COOKIE));
  const unlocked =
    session ||
    local === HOTSPOT_ADDRESS ||
    LOOPBACK.has(remote) ||
    powerOnWindowOpen() ||
    (!!key && validPass(key, readConfig().GATE_ID ?? '', pass));
  // Also in the window and on the hotspot, so the hour outlasts both.
  if (unlocked && key && !session) {
    res.cookie(SESSION_COOKIE, newSession(key), {
      maxAge: SESSION_LIFETIME_MS,
      httpOnly: true,
      sameSite: 'strict',
    });
  }
  // The pass sits in the address bar otherwise.
  if (pass && req.method === 'GET' && !req.path.startsWith('/api/')) {
    res.redirect(req.path);
    return;
  }
  if (!unlocked && req.method !== 'GET') {
    // After the body: closing on a sender mid-way would lose the answer.
    req.on('end', () => res.status(403).json({ error: 'locked' })).resume();
    return;
  }
  res.locals.unlocked = unlocked;
  next();
});

app.use(express.json({ limit: '16kb' }));

function detectionsWaiting(): boolean {
  try {
    return readdirSync(OUTBOX_DIR).length > 0;
  } catch {
    // The agent never ran.
    return false;
  }
}

let receivingUpdate = false;
/**
 * From the server or from this page, the same body (docs/updates.md "What is
 * sent"). This only stores it; `deploy/rally-gate-update` checks it again as
 * root and installs it.
 */
app.post('/api/update', async (req, res) => {
  const mine = !receivingUpdate;
  receivingUpdate = true;
  try {
    const busy = !mine || (await updateActive());
    const { bavail, bsize } = await statfs(dirname(UPDATE_FILE));
    const refused = await receiveUpdate(
      req,
      {
        version: VERSION,
        systemLevel: readSystemLevel() ?? 0,
        busy,
        detectionsWaiting: detectionsWaiting(),
        freeBytes: bavail * bsize,
      },
      UPDATE_FILE,
    );
    if (refused) {
      res.status(refusalStatus(refused)).json({ error: refused });
      return;
    }
    const start = await startUpdate();
    if (!start.ok) {
      res.status(500).json({ error: 'notStarted', detail: start.output });
      return;
    }
    res.json({ started: true });
  } finally {
    if (mine) receivingUpdate = false;
  }
});

// Field rules travel to the browser so they have exactly one definition; the
// page rebuilds input rules from them rather than restating the grammar in Vue,
// where the two would drift. `validate` is still the boundary and runs on
// every save regardless. Errors go out as codes the page words.
app.get('/api/fields', (_req, res) => {
  res.json(fieldDescriptors());
});

// With the file's own errors: a value typed in by hand that breaks its rule
// keeps the agent stopped, and the page marks that field.
// Locked, without the hotspot password: anyone on the rally Wi-Fi could
// otherwise join the hotspot once the gate falls back to it.
app.get('/api/config', (_req, res) => {
  const values = readConfig();
  const errors = validate(values);
  if (!res.locals.unlocked) delete values.HOTSPOT_PASSWORD;
  res.json({ values, errors });
});

app.put('/api/config', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const errors = validate(body);
  if (Object.keys(errors).length > 0) {
    res.status(400).json({ errors });
    return;
  }

  const config: GateConfig = {};
  for (const [key, value] of Object.entries(body)) {
    if (isFieldName(key) && typeof value === 'string' && value !== '') {
      config[key] = value;
    }
  }

  // A page opened while locked never got it, so it can only send it empty.
  const { HOTSPOT_PASSWORD } = readConfig();
  if (
    !config.HOTSPOT_PASSWORD &&
    !validate({ HOTSPOT_PASSWORD }).HOTSPOT_PASSWORD
  ) {
    config.HOTSPOT_PASSWORD = HOTSPOT_PASSWORD;
  }

  try {
    writeConfig(config);
  } catch (err) {
    res
      .status(500)
      .json({ error: 'writeFailed', detail: (err as Error).message });
    return;
  }

  // Reported, not thrown: the configuration is already saved at this point, so
  // a failed restart must not read as a failed save — the marshal needs to know
  // the value is stored and only the apply step needs retrying.
  const time = config.MQTT_HOST
    ? await applyTimeSource(config.MQTT_HOST)
    : { ok: true, output: 'unchanged' };
  const restart = await restartAgent();

  res.json({ saved: true, restart, time });
});

app.get('/api/status', async (_req, res) => {
  const [agent, clock, clockCsv, log] = await Promise.all([
    agentActive(),
    clockTracking(),
    clockTrackingCsv(),
    recentLog(),
  ]);
  const sync = clockCsv.ok ? (parseTracking(clockCsv.output) ?? null) : null;
  res.json({
    agent,
    clock,
    sync,
    log,
    version: VERSION,
    unlocked: res.locals.unlocked as boolean,
  });
});

// Apart from /api/status because the page polls it every second while
// setting up a loop, and that must not run chronyc and journalctl each time.
app.get('/api/decoder', (_req, res) => {
  res.json(readDecoderStatus());
});

/**
 * Current Wi-Fi state plus what is in range.
 *
 * `available: false` is a real answer, not an error: NetworkManager is absent
 * on a developer machine and on a gate wired by Ethernet, and the page says so
 * for that panel rather than failing — the same per-probe degradation the
 * status endpoint above uses.
 */
app.get('/api/network', async (_req, res) => {
  const [devices, scan] = await Promise.all([networkStatus(), wifiScan()]);
  res.json({
    available: devices.ok,
    wifi: devices.ok
      ? (parseDeviceStatus(devices.output).find((d) => d.type === 'wifi') ??
        null)
      : null,
    networks: scan.ok ? parseWifiList(scan.output) : [],
  });
});

/**
 * Joining drops the hotspot first, so when the marshal is reading this page
 * *over* that hotspot the response can never reach them — that is expected and
 * the page says so, rather than being treated as a failed join. A wrong
 * password leaves the gate on no network at all; the watchdog timer raises the
 * hotspot again within a minute, which is the recovery path by design.
 */
app.post('/api/network', async (req, res) => {
  const body = (req.body ?? {}) as { ssid?: unknown; password?: unknown };
  const errors = validateWifi(body);
  if (Object.keys(errors).length > 0) {
    res.status(400).json({ errors });
    return;
  }
  const result = await wifiJoin(
    String(body.ssid),
    typeof body.password === 'string' ? body.password : '',
  );
  res.json({ joined: result.ok, output: result.output });
});

/** Forgets the saved Wi-Fi and raises the hotspot, e.g. before a gate goes to
 *  an event with a different network, or to test the fallback. */
app.post('/api/network/reset', async (_req, res) => {
  const result = await resetWifi();
  res.json({ started: result.ok, output: result.output });
});

/** Pulling power mid-write can corrupt the SD card, so a gate is shut down
 *  first. `systemctl poweroff` returns once the job is queued, so the reply
 *  usually still makes it out before the network goes down. */
app.post('/api/power-off', async (_req, res) => {
  const result = await powerOff();
  res.json({ started: result.ok, output: result.output });
});

// Serves the built Vue app when it exists. Absent in the dev loop, where Vite
// serves it instead and proxies /api here — same arrangement as rally-server
// and apps/web (see the static-serving note in CLAUDE.md).
const webDist = join(__dirname, '..', '..', 'web', 'dist');
if (existsSync(webDist)) {
  // Without a server, somebody opening the page proves an update: they still
  // reach the gate. Not `/api`, which an open page asks by itself.
  app.get('/', (_req, _res, next) => {
    try {
      if (existsSync(UPDATE_PENDING_FILE)) {
        writeFileSync(PAGE_OPENED_FILE, VERSION);
      }
    } catch (err) {
      console.error('[gate-config] page view not noted', err);
    }
    next();
  });
  app.use(express.static(webDist));
  app.get(/.*/, (_req, res) => res.sendFile(join(webDist, 'index.html')));
}

app.listen(PORT, () => {
  console.log(`[gate-config] listening on ${PORT}`);
  if (!existsSync(webDist)) {
    console.log('[gate-config] no built UI at web/dist — API only');
  }
});

// /run is wiped on boot, so without this a changed MQTT_HOST would only reach
// chrony until the next reboot, then silently revert to the installer's host.
const { MQTT_HOST } = readConfig();
if (MQTT_HOST) {
  void applyTimeSource(MQTT_HOST).then((r) => {
    if (!r.ok) console.error(`[gate-config] time source: ${r.output}`);
  });
}

// Captive portal: on the hotspot every DNS name resolves to the gate (see
// install-gate-pi.sh), so a phone's connectivity probe lands here and the OS
// pops this page open by itself. Unset in the dev loop; the unit sets it to 80.
const CAPTIVE_PORT = process.env.CAPTIVE_PORT;
if (CAPTIVE_PORT) {
  createServer((req, res) => {
    // The address the phone reached us on, not a name: mDNS is not guaranteed
    // inside a captive-portal mini-browser.
    const host = (req.socket.localAddress ?? '').replace(/^::ffff:/, '');
    res.writeHead(302, { Location: `http://${host}:${PORT}/` }).end();
  })
    .on('error', (err) =>
      console.error(`[gate-config] captive redirect off: ${err.message}`),
    )
    .listen(Number(CAPTIVE_PORT));
}
