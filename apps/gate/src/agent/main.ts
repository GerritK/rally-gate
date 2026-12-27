import { rmSync, writeFileSync } from 'fs';
import { SERVER_CONNECTED_FILE, SERVER_REACHED_FILE } from '../paths';
import { createAdapter } from './adapters/create-adapter';
import { Buzzer } from './buzzer';
import { config, invalidSettings } from './config';
import { EXIT_CONFIG_INVALID, EXIT_DECODER_FAILED } from './exit-codes';
import { log } from './log';
import { ClockState, StatusSignals } from './status-signals';
import { readChrony, refreshTimeSource } from './time-sync';
import { Uplink } from './uplink';

if (invalidSettings.length > 0) {
  // Exit rather than run on defaults: a typo in ADAPTER would otherwise run
  // the simulator at an event, timing nothing real.
  log.error(`invalid setting(s) in gate.env: ${invalidSettings.join(', ')}`);
  process.exit(EXIT_CONFIG_INVALID);
}

const adapter = createAdapter();

const buzzer = config.buzzerLine
  ? new Buzzer(config.buzzerLine, config.buzzerStatus)
  : undefined;
void buzzer?.play('powerOn');
// The sound for a decoder that can't run, played as the process leaves: only
// synchronous work runs in `exit`, hence playSync.
process.on('exit', (code) => {
  if (code === EXIT_DECODER_FAILED) {
    buzzer?.playSync('decoderFailed');
  }
});

const state = {
  connected: false,
  decoderRunning: false,
  clock: 'pending' as ClockState,
};

const uplink = new Uplink();
const sendHeartbeat = () =>
  void readChrony().then((sync) => {
    // No reading is not a warning: the dashboard shows it as unknown too.
    state.clock = sync?.ntpSynced === false ? 'bad' : 'ok';
    uplink.publishHeartbeat(sync);
  });
uplink.onHeartbeatDue(sendHeartbeat);
// Before the first connect: whether the clock is set decides what a passing's
// time is worth after a reboot.
sendHeartbeat();
// A clock too far off is refused at login, and chrony gave up on a server that
// wasn't there at boot: without this the gate would stay locked out. Retried
// every 5 s, so throttled, and on the clock that doesn't jump.
let refreshedAt = -Infinity;
uplink.onRefused(() => {
  if (performance.now() - refreshedAt < 30_000) return;
  refreshedAt = performance.now();
  refreshTimeSource();
});
uplink.onConnect(() => {
  state.connected = true;
  refreshTimeSource();
  if (process.env.RUNTIME_DIRECTORY) {
    try {
      writeFileSync(SERVER_REACHED_FILE, '');
      writeFileSync(SERVER_CONNECTED_FILE, '');
    } catch {
      // Only keeps gate-config open up to its 3 minutes, or undoes an update;
      // never worth a crash.
    }
  }
});
uplink.onDisconnect(() => {
  state.connected = false;
  if (process.env.RUNTIME_DIRECTORY) {
    try {
      rmSync(SERVER_CONNECTED_FILE, { force: true });
    } catch {
      // Left behind it only makes an update prove more than it has to.
    }
  }
});
const heartbeatTimer = setInterval(sendHeartbeat, config.heartbeatIntervalMs);

const statusSignals = new StatusSignals();
const statusTimer = setInterval(() => {
  const signal = statusSignals.next(Date.now(), state);
  if (signal) {
    void buzzer?.play(signal);
  }
}, 1000);

void Promise.resolve(
  adapter.start(
    (transponderId, timestamp, metadata) =>
      uplink.publishDetection(transponderId, timestamp, metadata),
    () => buzzer?.beep(),
  ),
).then(() => {
  // The default on a fresh gate, sensing nothing: it must not sound ready.
  state.decoderRunning = config.adapter !== 'simulated';
});

// SIGTERM is what systemd sends on stop/restart; SIGINT is Ctrl+C in dev.
async function shutdown() {
  clearInterval(heartbeatTimer);
  clearInterval(statusTimer);
  await adapter.stop();
  uplink.end();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
