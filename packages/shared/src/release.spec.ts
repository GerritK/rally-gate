import assert from 'node:assert/strict';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import { test } from 'node:test';
import { isNewerRelease, isReleaseVersion, ReleaseManifest } from './release';
import {
  isReleaseFile,
  RELEASE_PUBLIC_KEYS,
  verifyReleaseManifest,
} from './release-signature';

const newKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  return {
    privateKey,
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
};
const main = newKey();
const reserve = newKey();
const keys = [main.publicKey, reserve.publicKey];

const data = Buffer.from('gate package');
const manifest: ReleaseManifest = {
  version: 'v0.5.0',
  files: [
    {
      target: 'gate-pi',
      name: 'rally-gate-0.5.0-gate-pi.tar.gz',
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      systemLevel: 1,
    },
  ],
};
const bytes = Buffer.from(JSON.stringify(manifest));
const signature = sign('sha256', bytes, main.privateKey);

test('releases compare as numbers, a pre-release before its release', () => {
  const ascending = [
    'v0.4.0',
    'v0.4.1',
    'v0.10.0-alpha.2',
    'v0.10.0-beta.1',
    'v0.10.0-rc.2',
    'v0.10.0-rc.10',
    'v0.10.0',
    'v1.0.0',
  ];
  ascending.forEach((a, i) =>
    ascending.forEach((b, j) =>
      assert.equal(isNewerRelease(a, b), i > j, `${a} newer than ${b}`),
    ),
  );
});

test('a development build is no release, neither newer nor older', () => {
  for (const build of [
    'v0.4.0-3-gabc1234',
    'v0.4.0-rc.1-3-gabc1234',
    'v0.4.0-dirty',
    'abc1234',
    'dev',
    'unknown',
    '',
    '0.4.0',
    'v0.4',
    'v0.4.0\n',
    'v0.4.0/../..',
  ]) {
    assert.equal(isReleaseVersion(build), false, build);
    assert.equal(isNewerRelease(build, 'v0.1.0'), false, build);
    assert.equal(isNewerRelease('v9.0.0', build), false, build);
  }
});

test('a manifest signed with the main or the reserve key is accepted', () => {
  assert.deepEqual(verifyReleaseManifest(bytes, signature, keys), manifest);
  assert.deepEqual(
    verifyReleaseManifest(
      bytes,
      sign('sha256', bytes, reserve.privateKey),
      keys,
    ),
    manifest,
  );
});

test('a tampered manifest, a foreign key and a broken signature are refused', () => {
  const tampered = Buffer.from(bytes.toString().replace('v0.5.0', 'v0.6.0'));
  assert.equal(verifyReleaseManifest(tampered, signature, keys), null);
  assert.equal(
    verifyReleaseManifest(
      bytes,
      sign('sha256', bytes, newKey().privateKey),
      keys,
    ),
    null,
  );
  for (const broken of [
    Buffer.alloc(0),
    Buffer.from('nonsense'),
    signature.subarray(0, -1),
  ]) {
    assert.equal(verifyReleaseManifest(bytes, broken, keys), null);
  }
});

test('without a public key nothing is accepted', () => {
  assert.equal(verifyReleaseManifest(bytes, signature, []), null);
});

test('a signed development build is not a release', () => {
  const dev = Buffer.from(
    JSON.stringify({ ...manifest, version: 'v0.5.0-3-gabc1234' }),
  );
  assert.equal(
    verifyReleaseManifest(dev, sign('sha256', dev, main.privateKey), keys),
    null,
  );
});

test('a file must match in size and hash', () => {
  const [file] = manifest.files;
  assert.equal(isReleaseFile(file, data), true);
  assert.equal(isReleaseFile(file, Buffer.from('gate_package')), false);
  assert.equal(isReleaseFile(file, data.subarray(1)), false);
});

test('the built-in keys are two different P-256 keys, or none yet', () => {
  assert.ok([0, 2].includes(new Set(RELEASE_PUBLIC_KEYS).size));
  for (const pem of RELEASE_PUBLIC_KEYS) {
    assert.equal(
      createPublicKey(pem).asymmetricKeyDetails?.namedCurve,
      'prime256v1',
    );
    assert.doesNotMatch(pem, /PRIVATE/);
  }
});
