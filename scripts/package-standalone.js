// Packages rally-server + the built dashboard + the node binary running this
// script into dist-standalone/, for the OS/arch it runs on (no cross-builds:
// better-sqlite3 is native). Needs `npm run build:shared` and the server and
// web builds first. The top level holds only the launcher, everything else is
// in app/. Also carries the gates' files from dist-gates/ (package-gate.js, then
// sign-release.js); only a release must have them. See docs/deployment-modes.md.
const {
  chmodSync,
  cpSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const { dirname, join } = require('node:path');
const { execFileSync } = require('node:child_process');

const root = join(__dirname, '..');
const {
  isReleaseVersion,
  RELEASE_MANIFEST_NAME,
  RELEASE_SIGNATURE_NAME,
  VERSION,
} = require(join(root, 'packages/shared/dist'));
const { isReleaseFile, verifyReleaseManifest } = require(
  join(root, 'packages/shared/dist/release-signature'),
);
// The git-stamped version (v0.1.0 on a tag), not package.json's.
const version = VERSION.replace(/^v/, '');
const windows = process.platform === 'win32';
const platform =
  { win32: 'windows', darwin: 'macos' }[process.platform] ?? process.platform;
const name = `rally-gate-${version}-${platform}-${process.arch}`;
const outDir = join(root, 'dist-standalone');
const pkg = join(outDir, name);
const app = join(pkg, 'app');
const launcherSource = join(root, 'deploy/standalone/start.js');

async function main() {
  for (const dir of [
    'packages/shared/dist',
    'apps/rally-server/dist',
    'apps/web/dist',
  ]) {
    if (!existsSync(join(root, dir))) {
      throw new Error(`${dir} is missing — build it first`);
    }
  }
  rmSync(pkg, { recursive: true, force: true });

  // One file instead of ~17k in node_modules. Bundles the tsc output, not the
  // TS source, so Nest's decorator metadata is already emitted.
  await bundle(
    join(root, 'apps/rally-server/dist/main.js'),
    // main.ts finds the dashboard at ../../web/dist, as in the repo.
    join(app, 'rally-server/dist/main.js'),
  );

  // For a server without a screen (deploy/install-server-pi.sh); a laptop sets a
  // new password in its own browser.
  if (platform === 'linux') {
    await bundle(
      join(root, 'apps/rally-server/dist/reset-admin.js'),
      join(app, 'rally-server/dist/reset-admin.js'),
    );
  }

  // Only the runtime part of better-sqlite3: where npm compiled it from
  // source, the package also holds ~60MB of sources and objects.
  const sqlite = dirname(
    require.resolve('better-sqlite3/package.json', {
      paths: [join(root, 'apps/rally-server')],
    }),
  );
  const target = join(app, 'node_modules/better-sqlite3');
  for (const file of [
    'package.json',
    'lib',
    'build/Release/better_sqlite3.node',
  ]) {
    cpSync(join(sqlite, file), join(target, file), { recursive: true });
  }
  for (const dep of ['bindings', 'file-uri-to-path']) {
    const dir = dirname(
      require.resolve(`${dep}/package.json`, { paths: [sqlite] }),
    );
    cpSync(dir, join(app, 'node_modules', dep), { recursive: true });
  }

  cpSync(join(root, 'apps/web/dist'), join(app, 'web/dist'), {
    recursive: true,
  });
  cpSync(join(root, 'LICENSE'), join(app, 'LICENSE'));
  cpSync(
    join(root, 'THIRD_PARTY_NOTICES.md'),
    join(app, 'THIRD_PARTY_NOTICES.md'),
  );

  copyGateFiles();

  if (windows) {
    await buildExe(join(pkg, 'Rally Gate.exe'));
  } else {
    await bundle(launcherSource, join(app, 'start.js'));
    cpSync(process.execPath, join(app, 'node'));
    const launcher = join(
      pkg,
      platform === 'macos' ? 'Rally Gate.command' : 'rally-gate.sh',
    );
    cpSync(join(root, 'deploy/standalone/start.sh'), launcher);
    chmodSync(launcher, 0o755);
  }
  // ditto keeps the exec bits a Finder double-click needs; Windows' own tar
  // (not Git's) writes zip with -a.
  if (platform === 'macos') {
    execFileSync('ditto', ['-c', '-k', '--keepParent', pkg, `${pkg}.zip`]);
  } else if (windows) {
    execFileSync(join(process.env.SystemRoot, 'System32', 'tar.exe'), [
      '-a',
      '-cf',
      `${pkg}.zip`,
      '-C',
      outDir,
      name,
    ]);
  } else {
    execFileSync('tar', ['-czf', `${pkg}.tar.gz`, '-C', outDir, name]);
  }
  console.log(`Packaged ${pkg}`);
}

async function bundle(input, file) {
  const { build } = await import('rolldown');
  await build({
    input,
    platform: 'node',
    external: ['better-sqlite3'],
    // Nest and TypeORM require their optional packages (microservices,
    // other DB drivers) inside try/catch; left unresolved they stay plain
    // requires that are never reached.
    onLog(level, log, handler) {
      if (log.code !== 'UNRESOLVED_IMPORT') handler(level, log);
    },
    output: {
      format: 'cjs',
      file,
      // TypeORM names tables after entity classes; a bundler renaming one to
      // dodge a collision would silently point it at a new, empty table.
      // Never minify for the same reason.
      keepNames: true,
      // Nest loads its optional packages with import(); keep it one file.
      codeSplitting: false,
    },
  });
}

function copyGateFiles() {
  const gates = join(root, 'dist-gates');
  const manifestPath = join(gates, RELEASE_MANIFEST_NAME);
  const signaturePath = join(gates, RELEASE_SIGNATURE_NAME);
  const released = process.env.GITHUB_REF?.startsWith('refs/tags/v');
  if (!released && !existsSync(manifestPath)) {
    console.warn('No dist-gates/release.json: packaging without gate files');
    return;
  }
  const bytes = readFileSync(manifestPath);
  const manifest = isReleaseVersion(VERSION)
    ? verifyReleaseManifest(bytes, readFileSync(signaturePath))
    : JSON.parse(bytes);
  if (manifest?.version !== VERSION) {
    throw new Error(`dist-gates has no valid release.json for ${VERSION}`);
  }
  for (const file of manifest.files) {
    if (!isReleaseFile(file, readFileSync(join(gates, file.name)))) {
      throw new Error(`dist-gates/${file.name} does not match release.json`);
    }
    cpSync(join(gates, file.name), join(app, 'gates', file.name));
  }
  cpSync(manifestPath, join(app, 'gates', RELEASE_MANIFEST_NAME));
  if (existsSync(signaturePath)) {
    cpSync(signaturePath, join(app, 'gates', RELEASE_SIGNATURE_NAME));
  }
}

// start.js baked into a copy of this node binary (a Node single executable),
// with our icon and name for Explorer and Task Manager. It
// loads the server from app/ on disk, so better-sqlite3 needs no embedding.
async function buildExe(exe) {
  const config = join(outDir, 'sea-config.json');
  const blob = join(outDir, 'sea.blob');
  const main = join(outDir, 'start.js');
  await bundle(launcherSource, main);
  writeFileSync(
    config,
    JSON.stringify({
      main,
      output: blob,
      disableExperimentalSEAWarning: true,
    }),
  );
  execFileSync(process.execPath, ['--experimental-sea-config', config]);
  cpSync(process.execPath, exe);
  // Before postject: rewriting the resources afterwards could drop the blob.
  const { rcedit } = await import('rcedit');
  await rcedit(exe, {
    icon: join(root, 'deploy/standalone/rally-gate.ico'),
    'version-string': {
      ProductName: 'Rally Gate',
      FileDescription: 'Rally Gate',
      OriginalFilename: 'Rally Gate.exe',
      ProductVersion: version,
    },
  });
  await require('postject').inject(exe, 'NODE_SEA_BLOB', readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  });
  rmSync(config);
  rmSync(blob);
  rmSync(main);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
