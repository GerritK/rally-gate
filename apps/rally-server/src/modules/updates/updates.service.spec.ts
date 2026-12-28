import { EventEmitter2 } from '@nestjs/event-emitter';
import type { ReleaseManifest } from '@rally-gate/shared';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { UpdatesService } from './updates.service';

// Jest allows only names starting with "mock" in the factories.
let mockVersion = 'v0.4.0';
let mockAddress = '';
const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const mockKeys = [publicKey.export({ type: 'spki', format: 'pem' })];
jest.mock('@rally-gate/shared', () => ({
  ...jest.requireActual<object>('@rally-gate/shared'),
  get VERSION() {
    return mockVersion;
  },
}));
jest.mock('@rally-gate/shared/dist/release-signature', () => {
  const actual = jest.requireActual<
    typeof import('@rally-gate/shared/dist/release-signature')
  >('@rally-gate/shared/dist/release-signature');
  return {
    ...actual,
    verifyReleaseManifest: (manifest: Buffer, signature: Buffer) =>
      actual.verifyReleaseManifest(manifest, signature, mockKeys as string[]),
  };
});
jest.mock('./release-address', () => ({
  get LATEST_RELEASE_URL() {
    return `${mockAddress}/latest`;
  },
  get RELEASES_URL() {
    return mockAddress;
  },
}));

const TARGET = `${{ win32: 'windows', darwin: 'macos' }[process.platform as string] ?? process.platform}-${process.arch}`;

/** As package-standalone.js makes it for this system. */
function packageWith(dir: string, content: string): Buffer {
  mkdirSync(join(dir, 'made/rally-gate/app'), { recursive: true });
  writeFileSync(join(dir, 'made/rally-gate/app/file'), content);
  const archive = join(dir, 'archive.zip');
  if (process.platform === 'darwin') {
    const folder = join(dir, 'made/rally-gate');
    execFileSync('ditto', ['-c', '-k', '--keepParent', folder, archive]);
  } else {
    const [tar, flags] =
      process.platform === 'win32'
        ? [
            join(process.env.SystemRoot ?? 'C:/Windows', 'System32/tar.exe'),
            ['-a', '-cf'],
          ]
        : ['tar', ['-czf']];
    execFileSync(tar, [
      ...flags,
      archive,
      '-C',
      join(dir, 'made'),
      'rally-gate',
    ]);
  }
  return readFileSync(archive);
}

