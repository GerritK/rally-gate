import { dirname, join } from 'path';

/** `gate.env`: written by gate-config, the agent unit's `EnvironmentFile=`. */
export const CONFIG_PATH =
  process.env.GATE_CONFIG_FILE ?? '/etc/rally-gate/gate.env';

/**
 * The agent's systemd `RuntimeDirectory=`, which gate-config reads: not
 * `$RUNTIME_DIRECTORY`, since that is gate-config's own one there. Off a Pi
 * systemd gives the agent none, so the agent writes nothing there.
 */
const AGENT_RUNTIME_DIR =
  process.env.AGENT_RUNTIME_DIR ?? '/run/rally-gate-agent';

/** OpenStint's latest status line. */
export const DECODER_STATUS_FILE =
  process.env.OPENSTINT_STATUS_FILE ??
  join(AGENT_RUNTIME_DIR, 'openstint-status');

/**
 * Created once the broker accepted the agent's login; it ends gate-config's
 * power-on window (`docs/auth.md` "gate-config").
 */
export const SERVER_REACHED_FILE = join(AGENT_RUNTIME_DIR, 'server-reached');

/**
 * There only while the agent is logged in, unlike `server-reached`: whether an
 * update has to show a new login (docs/updates.md "Proving itself").
 */
export const SERVER_CONNECTED_FILE = join(
  AGENT_RUNTIME_DIR,
  'server-connected',
);

/**
 * The gate's own key, created by the agent on its first start
 * (`docs/auth.md` "Gates"). Its own file because the installer rewrites
 * gate.env on every update; a new key is a new identity that needs approval.
 */
export const GATE_KEY_PATH =
  process.env.GATE_KEY_FILE ?? join(dirname(CONFIG_PATH), 'gate.key');

/** Detections the server hasn't acknowledged yet, one file each. */
export const OUTBOX_DIR = join(dirname(CONFIG_PATH), 'outbox');

/** What the installer has set up on this Pi (docs/updates.md "On a Pi"). */
export const SYSTEM_LEVEL_FILE = '/opt/rally-gate/system-level';

/**
 * An update gate-config has checked and stored, exactly as it was sent.
 * `deploy/rally-gate-update` takes it from here and trusts none of it.
 */
export const UPDATE_FILE = join(dirname(CONFIG_PATH), 'update.bin');

/** There while an update is on trial; `deploy/rally-gate-update` owns it. */
export const UPDATE_PENDING_FILE = '/opt/rally-gate/update/pending';

/** The version that served its page during that trial. */
export const PAGE_OPENED_FILE = join(dirname(CONFIG_PATH), 'page-opened');
