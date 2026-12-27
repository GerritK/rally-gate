import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, TestContext } from 'node:test';

// deploy/rally-gate-update and setup-gate-pi.sh on a Pi in a folder: their fixed
// paths rewritten into it, the system commands faked. On Windows only from Git
// Bash, like gate-net.spec.ts.
const skip = process.platform === 'win32' && !process.env.MSYSTEM;
const DEPLOY = join(__dirname, '..', '..', '..', 'deploy');

/**
 * Before every command that changes something: counts it, and at number $CUT
 * the power goes. `units` and `running` are the versions systemd has.
 */
const COMMANDS = `#!/bin/bash
name="\${0##*/}"
n=$(($(cat "$FAKE/count" 2>/dev/null || echo 0) + 1))
echo $n >"$FAKE/count"
if [ "$n" = "$CUT" ]; then kill -9 "$(cat "$FAKE/pid")"; exit 1; fi
current="$FAKE/opt/rally-gate/current"
case "$name" in
  runuser) shift 3; exec "$@" ;;
  flock | visudo | sync) ;;
  sleep) [ ! -e "$FAKE/opens-page" ] || printf "v$(cat "$FAKE/running")" >"$FAKE/etc/rally-gate/page-opened" ;;
  node)
    head -c 6 "$2" | grep -q signed || { echo "update refused" >&2; exit 1; }
    tail -c +7 "$2" >"$3"
    tail -c +7 "$2" | tar -xzO pkg/version ;;
  curl) [ ! -e "$current/broken" ] || exit 7
    echo "{\\"version\\":\\"v$(cat "$FAKE/running")\\"}" ;;
  systemctl)
    echo "$*" >>"$FAKE/systemctl"
    case "$*" in
      "restart rally-gate-agent rally-gate-config")
        cat "$current/version" >"$FAKE/running"
        rm -f "$FAKE/run/rally-gate-agent/"*
        if [ ! -e "$current/broken" ] && [ ! -e "$FAKE/no-server" ]; then
          : >"$FAKE/run/rally-gate-agent/server-reached"
          : >"$FAKE/run/rally-gate-agent/server-connected"
        fi ;;
      "is-active -q rally-gate-agent") [ ! -e "$current/broken" ] ;;
    esac ;;
  *) PATH="\${PATH#*:}" exec "$name" "$@" ;;
esac
`;

/** A script of deploy/ with its paths inside `root`, as bash names it. */
function rewritten(name: string, root: string): string {
  return (
    readFileSync(join(DEPLOY, name), 'utf8')
      .replace(/(?<![\w}./])\/(opt|etc|run|usr\/local)\//g, `${root}/$1/`)
      // The waiting is faked, its rounds still cost time.
      .replace('i <= 60', 'i <= 4')
  );
}

/** What the setup script of a fake version does: its units are that version's. */
const SETUP = `d="$(dirname "$0")"
[ ! -e "$d/../no-setup" ] || exit 1
systemctl daemon-reload
cat "$d/../version" >"$FAKE/units"
cat "$d/rally-gate-update" >"$FAKE/usr/local/sbin/rally-gate-update.new"
mv "$FAKE/usr/local/sbin/rally-gate-update.new" "$FAKE/usr/local/sbin/rally-gate-update"
`;

/** A Pi running 0.4.0, logged in to its server. One per test: they run at once. */
class FakePi {
  readonly dir = mkdtempSync(join(tmpdir(), 'gate-update-'));
  root = '';

  static async create(t: TestContext): Promise<FakePi> {
    const pi = new FakePi();
    t.after(() => rmSync(pi.dir, { recursive: true, force: true }));
    pi.root = (await pi.bash('pwd')).stdout.trim();
    for (const dir of [
      'bin',
      'usr/local/sbin',
      'usr/local/bin',
      'etc/rally-gate',
      'etc/systemd/system',
      'etc/sudoers.d',
      'run/rally-gate-agent',
    ]) {
      mkdirSync(pi.at(dir), { recursive: true });
    }
    for (const name of [
      ...['runuser', 'flock', 'sleep', 'visudo', 'sync', 'node', 'curl'],
      ...['systemctl', 'ln', 'mv', 'rm', 'mkdir', 'tar', 'cp'],
    ]) {
      writeFileSync(pi.at(`bin/${name}`), COMMANDS, { mode: 0o755 });
    }
    pi.makeVersion('opt/rally-gate/versions/0.3.0', '0.3.0');
    pi.makeVersion('opt/rally-gate/versions/0.4.0', '0.4.0');
    await pi.bash(
      'ln -sfn "$PWD/opt/rally-gate/versions/0.4.0" opt/rally-gate/current',
    );
    pi.write(
      'usr/local/sbin/rally-gate-update',
      rewritten('rally-gate-update', pi.root),
    );
    pi.write('units', '0.4.0\n');
    pi.write('running', '0.4.0\n');
    pi.write('run/rally-gate-agent/server-reached', '');
    pi.write('run/rally-gate-agent/server-connected', '');
    return pi;
  }

