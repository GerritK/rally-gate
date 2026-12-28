import { ConflictException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { Readable } from 'node:stream';
import { DataSource, Repository } from 'typeorm';
import { Gate } from '../gates/gate.entity';
import { RallyInfo } from '../rally-info/rally-info.entity';
import { Stage } from '../stages/stage.entity';
import {
  eventFileName,
  importFileName,
  resolveEventFile,
  startsInLobby,
  writeCurrentEventFile,
} from './event-files';
import { EventFilesService } from './event-files.service';
import { needsNewerVersion, prepareCurrentEvent } from './event-version';
import { KnownHardwareService } from './known-hardware.service';

// Jest allows only names starting with "mock" in the factory.
let mockVersion = 'v0.4.0';
jest.mock('@rally-gate/shared', () => ({
  ...jest.requireActual<object>('@rally-gate/shared'),
  get VERSION() {
    return mockVersion;
  },
}));

let dir: string;
const env = { ...process.env };

beforeEach(() => {
  mockVersion = 'v0.4.0';
  dir = mkdtempSync(join(tmpdir(), 'rally-events-'));
  process.env = { ...env, EVENTS_DIR: dir };
  delete process.env.DB_PATH;
});

afterEach(() => {
  process.env = env;
  rmSync(dir, { recursive: true, force: true });
});

function touch(file: string, ageSeconds: number) {
  const path = join(dir, file);
  writeFileSync(path, '');
  const time = Date.now() / 1000 - ageSeconds;
  utimesSync(path, time, time);
}

describe('resolveEventFile', () => {
  it('has nothing to open in an empty folder', () => {
    expect(resolveEventFile(dir)).toBeNull();
  });

  it('opens the pointed-at file', () => {
    touch('a.rallygate', 10);
    touch('b.rallygate', 20);
    writeCurrentEventFile(dir, 'b.rallygate');
    expect(resolveEventFile(dir)).toBe('b.rallygate');
  });

  it('falls back to the most recent file when the pointer is stale', () => {
    touch('old.rallygate', 100);
    touch('new.rallygate', 10);
    writeCurrentEventFile(dir, 'deleted.rallygate');
    expect(resolveEventFile(dir)).toBe('new.rallygate');
  });

  it('never follows a pointer out of the folder', () => {
    touch('a.rallygate', 10);
    writeCurrentEventFile(dir, '../elsewhere.rallygate');
    expect(resolveEventFile(dir)).toBe('a.rallygate');
  });
});

describe('startsInLobby', () => {
  it('when the launcher asks for it, though there is an event to open', () => {
    touch('a.rallygate', 10);
    expect(startsInLobby()).toBe(false);
    process.env.LOBBY = '1';
    expect(startsInLobby()).toBe(true);
  });

  it('when the folder is empty', () => {
    expect(startsInLobby()).toBe(true);
  });

  it('never with the event fixed by config', () => {
    process.env.LOBBY = '1';
    process.env.DB_PATH = join(dir, 'fixed.rallygate');
    expect(startsInLobby()).toBe(false);
  });
});

describe('eventFileName', () => {
  it('strips what a file system rejects', () => {
    expect(eventFileName('2026-10-12', ' Rallye: Eifel/Nord. ')).toBe(
      '2026-10-12 Rallye EifelNord.rallygate',
    );
  });

  it('refuses a name with nothing usable left', () => {
    expect(eventFileName('2026-10-12', '?*')).toBeNull();
  });
});

describe('importFileName', () => {
  it('keeps only the cleaned last segment, with our extension', () => {
    expect(importFileName('C:\\fakepath\\2026 Eifel.rallygate')).toBe(
      '2026 Eifel.rallygate',
    );
    expect(importFileName('../../etc/Eifel: Nord.RALLYGATE')).toBe(
      'Eifel Nord.rallygate',
    );
    expect(importFileName('Eifel.sqlite')).toBe('Eifel.sqlite.rallygate');
    expect(importFileName('../..')).toBeNull();
  });
});

/** A file as Rally Gate writes it, as far as an import checks. */
function eventDb(path: string, name = 'Eifel'): void {
  const db = new Database(path);
  db.exec('CREATE TABLE rally_info (id TEXT PRIMARY KEY, name TEXT)');
  db.prepare('INSERT INTO rally_info VALUES (?, ?)').run('rally', name);
  db.close();
}

/** As v0.2.0's TypeORM created them, dumped from a file it wrote. */
const V020_TABLES = `
CREATE TABLE "rally_info" ("id" varchar PRIMARY KEY NOT NULL, "name" varchar NOT NULL, "date" varchar, "location" varchar, "status" varchar NOT NULL DEFAULT ('SETUP'));
CREATE TABLE "stage" ("id" varchar PRIMARY KEY NOT NULL, "name" varchar NOT NULL, "stageNumber" integer NOT NULL, "status" varchar NOT NULL DEFAULT ('NOT_STARTED'), "scoring" varchar NOT NULL DEFAULT ('OVERALL'), "expectedDurationMs" integer, "minDurationMs" integer, "startOrder" text, "startOrderFrozenAt" datetime);
INSERT INTO rally_info (id, name) VALUES ('rally', 'Eifel');
INSERT INTO stage (id, name, stageNumber) VALUES ('WP1', 'Forest', 1);
`;

function upload(path: string): Readable {
  return Readable.from([readFileSync(path)]);
}

const rallyName = (path: string) => {
  const db = new Database(path, { readonly: true });
  const row = db.prepare('SELECT name FROM rally_info').get() as {
    name: string;
  };
  db.close();
  return row.name;
};

describe('EventFilesService', () => {
  function makeService(activeStages = 0) {
    const emitter = { emit: jest.fn() };
    const service = new EventFilesService(
      emitter as unknown as EventEmitter2,
      {
        countBy: jest.fn().mockResolvedValue(activeStages),
      } as unknown as Repository<Stage>,
      {
        options: { database: join(dir, 'current.rallygate') },
      } as unknown as DataSource,
    );
    return { service, emitter };
  }

  it('switches to a listed file', async () => {
    touch('current.rallygate', 10);
    touch('other.rallygate', 20);
    const { service, emitter } = makeService();
    await service.open('other.rallygate');
    expect(resolveEventFile(dir)).toBe('other.rallygate');
    expect(emitter.emit).toHaveBeenCalledWith('event.switched');
  });

  it('closes the open event, which stays the last one and leads the list', async () => {
    eventDb(join(dir, 'current.rallygate'));
    eventDb(join(dir, 'other.rallygate'));
    const old = new Date('2026-01-01');
    utimesSync(join(dir, 'current.rallygate'), old, old);
    writeCurrentEventFile(dir, 'current.rallygate');
    const { service, emitter } = makeService();
    await service.close();
    expect(emitter.emit).toHaveBeenCalledWith('event.switched', {
      toLobby: true,
    });
    expect(resolveEventFile(dir)).toBe('current.rallygate');
    expect(service.info().events[0].file).toBe('current.rallygate');
  });

  it('refuses to close while a stage is active, and has nothing to close in the lobby', async () => {
    const { service, emitter } = makeService(1);
    await expect(service.close()).rejects.toMatchObject({
      response: { code: 'closeStageBeforeSwitch' },
    });
    expect(emitter.emit).not.toHaveBeenCalled();
    await new EventFilesService(emitter as unknown as EventEmitter2).close();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('lists what the files say, changing none, and the unreadable by name only', () => {
    const files = {
      'full.rallygate': `CREATE TABLE rally_info (id, name, date, location, status, later);
        INSERT INTO rally_info VALUES ('rally', 'Eifel', '2026-10-12', 'Mayen', 'RUNNING', 1)`,
      'newer.rallygate': `CREATE TABLE rally_info (id, name, status);
        INSERT INTO rally_info VALUES ('rally', 'Harz', 'PAUSED')`,
      'other.rallygate': 'CREATE TABLE something (id)',
    };
    for (const [file, sql] of Object.entries(files)) {
      new Database(join(dir, file)).exec(sql).close();
    }
    writeFileSync(join(dir, 'broken.rallygate'), 'not a database');
    const names = readdirSync(dir);
    const before = names.map((file) => readFileSync(join(dir, file)));
    const { events } = makeService().service.info();
    const none = { name: null, date: null, location: null, status: null };
    expect(
      Object.fromEntries(
        events.map(({ file, name, date, location, status }) => [
          file,
          { name, date, location, status },
        ]),
      ),
    ).toEqual({
      'full.rallygate': {
        name: 'Eifel',
        date: '2026-10-12',
        location: 'Mayen',
        status: 'RUNNING',
      },
      'newer.rallygate': { ...none, name: 'Harz' },
      'other.rallygate': none,
      'broken.rallygate': none,
    });
    expect(readdirSync(dir)).toEqual(names);
    expect(names.map((file) => readFileSync(join(dir, file)))).toEqual(before);
  });

  it('refuses while a stage is active', async () => {
    touch('other.rallygate', 20);
    const { service, emitter } = makeService(1);
    await expect(service.open('other.rallygate')).rejects.toThrow(
      ConflictException,
    );
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  it('refuses when the event is fixed by DB_PATH', async () => {
    process.env.DB_PATH = join(dir, 'fixed.rallygate');
    const { service } = makeService();
    expect(service.info().switchable).toBe(false);
    await expect(service.open('other.rallygate')).rejects.toThrow(
      ConflictException,
    );
  });

  it('only opens files from the folder', async () => {
    const { service } = makeService();
    await expect(service.open('../../etc/passwd')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('deletes an event file with its side files, never the open one', () => {
    touch('current.rallygate', 10);
    touch('other.rallygate', 20);
    touch('other.rallygate-wal', 20);
    touch('other.rallygate-journal', 20);
    const { service } = makeService();
    expect(() => service.delete('current.rallygate')).toThrow(
      ConflictException,
    );
    service.delete('other.rallygate');
    expect(readdirSync(dir).sort()).toEqual(['current.rallygate']);
  });

  it('deletes only files listed in the folder', () => {
    const outside = join(dir, '..', `${basename(dir)}-outside.rallygate`);
    writeFileSync(outside, '');
    try {
      const { service } = makeService();
      expect(() => service.delete(`../${basename(outside)}`)).toThrow(
        NotFoundException,
      );
      expect(() => service.delete('current.rallygate-wal')).toThrow(
        NotFoundException,
      );
      expect(existsSync(outside)).toBe(true);
    } finally {
      rmSync(outside);
    }
  });

  describe('import', () => {
    let source: string;
    beforeEach(() => {
      source = join(tmpdir(), `rally-import-${basename(dir)}.rallygate`);
      eventDb(source, 'Imported');
    });
    afterEach(() => rmSync(source, { force: true }));

    it('places a checked event file in the folder, not opened', async () => {
      const { service, emitter } = makeService();
      await expect(
        service.importEvent(upload(source), 'Eifel.rallygate', false),
      ).resolves.toEqual({ file: 'Eifel.rallygate' });
      expect(rallyName(join(dir, 'Eifel.rallygate'))).toBe('Imported');
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses anything but a Rally Gate event', async () => {
      const { service } = makeService();
      const plain = join(tmpdir(), `rally-plain-${basename(dir)}`);
      writeFileSync(plain, 'not a database');
      const other = join(tmpdir(), `rally-other-${basename(dir)}`);
      new Database(other).exec('CREATE TABLE x (a)').close();
      try {
        for (const path of [plain, other]) {
          await expect(
            service.importEvent(upload(path), 'Eifel.rallygate', false),
          ).rejects.toMatchObject({
            response: { code: 'importNotAnEvent' },
          });
        }
      } finally {
        rmSync(plain);
        rmSync(other);
      }
      expect(readdirSync(dir)).toEqual([]);
    });

    it('refuses a file over the limit', async () => {
      const { service } = makeService();
      await expect(
        service.importEvent(upload(source), 'Eifel.rallygate', false, 100),
      ).rejects.toMatchObject({ response: { code: 'importTooLarge' } });
      expect(readdirSync(dir)).toEqual([]);
    });

    it('replaces an existing event only when asked, never the open one', async () => {
      eventDb(join(dir, 'Eifel.rallygate'), 'Old');
      touch('Eifel.rallygate-journal', 10);
      touch('current.rallygate', 10);
      const { service } = makeService();
      await expect(
        service.importEvent(upload(source), 'Eifel.rallygate', false),
      ).rejects.toMatchObject({ response: { code: 'eventFileExists' } });
      await expect(
        service.importEvent(upload(source), 'current.rallygate', true),
      ).rejects.toMatchObject({ response: { code: 'eventIsOpen' } });
      await service.importEvent(upload(source), 'Eifel.rallygate', true);
      expect(rallyName(join(dir, 'Eifel.rallygate'))).toBe('Imported');
      expect(readdirSync(dir).sort()).toEqual([
        'Eifel.rallygate',
        'current.rallygate',
      ]);
    });
  });

  it('downloads the open event through SQLite backup', async () => {
    const path = join(dir, 'current.rallygate');
    eventDb(path, 'Live');
    const db = new Database(path);
    try {
      db.prepare('UPDATE rally_info SET name = ?').run('Written');
      const service = new EventFilesService(
        { emit: jest.fn() } as unknown as EventEmitter2,
        { countBy: jest.fn() } as unknown as Repository<Stage>,
        {
          options: { database: path },
          driver: { databaseConnection: db },
        } as unknown as DataSource,
      );
      const snapshot = await service.snapshot('current.rallygate');
      try {
        expect(rallyName(snapshot)).toBe('Written');
      } finally {
        rmSync(snapshot);
      }
      await expect(service.snapshot('../current.rallygate')).rejects.toThrow(
        NotFoundException,
      );
    } finally {
      db.close();
    }
  });

  it('backs the open event up when a stage closes, as a file Import takes', async () => {
    const path = join(dir, 'current.rallygate');
    eventDb(path, 'Eifel');
    const db = new Database(path);
    const service = new EventFilesService(
      { emit: jest.fn() } as unknown as EventEmitter2,
      { countBy: jest.fn() } as unknown as Repository<Stage>,
      {
        options: { database: path },
        driver: { databaseConnection: db },
      } as unknown as DataSource,
    );
    try {
      await service.backUpClosedStage({ stageId: 'WP1' });
    } finally {
      db.close();
    }
    const [backup, ...others] = readdirSync(join(dir, 'Backups'));
    expect(backup).toMatch(/^current - WP1 closed \d{6}\.rallygate$/);
    expect(others).toEqual([]);
    expect(rallyName(join(dir, 'Backups', backup))).toBe('Eifel');
    expect(service.info().events.map((e) => e.file)).toEqual([
      'current.rallygate',
    ]);
  });

  it('keeps one final backup once the rally closes, other events keep theirs', async () => {
    const path = join(dir, 'Eifel.rallygate');
    eventDb(path, 'Before');
    const backups = join(dir, 'Backups');
    mkdirSync(backups);
    const others = ['Eifel - Day 2 - WP1 closed 101500.rallygate', 'note.txt'];
    for (const name of ['Eifel - WP1 closed 101500.rallygate', ...others]) {
      writeFileSync(join(backups, name), '');
    }
    const db = new Database(path);
    try {
      const service = new EventFilesService(
        { emit: jest.fn() } as unknown as EventEmitter2,
        { countBy: jest.fn() } as unknown as Repository<Stage>,
        {
          options: { database: path },
          driver: { databaseConnection: db },
        } as unknown as DataSource,
      );
      await service.backUpClosedRally();
      // Reopened for a protest, corrected and closed again.
      db.prepare('UPDATE rally_info SET name = ?').run('Corrected');
      await service.backUpClosedRally();
    } finally {
      db.close();
    }
    const final = 'Eifel - rally closed.rallygate';
    expect(readdirSync(backups).sort()).toEqual([...others, final].sort());
    expect(rallyName(join(backups, final))).toBe('Corrected');
  });

  it('keeps the stage backups when the final one fails', async () => {
    touch('current.rallygate', 10);
    mkdirSync(join(dir, 'Backups'));
    const stage = join('Backups', 'current - WP1 closed 101500.rallygate');
    touch(stage, 10);
    // Without a database to copy.
    const { service } = makeService();
    await service.backUpClosedRally();
    expect(readdirSync(join(dir, 'Backups'))).toEqual([basename(stage)]);
  });

  it('deletes the backups with the event only when asked', () => {
    mkdirSync(join(dir, 'Backups'));
    const backup = join('Backups', 'other - WP1 closed 101500.rallygate');
    touch(backup, 10);
    touch('other.rallygate', 10);
    const { service } = makeService();
    expect(service.info().events).toMatchObject([{ backups: 1 }]);
    service.delete('other.rallygate');
    expect(existsSync(join(dir, backup))).toBe(true);
    touch('other.rallygate', 10);
    service.delete('other.rallygate', true);
    expect(existsSync(join(dir, backup))).toBe(false);
  });

  it('closes a stage though the backup fails', async () => {
    touch('current.rallygate', 10);
    // A file where the folder should be.
    writeFileSync(join(dir, 'Backups'), '');
    const { service } = makeService();
    await expect(
      service.backUpClosedStage({ stageId: 'WP1' }),
    ).resolves.toBeUndefined();
  });

  it('in the lobby, opens the last event and creates one from nothing', async () => {
    touch('last.rallygate', 10);
    const emitter = { emit: jest.fn() };
    const lobby = new EventFilesService(emitter as unknown as EventEmitter2);
    expect(lobby.info()).toMatchObject({ file: null, last: 'last.rallygate' });
    await lobby.open('last.rallygate');
    await lobby.create({ name: 'Eifel', date: '2026-10-12' });
    expect(resolveEventFile(dir)).toBe('2026-10-12 Eifel.rallygate');
    expect(emitter.emit).toHaveBeenCalledTimes(2);
  });
});

describe('needsNewerVersion', () => {
  it.each([
    ['v0.5.0', 'v0.4.0', true],
    ['v0.10.0', 'v0.9.0', true],
    ['v0.4.0-3-gabc1234', 'v0.4.0', true],
    ['v0.4.0', 'v0.4.0', false],
    ['v0.4.0-dirty', 'v0.4.0', false],
    ['v0.4.0', 'v0.5.0', false],
    ['v0.4.0-3-gabc1234', 'v0.5.0', false],
    ['dev', 'v0.4.0', false],
    ['v0.5.0', 'v0.4.0-3-gabc1234', false],
    ['v0.5.0', 'dev', false],
    ['v0.5.0', 'unknown', false],
    ['v0.5.0', 'v0.4.0-rc.1', true],
    ['v0.4.0', 'v0.4.0-rc.1', true],
    ['v0.4.0-rc.10', 'v0.4.0-rc.2', true],
    ['v0.4.0-rc.1', 'v0.4.0', false],
    ['v0.3.0-9-gabc1234', 'v0.4.0-rc.1', false],
  ])('%s opened by %s: %s', (stored, running, refused) => {
    expect(needsNewerVersion(stored, running)).toBe(refused);
  });
});

describe('opening an event with another version', () => {
  const FILE = 'Eifel.rallygate';
  const lobby = () =>
    new EventFilesService({ emit: jest.fn() } as unknown as EventEmitter2);
  const backups = () =>
    existsSync(join(dir, 'Backups')) ? readdirSync(join(dir, 'Backups')) : [];
  const openWith = (version: string, file = FILE) => {
    mockVersion = version;
    return lobby().open(file);
  };

  it('copies it once per newer version, keeping what was in it', async () => {
    eventDb(join(dir, FILE));
    await openWith('v0.4.0');
    expect(backups()).toEqual(['Eifel - before 0.4.0.rallygate']);
    await openWith('v0.4.0');
    expect(await prepareCurrentEvent()).toBeNull();
    expect(backups()).toHaveLength(1);
    await openWith('v0.5.0');
    expect(backups()).toEqual([
      'Eifel - before 0.4.0.rallygate',
      'Eifel - before 0.5.0.rallygate',
    ]);
    expect(rallyName(join(dir, 'Backups', backups()[1]))).toBe('Eifel');
    expect(lobby().info().events).toMatchObject([{ backups: 2 }]);
  });

  it('never overwrites the copy of an earlier event of that name', async () => {
    eventDb(join(dir, FILE), 'First');
    await openWith('v0.4.0');
    lobby().delete(FILE);
    eventDb(join(dir, FILE), 'Second');
    await openWith('v0.4.0');
    const [second, first] = backups();
    expect(second).toBe('Eifel - before 0.4.0 (2).rallygate');
    expect(rallyName(join(dir, 'Backups', first))).toBe('First');
    lobby().delete(FILE, true);
    expect(backups()).toEqual([]);
  });

  it('makes no copy of an event this version created', async () => {
    await lobby().create({ name: 'Eifel', date: '2026-10-12' });
    expect(await prepareCurrentEvent()).toBeNull();
    expect(backups()).toEqual([]);
  });

  it('refuses one a newer version had, naming the copy that opens here', async () => {
    eventDb(join(dir, FILE));
    await openWith('v0.4.0');
    await openWith('v0.5.0');
    await openWith('v0.6.0');
    await expect(openWith('v0.4.0')).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'eventNeedsNewerVersionOrCopy',
        params: {
          version: '0.6.0',
          running: '0.4.0',
          copy: 'Eifel - before 0.5.0.rallygate',
        },
      },
    });
    // Booting straight into the event current.json names.
    await expect(prepareCurrentEvent()).resolves.toMatchObject({
      code: 'eventNeedsNewerVersionOrCopy',
    });
    // The copy as an event of its own, and that same one the next time.
    const copy = 'Eifel - before 0.5.0.rallygate';
    await expect(lobby().openCopy(FILE)).resolves.toEqual({ file: copy });
    expect(resolveEventFile(dir)).toBe(copy);
    eventDb(join(dir, 'Marked.rallygate'), 'Worked in');
    renameSync(join(dir, 'Marked.rallygate'), join(dir, copy));
    await lobby().openCopy(FILE);
    expect(rallyName(join(dir, copy))).toBe('Worked in');
    lobby().delete(copy, true);
    lobby().delete(FILE, true);
    await expect(lobby().openCopy(FILE)).rejects.toMatchObject({ status: 404 });
    eventDb(join(dir, FILE));
    await openWith('v0.5.0');
    rmSync(join(dir, 'Backups'), { recursive: true });
    await expect(openWith('v0.4.0')).rejects.toMatchObject({
      response: { code: 'eventNeedsNewerVersion' },
    });
  });

  it('refuses to import one a newer version had, replacing nothing', async () => {
    eventDb(join(dir, 'New.rallygate'), 'New');
    await openWith('v0.5.0', 'New.rallygate');
    eventDb(join(dir, FILE), 'Old');
    mockVersion = 'v0.4.0';
    await expect(
      lobby().importEvent(upload(join(dir, 'New.rallygate')), FILE, true),
    ).rejects.toMatchObject({ response: { code: 'eventNeedsNewerVersion' } });
    expect(rallyName(join(dir, FILE))).toBe('Old');
  });

  it('does not open it when the copy fails', async () => {
    eventDb(join(dir, FILE));
    eventDb(join(dir, 'last.rallygate'));
    writeCurrentEventFile(dir, 'last.rallygate');
    // A file where the folder should be.
    writeFileSync(join(dir, 'Backups'), '');
    const service = lobby();
    await expect(service.open(FILE)).rejects.toMatchObject({
      response: { code: 'eventCopyFailed' },
    });
    expect(resolveEventFile(dir)).toBe('last.rallygate');
    await expect(prepareCurrentEvent()).resolves.toMatchObject({
      code: 'eventCopyFailed',
      params: { reason: 'EEXIST: file already exists' },
    });
    expect(service.info().events).toHaveLength(2);
    // Not marked as this version's: the next try copies.
    rmSync(join(dir, 'Backups'));
    await service.open(FILE);
    expect(backups()).toEqual(['Eifel - before 0.4.0.rallygate']);
  });

  it('starts though a power cut left half a copy', async () => {
    eventDb(join(dir, FILE));
    mkdirSync(join(dir, 'Backups'));
    writeFileSync(
      join(dir, 'Backups', 'Eifel - before 0.4.0.rallygate.partial'),
      'half',
    );
    expect(await prepareCurrentEvent()).toBeNull();
    expect(backups()).toEqual(['Eifel - before 0.4.0.rallygate']);
  });

  it('keeps the copy when the rally closes', async () => {
    eventDb(join(dir, FILE));
    await openWith('v0.4.0');
    const db = new Database(join(dir, FILE));
    try {
      await new EventFilesService(
        { emit: jest.fn() } as unknown as EventEmitter2,
        undefined,
        {
          options: { database: join(dir, FILE) },
          driver: { databaseConnection: db },
        } as unknown as DataSource,
      ).backUpClosedRally();
    } finally {
      db.close();
    }
    expect(backups()).toEqual([
      'Eifel - before 0.4.0.rallygate',
      'Eifel - rally closed.rallygate',
    ]);
  });

  it("copies v0.2.0's tables before TypeORM changes them", async () => {
    const path = join(dir, FILE);
    const old = new Database(path);
    old.exec(V020_TABLES);
    old.close();
    const columns = (file: string) => {
      const db = new Database(file, { readonly: true });
      const names = (db.pragma('table_info(stage)') as { name: string }[]).map(
        (c) => c.name,
      );
      db.close();
      return names;
    };
    const before = columns(path);

    expect(await prepareCurrentEvent()).toBeNull();
    const source = new DataSource({
      type: 'better-sqlite3',
      database: path,
      entities: [RallyInfo, Stage],
      synchronize: true,
    });
    await source.initialize();
    try {
      expect(await source.getRepository(Stage).find()).toMatchObject([
        { id: 'WP1', name: 'Forest' },
      ]);
    } finally {
      await source.destroy();
    }

    expect(columns(path)).not.toEqual(before);
    const copy = join(dir, 'Backups', 'Eifel - before 0.4.0.rallygate');
    expect(columns(copy)).toEqual(before);
    expect(rallyName(copy)).toBe('Eifel');
    // synchronize left the version alone, so this isn't a first opening.
    expect(await prepareCurrentEvent()).toBeNull();
    expect(backups()).toHaveLength(1);
  });
});

describe('KnownHardwareService', () => {
  const hardwareFile = () => join(dir, 'hardware.json');
  const known = () =>
    (JSON.parse(readFileSync(hardwareFile(), 'utf8')) as { gates: unknown })
      .gates;

  async function makeService(eventGates: Partial<Gate>[] = []) {
    const service = new KnownHardwareService({
      find: jest.fn().mockResolvedValue(eventGates),
    } as unknown as Repository<Gate>);
    await service.onModuleInit();
    return service;
  }

  it("starts from the open event's gates", async () => {
    await makeService([{ id: 'G1', name: 'Start', capabilities: 'beam' }]);
    expect(known()).toEqual([{ id: 'G1', name: 'Start' }]);
  });

  it('remembers new gates and renames, and forgets on request', async () => {
    const service = await makeService();
    service.remember({ id: 'G1', name: 'G1' });
    service.remember({ id: 'G2', name: 'G2' });
    service.remember({ id: 'G1', name: 'Start' });
    service.forget('G2');
    expect(known()).toEqual([{ id: 'G1', name: 'Start' }]);
    expect((await makeService()).list()).toEqual([{ id: 'G1', name: 'Start' }]);
  });

  it('keeps nothing when the event is fixed by config', async () => {
    process.env.DB_PATH = join(dir, 'fixed.rallygate');
    const service = await makeService([{ id: 'G1', name: 'G1' }]);
    service.remember({ id: 'G2', name: 'G2' });
    expect(existsSync(hardwareFile())).toBe(false);
  });
});
