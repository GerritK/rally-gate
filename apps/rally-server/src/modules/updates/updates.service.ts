import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ApiErrorBody,
  ApiErrorCode,
  AvailableUpdate,
  isNewerRelease,
  isReleaseVersion,
  RallyStatus,
  RELEASE_MANIFEST_NAME,
  RELEASE_SIGNATURE_NAME,
  ReleaseFile,
  UpdateState,
  VERSION,
} from '@rally-gate/shared';
import {
  isReleaseFile,
  verifyReleaseManifest,
} from '@rally-gate/shared/dist/release-signature';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DataSource } from 'typeorm';
import { apiError } from '../../common/api-error';
import { eventsDir, resolveEventFile } from '../event-files/event-files';
import {
  eventsNeedingNewerVersion,
  hasActiveStage,
  storedRallyStatus,
} from '../event-files/event-version';
import { LATEST_RELEASE_URL, RELEASES_URL } from './release-address';

const run = promisify(execFile);

/** The lobby asks on every load, and no internet is the normal case. */
const ASK_TIMEOUT_MS = 5000;
/** Without a single byte, not for the whole download. */
const STALLED_MS = 30_000;

/** `current.json` in the program folder; the other side is start.js. */
interface CurrentVersion {
  version: string;
  /** What "Back to" offers. */
  previous?: string;
  /** What start.js puts back unless `version` proves itself. */
  restore?: CurrentVersion;
}

interface Release {
  update: AvailableUpdate;
  file: ReleaseFile;
}

/** Stops an update with a text for the organiser. */
class UpdateError extends HttpException {
  constructor(body: ApiErrorBody) {
    super(body, 500);
  }
}

/**
 * Puts a newer version beside the running one and asks the launcher to switch.
 * The launcher tries that version in the lobby. In the lobby no event is open
 * anyway; without a screen one is (`updatesInEvent`), and the launcher opens it
 * again afterwards.
 */
@Injectable()
export class UpdatesService implements OnModuleDestroy {
  private readonly logger = new Logger(UpdatesService.name);
  /** The one the page has shown, so exactly that one is installed. */
  private release: Release | null = null;
  private progress: UpdateState['progress'] = null;
  private error: ApiErrorBody | null = null;
  private readonly closing = new AbortController();

