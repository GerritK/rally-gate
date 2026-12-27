import { execFile } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { promisify } from 'util';
import type { CommandResult } from './api-types';

const run = promisify(execFile);

/**
 * Every call into the operating system lives here, deliberately.
 *
 * None of it can run on a developer machine — systemd, chrony and
 * NetworkManager are all Pi-only — so isolating it keeps the rest of this
 * service unit-testable and makes the untested surface one small, obvious file
 * rather than a scattering of shell-outs. Treat changes here as changes that
 * only real hardware can verify.
 *
 * `execFile`, never `exec`: arguments are passed as a list rather than through
 * a shell, so a value that reaches one of these cannot become another command.
 * The sudoers rules in deploy/setup-gate-pi.sh permit exactly these commands.
 */
const AGENT_UNIT = 'rally-gate-agent';
const UPDATE_UNIT = 'rally-gate-update';

/** Where chrony picks up dynamically supplied servers; see gate-config-ui.md. */
const CHRONY_SOURCE_DIR = process.env.CHRONY_SOURCE_DIR ?? '/run/chrony-rally';
const NTP_PORT = process.env.NTP_PORT ?? '57432';

async function attempt(
  command: string,
  args: string[],
  timeout = 10_000,
): Promise<CommandResult> {
  try {
    const { stdout } = await run(command, args, { timeout });
    return { ok: true, output: stdout.trim() };
  } catch (err) {
    // Reported rather than thrown: several of these are expected to fail on a
    // gate that is simply not set up that way yet (no chrony, no wifi), and a
    // status page that 500s because one probe failed is worse than one that
    // says "unknown" for that row.
    const e = err as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: (e.stderr || e.stdout || e.message).trim() };
  }
}

export function restartAgent(): Promise<CommandResult> {
  return attempt('sudo', ['systemctl', 'restart', AGENT_UNIT]);
}

/** Beeps first, so a marshal knows when the plug can be pulled; the beep is installed by setup-gate-pi.sh. */
export async function powerOff(): Promise<CommandResult> {
  await attempt('/usr/local/bin/rally-gate-beep', ['shutdown']);
  return attempt('sudo', ['systemctl', 'poweroff']);
}

/** Returns once it runs: the unit restarts gate-config later on. */
export function startUpdate(): Promise<CommandResult> {
  return attempt('sudo', ['systemctl', 'start', UPDATE_UNIT]);
}

/** Installing, or proving an update after a restart of the gate. */
export async function updateActive(): Promise<boolean> {
  // ok as soon as one of them is active.
  const { ok } = await attempt('systemctl', [
    'is-active',
    UPDATE_UNIT,
    `${UPDATE_UNIT}-check`,
  ]);
  return ok;
}

export function agentActive(): Promise<CommandResult> {
  return attempt('systemctl', ['is-active', AGENT_UNIT]);
}

export function clockTracking(): Promise<CommandResult> {
  return attempt('chronyc', ['tracking']);
}

/** The same, as the one CSV line `parseTracking` reads. */
export function clockTrackingCsv(): Promise<CommandResult> {
  return attempt('chronyc', ['-c', 'tracking']);
}

export function recentLog(lines = 20): Promise<CommandResult> {
  return attempt('journalctl', [
    '-u',
    AGENT_UNIT,
    '-n',
    String(lines),
    '--no-pager',
    '--output',
    'short-iso',
  ]);
}

/**
 * Points chrony at whatever rally-server address is now configured.
 *
 * Without this, changing MQTT_HOST leaves the clock synced to the previous
 * host and the gate drifts away from the rest of the rally — silently, since
 * detections keep flowing. See "Clock offset" in docs/architecture.md.
 *
 * Deliberately a sourcedir reload rather than rewriting conf.d and restarting
 * chrony: Debian's default `makestep 1 3` steps the clock on the first updates
 * after a start, and a step mid-stage writes a discontinuity straight into a
 * running StageRun (docs/decoder-adapters.md, "Gate system clock policy").
 * `chronyc reload sources` adds and drops servers without that.
 */
export async function applyTimeSource(host: string): Promise<CommandResult> {
  try {
    mkdirSync(CHRONY_SOURCE_DIR, { recursive: true });
    writeFileSync(
      `${CHRONY_SOURCE_DIR}/rally-server.sources`,
      `server ${host} port ${NTP_PORT} iburst prefer minpoll 4 maxpoll 6\n`,
    );
  } catch (err) {
    return { ok: false, output: (err as Error).message };
  }
  return attempt('sudo', ['chronyc', 'reload', 'sources']);
}

/**
 * Wi-Fi, via a wrapper script rather than a sudoers rule for `nmcli` itself.
 *
 * A wildcard `nmcli *` grant is effectively a root shell for anyone with a
 * session: `nmcli connection import type openvpn file …` runs the
 * `up` script in that file as root, and short of that, full control of routing
 * and DNS on the gate is a man-in-the-middle on the timing path. The wrapper
 * fixes every argument but the SSID and password, so the grant reads "join a
 * network / start the hotspot" instead of "be root" — see
 * docs/gate-config-ui.md, "Applying a change".
 *
 * Reading device state needs no privilege and does not go through it.
 */
const NET_WRAPPER = process.env.NET_WRAPPER ?? '/usr/local/sbin/rally-gate-net';

export function networkStatus(): Promise<CommandResult> {
  return attempt('nmcli', [
    '-t',
    '-f',
    'DEVICE,TYPE,STATE,CONNECTION',
    'device',
    'status',
  ]);
}

/**
 * Through the wrapper although it only reads: unprivileged, nmcli cannot
 * trigger a rescan and returns the stale cache, which on a connected gate is
 * just the current network. The wrapper skips the rescan while the hotspot is
 * up. A forced rescan waits for the scan to finish, hence the longer timeout.
 */
export function wifiScan(): Promise<CommandResult> {
  return attempt('sudo', [NET_WRAPPER, 'scan'], 20_000);
}

export function wifiJoin(
  ssid: string,
  password: string,
): Promise<CommandResult> {
  // Longer than the default: associating, authenticating and picking up a DHCP
  // lease is routinely 10-20s on a busy access point, and the wrapper caps
  // nmcli's own wait at 30s so this never sits on a dead socket.
  return attempt('sudo', [NET_WRAPPER, 'join', ssid, password], 45_000);
}

/**
 * No password argument: the wrapper reads it from gate.env itself, so this
 * grant cannot be used to put the gate on an access point with a password only
 * the caller knows.
 */
export function resetWifi(): Promise<CommandResult> {
  return attempt('sudo', [NET_WRAPPER, 'reset']);
}
