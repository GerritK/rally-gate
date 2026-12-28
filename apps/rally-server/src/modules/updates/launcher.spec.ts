import { ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const REPO = join(__dirname, '../../../../..');

// Real processes: longer than `until` waits, which says what is missing.
jest.setTimeout(30_000);

/**
 * deploy/standalone/start.js as version 0.4.0, with stand-ins for the servers.
 * `scripts/test-update.js` goes through the same with a real package.
 */
describe('start.js and versions', () => {
  let dir: string;
  let programDir: string;
  let port: number;
  let launcher: ChildProcess | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'launcher-'));
    programDir =
      process.platform === 'darwin'
        ? join(dir, 'Library/Application Support/Rally Gate')
        : join(dir, '.local/share/rally-gate');
    const server = createServer().listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));

    // The paths of macOS and Linux on every system, and this node for each version.
    let start = readFileSync(join(REPO, 'deploy/standalone/start.js'), 'utf8');
    for (const [from, to] of [
      ["process.platform === 'win32'", 'false'],
      ["join(app, 'node')", 'process.execPath'],
      ['TRIAL_MS = 60_000', 'TRIAL_MS = 1500'],
    ]) {
      expect(start).toContain(from);
      start = start.replace(from, to);
    }
    write('start.js', start);
    write(
      'node_modules/@rally-gate/shared/index.js',
      `module.exports = { ...require(${JSON.stringify(join(REPO, 'packages/shared'))}), VERSION: 'v0.4.0' };`,
    );
    write('rally-server/dist/main.js', serverCode('v0.4.0'));
  });

  afterEach(async () => {
    if (launcher && launcher.exitCode === null) {
      await end(0).catch(() => launcher?.kill('SIGKILL'));
    }
    launcher = undefined;
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  function write(path: string, content: string) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  /** Notes how it was started; answers until `/exit/<code>`, crashes or hangs. */
  function serverCode(version: string, how: 'ok' | 'crash' | 'hang' = 'ok') {
    return `
      const { LOBBY, RALLY_GATE_TRIAL, RALLY_GATE_NOT_STARTED, PORT } = process.env;
      require('node:fs').appendFileSync(${JSON.stringify(join(dir, 'starts'))},
        ['${version}', LOBBY && 'lobby', RALLY_GATE_TRIAL && 'trial',
         RALLY_GATE_NOT_STARTED && 'not ' + RALLY_GATE_NOT_STARTED].filter(Boolean).join(' ') + '\\n');
      if ('${how}' === 'crash') process.exit(1);
      if ('${how}' === 'hang') setInterval(() => {}, 1000);
      else require('node:http').createServer((req, res) => {
        const code = /^\\/exit\\/(\\d+)/.exec(req.url)?.[1];
        res.end('{"version":"${version}"}', () => code && process.exit(Number(code)));
      }).on('error', () => process.exit(1)).listen(Number(PORT));`;
  }

  function install(version: string, how?: 'ok' | 'crash' | 'hang') {
    const path = join(programDir, 'versions', version, 'app/rally-server/dist');
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'main.js'), serverCode(`v${version}`, how));
  }

  function setCurrent(current: object | string) {
    mkdirSync(programDir, { recursive: true });
    writeFileSync(
      join(programDir, 'current.json'),
      typeof current === 'string' ? current : JSON.stringify(current),
    );
  }

  const current = () =>
    JSON.parse(
      readFileSync(join(programDir, 'current.json'), 'utf8'),
    ) as unknown;

  function start(env: NodeJS.ProcessEnv = {}) {
    launcher = spawn(process.execPath, [join(dir, 'start.js')], {
      env: {
        ...process.env,
        HOME: dir,
        USERPROFILE: dir,
        EVENTS_DIR: dir,
        PORT: String(port),
        ...env,
      },
      stdio: 'ignore',
    });
  }

  const end = (code: number) => fetch(`http://127.0.0.1:${port}/exit/${code}`);

  const starts = () =>
    existsSync(join(dir, 'starts'))
      ? readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n')
      : [];

  async function until(check: () => unknown) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await delay(100);
    }
    throw new Error(`Timed out after: ${starts().join(', ')}`);
  }

  /** Until the newest server answers, `list` being every start so far. */
  async function untilStarted(...list: string[]) {
    await until(() => starts().length >= list.length);
    expect(starts()).toEqual(list);
    const [version] = list[list.length - 1].split(' ');
    await until(() =>
      fetch(`http://127.0.0.1:${port}/`)
        .then(async (res) => (await res.text()).includes(version))
        .catch(() => false),
    );
  }

  const trialOf5 = {
    version: 'v0.5.0',
    previous: 'v0.4.0',
    restore: { version: 'v0.4.0', previous: 'v0.3.9' },
  };

  it('switches into the lobby, keeps what works and removes older versions', async () => {
    start();
    await untilStarted('v0.4.0 lobby');
    install('0.5.0');
    install('0.3.0');
    install('0.6.0.partial');
    setCurrent(trialOf5);
    await end(75);
    await untilStarted('v0.4.0 lobby', 'v0.5.0 lobby trial');
    await until(() => !('restore' in (current() as object)));
    expect(current()).toEqual({ version: 'v0.5.0', previous: 'v0.4.0' });
    await until(
      () =>
        !existsSync(join(programDir, 'versions/0.3.0')) &&
        !existsSync(join(programDir, 'versions/0.6.0.partial')),
    );
    // Exit code 75 with no other version chosen: the same one, without the lobby.
    await end(75);
    await untilStarted('v0.4.0 lobby', 'v0.5.0 lobby trial', 'v0.5.0');
  });

  it.each(['crash', 'hang'] as const)(
    'goes back from a version that would %s, also after a power cut',
    async (how) => {
      install('0.5.0', how);
      setCurrent(trialOf5);
      start();
      await untilStarted('v0.5.0 lobby trial', 'v0.4.0 lobby not v0.5.0');
      expect(current()).toEqual(trialOf5.restore);
    },
  );

  it('goes back when the new version is not there', async () => {
    setCurrent(trialOf5);
    start();
    await untilStarted('v0.4.0 lobby not v0.5.0');
    expect(current()).toEqual(trialOf5.restore);
  });

  describe('without a screen', () => {
    const noScreen = { NO_SCREEN: '1' };

    it('tries a version in the lobby, then opens the event with it', async () => {
      start(noScreen);
      await untilStarted('v0.4.0');
      install('0.5.0');
      setCurrent(trialOf5);
      await end(75);
      await untilStarted('v0.4.0', 'v0.5.0 lobby trial', 'v0.5.0');
      expect(current()).toEqual({ version: 'v0.5.0', previous: 'v0.4.0' });
    });

    it.each(['crash', 'hang'] as const)(
      'opens the event with the old version after one that would %s',
      async (how) => {
        install('0.5.0', how);
        setCurrent(trialOf5);
        start(noScreen);
        await untilStarted('v0.5.0 lobby trial', 'v0.4.0 not v0.5.0');
        expect(current()).toEqual(trialOf5.restore);
      },
    );

    it('keeps its versions where RALLY_GATE_PROGRAM_DIR says', async () => {
      programDir = join(dir, 'elsewhere');
      install('0.5.0');
      setCurrent({ version: 'v0.5.0', previous: 'v0.4.0' });
      start({ ...noScreen, RALLY_GATE_PROGRAM_DIR: programDir });
      await untilStarted('v0.5.0');
    });

    // Windows has no SIGTERM: kill() ends the launcher itself.
    (process.platform === 'win32' ? it.skip : it)(
      'ends without a failure when it is stopped, also during a trial',
      async () => {
        install('0.5.0', 'hang');
        setCurrent(trialOf5);
        start(noScreen);
        await until(() => starts().length === 1);
        launcher?.kill('SIGTERM');
        await until(() => launcher?.exitCode === 0);
        expect(starts()).toEqual(['v0.5.0 lobby trial']);
        expect(current()).toEqual(trialOf5);
      },
    );
  });

  it('tries its own version too, and returns to the newer one', async () => {
    write('rally-server/dist/main.js', serverCode('v0.4.0', 'crash'));
    install('0.5.0');
    const restore = { version: 'v0.5.0', previous: 'v0.4.0' };
    setCurrent({ version: 'v0.4.0', restore });
    start();
    await untilStarted('v0.4.0 lobby trial', 'v0.5.0 lobby not v0.4.0');
    expect(current()).toEqual(restore);
  });

  it('runs without a version that worked once, and asks again next time', async () => {
    install('0.6.0', 'crash');
    install('0.5.0', 'crash');
    setCurrent({ version: 'v0.6.0', previous: 'v0.5.0' });
    start();
    await untilStarted(
      'v0.6.0 lobby',
      'v0.5.0 lobby not v0.6.0',
      'v0.4.0 lobby not v0.5.0',
    );
    expect(current()).toEqual({ version: 'v0.6.0', previous: 'v0.5.0' });
  });

  it.each([
    'null',
    '{"vers',
    '{"version":"../../elsewhere"}',
    '{"version":"v0.3.0"}',
  ])('runs its own version with %s in current.json', async (content) => {
    install('0.3.0');
    setCurrent(content);
    start();
    await untilStarted('v0.4.0 lobby');
  });

  it("doesn't blame the version when another program has the port", async () => {
    install('0.5.0');
    setCurrent(trialOf5);
    const other = createServer((_, res) => res.end('{}')).listen(port);
    start();
    await until(() => launcher?.exitCode === 1);
    other.closeAllConnections();
    await new Promise((resolve) => other.close(resolve));
    expect(starts()).toEqual(['v0.5.0 lobby trial']);
    expect(current()).toEqual(trialOf5);
  });
});
