// Writes release.json over the release files in a folder and signs it:
//   node scripts/sign-release.js <folder> [target…]   (default: every target)
// The private key (PEM) comes from RELEASE_SIGNING_KEY. A development build is
// never signed, a release never goes without. See docs/updates.md.
const { createHash, sign } = require('node:crypto');
const { readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const {
  isReleaseVersion,
  RELEASE_MANIFEST_NAME,
  RELEASE_SIGNATURE_NAME,
  RELEASE_TARGETS,
  VERSION,
} = require(join(root, 'packages/shared/dist'));
const { RELEASE_PUBLIC_KEYS, verifyReleaseManifest } = require(
  join(root, 'packages/shared/dist/release-signature'),
);

const version = VERSION.replace(/^v/, '');
const FILE_NAME = {
  'windows-x64': `rally-gate-${version}-windows-x64.zip`,
  'windows-x64-setup': `Rally-Gate-Setup-${version}.exe`,
  'macos-arm64': `rally-gate-${version}-macos-arm64.zip`,
  'linux-x64': `rally-gate-${version}-linux-x64.tar.gz`,
  'linux-arm64': `rally-gate-${version}-linux-arm64.tar.gz`,
  'gate-pi': `rally-gate-${version}-gate-pi.tar.gz`,
  'xiao-s3': `rally-gate-${version}-esp32-xiao-s3-update.bin`,
  'xiao-c5': `rally-gate-${version}-esp32-xiao-c5-update.bin`,
};

function main([dir, ...targets]) {
  if (!dir || targets.some((target) => !RELEASE_TARGETS.includes(target))) {
    throw new Error(
      `usage: sign-release.js <folder> [${RELEASE_TARGETS.join('|')}]…`,
    );
  }
  const files = (targets.length ? targets : RELEASE_TARGETS).map((target) => {
    const name = FILE_NAME[target];
    const data = readFileSync(join(dir, name));
    return {
      target,
      name,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      ...(target === 'gate-pi' && {
        systemLevel: Number(
          readFileSync(join(root, 'deploy/gate-system-level'), 'utf8'),
        ),
      }),
    };
  });
  const manifest = Buffer.from(
    `${JSON.stringify({ version: VERSION, files }, null, 2)}\n`,
  );
  const signaturePath = join(dir, RELEASE_SIGNATURE_NAME);
  rmSync(signaturePath, { force: true });
  writeFileSync(join(dir, RELEASE_MANIFEST_NAME), manifest);

  if (!isReleaseVersion(VERSION)) {
    if (process.env.GITHUB_REF?.startsWith('refs/tags/v')) {
      throw new Error(
        `${VERSION} is not a release version: tag v1.2.3, or v1.2.3-rc.1 (alpha, beta, rc)`,
      );
    }
    console.log(`${VERSION} is a development build: release.json not signed`);
    return;
  }
  const key = process.env.RELEASE_SIGNING_KEY;
  if (!key) {
    throw new Error(
      'RELEASE_SIGNING_KEY is not set: a release must be signed (docs/updates.md "Signing keys")',
    );
  }
  if (RELEASE_PUBLIC_KEYS.length !== 2) {
    throw new Error(
      'RELEASE_PUBLIC_KEYS in packages/shared/src/release-signature.ts needs the main and the reserve key (docs/updates.md "Signing keys")',
    );
  }
  const signature = sign('sha256', manifest, key);
  if (!verifyReleaseManifest(manifest, signature)) {
    throw new Error(
      'RELEASE_SIGNING_KEY belongs to none of the RELEASE_PUBLIC_KEYS: no gate would accept this release',
    );
  }
  writeFileSync(signaturePath, signature);
  console.log(`Signed release.json of ${VERSION}, ${files.length} files`);
}

try {
  main(process.argv.slice(2));
} catch (err) {
  // The annotation syntax of GitHub Actions, harmless elsewhere.
  console.error(`::error::${err.message}`);
  process.exit(1);
}
