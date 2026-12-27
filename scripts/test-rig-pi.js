// A Pi in a folder, for scripts/test-rig.js: the packaged gate with its real
// units, setup script and `rally-gate-update`. Only systemd and what needs root
// are stood in for. On Windows from Git Bash only, like the deploy/ specs.
const assert = require('assert/strict');
const { execFile } = require('child_process');
const { createHash, generateKeyPairSync, sign } = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { promisify } = require('util');

// Never the Sync kind: the rig itself answers these processes.
const exec = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const WINDOWS = process.platform === 'win32';
const CONFIG_PORT = 58439;

/** As bash names it: C:\a is /c/a there. */
const forBash = (file) =>
  WINDOWS
    ? file
        .replaceAll('\\', '/')
        .replace(/^(\w):/, (_, d) => `/${d.toLowerCase()}`)
    : file;
const forNode = (file) =>
  WINDOWS ? file.replace(/^\/(\w)\//, (_, d) => `${d.toUpperCase()}:/`) : file;

/** Replaced, and really there: a renamed path must fail here, not test nothing. */
function replaceIn(file, replacements) {
  let text = fs.readFileSync(file, 'utf8');
  for (const [from, to] of replacements) {
    const replaced = text.replaceAll(from, to);
    assert.notEqual(replaced, text, `${from} is not in ${file}`);
    text = replaced;
  }
  fs.writeFileSync(file, text);
}

// `node` and `systemctl` come as arguments of a script, so what they do is the
// rig's: systemd below, and node on a path that Windows can follow.
const STUBS = {
  sudo: 'exec "$@"',
  runuser: 'shift 3; exec "$@"',
  systemctl: 'exec curl -fsS --max-time 60 --data-raw "$*" "$SYSTEMD"',
  node: 'file="$(readlink -f "$1")"; shift; exec "$NODE" "$file" "$@"',
  flock: '',
  visudo: '',
  sync: '',
  // This machine's own must neither vouch for a clock nor be reconfigured.
  chronyc: 'exit 1',
  nmcli: 'exit 1',
  journalctl: 'exit 1',
};

// Windows starts no bash script by name.
const THROUGH_BASH = `const cp = require('child_process');
const { promisify } = require('util');
const real = cp.execFile;
const args = (command, rest) => ['bash', ['-c', 'exec "$0" "$@"', command, ...rest]];
cp.execFile = (command, rest, ...more) => real(...args(command, rest), ...more);
cp.execFile[promisify.custom] = (command, rest, options) =>
  promisify(real)(...args(command, rest), options);
`;

/**
 * `launch(name, command, args, options)` starts a process of the rig, `kill`
 * ends one. Versions are packaged by scripts/package-gate.js, then given their
 * number, a throwaway key and this folder's paths.
 */
async function createPi({ dir, gateId, key, mqttPort, launch, kill }) {
  const pi = path.join(dir, 'pi');
  const at = (file) => path.join(pi, file);
  const root = forBash(pi);
  for (const folder of [
    'bin',
    'opt/rally-gate/versions',
    'etc/rally-gate',
    'etc/systemd/system',
    'etc/sudoers.d',
    'run',
    'usr/local/bin',
    'usr/local/sbin',
  ]) {
    fs.mkdirSync(at(folder), { recursive: true });
  }
  for (const [name, script] of Object.entries(STUBS)) {
    fs.writeFileSync(at(`bin/${name}`), `#!/bin/bash\n${script}\n`, {
      mode: 0o755,
    });
  }
  fs.writeFileSync(at('through-bash.js'), THROUGH_BASH);
  fs.writeFileSync(at('model'), 'Raspberry Pi in a folder');
  fs.writeFileSync(at('opt/rally-gate/system-level'), '1');
  fs.writeFileSync(at('etc/rally-gate/gate.key'), key);
  fs.writeFileSync(
    at('etc/rally-gate/gate.env'),
    `GATE_ID=${gateId}\nMQTT_HOST=127.0.0.1\nMQTT_PORT=${mqttPort}\nHEARTBEAT_INTERVAL_MS=1000\n`,
  );

  const env = {
    ...process.env,
    PATH: at('bin') + path.delimiter + process.env.PATH,
    NODE: forBash(process.execPath),
    MSYS: 'winsymlinks:sys',
  };
  const bash = async (script) =>
    (await exec('bash', ['-c', script], { cwd: pi, env })).stdout.trim();

  // systemd: the units the setup script wrote, as far as they matter here.
  const running = new Map();
  /** What `rally-gate-update` said, all its runs. */
  let updateLog = '';
  async function stop(unit) {
    const child = running.get(unit);
    if (child && child.exitCode === null && child.signalCode === null) {
      await kill(child);
    }
    running.delete(unit);
  }
  async function start(unit) {
    const text = fs.readFileSync(
      at(`etc/systemd/system/${unit}.service`),
      'utf8',
    );
    const value = (name) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1];
    const settings = value('EnvironmentFile')
      ? fs
          .readFileSync(forNode(value('EnvironmentFile')), 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => line.split(/=(.*)/).slice(0, 2))
      : [];
    const runtimeDir = value('RuntimeDirectory');
    if (runtimeDir) fs.mkdirSync(at(`run/${runtimeDir}`), { recursive: true });
    const [command, ...args] = value('ExecStart').split(' ');
    const isNode = command === '/usr/bin/node';
    const workDir = value('WorkingDirectory');
    const child = launch(
      unit,
      isNode ? process.execPath : 'bash',
      isNode ? args : [command, ...args],
      {
        cwd: workDir ? forNode(await bash(`readlink -f "${workDir}"`)) : pi,
        env: {
          ...env,
          ...Object.fromEntries(settings),
          ...(runtimeDir && { RUNTIME_DIRECTORY: at(`run/${runtimeDir}`) }),
          ...(WINDOWS &&
            isNode && {
              NODE_OPTIONS: `--require "${at('through-bash.js').replaceAll('\\', '/')}"`,
            }),
        },
      },
    );
    running.set(unit, child);
    if (unit === 'rally-gate-update') {
      child.on('exit', () => (updateLog += child.log));
    }
    child.on('exit', () => {
      if (runtimeDir && value('RuntimeDirectoryPreserve') !== 'yes') {
        fs.rmSync(at(`run/${runtimeDir}`), { recursive: true, force: true });
      }
    });
  }
  const active = (unit) => running.get(unit)?.exitCode === null;
  async function systemctl(line) {
    const [verb, ...rest] = line.split(' ');
    const units = rest.filter((word) => !word.startsWith('-'));
    if (verb === 'is-active') return units.some(active);
    if (verb === 'restart') await Promise.all(units.map(stop));
    if (verb === 'restart' || verb === 'start') {
      for (const unit of units) if (!active(unit)) await start(unit);
    }
    return true;
  }
  const systemd = http.createServer(async (req, res) => {
    let line = '';
    for await (const chunk of req) line += chunk;
    const ok = await systemctl(line).catch((err) => {
      console.error(err);
      return false;
    });
    res.writeHead(ok ? 200 : 500).end();
  });
  await new Promise((resolve) => systemd.listen(0, '127.0.0.1', resolve));
  env.SYSTEMD = `http://127.0.0.1:${systemd.address().port}`;

  const signer = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = signer.publicKey.export({ type: 'spki', format: 'pem' });

  /** Unpacks what package-gate.js built into a folder and makes it `version`. */
  async function makeVersion(version, { broken = false } = {}) {
    const { VERSION } = require(path.join(ROOT, 'packages/shared/dist'));
    const name = `rally-gate-${VERSION.replace(/^v/, '')}-gate-pi`;
    const work = at(`build-${version}${broken ? '-broken' : ''}`);
    fs.mkdirSync(work);
    fs.copyFileSync(
      path.join(ROOT, 'dist-gates', `${name}.tar.gz`),
      path.join(work, 'package.tar.gz'),
    );
    await exec('tar', ['-xzf', 'package.tar.gz'], { cwd: work });
    const pkg = path.join(work, name);
    const js = (file) => path.join(pkg, 'apps/gate/dist', file);
    const native = pi.replaceAll('\\', '/');
    const isVersion = [`"${VERSION}"`, `"${version}"`];
    const isKey = [
      /RELEASE_PUBLIC_KEYS = \[[^\]]*\]/g,
      `RELEASE_PUBLIC_KEYS = [${JSON.stringify(publicKey)}]`,
    ];
    const opt = ['/opt/rally-gate/', `${native}/opt/rally-gate/`];
    const etc = ['/etc/rally-gate/', `${native}/etc/rally-gate/`];
    const run = ['/run/rally-gate-agent', `${native}/run/rally-gate-agent`];
    const model = ['/proc/device-tree/model', `${native}/model`];
    replaceIn(js('agent/main.js'), [isVersion, opt, etc, run, model]);
    replaceIn(js('gate-config/main.js'), [
      ...[isVersion, isKey, opt, etc, run],
      ['/run/chrony-rally', `${native}/run/chrony-rally`],
      ['GATE_CONFIG_PORT = 57439', `GATE_CONFIG_PORT = ${CONFIG_PORT}`],
    ]);
    replaceIn(js('update/verify-cli.js'), [isVersion, isKey, opt]);
    const paths = ['opt', 'etc', 'run', 'usr/local'];
    for (const script of ['setup-gate-pi.sh', 'rally-gate-update']) {
      const file = path.join(pkg, 'deploy', script);
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, 'utf8')
          .replace(
            new RegExp(`(?<![\\w}./])/(${paths.join('|')})/`, 'g'),
            `${root}/$1/`,
          ),
      );
    }
    replaceIn(path.join(pkg, 'deploy/rally-gate-update'), [
      [':57439/', `:${CONFIG_PORT}/`],
      ['sleep 3', 'sleep 0.2'],
    ]);
    if (broken) fs.writeFileSync(js('agent/main.js'), 'process.exit(1);\n');
    return { work, name };
  }

  return {
    configPort: CONFIG_PORT,
    publicKey,
    /** A first install: what install-gate-pi.sh leaves behind. */
    async install(version) {
      const { work, name } = await makeVersion(version);
      const target = `opt/rally-gate/versions/${version.slice(1)}`;
      fs.renameSync(path.join(work, name), at(target));
      await bash(
        `ln -sfn "${root}/${target}" opt/rally-gate/current && bash ${target}/deploy/setup-gate-pi.sh`,
      );
      await systemctl('start rally-gate-agent rally-gate-config');
    },
    /** The gate files of a server package, as signed by the release job. */
    async release(version, gatesDir, options) {
      const { work, name } = await makeVersion(version, options);
      fs.rmSync(gatesDir, { recursive: true, force: true });
      fs.mkdirSync(gatesDir, { recursive: true });
      const file = `rally-gate-${version.slice(1)}-gate-pi.tar.gz`;
      await exec('tar', ['-czf', file, name], { cwd: work });
      const data = fs.readFileSync(path.join(work, file));
      fs.writeFileSync(path.join(gatesDir, file), data);
      const manifest = JSON.stringify({
        version,
        files: [
          {
            target: 'gate-pi',
            name: file,
            size: data.length,
            sha256: createHash('sha256').update(data).digest('hex'),
            systemLevel: 1,
          },
        ],
      });
      fs.writeFileSync(path.join(gatesDir, 'release.json'), manifest);
      fs.writeFileSync(
        path.join(gatesDir, 'release.json.sig'),
        sign('sha256', Buffer.from(manifest), signer.privateKey),
      );
    },
    updateLog: () => updateLog,
    updating: () => active('rally-gate-update'),
    /** The version `current` points to, and those kept beside it. */
    current: () => bash('basename "$(readlink opt/rally-gate/current)"'),
    versions: () => fs.readdirSync(at('opt/rally-gate/versions')).sort(),
    connected: () => fs.existsSync(at('run/rally-gate-agent/server-connected')),
    pending: () => fs.existsSync(at('opt/rally-gate/update')),
    close: () => systemd.close(),
  };
}

module.exports = {
  createPi,
  /** Windows without Git Bash has no bash that knows these paths. */
  canRunPi: !WINDOWS || !!process.env.MSYSTEM,
};