  constructor(
    private readonly emitter: EventEmitter2,
    /** Only with an event open. */
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  /** Opening an event meanwhile gives up the update. */
  onModuleDestroy() {
    this.closing.abort();
  }

  state(): UpdateState {
    const previous = this.previousVersion();
    const events = eventsDir();
    return {
      progress: this.progress,
      error: this.error,
      notStarted: process.env.RALLY_GATE_NOT_STARTED ?? null,
      previous: previous
        ? {
            version: previous,
            events: events ? eventsNeedingNewerVersion(events, previous) : [],
          }
        : null,
    };
  }

  /** Null as well when GitHub doesn't answer: usually there is no internet. */
  async findUpdate(): Promise<AvailableUpdate | null> {
    if (!programDir() || !isReleaseVersion(VERSION)) return null;
    try {
      this.release = await findRelease();
    } catch (err) {
      this.logger.log(`No answer about updates: ${String(err)}`);
      this.release = null;
    }
    return this.release?.update ?? null;
  }

  /** Answers at once; `state()` tells how it goes. */
  start(): void {
    if (this.progress) return;
    const dir = programDir();
    const { release } = this;
    if (!dir || !release || release.update.launcherTooOld) {
      throw notAvailable();
    }
    this.assertNotInUse();
    this.error = null;
    this.progress = {
      version: release.update.version,
      step: 'download',
      percent: 0,
    };
    void this.install(dir, release).catch((err: unknown) => {
      this.progress = null;
      this.error =
        err instanceof HttpException
          ? (err.getResponse() as ApiErrorBody)
          : installFailed(err as Error);
      this.logger.error(this.error.message);
    });
  }

  back(): void {
    if (this.progress) return;
    const dir = programDir();
    const version = this.previousVersion();
    if (!dir || !version) throw notAvailable();
    // Not in the lobby: it is the way out when this version fails to open the
    // running event, which then can't be closed first.
    if (this.dataSource) this.assertNotInUse();
    this.switchTo(dir, { version });
  }

  private async install(dir: string, { update, file }: Release) {
    const { version } = update;
    // Checked before anything reaches the disk.
    const data = await this.download(version, file);
    if (!isReleaseFile(file, data)) {
      throw new UpdateError(
        apiError(
          ApiErrorCode.UPDATE_NOT_GENUINE,
          `${file.name} is not the file of release ${version}`,
        ),
      );
    }
    this.progress = { version, step: 'unpack', percent: 100 };
    await unpack(data, versionDir(dir, version));
    this.closing.signal.throwIfAborted();
    // Again: with an event open, the rally went on during the download.
    this.assertNotInUse();
    this.switchTo(dir, { version, previous: VERSION });
  }

  private async download(version: string, file: ReleaseFile): Promise<Buffer> {
    const stalled = new AbortController();
    const timer = setTimeout(() => stalled.abort(), STALLED_MS);
    try {
      const res = await fetch(assetUrl(version, file.name), {
        signal: AbortSignal.any([stalled.signal, this.closing.signal]),
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        timer.refresh();
        chunks.push(chunk);
        size += chunk.length;
        if (size > file.size) break;
        const percent = Math.floor((size / file.size) * 100);
        this.progress = { version, step: 'download', percent };
      }
      return Buffer.concat(chunks);
    } catch (err) {
      throw new UpdateError(
        apiError(
          ApiErrorCode.UPDATE_DOWNLOAD_FAILED,
          `Downloading ${file.name} failed: ${String(err)}`,
        ),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private switchTo(dir: string, next: CurrentVersion): void {
    const current = readCurrent(dir);
    delete current?.restore;
    writeCurrent(dir, {
      ...next,
      // Another version there means that one didn't start.
      restore: current?.version === VERSION ? current : { version: VERSION },
    });
    this.progress = { version: next.version, step: 'restart', percent: 100 };
    this.emitter.emit('app.restart');
  }

  /** The open event, or the one the lobby would continue with, is in use. */
  private assertNotInUse(): void {
    const dir = eventsDir();
    const file = dir && resolveEventFile(dir);
    if (!dir || !file) return;
    // Can't be opened to close anything, and the update is what it needs.
    if (eventsNeedingNewerVersion(dir, VERSION).includes(file)) return;
    if (storedRallyStatus(dir, file) === RallyStatus.RUNNING) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.UPDATE_WHILE_RUNNING,
          `${file} is running: close the rally first`,
          { file },
        ),
      );
    }
    // A shakedown or qualifying stage needs no running rally.
    if (hasActiveStage(dir, file)) {
      throw new ConflictException(
        apiError(
          ApiErrorCode.UPDATE_WHILE_STAGE_ACTIVE,
          `${file} has an active stage: close it first`,
          { file },
        ),
      );
    }
  }

  /** Null unless the launcher would really start it. */
  private previousVersion(): string | null {
    const dir = programDir();
    const current = dir && readCurrent(dir);
    if (!current || current.version !== VERSION || !current.previous) {
      return null;
    }
    const launcher = process.env.RALLY_GATE_LAUNCHER ?? '';
    const there =
      current.previous === launcher ||
      (isNewerRelease(current.previous, launcher) &&
        existsSync(versionDir(dir, current.previous)));
    return there ? current.previous : null;
  }
}

/** Set by the launcher: without one nothing could start another version. */
const programDir = () => process.env.RALLY_GATE_PROGRAM_DIR || null;

const versionDir = (dir: string, version: string) =>
  join(dir, 'versions', version.slice(1));

const assetUrl = (version: string, name: string) =>
  `${RELEASES_URL}/download/${version}/${name}`;

const notAvailable = () =>
  new ConflictException(
    apiError(
      ApiErrorCode.UPDATE_NOT_AVAILABLE,
      'There is no such version to switch to',
    ),
  );

function installFailed(err: Error & { stderr?: string }): ApiErrorBody {
  // Of the unpacker its last line, of Node the text without the path.
  const reason =
    err.stderr?.trim().split(/\r?\n/).pop() || err.message.split(', ')[0];
  return apiError(
    ApiErrorCode.UPDATE_INSTALL_FAILED,
    `The update could not be unpacked: ${reason}`,
    { reason },
  );
}

/** The latest release if it is newer, genuine and has a package for this system. */
async function findRelease(): Promise<Release | null> {
  const signal = AbortSignal.timeout(ASK_TIMEOUT_MS);
  const get = async (url: string) => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res;
  };
  const latest = (await (await get(LATEST_RELEASE_URL)).json()) as {
    tag_name: string;
    body?: string | null;
  };
  const version = latest.tag_name;
  if (!isNewerRelease(version, VERSION)) return null;

  const [bytes, signature] = await Promise.all(
    [RELEASE_MANIFEST_NAME, RELEASE_SIGNATURE_NAME].map(async (name) =>
      Buffer.from(await (await get(assetUrl(version, name))).arrayBuffer()),
    ),
  );
  const manifest = verifyReleaseManifest(bytes, signature);
  // The version too, or an old release could be passed off as a new one.
  if (manifest?.version !== version) {
    throw new Error(`release.json of ${version} has no valid signature`);
  }
  const target = `${{ win32: 'windows', darwin: 'macos' }[process.platform as string] ?? process.platform}-${process.arch}`;
  const file = manifest.files.find((f) => f.target === target);
  if (!file) return null;
  return {
    file,
    update: {
      version,
      changes: [...(latest.body ?? '').matchAll(/^- (.+?)\r?$/gm)].map(
        (match) => match[1],
      ),
      url: `${RELEASES_URL}/tag/${version}`,
      launcherTooOld:
        !!manifest.minLauncher &&
        isNewerRelease(
          manifest.minLauncher,
          process.env.RALLY_GATE_LAUNCHER ?? '',
        ),
    },
  };
}

/**
 * `target` appears complete or not at all. The launcher removes what a kill
 * leaves behind, after the next update that works.
 */
async function unpack(data: Buffer, target: string): Promise<void> {
  const temp = `${target}.partial`;
  const archive = join(temp, 'package');
  const content = join(temp, 'content');
  try {
    await rm(temp, { recursive: true, force: true });
    await mkdir(content, { recursive: true });
    await writeFile(archive, data);
    // Each package is made with the same tool (package-standalone.js).
    if (process.platform === 'darwin') {
      await run('ditto', ['-x', '-k', archive, content]);
    } else {
      const tar =
        process.platform === 'win32'
          ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
          : 'tar';
      await run(tar, ['-xf', archive, '-C', content]);
    }
    // tar doesn't: after a power cut `current.json` could name a version whose
    // files never reached the SD card.
    if (process.platform === 'linux') await run('sync', []);
    const [folder] = await readdir(content);
    // One that didn't start, or that was left with "Back to".
    await rm(target, { recursive: true, force: true });
    await renameWhenFree(join(content, folder), target);
  } finally {
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Virus scanners hold on to a fresh exe for a moment, and Windows refuses then. */
async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      if (attempt === 20) throw err;
      await delay(500);
    }
  }
}

function readCurrent(dir: string): CurrentVersion | null {
  try {
    return JSON.parse(
      readFileSync(join(dir, 'current.json'), 'utf8'),
    ) as CurrentVersion | null;
  } catch {
    return null;
  }
}

function writeCurrent(dir: string, current: CurrentVersion): void {
  const path = join(dir, 'current.json');
  writeFileSync(`${path}.new`, JSON.stringify(current, null, 2), {
    flush: true,
  });
  renameSync(`${path}.new`, path);
}