describe('UpdatesService', () => {
  const env = process.env;
  let dir: string;
  let programDir: string;
  let github: Server;
  let files: Record<string, Buffer | 'cut off'>;
  let emit: jest.Mock;
  let service: UpdatesService;

  beforeEach(async () => {
    mockVersion = 'v0.4.0';
    dir = mkdtempSync(join(tmpdir(), 'updates-'));
    programDir = join(dir, 'program');
    mkdirSync(join(dir, 'events'));
    process.env = {
      ...env,
      EVENTS_DIR: join(dir, 'events'),
      RALLY_GATE_PROGRAM_DIR: programDir,
      RALLY_GATE_LAUNCHER: 'v0.4.0',
    };
    delete process.env.DB_PATH;
    files = {};
    github = createServer((req, res) => {
      const file = files[req.url!];
      if (file === 'cut off') {
        res.writeHead(200, { 'content-length': 1000 });
        res.write('half', () => res.destroy());
      } else {
        res.writeHead(file ? 200 : 404).end(file);
      }
    }).listen(0);
    await new Promise((resolve) => github.once('listening', resolve));
    mockAddress = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
    emit = jest.fn();
    service = new UpdatesService({ emit } as unknown as EventEmitter2);
    jest.spyOn(service['logger'], 'error').mockImplementation(() => {});
    jest.spyOn(service['logger'], 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    process.env = env;
    github.closeAllConnections();
    await new Promise((resolve) => github.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  function release(version: string, extra: Partial<ReleaseManifest> = {}) {
    const data = packageWith(dir, version);
    const manifest = Buffer.from(
      JSON.stringify({
        version,
        files: [
          {
            target: TARGET,
            name: 'package.zip',
            size: data.length,
            sha256: createHash('sha256').update(data).digest('hex'),
          },
        ],
        ...extra,
      }),
    );
    files = {
      '/latest': Buffer.from(
        JSON.stringify({
          tag_name: version,
          body: '**Alpha.** Text.\r\n\r\n- Gates: one\r\n- Events: two\r\n',
        }),
      ),
      [`/download/${version}/release.json`]: manifest,
      [`/download/${version}/release.json.sig`]: sign(
        'sha256',
        manifest,
        privateKey,
      ),
      [`/download/${version}/package.zip`]: data,
    };
  }

  async function finished() {
    for (let i = 0; i < 100; i++) {
      const { progress, error } = service.state();
      if (error || progress?.step === 'restart') return error?.code ?? null;
      await delay(50);
    }
    throw new Error('Timed out');
  }

  const current = () =>
    JSON.parse(
      readFileSync(join(programDir, 'current.json'), 'utf8'),
    ) as unknown;

  function setCurrent(content: object) {
    mkdirSync(programDir, { recursive: true });
    writeFileSync(join(programDir, 'current.json'), JSON.stringify(content));
  }

  function event(name: string, status: string, openedWith: string) {
    const file = `${name}.rallygate`;
    const db = new Database(join(dir, 'events', file));
    db.exec(`CREATE TABLE rally_info (id TEXT, status TEXT);
      INSERT INTO rally_info VALUES ('rally', '${status}');
      CREATE TABLE opened_with (id INTEGER, version TEXT);
      INSERT INTO opened_with VALUES (1, '${openedWith}')`);
    db.close();
    return file;
  }

  it('offers a newer release and installs it beside the running version', async () => {
    release('v0.5.0');
    expect(await service.findUpdate()).toEqual({
      version: 'v0.5.0',
      changes: ['Gates: one', 'Events: two'],
      url: `${mockAddress}/tag/v0.5.0`,
      launcherTooOld: false,
    });
    // Left by an attempt that didn't start.
    mkdirSync(join(programDir, 'versions/0.5.0/old'), { recursive: true });
    setCurrent({ version: 'v0.4.0', previous: 'v0.3.0' });

    service.start();
    expect(service.state().progress).toMatchObject({ version: 'v0.5.0' });
    expect(await finished()).toBeNull();
    expect(emit).toHaveBeenCalledWith('app.restart');
    expect(readdirSync(join(programDir, 'versions'))).toEqual(['0.5.0']);
    expect(readdirSync(join(programDir, 'versions/0.5.0'))).toEqual(['app']);
    expect(current()).toEqual({
      version: 'v0.5.0',
      previous: 'v0.4.0',
      restore: { version: 'v0.4.0', previous: 'v0.3.0' },
    });
  });

  it.each(['v0.4.0', 'v0.3.9', 'nightly'])(
    'offers nothing for %s',
    async (version) => {
      release(version);
      expect(await service.findUpdate()).toBeNull();
    },
  );

  it('offers nothing to a development build or without the launcher', async () => {
    release('v0.5.0');
    mockVersion = 'v0.4.0-3-gabc1234';
    expect(await service.findUpdate()).toBeNull();
    mockVersion = 'v0.4.0';
    delete process.env.RALLY_GATE_PROGRAM_DIR;
    expect(await service.findUpdate()).toBeNull();
  });

  it('offers nothing without a valid signature over that very version', async () => {
    release('v0.5.0');
    const old = { ...files };
    files['/download/v0.5.0/release.json'] = Buffer.from('{}');
    expect(await service.findUpdate()).toBeNull();
    release('v0.6.0');
    for (const name of ['release.json', 'release.json.sig']) {
      files[`/download/v0.6.0/${name}`] = old[`/download/v0.5.0/${name}`];
    }
    expect(await service.findUpdate()).toBeNull();
    expect(() => service.start()).toThrow();
  });

  it('leaves a release that needs a newer launcher to a download by hand', async () => {
    release('v0.5.0', { minLauncher: 'v0.4.1' });
    expect((await service.findUpdate())?.launcherTooOld).toBe(true);
    expect(() => service.start()).toThrow();
  });

  it('refuses a tampered package and one cut off, changing nothing', async () => {
    release('v0.5.0');
    await service.findUpdate();
    const path = '/download/v0.5.0/package.zip';
    const tampered = Buffer.from(files[path]);
    tampered[tampered.length - 1] ^= 1;
    files[path] = tampered;
    service.start();
    expect(await finished()).toBe('updateNotGenuine');
    files[path] = 'cut off';
    service.start();
    expect(await finished()).toBe('updateDownloadFailed');
    expect(existsSync(programDir)).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });

  it('waits while the event the lobby would continue with is running', async () => {
    release('v0.5.0');
    await service.findUpdate();
    const file = event('Eifel', 'RUNNING', 'v0.4.0');
    expect(() => service.start()).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          code: 'updateWhileRunning',
          params: { file },
        }) as unknown,
      }) as Error,
    );
    expect(service.state().progress).toBeNull();
  });

  it('waits for a stage active without a running rally, in the lobby too', async () => {
    release('v0.5.0');
    await service.findUpdate();
    const file = event('Eifel', 'SETUP', 'v0.4.0');
    const db = new Database(join(dir, 'events', file));
    db.exec(`CREATE TABLE stage (id TEXT, status TEXT);
      INSERT INTO stage VALUES ('SD', 'ACTIVE')`);
    db.close();
    expect(() => service.start()).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          code: 'updateWhileStageActive',
          params: { file },
        }) as unknown,
      }) as Error,
    );
  });

  it('gives up when an event is opened meanwhile', async () => {
    release('v0.5.0');
    await service.findUpdate();
    service.start();
    service.onModuleDestroy();
    expect(await finished()).toBe('updateDownloadFailed');
    expect(emit).not.toHaveBeenCalled();
    expect(existsSync(join(programDir, 'current.json'))).toBe(false);
  });

  it('updates although a running event needs a newer version', async () => {
    release('v0.6.0');
    await service.findUpdate();
    event('Eifel', 'RUNNING', 'v0.5.0');
    service.start();
    expect(await finished()).toBeNull();
    expect(emit).toHaveBeenCalledWith('app.restart');
  });

  it('goes back from the lobby although the event is running', () => {
    mockVersion = 'v0.5.0';
    event('Eifel', 'RUNNING', 'v0.5.0');
    setCurrent({ version: 'v0.5.0', previous: 'v0.4.0' });
    service.back();
    expect(emit).toHaveBeenCalledWith('app.restart');
  });

  it('with an event open, waits for its stage, also one activated meanwhile', async () => {
    mockVersion = 'v0.4.0';
    setCurrent({ version: 'v0.4.0', previous: 'v0.4.0' });
    release('v0.5.0');
    service = new UpdatesService(
      { emit } as unknown as EventEmitter2,
      {} as DataSource,
    );
    jest.spyOn(service['logger'], 'error').mockImplementation(() => {});
    await service.findUpdate();
    const file = event('Eifel', 'SETUP', 'v0.4.0');
    const db = new Database(join(dir, 'events', file));
    db.exec('CREATE TABLE stage (id TEXT, status TEXT)');
    service.start();
    db.exec("INSERT INTO stage VALUES ('SD', 'ACTIVE')");
    expect(await finished()).toBe('updateWhileStageActive');
    const refused = expect.objectContaining({
      response: expect.objectContaining({
        code: 'updateWhileStageActive',
      }) as unknown,
    }) as Error;
    expect(() => service.start()).toThrow(refused);
    expect(() => service.back()).toThrow(refused);
    db.exec("UPDATE stage SET status = 'CLOSED'");
    db.close();
    expect(emit).not.toHaveBeenCalled();
    service.start();
    expect(await finished()).toBeNull();
    expect(emit).toHaveBeenCalledWith('app.restart');
  });

  it('goes back, naming the events opened since', () => {
    mockVersion = 'v0.5.0';
    const events = event('Eifel', 'CLOSED', 'v0.5.0');
    event('Harz', 'CLOSED', 'v0.4.0');
    writeFileSync(join(dir, 'events/broken.rallygate'), 'no database');
    const installed = { version: 'v0.5.0', previous: 'v0.4.0' };
    setCurrent(installed);
    expect(service.state().previous).toEqual({
      version: 'v0.4.0',
      events: [events],
    });
    service.back();
    expect(current()).toEqual({ version: 'v0.4.0', restore: installed });
    expect(emit).toHaveBeenCalledWith('app.restart');
  });

  it('offers no way back to a version the launcher would not start', () => {
    mockVersion = 'v0.5.0';
    process.env.RALLY_GATE_LAUNCHER = 'v0.3.0';
    setCurrent({ version: 'v0.5.0', previous: 'v0.4.0' });
    expect(service.state().previous).toBeNull(); // its folder is gone
    mkdirSync(join(programDir, 'versions/0.4.0'), { recursive: true });
    expect(service.state().previous?.version).toBe('v0.4.0');
    process.env.RALLY_GATE_LAUNCHER = 'v0.4.5';
    expect(service.state().previous).toBeNull(); // the launcher's own is newer
    expect(() => service.back()).toThrow();
  });
});
