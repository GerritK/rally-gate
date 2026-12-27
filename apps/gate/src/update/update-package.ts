import {
  GATE_UPDATE_REFUSALS,
  GateUpdateRefusal,
  isNewerRelease,
  parseGateUpdateHead,
  ReleaseFile,
  ReleaseManifest,
} from '@rally-gate/shared';
import {
  isReleaseFile,
  RELEASE_PUBLIC_KEYS,
  verifyReleaseManifest,
} from '@rally-gate/shared/dist/release-signature';
import { createHash } from 'crypto';
import { FileHandle, open, rename, rm } from 'fs/promises';

/** What this code is, whatever it runs on. */
const TARGET = 'gate-pi';
/** The upload, root's copy, the package and what it unpacks to, with room to spare. */
const SPACE_FACTOR = 12;

export interface GateState {
  version: string;
  systemLevel: number;
  busy: boolean;
  detectionsWaiting: boolean;
  freeBytes: number;
}

/** Only a verified manifest is worth believing; this reads any, to answer in the fixed order. */
function parseManifest(bytes: Uint8Array): ReleaseManifest | null {
  try {
    const manifest = JSON.parse(
      Buffer.from(bytes).toString('utf8'),
    ) as ReleaseManifest | null;
    return typeof manifest?.version === 'string' &&
      Array.isArray(manifest.files)
      ? manifest
      : null;
  } catch {
    return null;
  }
}

const gateFile = (manifest: ReleaseManifest): ReleaseFile | undefined =>
  manifest.files.find((file) => file?.target === TARGET);

function refusal(
  manifest: ReleaseManifest,
  gate: GateState,
): GateUpdateRefusal | null {
  if (gate.busy) return 'busy';
  if (!isNewerRelease(manifest.version, gate.version)) return 'notNewer';
  const file = gateFile(manifest);
  if (!file) return 'wrongBoard';
  if ((file.systemLevel ?? 0) > gate.systemLevel) return 'systemLevel';
  if (gate.detectionsWaiting) return 'waitingDetections';
  if (gate.freeBytes < file.size * SPACE_FACTOR) return 'noSpace';
  return null;
}

/**
 * Takes the body of `POST /api/update` and leaves it at `path` once it is
 * complete, signed and right for this gate (docs/updates.md "What is sent").
 * Reads the body to its end even when it refuses: closing early would lose
 * the answer.
 */
export async function receiveUpdate(
  body: AsyncIterable<Buffer>,
  gate: GateState,
  path: string,
  publicKeys: readonly string[] = RELEASE_PUBLIC_KEYS,
): Promise<GateUpdateRefusal | null> {
  const partial = `${path}.part`;
  const hash = createHash('sha256');
  let head: Buffer | null = Buffer.alloc(0);
  let refused: GateUpdateRefusal | null = null;
  let file: ReleaseFile | undefined;
  let received = 0;
  let out: FileHandle | undefined;
  try {
    for await (let chunk of body) {
      if (refused) continue;
      if (head) {
        head = Buffer.concat([head, chunk]);
        const parsed = parseGateUpdateHead(head);
        if (parsed === 'incomplete') continue;
        const manifest = parsed && parseManifest(parsed.manifest);
        if (!parsed || !manifest) {
          refused = 'invalid';
          continue;
        }
        refused = refusal(manifest, gate);
        if (refused) continue;
        if (
          !verifyReleaseManifest(parsed.manifest, parsed.signature, publicKeys)
        ) {
          refused = 'invalid';
          continue;
        }
        file = gateFile(manifest)!;
        out = await open(partial, 'w');
        await out.writeFile(head.subarray(0, parsed.length));
        chunk = head.subarray(parsed.length);
        head = null;
      }
      received += chunk.length;
      if (received > file!.size) {
        refused = 'invalid';
        continue;
      }
      hash.update(chunk);
      try {
        await out!.writeFile(chunk);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOSPC') throw err;
        refused = 'noSpace';
      }
    }
    if (refused) return refused;
    if (!file || received !== file.size || hash.digest('hex') !== file.sha256) {
      return 'invalid';
    }
    await out!.sync();
    await out!.close();
    out = undefined;
    await rename(partial, path);
    return null;
  } finally {
    await out?.close();
    await rm(partial, { force: true });
  }
}

export const refusalStatus = (refused: GateUpdateRefusal): number =>
  GATE_UPDATE_REFUSALS[refused];

/**
 * The same checks again for root, on a copy nobody else can change: the
 * version and the gate package, or an error saying why not.
 */
export function openUpdate(
  update: Buffer,
  gate: Pick<GateState, 'version' | 'systemLevel'>,
  publicKeys: readonly string[] = RELEASE_PUBLIC_KEYS,
): { version: string; data: Buffer } {
  const head = parseGateUpdateHead(update);
  const manifest =
    head && head !== 'incomplete'
      ? verifyReleaseManifest(head.manifest, head.signature, publicKeys)
      : null;
  if (!head || head === 'incomplete' || !manifest) {
    throw new Error('not signed by Rally Gate');
  }
  if (!isNewerRelease(manifest.version, gate.version)) {
    throw new Error(`${manifest.version} is not newer than ${gate.version}`);
  }
  const file = gateFile(manifest);
  const data = update.subarray(head.length);
  if (!file || !isReleaseFile(file, data)) {
    throw new Error('not the gate package its release.json lists');
  }
  if ((file.systemLevel ?? 0) > gate.systemLevel) {
    throw new Error(`needs system level ${file.systemLevel}`);
  }
  return { version: manifest.version, data };
}
