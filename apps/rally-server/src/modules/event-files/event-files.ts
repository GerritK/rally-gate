import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * The exit code that asks `deploy/standalone/start.js` to start the server
 * again. Switching events is a restart, because TypeORM's DataSource is wired
 * into every repository at boot and can't be swapped underneath them. Keep in
 * step with start.js.
 */
export const RESTART_EXIT_CODE = 75;

const EXTENSION = '.rallygate';
const POINTER = 'current.json';
/** A subfolder, so its files never show up as events. */
const BACKUPS = 'Backups';
/** Generous: a rally's file is a few MB. */
export const IMPORT_MAX_BYTES = 100 * 1024 * 1024;
/** SQLite's side files of an event file, deleted with it. */
const SIDE_FILES = ['-wal', '-shm', '-journal'];

export interface EventFile {
  file: string;
  modifiedAt: string;
}

/**
 * The folder of event files, or null when the event is fixed by config:
 * `DB_PATH`, Postgres, or a server not started by the standalone launcher —
 * which is the only thing that restarts it after a switch.
 */
export function eventsDir(): string | null {
  if (process.env.DB_PATH || process.env.DB_TYPE === 'postgres') {
    return null;
  }
  return process.env.EVENTS_DIR || null;
}

/**
 * Whether updates are offered with an event open too, not only in the lobby:
 * nobody passes that on a machine without a screen (a Pi).
 */
export function updatesInEvent(): boolean {
  return !!eventsDir() && process.env.NO_SCREEN === '1';
}

export function listEventFiles(dir: string): EventFile[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(EXTENSION))
    .map((file) => ({
      file,
      modifiedAt: statSync(join(dir, file)).mtime.toISOString(),
    }))
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
}

/**
 * Whether to boot without an event, for the organiser to pick one: asked for
 * by the launcher on the first start only (a restart into a switched event
 * must not stop there), or nothing to open. Never with the event fixed by
 * config.
 */
export function startsInLobby(): boolean {
  const dir = eventsDir();
  return !!dir && (process.env.LOBBY === '1' || !resolveEventFile(dir));
}

/**
 * The pointer's file if it still exists, else the most recently used one —
 * a deleted or hand-edited pointer must never stop the server from starting
 * mid-event. Null for an empty folder.
 */
export function resolveEventFile(dir: string): string | null {
  try {
    const { file } = JSON.parse(readFileSync(join(dir, POINTER), 'utf8')) as {
      file?: unknown;
    };
    if (typeof file === 'string' && isEventFile(dir, file)) {
      return file;
    }
  } catch {
    // no or unreadable pointer
  }
  return listEventFiles(dir)[0]?.file ?? null;
}

export function writeCurrentEventFile(dir: string, file: string): void {
  writeFileSync(join(dir, POINTER), JSON.stringify({ file }, null, 2));
}

/** `file` must have passed `isEventFile`. */
export function deleteEventFile(dir: string, file: string): void {
  for (const suffix of ['', ...SIDE_FILES]) {
    rmSync(join(dir, file + suffix), { force: true });
  }
}

/** Only a plain name listed in `dir` — never a path from a request. */
export function isEventFile(dir: string, file: string): boolean {
  return listEventFiles(dir).some((event) => event.file === file);
}

/**
 * `2026-10-12 Rallye Eifel.rallygate`. The date prefix sorts the folder and
 * also keeps a name like `CON` from ever being a bare Windows device name.
 * Null when nothing usable is left of the name.
 */
export function eventFileName(date: string, name: string): string | null {
  const safe = safeName(name);
  return safe ? `${date} ${safe}${EXTENSION}` : null;
}

/**
 * An uploaded file's name as an event file in the folder: its last path
 * segment, cleaned like a new event's, with our extension. Null when
 * nothing usable is left.
 */
export function importFileName(uploaded: string): string | null {
  const last = uploaded.split(/[\\/]/).pop() ?? '';
  const safe = safeName(last.replace(/\.rallygate$/i, ''));
  return safe ? `${safe}${EXTENSION}` : null;
}

/** The event name without the extension, as a marshal named it. */
export function eventName(file: string): string {
  return file.endsWith(EXTENSION) ? file.slice(0, -EXTENSION.length) : file;
}

/** `<event> - WP1 closed 171503.rallygate`. The time keeps an event made anew
 *  under an old name from overwriting the old one's backups. */
export function stageBackupPath(
  dir: string,
  file: string,
  stageId: string,
  at = new Date(),
): string {
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join('');
  return backupPath(dir, file, `${stageId} closed ${time}`);
}

/** The final state, which stands in for the stages' backups. */
export function rallyBackupPath(dir: string, file: string): string {
  return backupPath(dir, file, 'rally closed');
}

/**
 * The event as it was before `version` first opened it. Never a name in use:
 * an event made anew under an old name must not overwrite the old one's copy.
 */
export function updateCopyPath(
  dir: string,
  file: string,
  version: string,
): string {
  const what = `before ${safeName(version).replace(/^v/, '')}`;
  let path = backupPath(dir, file, what);
  for (let n = 2; existsSync(path); n++) {
    path = backupPath(dir, file, `${what} (${n})`);
  }
  return path;
}

function backupPath(dir: string, file: string, what: string): string {
  return join(dir, BACKUPS, `${eventName(file)} - ${what}${EXTENSION}`);
}

export function listBackups(dir: string, file: string): string[] {
  return [...listClosingBackups(dir, file), ...listUpdateCopies(dir, file)];
}

/** Those of closed stages and the closed rally. */
export function listClosingBackups(dir: string, file: string): string[] {
  return backupsNamed(
    dir,
    file,
    /^([A-Za-z0-9_-]+ closed \d{6}|rally closed)\.rallygate$/,
  );
}

/** Those from before an update (`updateCopyPath`), newest first. */
export function listUpdateCopies(dir: string, file: string): string[] {
  return backupsNamed(dir, file, /^before \S+( \(\d+\))?\.rallygate$/).sort(
    (a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs,
  );
}

/** The whole name must fit, or "Eifel" would claim those of "Eifel - Day 2". */
function backupsNamed(dir: string, file: string, what: RegExp): string[] {
  const folder = join(dir, BACKUPS);
  const prefix = `${eventName(file)} - `;
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    // None yet, or unreadable: the lobby must still list the events.
    return [];
  }
  return names
    .filter(
      (name) => name.startsWith(prefix) && what.test(name.slice(prefix.length)),
    )
    .map((name) => join(folder, name));
}

function safeName(name: string): string {
  return (
    name
      // eslint-disable-next-line no-control-regex
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/[. ]+$/, '')
      .trim()
  );
}
