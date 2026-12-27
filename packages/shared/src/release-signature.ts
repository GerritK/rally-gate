// Not exported from index.ts: node:crypto would break apps/web. Import it as
// `@rally-gate/shared/dist/release-signature`.
import { createHash, verify } from 'node:crypto';
import { isReleaseVersion, ReleaseFile, ReleaseManifest } from './release';

/**
 * The accepted ECDSA P-256 public keys as PEM: main, then reserve, whose
 * private half is kept offline (docs/updates.md "Signing keys").
 */
export const RELEASE_PUBLIC_KEYS: readonly string[] = [
  `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEcbL1UbreNbLFcwpFdVazWeEcC5L7
JsdsmUCR5EqcKFKNPtWYowONA20IEWRYmJV85xXJYHGjNPpLafbjsLVLwg==
-----END PUBLIC KEY-----
`,
  `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaJ9j9ZtgWp8ySdl0RDjeVZd1QVku
RKGXOqzIfvTepfp43IaHqh/WLLPy0SerscRM7Lk0/NJrl3Rl/LEdVKIkXg==
-----END PUBLIC KEY-----
`,
];

/**
 * The manifest, or null unless one of the keys signed exactly these bytes.
 * Also null for the manifest of a development build.
 */
export function verifyReleaseManifest(
  manifest: Uint8Array,
  signature: Uint8Array,
  publicKeys: readonly string[] = RELEASE_PUBLIC_KEYS,
): ReleaseManifest | null {
  if (!publicKeys.some((key) => verify('sha256', manifest, key, signature))) {
    return null;
  }
  const parsed = JSON.parse(
    Buffer.from(manifest).toString('utf8'),
  ) as ReleaseManifest;
  return isReleaseVersion(parsed.version) ? parsed : null;
}

/** Whether `data` is the file a verified manifest lists. */
export function isReleaseFile(file: ReleaseFile, data: Uint8Array): boolean {
  return (
    data.length === file.size &&
    createHash('sha256').update(data).digest('hex') === file.sha256
  );
}
