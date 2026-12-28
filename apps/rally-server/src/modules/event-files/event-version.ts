import {
  ConflictException,
  HttpException,
  InternalServerErrorException,
} from '@nestjs/common';
import {
  ApiErrorBody,
  ApiErrorCode,
  isNewerRelease,
  isReleaseVersion,
  RallyStatus,
  StageStatus,
  VERSION,
} from '@rally-gate/shared';
import Database from 'better-sqlite3';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { apiError } from '../../common/api-error';
import { RALLY_INFO_ID } from '../rally-info/rally-info.entity';
import {
  eventsDir,
  listEventFiles,
  listUpdateCopies,
  resolveEventFile,
  updateCopyPath,
} from './event-files';

/**
 * Which version last opened an event file. Not a TypeORM entity:
 * `synchronize` changes the tables on connecting, and this decides whether
 * it may.
 */
const TABLE = 'opened_with';

/**
 * Whether a file last opened by `stored` is refused by `running`. Only a
 * release refuses: a development build opens everything, after a copy, so
 * switching branches never locks a developer out.
 */
export function needsNewerVersion(stored: string, running: string): boolean {
  if (!isReleaseVersion(running)) return false;
  if (isReleaseVersion(stored)) return isNewerRelease(stored, running);
  const theirs = versionParts(stored);
  const ours = versionParts(running);
  if (!theirs || !ours) return false;
  const i = theirs.findIndex((part, at) => part !== ours[at]);
  return i >= 0 && theirs[i] > ours[i];
}

/** `v0.4.0-3-gabc1234` as [0, 4, 0, 3], the commits since the tag last. */
function versionParts(version: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(\d+)-g|-|$)/.exec(version);
  return match && match.slice(1).map((part) => Number(part ?? 0));
}

function openedWith(db: Database.Database): string | null {
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(TABLE);
  if (!exists) return null;
  const row = db.prepare(`SELECT version FROM ${TABLE}`).get() as
    { version: string } | undefined;
  return row?.version ?? null;
}

