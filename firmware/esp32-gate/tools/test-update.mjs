// Builds the body of POST /api/update from an app image, signed with a
// throwaway key, to try updates on the bench: docs/esp32-gate.md "Updates".
//   node tools/test-update.mjs <firmware.bin> <version> <board> <key.pem> <out.rgu>
// Makes the key if the file doesn't exist and prints its public half.
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [imagePath, version, target, keyPath, outPath] = process.argv.slice(2);
if (!outPath) {
  console.error('usage: node tools/test-update.mjs <firmware.bin> <version> <board> <key.pem> <out.rgu>');
  process.exit(1);
}
if (!existsSync(keyPath)) {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
}
const key = readFileSync(keyPath, 'utf8');
const image = readFileSync(imagePath);
const manifest = Buffer.from(
  JSON.stringify({
    version,
    files: [
      {
        target,
        name: `rally-gate-${version.replace(/^v/, '')}-esp32-${target}-update.bin`,
        size: image.length,
        sha256: createHash('sha256').update(image).digest('hex'),
      },
    ],
  }),
);
const signature = sign('sha256', manifest, key);
const head = Buffer.alloc(10);
head.write('RGU1');
head.writeUInt16BE(signature.length, 4);
head.writeUInt32BE(manifest.length, 6);
writeFileSync(outPath, Buffer.concat([head, signature, manifest, image]));
console.log(createPublicKey(key).export({ type: 'spki', format: 'pem' }));
