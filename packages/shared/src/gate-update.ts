import type { GateBoard } from './gate-heartbeat';
import {
  isNewerRelease,
  isReleaseVersion,
  ReleaseManifest,
  ReleaseTarget,
} from './release';

/**
 * Why a gate refuses `POST /api/update`, with the status it answers. Fixed,
 * like the body below: old gates answer newer servers (docs/updates.md).
 */
export const GATE_UPDATE_REFUSALS = {
  locked: 403,
  notNewer: 409,
  waitingDetections: 409,
  systemLevel: 409,
  busy: 409,
  invalid: 400,
  wrongBoard: 400,
  noSpace: 507,
} as const;
export type GateUpdateRefusal = keyof typeof GATE_UPDATE_REFUSALS;

export const GATE_BOARD_TARGETS = {
  pi: 'gate-pi',
  'xiao-s3': 'xiao-s3',
  'xiao-c5': 'xiao-c5',
} as const satisfies Record<GateBoard, ReleaseTarget>;

const MAGIC = [0x52, 0x47, 0x55, 0x31]; // RGU1
const FIXED_BYTES = 10;
/** Far above both; they keep a gate from collecting an endless head. */
const MAX_SIGNATURE_BYTES = 512;
const MAX_MANIFEST_BYTES = 65_536;

/** The body of `POST /api/update` up to the gate's file, which follows it. */
export function gateUpdateHead(
  signature: Uint8Array,
  manifest: Uint8Array,
): Uint8Array {
  const head = new Uint8Array(FIXED_BYTES + signature.length + manifest.length);
  const view = new DataView(head.buffer);
  head.set(MAGIC);
  view.setUint16(4, signature.length);
  view.setUint32(6, manifest.length);
  head.set(signature, FIXED_BYTES);
  head.set(manifest, FIXED_BYTES + signature.length);
  return head;
}

/** Null: not an update. `incomplete`: `data` ends before the head does. */
export function parseGateUpdateHead(
  data: Uint8Array,
):
  | { signature: Uint8Array; manifest: Uint8Array; length: number }
  | 'incomplete'
  | null {
  if (MAGIC.some((byte, i) => i < data.length && data[i] !== byte)) return null;
  if (data.length < FIXED_BYTES) return 'incomplete';
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const manifestAt = FIXED_BYTES + view.getUint16(4);
  const length = manifestAt + view.getUint32(6);
  if (
    manifestAt - FIXED_BYTES > MAX_SIGNATURE_BYTES ||
    length - manifestAt > MAX_MANIFEST_BYTES
  ) {
    return null;
  }
  return data.length < length
    ? 'incomplete'
    : {
        signature: data.subarray(FIXED_BYTES, manifestAt),
        manifest: data.subarray(manifestAt, length),
        length,
      };
}

/** A hung update may block neither a stage nor the gates behind it for longer. */
export const GATE_UPDATE_TIMEOUT_MS = 5 * 60_000;

/** What the server has for its gates. */
export interface GateUpdateOffer {
  version: string;
  /** Null: no Pi package, or one that needs nothing from the installer. */
  systemLevel: number | null;
  boards: GateBoard[];
}

export function gateUpdateOffer(manifest: ReleaseManifest): GateUpdateOffer {
  const file = (board: GateBoard) =>
    manifest.files.find((f) => f.target === GATE_BOARD_TARGETS[board]);
  return {
    version: manifest.version,
    systemLevel: file('pi')?.systemLevel ?? null,
    boards: (Object.keys(GATE_BOARD_TARGETS) as GateBoard[]).filter(file),
  };
}

export type GateUpdateVerdict =
  | 'update'
  | 'upToDate'
  | 'newer'
  | 'development'
  | 'unknownBoard'
  | 'needsInstaller';

/** Whether this gate can take the server's version, and why not. */
export function gateUpdateVerdict(
  gate: {
    version?: string;
    board?: GateBoard;
    systemLevel?: number | null;
  },
  offer: GateUpdateOffer,
): GateUpdateVerdict {
  if (gate.version === offer.version) return 'upToDate';
  if (!gate.version || !isReleaseVersion(gate.version)) return 'development';
  if (!isNewerRelease(offer.version, gate.version)) return 'newer';
  if (!gate.board || !offer.boards.includes(gate.board)) return 'unknownBoard';
  if (
    gate.board === 'pi' &&
    (gate.systemLevel ?? 0) < (offer.systemLevel ?? 0)
  ) {
    return 'needsInstaller';
  }
  return 'update';
}

export type GateUpdateError =
  | GateUpdateRefusal
  /** No reply from the gate's config page. */
  | 'unreachable'
  /** Started, but the new version didn't report within the time. */
  | 'timeout'
  /** A stage was activated before this gate's turn. */
  | 'stageActive'
  /** An answer this server doesn't know. */
  | 'unexpected';

export interface GateUpdateState {
  gateId: string;
  /** `skipped`: a gate before it failed. */
  status:
    'waiting' | 'sending' | 'restarting' | 'updated' | 'failed' | 'skipped';
  error?: GateUpdateError;
}

/** `GET /api/gate-updates`, and the live stream's `gate-updates`. */
export interface GateUpdates {
  /** Null: this server has no signed gate files (a development build). */
  offer: GateUpdateOffer | null;
  running: boolean;
  /** The last run's gates, until the server restarts. */
  gates: GateUpdateState[];
}
