// What the tests of the packaged server share (test-update.js, test-server-pi.js):
// packages of any version made from a built one, a local stand-in for GitHub, and
// throwaway keys. Keys and addresses are replaced in copies of the package, because
// no setting can change them.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} = require('node:fs');
const { createServer } = require('node:http');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const target = `${windows ? 'windows' : mac ? 'macos' : process.platform}-${process.arch}`;
const dist = join(__dirname, '../dist-standalone');

/** The package named on the command line, or the one built for this system. */
const pkg = resolve(
  process.argv[2] ??
    join(
      dist,
      readdirSync(dist).find((name) => name.endsWith(target)),
    ),
);
const mainJs = (dir) => join(dir, 'app/rally-server/dist/main.js');
const bundle = readFileSync(mainJs(pkg), 'utf8');
const VERSION_LINE = /exports\.VERSION = "([^"]+)"/g;
const builtVersion = [...bundle.matchAll(VERSION_LINE)][0][1];

const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

function replaceOnce(text, pattern, to) {
  assert.equal(text.match(pattern)?.length, 1, `${pattern} in the bundle`);
  return text.replace(pattern, () => to);
}
const withVersion = (text, version) =>
  replaceOnce(text, VERSION_LINE, `exports.VERSION = "${version}"`);

/** What GitHub has: the latest release and its files; `slow` never finishes. */
let github = {};
let githubUrl;
const githubServer = createServer((req, res) => {
  const body = github[req.url];
  if (github.slow && req.url.endsWith('/package')) {
    res.writeHead(200, { 'content-length': body.length });
    res.write(body.subarray(0, body.length / 2));
  } else {
    res.writeHead(body ? 200 : 404).end(body);
  }
});

const listen = (server) =>
  new Promise((done) =>
    server.listen(0, () => done(String(server.address().port))),
  );
/** Before `patched`, which builds its address in. */
async function startGithub() {
  githubUrl = `http://127.0.0.1:${await listen(githubServer)}`;
}
function stopGithub() {
  githubServer.closeAllConnections();
  githubServer.close();
}

function publish(version, data, { sent = data, slow = false } = {}) {
  const manifest = Buffer.from(
    JSON.stringify({
      version,
      files: [
        {
          target,
          name: 'package',
          size: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
        },
      ],
    }),
  );
  github = {
    '/latest': JSON.stringify({ tag_name: version, body: '- Test: a change' }),
    [`/download/${version}/release.json`]: manifest,
    [`/download/${version}/release.json.sig`]: sign(
      'sha256',
      manifest,
      privateKey,
    ),
    [`/download/${version}/package`]: sent,
    slow,
  };
}

/** The bundle as `version`, asking our server and trusting our key. */
function patched(version) {
  let text = withVersion(bundle, version);
  text = replaceOnce(
    text,
    /exports\.RELEASE_PUBLIC_KEYS = \[[^\]]*\]/g,
    `exports.RELEASE_PUBLIC_KEYS = [${JSON.stringify(publicPem)}]`,
  );
  text = replaceOnce(
    text,
    /https:\/\/api\.github\.com\/repos\/GerritK\/rally-gate\/releases\/latest/g,
    `${githubUrl}/latest`,
  );
  return replaceOnce(
    text,
    /(?<=RELEASES_URL = ["'])https:\/\/github\.com\/GerritK\/rally-gate\/releases/g,
    githubUrl,
  );
}

/** The built package as `version` in `dir`, with `code` as its server. */
function copyPackage(dir, version, code = patched(version)) {
  cpSync(pkg, dir, { recursive: true });
  writeFileSync(mainJs(dir), code);
  // What it offers its gates, signed with our key; the file itself isn't read.
  const manifest = Buffer.from(
    JSON.stringify({
      version,
      files: [{ target: 'gate-pi', name: 'gate-pi', size: 0, sha256: '' }],
    }),
  );
  const gates = join(dir, 'app/gates');
  mkdirSync(gates, { recursive: true });
  writeFileSync(join(gates, 'release.json'), manifest);
  writeFileSync(
    join(gates, 'release.json.sig'),
    sign('sha256', manifest, privateKey),
  );
  // The launcher's own version; on Windows it is baked into the exe.
  const launcher = join(dir, 'app/start.js');
  if (existsSync(launcher)) {
    writeFileSync(
      launcher,
      withVersion(readFileSync(launcher, 'utf8'), version),
    );
  }
}

/** Packed and named as package-standalone.js does; the path of the archive. */
function archive(temp, version, code) {
  const name = `rally-gate-${version.slice(1)}-${target}`;
  copyPackage(join(temp, name), version, code);
  const file = join(temp, `${name}.${windows || mac ? 'zip' : 'tar.gz'}`);
  if (mac) {
    const args = ['-c', '-k', '--keepParent', join(temp, name), file];
    execFileSync('ditto', args);
  } else {
    const tar = windows
      ? join(process.env.SystemRoot, 'System32/tar.exe')
      : 'tar';
    const flags = windows ? ['-a', '-cf'] : ['-czf'];
    execFileSync(tar, [...flags, file, '-C', temp, name]);
  }
  return file;
}

async function until(what, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const result = await check().catch(() => false);
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out: ${what}`);
}

/** The server whose API is at `base`, asked as its organiser. */
function serverAt(base) {
  async function api(path, body, method = body ? 'POST' : 'GET') {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  /** `event`: the open one, null in the lobby. */
  const running = (version, event) =>
    until(`${version} with ${event ?? 'the lobby'}`, async () => {
      const is = (await api('/version')).body.version;
      const { body } = await api('/event');
      return is === version && body.file === event;
    });

  /** Closes the open event: updates are offered in the lobby only. */
  async function toLobby() {
    assert.equal((await api('/event/close', {})).status, 202);
    await until('the lobby', async () => (await api('/event')).body.file === null);
  }

  /** As the dashboard: only what it was shown can be installed. */
  async function update(version) {
    const { body } = await api('/update/available');
    assert.equal(body.update?.version, version);
    assert.equal((await api('/update', {})).status, 202);
  }

  /** Hardware offers the gates the server's own version. */
  async function offersGates(version) {
    const { body } = await api('/gate-updates');
    assert.equal(body.offer?.version, version);
  }

  return { api, offersGates, running, toLobby, update };
}

async function step(name, action) {
  const start = Date.now();
  await action();
  console.log(`ok  ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}

module.exports = {
  archive,
  builtVersion,
  copyPackage,
  listen,
  patched,
  publish,
  serverAt,
  startGithub,
  step,
  stopGithub,
  until,
};
