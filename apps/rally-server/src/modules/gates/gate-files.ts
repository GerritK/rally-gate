import {
  GATE_BOARD_TARGETS,
  GateBoard,
  gateUpdateHead,
  RELEASE_MANIFEST_NAME,
  RELEASE_SIGNATURE_NAME,
  ReleaseManifest,
} from '@rally-gate/shared';
import {
  isReleaseFile,
  RELEASE_PUBLIC_KEYS,
  verifyReleaseManifest,
} from '@rally-gate/shared/dist/release-signature';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * `app/gates` in the server package, by the script that was started: the
 * package is one bundle, where this file's own `__dirname` means nothing.
 * Absent in the dev loop.
 */
export const gateFilesDir = () =>
  join(dirname(process.argv[1] ?? ''), '..', '..', 'gates');

/** The gate files' manifest, null without one that is signed. */
export function readGateManifest(
  dir: string,
  publicKeys: readonly string[] = RELEASE_PUBLIC_KEYS,
): ReleaseManifest | null {
  try {
    return verifyReleaseManifest(
      readFileSync(join(dir, RELEASE_MANIFEST_NAME)),
      readFileSync(join(dir, RELEASE_SIGNATURE_NAME)),
      publicKeys,
    );
  } catch {
    return null;
  }
}

/** The body of `POST /api/update` for a board, null without a genuine file for it. */
export function readGateUpdate(
  dir: string,
  board: GateBoard,
  publicKeys: readonly string[] = RELEASE_PUBLIC_KEYS,
): Buffer | null {
  const file = readGateManifest(dir, publicKeys)?.files.find(
    (f) => f.target === GATE_BOARD_TARGETS[board],
  );
  if (!file) return null;
  try {
    const data = readFileSync(join(dir, file.name));
    if (!isReleaseFile(file, data)) return null;
    return Buffer.concat([
      gateUpdateHead(
        readFileSync(join(dir, RELEASE_SIGNATURE_NAME)),
        readFileSync(join(dir, RELEASE_MANIFEST_NAME)),
      ),
      data,
    ]);
  } catch {
    return null;
  }
}
