// Packages everything a Pi gate runs into
// dist-gates/rally-gate-<version>-gate-pi.tar.gz: plain JavaScript bundles, so
// one package fits every Pi. Needs `npm run build:shared` and the gate build
// first. Laid out like the repo, so deploy/setup-gate-pi.sh also works from a
// clone. See docs/updates.md.
const { cpSync, existsSync, mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');

const root = join(__dirname, '..');
const version = require(
  join(root, 'packages/shared/dist/version.js'),
).VERSION.replace(/^v/, '');
const name = `rally-gate-${version}-gate-pi`;
const outDir = join(root, 'dist-gates');
const pkg = join(outDir, name);

async function main() {
  const { build } = await import('rolldown');
  rmSync(pkg, { recursive: true, force: true });
  mkdirSync(pkg, { recursive: true });

  for (const entry of [
    'agent/main.js',
    'agent/beep-cli.js',
    'gate-config/main.js',
    'update/verify-cli.js',
  ]) {
    const file = join('apps/gate/dist', entry);
    if (!existsSync(join(root, file))) {
      throw new Error(`${file} is missing — build it first`);
    }
    await build({
      input: join(root, file),
      platform: 'node',
      // ws tries its optional native helpers inside try/catch; left unresolved
      // they stay plain requires that fail the same way.
      onLog(level, log, handler) {
        if (log.code !== 'UNRESOLVED_IMPORT') handler(level, log);
      },
      output: { format: 'cjs', file: join(pkg, file), codeSplitting: false },
    });
  }

  for (const path of [
    'apps/gate/web/dist',
    'deploy/rally-gate-net',
    'deploy/rally-gate-update',
    'deploy/setup-gate-pi.sh',
    'deploy/gate-system-level',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
  ]) {
    cpSync(join(root, path), join(pkg, path), { recursive: true });
  }

  // Relative names: GNU tar reads the C: of a Windows path as a remote host.
  execFileSync('tar', ['-czf', `${name}.tar.gz`, name], { cwd: outDir });
  rmSync(pkg, { recursive: true });
  console.log(`Packaged ${pkg}.tar.gz`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