  /** The server went away after the login: `server-reached` stays. */
  loseServer() {
    this.write('no-server', '');
    rmSync(this.at('run/rally-gate-agent/server-connected'));
  }

  at = (path: string) => join(this.dir, path);
  read = (path: string) => readFileSync(this.at(path), 'utf8').trim();
  write = (path: string, text: string) => writeFileSync(this.at(path), text);
  versions = () => readdirSync(this.at('opt/rally-gate/versions')).sort();

  bash(script: string) {
    return new Promise<{ status: number; stdout: string; stderr: string }>(
      (resolve) =>
        execFile(
          'bash',
          ['-c', script],
          {
            cwd: this.dir,
            env: {
              ...process.env,
              FAKE: this.root,
              // Symlinks that need no privilege on Windows; ignored elsewhere.
              MSYS: 'winsymlinks:sys',
            },
          },
          (err, stdout, stderr) =>
            resolve({
              status: err ? Number(err.code) || 1 : 0,
              stdout,
              stderr,
            }),
        ),
    );
  }

  /** The updater as systemd starts it, cut off at the `cut`th command. */
  updater(mode = '', cut = 0) {
    rmSync(this.at('count'), { force: true });
    return this.bash(
      `export CUT=${cut}; echo $$ >pid; PATH="$PWD/bin:$PATH"
       exec bash "$FAKE/usr/local/sbin/rally-gate-update" ${mode}`,
    );
  }

  async boot() {
    rmSync(this.at('run'), { recursive: true });
    mkdirSync(this.at('run/rally-gate-agent'), { recursive: true });
    // The services start by themselves, from whatever `current` is.
    const services = await this.bash(
      'PATH="$PWD/bin:$PATH" systemctl restart rally-gate-agent rally-gate-config',
    );
    assert.equal(services.status, 0, services.stderr);
    const run = await this.updater('check');
    assert.equal(run.status, 0, run.stderr);
  }

  makeVersion(dir: string, version: string, broken?: string) {
    mkdirSync(this.at(`${dir}/deploy`), { recursive: true });
    this.write(`${dir}/version`, `${version}\n`);
    this.write(`${dir}/deploy/setup-gate-pi.sh`, SETUP);
    this.write(
      `${dir}/deploy/rally-gate-update`,
      // The version on trial must not be what decides about itself.
      broken
        ? `[ ! -e "$FAKE/opt/rally-gate/update/pending" ] || exec bash "$FAKE/opt/rally-gate/update/updater" "$@"\nexit 1\n`
        : rewritten('rally-gate-update', this.root),
    );
    if (broken) this.write(`${dir}/${broken}`, '');
  }

  /** gate-config has stored the package of `version`. */
  async upload(version: string, broken?: string, head = 'signed') {
    this.makeVersion('pkg', version, broken);
    const tar = await this.bash(
      `tar -czf pkg.tar.gz pkg && { printf ${head}; cat pkg.tar.gz; } >etc/rally-gate/update.bin`,
    );
    assert.equal(tar.status, 0, tar.stderr);
    rmSync(this.at('pkg'), { recursive: true });
  }

  async assertRuns(version: string, message?: string) {
    const current = await this.bash(
      'basename "$(readlink opt/rally-gate/current)"; cat opt/rally-gate/current/version',
    );
    assert.equal(current.stdout, `${version}\n${version}\n`, message);
    assert.equal(this.read('units'), version, message);
    assert.equal(this.read('running'), version, message);
    assert.equal(existsSync(this.at('opt/rally-gate/update')), false, message);
    assert.equal(
      existsSync(this.at('etc/rally-gate/update.bin')),
      false,
      message,
    );
  }
}

const parallel = { skip, concurrency: true };

