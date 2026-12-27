import { gateUpdateHead, ReleaseManifest } from '@rally-gate/shared';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { GateState, openUpdate, receiveUpdate } from './update-package';

const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const keys = [publicKey.export({ type: 'spki', format: 'pem' }).toString()];
const data = Buffer.alloc(200_000, 'gate package');

function update(
  change: Partial<ReleaseManifest['files'][0]> = {},
  file = data,
) {
  const manifest = Buffer.from(
    JSON.stringify({
      version: 'v0.5.0',
      files: [
        {
          target: 'gate-pi',
          name: 'rally-gate-0.5.0-gate-pi.tar.gz',
          size: data.length,
          sha256: createHash('sha256').update(data).digest('hex'),
          systemLevel: 1,
          ...change,
        },
      ],
    }),
  );
  return Buffer.concat([
    gateUpdateHead(sign('sha256', manifest, privateKey), manifest),
    file,
  ]);
}

const gate: GateState = {
  version: 'v0.4.0',
  systemLevel: 1,
  busy: false,
  detectionsWaiting: false,
  freeBytes: 1e9,
};

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gate-upload-'));
  path = join(dir, 'update.bin');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

let readToEnd: boolean;
/** In pieces that never line up with the head. */
async function* pieces(body: Buffer, size = 7001) {
  readToEnd = false;
  for (let i = 0; i < body.length; i += size) {
    yield await Promise.resolve(body.subarray(i, i + size));
  }
  readToEnd = true;
}

const receive = (body: Buffer, state: Partial<GateState> = {}, size?: number) =>
  receiveUpdate(pieces(body, size), { ...gate, ...state }, path, keys);

test('a complete, signed update is stored exactly as it was sent', async () => {
  // One body: signing twice gives two signatures.
  const body = update();
  for (const size of [7, 7001, 1e9]) {
    assert.equal(await receive(body, {}, size), null);
    assert.deepEqual(readFileSync(path), body);
    assert.deepEqual(openUpdate(readFileSync(path), gate, keys), {
      version: 'v0.5.0',
      data,
    });
  }
});

test('each refusal has its code, in the fixed order, after the whole body', async () => {
  // All wrong at once; put right one after another.
  const state = {
    busy: true,
    version: 'v0.5.0',
    systemLevel: 0,
    detectionsWaiting: true,
    freeBytes: 0,
  };
  const forS3 = update({ target: 'xiao-s3' });
  const refused = async (body: Buffer, code: string | null) => {
    assert.equal(await receive(body, state), code);
    assert.equal(readToEnd, true, code ?? '');
    assert.deepEqual(readdirSync(dir), code ? [] : ['update.bin']);
  };
  await refused(forS3, 'busy');
  state.busy = false;
  await refused(forS3, 'notNewer');
  state.version = 'v0.4.0';
  await refused(forS3, 'wrongBoard');
  await refused(update(), 'systemLevel');
  state.systemLevel = 1;
  await refused(update(), 'waitingDetections');
  state.detectionsWaiting = false;
  await refused(update(), 'noSpace');
  state.freeBytes = 1e9;
  await refused(update(), null);
});

test('a development build takes no update', async () => {
  assert.equal(await receive(update(), { version: 'dev' }), 'notNewer');
});

test('anything cut off, longer, changed or unsigned is invalid and leaves nothing', async () => {
  const good = update();
  const changed = Buffer.from(good);
  changed[changed.length - 1] ^= 1;
  const signature = Buffer.from(good);
  signature[20] ^= 1;
  for (const body of [
    Buffer.alloc(0),
    good.subarray(0, 50),
    good.subarray(0, -1),
    Buffer.concat([good, Buffer.from('x')]),
    changed,
    signature,
    Buffer.from('PK\u0003\u0004 some other file'),
    Buffer.concat([
      gateUpdateHead(Buffer.from('s'), Buffer.from('null')),
      data,
    ]),
  ]) {
    assert.equal(await receive(body), 'invalid');
    assert.equal(existsSync(path), false);
    assert.throws(() => openUpdate(body, gate, keys));
  }
  assert.equal(
    await receiveUpdate(pieces(good), gate, path),
    'invalid',
    'the built-in keys',
  );
});

test('a sender that breaks off leaves nothing behind', async () => {
  const broken = async function* () {
    yield await Promise.resolve(update().subarray(0, 100_000));
    throw new Error('aborted');
  };
  await assert.rejects(receiveUpdate(broken(), gate, path, keys));
  assert.deepEqual(readdirSync(dir), []);
});

test('root refuses what gate-config would have refused', () => {
  assert.throws(
    () => openUpdate(update(), { ...gate, version: 'v0.5.0' }, keys),
    /not newer/,
  );
  assert.throws(
    () => openUpdate(update({ target: 'xiao-s3' }), gate, keys),
    /not the gate package/,
  );
  assert.throws(
    () => openUpdate(update({ systemLevel: 2 }), gate, keys),
    /system level 2/,
  );
});