function stamp(db: Database.Database): void {
  db.transaction(() => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY, version TEXT NOT NULL)`,
    );
    db.prepare(`INSERT OR REPLACE INTO ${TABLE} VALUES (1, ?)`).run(VERSION);
  })();
}

/** A new event file is this version's own, with nothing to copy first. */
export function stampNewEventFile(path: string): void {
  const db = new Database(path, { fileMustExist: true });
  try {
    stamp(db);
  } finally {
    db.close();
  }
}

/** Refuses `db`, to be or already `file` in `dir`, if a newer version had it. */
export function assertNotNewer(
  db: Database.Database,
  dir: string,
  file: string,
): void {
  const stored = openedWith(db);
  if (!stored || !needsNewerVersion(stored, VERSION)) return;
  const params = {
    file,
    version: stored.replace(/^v/, ''),
    running: VERSION.replace(/^v/, ''),
  };
  const copy = openableCopy(dir, file);
  throw new ConflictException(
    copy
      ? apiError(
          ApiErrorCode.EVENT_NEEDS_NEWER_VERSION_OR_COPY,
          `${file} was last opened with version ${params.version}; open it with that, or import ${basename(copy)}`,
          { ...params, copy: basename(copy) },
        )
      : apiError(
          ApiErrorCode.EVENT_NEEDS_NEWER_VERSION,
          `${file} was last opened with version ${params.version}; open it with that`,
          params,
        ),
  );
}

/** The newest copy of `file` from before an update that this version can open. */
export function openableCopy(dir: string, file: string): string | undefined {
  return listUpdateCopies(dir, file).find(isOpenable);
}

/** What the lobby lists of an event; null for what the file doesn't tell. */
export interface EventSummary {
  name: string | null;
  date: string | null;
  location: string | null;
  status: RallyStatus | null;
}

/**
 * Read-only, unlike `readEvent`: listing must change nothing. `*` and a check
 * per value, because the file may be from an older or newer version.
 */
export function eventSummary(dir: string, file: string): EventSummary {
  let row: Record<string, unknown> | undefined;
  try {
    const db = new Database(join(dir, file), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      row = db
        .prepare('SELECT * FROM rally_info WHERE id = ?')
        .get(RALLY_INFO_ID) as typeof row;
    } finally {
      db.close();
    }
  } catch {
    // Broken, or left mid-write by a power cut: listed by its file name.
  }
  const text = (key: string) => {
    const value = row?.[key];
    return typeof value === 'string' && value ? value : null;
  };
  return {
    name: text('name'),
    date: text('date'),
    location: text('location'),
    status: Object.values(RallyStatus).find((s) => s === row?.status) ?? null,
  };
}

/** Null when the file can't be read or is older than the status. */
export function storedRallyStatus(dir: string, file: string): string | null {
  return readEvent(dir, file, (db) => {
    const row = db
      .prepare('SELECT status FROM rally_info WHERE id = ?')
      .get(RALLY_INFO_ID) as { status: string } | undefined;
    return row?.status ?? null;
  });
}

export function hasActiveStage(dir: string, file: string): boolean {
  return !!readEvent(dir, file, (db) =>
    db.prepare('SELECT 1 FROM stage WHERE status = ?').get(StageStatus.ACTIVE),
  );
}

/** The events `version` can't open any more, because a newer one had them. */
export function eventsNeedingNewerVersion(
  dir: string,
  version: string,
): string[] {
  return listEventFiles(dir)
    .map(({ file }) => file)
    .filter((file) => {
      const stored = readEvent(dir, file, openedWith);
      return !!stored && needsNewerVersion(stored, version);
    });
}

function readEvent<T>(
  dir: string,
  file: string,
  read: (db: Database.Database) => T,
): T | null {
  try {
    // Not readonly, as in `prepareEventFile`.
    const db = new Database(join(dir, file), { fileMustExist: true });
    try {
      return read(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

function isOpenable(path: string): boolean {
  try {
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const stored = openedWith(db);
      return !stored || !needsNewerVersion(stored, VERSION);
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * Before TypeORM opens the file: refused if a newer version had it, copied if
 * another one had it, then marked as this version's. Marked only after the
 * copy, so a failure or a power cut in between copies again.
 */
export async function prepareEventFile(
  dir: string,
  file: string,
): Promise<void> {
  let db: Database.Database | undefined;
  try {
    // Not readonly: after a power cut SQLite has a journal to roll back first.
    db = new Database(join(dir, file), { fileMustExist: true });
    if (openedWith(db) === VERSION) return;
    assertNotNewer(db, dir, file);
    await copyDatabase(db, updateCopyPath(dir, file, VERSION));
    stamp(db);
  } catch (err) {
    if (err instanceof HttpException) throw err;
    // Node appends the path (`ENOSPC: no space left on device, open 'C:…'`),
    // which the UI shows nowhere.
    const reason = String((err as Error).message).split(', ')[0];
    throw new InternalServerErrorException(
      apiError(
        ApiErrorCode.EVENT_COPY_FAILED,
        `${file} was not opened, copying it first failed: ${reason}`,
        { file, reason },
      ),
    );
  } finally {
    db?.close();
  }
}

/** For a start straight into an event: why it can't be opened, else null. */
export async function prepareCurrentEvent(): Promise<ApiErrorBody | null> {
  const dir = eventsDir();
  const file = dir && resolveEventFile(dir);
  if (!dir || !file) return null;
  try {
    await prepareEventFile(dir, file);
    return null;
  } catch (err) {
    return (err as HttpException).getResponse() as ApiErrorBody;
  }
}

/**
 * Through SQLite's backup, renamed once complete, so a server stopped halfway
 * leaves no copy that only looks like one.
 */
export async function copyDatabase(
  db: Database.Database,
  path: string,
): Promise<void> {
  const partial = `${path}.partial`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    // SQLite would refuse to write over half a database.
    rmSync(partial, { force: true });
    await db.backup(partial);
    renameSync(partial, path);
  } catch (err) {
    try {
      rmSync(partial, { force: true });
    } catch {
      // `force` covers only a missing file, not a folder gone or read-only.
    }
    throw err;
  }
}
