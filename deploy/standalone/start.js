// Entry point of the standalone package (scripts/package-standalone.js): on
// Windows built into "Rally Gate.exe" as a Node single executable, elsewhere run
// by the bundled node from the launcher script. Runs rally-server as a child
// and starts it again when it exits to switch events or versions: its own server,
// or a newer one an update has put into the program folder
// (docs/deployment-modes.md "Updating"). A launcher stays in use for many
// versions, so what it shares with them can't change: the environment variables,
// RESTART_EXIT_CODE, current.json and the paths in a package.
const { spawn } = require('node:child_process');
const {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} = require('node:fs');
const { rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { connect } = require('node:net');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { isSea } = require('node:sea');
// Bundled in by package-standalone.js, with this package's VERSION.
const { isNewerRelease, VERSION } = require('@rally-gate/shared');

// Keep in step with RESTART_EXIT_CODE in rally-server's event-files.ts.
const RESTART_EXIT_CODE = 75;
/** How long a version that was just switched to has to answer. */
const TRIAL_MS = 60_000;
const windows = process.platform === 'win32';
const port = Number(process.env.PORT ?? 57430);

// Inside the exe, __dirname is the exe's folder, and the exe ignores a script
// argument: it always runs this file, so the child is told by env to be the server.
const serverMain = join(
  isSea() ? join(__dirname, 'app') : __dirname,
  'rally-server/dist/main.js',
);

// The logo's orange and cyan, where the console can show them.
function printBanner() {
  const rgb = (r, g, b) =>
    process.stdout.hasColors?.(2 ** 24)
      ? (s) => `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m`
      : (s) => s;
  const orange = rgb(255, 107, 0);
  const cyan = rgb(0, 211, 242);
  const rally = [
    '██████╗  █████╗ ██╗     ██╗     ██╗   ██╗',
    '██╔══██╗██╔══██╗██║     ██║     ╚██╗ ██╔╝',
    '██████╔╝███████║██║     ██║      ╚████╔╝ ',
    '██╔══██╗██╔══██║██║     ██║       ╚██╔╝  ',
    '██║  ██║██║  ██║███████╗███████╗   ██║   ',
    '╚═╝  ╚═╝╚═╝  ╚═╝╚══════╝╚══════╝   ╚═╝   ',
  ];
  const gate = [
    ' ██████╗  █████╗ ████████╗███████╗',
    '██╔════╝ ██╔══██╗╚══██╔══╝██╔════╝',
    '██║  ███╗███████║   ██║   █████╗',
    '██║   ██║██╔══██║   ██║   ██╔══╝',
    '╚██████╔╝██║  ██║   ██║   ███████╗',
    ' ╚═════╝ ╚═╝  ╚═╝   ╚═╝   ╚══════╝',
  ];
  console.log();
  rally.forEach((row, i) => console.log(`${orange(row)}  ${cyan(gate[i])}`));
  console.log(
    '\nTiming for RC rallies. Close this window to stop the server.\n',
  );
}

// Not in Documents, which OneDrive often syncs.
function programFolder() {
  if (windows) {
    return join(
      process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
      'Rally Gate',
    );
  }
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Rally Gate')
    : join(homedir(), '.local', 'share', 'rally-gate');
}
const programDir = process.env.RALLY_GATE_PROGRAM_DIR || programFolder();
const versionsDir = join(programDir, 'versions');
const currentPath = join(programDir, 'current.json');

/**
 * `{ version, previous?, restore? }`: which version runs and which one "Back
 * to" offers. `restore` is the content to go back to while `version` hasn't
 * proved itself, so an interrupted trial is simply repeated. The server writes it
 * (updates.service.ts), this file only to end a trial.
 */
function readCurrent() {
  try {
    return JSON.parse(readFileSync(currentPath, 'utf8')) ?? {};
  } catch {
    return {}; // none yet, or damaged: our own version runs
  }
}

function writeCurrent(current) {
  try {
    writeFileSync(`${currentPath}.new`, JSON.stringify(current, null, 2), {
      flush: true,
    });
    renameSync(`${currentPath}.new`, currentPath);
  } catch (err) {
    // The trial is repeated on the next start.
    console.error(`Cannot write ${currentPath}: ${err.message}`);
  }
}

const own = {
  version: VERSION,
  command: process.execPath,
  args: isSea() ? [] : [serverMain],
};

/**
 * How to start `version`, null when it isn't there. Older than our own counts as
 * not there, so a package downloaded by hand wins over an old update.
 */
function installed(version) {
  if (version === VERSION) return own;
  // Also keeps anything but a release version out of the path.
  if (!isNewerRelease(version, VERSION)) return null;
  const app = join(versionsDir, version.slice(1), 'app');
  const main = join(app, 'rally-server/dist/main.js');
  const command = windows
    ? join(app, '..', 'Rally Gate.exe')
    : join(app, 'node');
  return existsSync(command) && existsSync(main)
    ? { version, command, args: windows ? [] : [main] }
    : null;
}

async function removeOldVersions({ version, previous }) {
  const keep = [version, previous].map((v) => v?.slice(1));
  const names = existsSync(versionsDir) ? readdirSync(versionsDir) : [];
  for (const name of names.filter((name) => !keep.includes(name))) {
    // Not rmSync: it gives up on a version whose server has only just ended.
    await rm(join(versionsDir, name), {
      recursive: true,
      force: true,
      maxRetries: 10,
    }).catch(() => {}); // only disk space, and the next update tries again
  }
}

/** Whether `/api/version` reports `version` before `exited` or the time is up. */
async function answers(version, exited, ms) {
  let exit;
  void exited.then((result) => (exit = result));
  const end = Date.now() + ms;
  while (!exit && Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/version`, {
        signal: AbortSignal.timeout(2000),
      });
      if ((await res.json()).version === version) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  // Asking for a restart takes a running server and a click.
  return exit?.code === RESTART_EXIT_CODE;
}

function portTaken() {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

async function supervise() {
  process.title = 'Rally Gate - close this window to stop the server';
  if (process.env.NO_SCREEN !== '1') printBanner();
  // Not next to the program: on Windows that is Program Files, which isn't
  // writable, and event files should be somewhere a marshal can find and copy.
  // An explicit DB_PATH pins one file and turns switching off.
  if (!process.env.DB_PATH) {
    process.env.EVENTS_DIR ??= join(homedir(), 'Documents', 'Rally Gate');
    mkdirSync(process.env.EVENTS_DIR, { recursive: true });
  }
  process.env.OPEN_BROWSER ??= '1';
  process.env.LOG_LEVEL ??= 'warn';

  let child;
  let stopping = false;
  // Ctrl+C in the console reaches the server as well; exit after it. Asked to
  // stop, ending is no failure, whatever the server's exit code.
  process.on('SIGINT', () => {
    stopping = true;
  });
  process.on('SIGTERM', () => {
    stopping = true;
    child?.kill('SIGTERM');
  });

  /** Resolves when the server has ended, or could not be started at all. */
  const run = ({ command, args }, env) =>
    new Promise((resolve) => {
      const failed = (err) => {
        console.error(`Cannot start ${command}: ${err.message}`);
        resolve({ code: 1, signal: null });
      };
      try {
        child = spawn(command, args, {
          env: {
            ...process.env,
            ...env,
            RALLY_GATE_SERVER: '1',
            RALLY_GATE_LAUNCHER: VERSION,
            RALLY_GATE_PROGRAM_DIR: programDir,
          },
          stdio: 'inherit',
        });
      } catch (err) {
        // spawn throws for a damaged exe and only emits for a missing one.
        failed(err);
        return;
      }
      child.once('error', failed);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });

  let current = readCurrent();
  let server;
  /** The version that should run but doesn't, for the lobby to say. */
  let notStarted;
  /** Has answered since we started it, so an error later isn't the version's. */
  let works;
  let browserOpen = false;

  const goBack = () => {
    if (current.restore) {
      current = current.restore;
      writeCurrent(current);
      server = installed(current.version) ?? own;
    } else {
      // It did work once: tried again on the next start, current.json stays.
      // Our own one last, in case the previous one doesn't start either.
      const previous = installed(current.previous);
      server =
        previous && previous.version !== server?.version ? previous : own;
    }
    works = server === own;
  };
  const pick = () => {
    server = installed(current.version);
    notStarted = undefined;
    if (server) {
      works = server === own && !current.restore;
      return;
    }
    // Nothing to report when there was no update, or ours is newer.
    if (isNewerRelease(current.version, VERSION)) notStarted = current.version;
    goBack();
  };
  pick();

  // Only the first start asks for the lobby: a restart after a switch goes
  // straight into the chosen event. NO_SCREEN=1 (a Pi, set by its systemd unit)
  // never asks: after a power cut nobody is there to pick the event again. A
  // version on trial always gets it, since no event is open there; without a
  // screen the event follows by itself.
  const noScreen = process.env.NO_SCREEN === '1';
  let lobby = !noScreen;
  for (;;) {
    const trial = !!current.restore;
    const exited = run(server, {
      ...((lobby || trial || (notStarted && !noScreen)) && { LOBBY: '1' }),
      ...(trial && { RALLY_GATE_TRIAL: '1' }),
      ...(notStarted && { RALLY_GATE_NOT_STARTED: notStarted }),
      // The open dashboard reloads itself; no second browser tab.
      ...(browserOpen && { OPEN_BROWSER: '0' }),
    });
    if (!works) {
      works = await answers(
        server.version,
        exited,
        trial ? TRIAL_MS : Infinity,
      );
      if (works) {
        browserOpen = true;
        if (trial) {
          delete current.restore;
          writeCurrent(current);
          await removeOldVersions(current);
          if (noScreen && !stopping) {
            child?.kill('SIGTERM');
            await exited;
            if (!stopping) continue;
          }
        }
      } else {
        child?.kill('SIGKILL');
        await exited;
        // Another program on our port, or a second Rally Gate, stops every version.
        if (!(await portTaken()) && !stopping) {
          console.error(`Version ${server.version} did not start.`);
          notStarted = server.version;
          goBack();
          continue;
        }
      }
    }
    const { code, signal } = await exited;
    if (stopping) process.exit(0);
    if (code === RESTART_EXIT_CODE) {
      browserOpen = true;
      lobby = false;
      notStarted = undefined;
      const next = readCurrent();
      if (next.restore) {
        current = next;
        pick();
      }
    } else if (code && process.stdin.isTTY) {
      // A double-clicked console would vanish with a startup error (port in use, ...).
      console.error(
        '\nRally Gate stopped with an error. Press Enter to close.',
      );
      process.stdin.once('data', () => process.exit(code));
      return;
    } else {
      process.exit(code ?? (signal ? 1 : 0));
    }
  }
}

if (process.env.RALLY_GATE_SERVER) {
  // As node sets it; in the exe it is the exe, and the server finds the gates'
  // files by it.
  process.argv[1] = serverMain;
  // The exe's own require only knows builtins.
  createRequire(process.execPath)(serverMain);
} else {
  void supervise();
}