test('deploy/rally-gate-update', parallel, async (suite) => {
  const tests: Promise<void>[] = [];
  const it = (name: string, run: (pi: FakePi) => Promise<void>) =>
    tests.push(suite.test(name, async (t) => run(await FakePi.create(t))));

  it('installs the new version, keeps the previous one', async (pi) => {
    await pi.upload('0.5.0');
    const run = await pi.updater();
    assert.equal(run.status, 0, run.stderr);
    await pi.assertRuns('0.5.0');
    assert.deepEqual(pi.versions(), ['0.4.0', '0.5.0']);
    assert.doesNotMatch(pi.read('systemctl'), /chrony/);
  });

  it('an update nobody signed changes nothing', async (pi) => {
    await pi.upload('0.5.0', undefined, 'forged');
    assert.notEqual((await pi.updater()).status, 0);
    await pi.assertRuns('0.4.0');
    assert.deepEqual(pi.versions(), ['0.3.0', '0.4.0']);
    assert.equal(existsSync(pi.at('systemctl')), false);
  });

  for (const broken of ['broken', 'no-setup']) {
    it(`a version that fails is undone: ${broken}`, async (pi) => {
      await pi.upload('0.5.0', broken);
      const run = await pi.updater();
      assert.equal(run.status, 0, run.stderr);
      await pi.assertRuns('0.4.0');
      assert.deepEqual(pi.versions(), ['0.3.0', '0.4.0']);
    });
  }

  it('logged in before, so an opened page is not enough', async (pi) => {
    await pi.upload('0.5.0');
    pi.write('no-server', '');
    pi.write('opens-page', '');
    await pi.updater();
    await pi.assertRuns('0.4.0');
  });

  it('without a server before, opening the page is enough', async (pi) => {
    await pi.upload('0.5.0');
    pi.loseServer();
    pi.write('opens-page', '');
    await pi.updater();
    await pi.assertRuns('0.5.0');
  });

  it('without a server before, a login is enough too', async (pi) => {
    await pi.upload('0.5.0');
    pi.loseServer();
    rmSync(pi.at('no-server'));
    await pi.updater();
    await pi.assertRuns('0.5.0');
  });

  it('a page opened in an earlier update proves nothing', async (pi) => {
    await pi.upload('0.5.0');
    pi.loseServer();
    pi.write('etc/rally-gate/page-opened', 'v0.5.0');
    await pi.updater();
    await pi.assertRuns('0.4.0');
  });

  it('nothing known about the login: it is required', async (pi) => {
    await pi.upload('0.5.0');
    pi.loseServer();
    pi.write('opens-page', '');
    rmSync(pi.at('run/rally-gate-agent'), { recursive: true });
    await pi.updater();
    await pi.assertRuns('0.4.0');
  });

  await Promise.all(tests);
});

test(
  'the power goes at any step: one whole version runs after it',
  { skip },
  async (t) => {
    type Kind = 'good' | 'broken' | 'offline';
    const prepare = async (kind: Kind) => {
      const pi = await FakePi.create(t);
      await pi.upload('0.5.0', kind === 'broken' ? kind : undefined);
      if (kind === 'offline') {
        pi.loseServer();
        pi.write('opens-page', '');
      }
      return pi;
    };
    const cuts: { kind: Kind; cut: number }[] = [];
    await Promise.all(
      (['good', 'broken', 'offline'] as const).map(async (kind) => {
        const pi = await prepare(kind);
        assert.equal((await pi.updater()).status, 0);
        const steps = Number(pi.read('count'));
        assert.ok(steps > 20, `${steps} steps`);
        for (let cut = 1; cut <= steps; cut++) cuts.push({ kind, cut });
      }),
    );

    const outcomes = {
      good: new Set<string>(),
      broken: new Set<string>(),
      offline: new Set<string>(),
    };
    const worker = async () => {
      for (let next = cuts.pop(); next; next = cuts.pop()) {
        const { kind, cut } = next;
        const what = `${kind} update, cut at command ${cut}`;
        const pi = await prepare(kind);
        assert.notEqual((await pi.updater('', cut)).status, 0, what);
        await pi.boot();
        const runs = pi.read('running');
        outcomes[kind].add(runs);
        await pi.assertRuns(runs, what);
        assert.ok(!pi.versions().some((v) => v.endsWith('.new')), what);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(12, availableParallelism()) }, worker),
    );
    assert.deepEqual([...outcomes.good].sort(), ['0.4.0', '0.5.0']);
    assert.deepEqual([...outcomes.offline].sort(), ['0.4.0', '0.5.0']);
    assert.deepEqual([...outcomes.broken], ['0.4.0']);
  },
);

test('the setup script can run again and again', { skip }, async (t) => {
  const pi = await FakePi.create(t);
  mkdirSync(pi.at('deploy'));
  for (const name of [
    'setup-gate-pi.sh',
    'rally-gate-net',
    'rally-gate-update',
  ]) {
    pi.write(`deploy/${name}`, rewritten(name, pi.root));
  }
  for (let i = 0; i < 2; i++) {
    const run = await pi.bash(
      'PATH="$PWD/bin:$PATH" bash deploy/setup-gate-pi.sh',
    );
    assert.equal(run.status, 0, run.stderr);
  }
  assert.deepEqual(readdirSync(pi.at('etc/sudoers.d')), ['rally-gate-config']);
  assert.deepEqual(
    readdirSync(pi.at('etc/systemd/system')).filter((f) =>
      f.includes('update'),
    ),
    ['rally-gate-update-check.service', 'rally-gate-update.service'],
  );
  assert.match(
    pi.read('etc/sudoers.d/rally-gate-config'),
    /^rally-gate ALL=\(root\) NOPASSWD: \/usr\/bin\/systemctl start rally-gate-update$/m,
  );
  assert.match(pi.read('systemctl'), /enable .*rally-gate-update-check/);
  assert.equal(
    pi.read('usr/local/sbin/rally-gate-update'),
    rewritten('rally-gate-update', pi.root).trim(),
  );
});
