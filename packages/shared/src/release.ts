/** What a release file is for. */
export const RELEASE_TARGETS = [
  'windows-x64',
  // Listed so that it is signed too; a server only ever asks for the package.
  'windows-x64-setup',
  'macos-arm64',
  'linux-x64',
  'linux-arm64',
  'gate-pi',
  'xiao-s3',
  'xiao-c5',
] as const;
export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

/** The files a server package carries for its gates. */
export const GATE_RELEASE_TARGETS = [
  'gate-pi',
  'xiao-s3',
  'xiao-c5',
] as const satisfies readonly ReleaseTarget[];

export interface ReleaseFile {
  target: ReleaseTarget;
  name: string;
  size: number;
  /** Lowercase hex. */
  sha256: string;
  /**
   * `gate-pi` only: what the package needs from the installer (apt packages,
   * Node major). A Pi on a lower level needs the installer run again.
   */
  systemLevel?: number;
}

/**
 * `release.json`. Installed gates and servers read what newer releases write,
 * so this format is fixed: new optional fields only (docs/updates.md).
 */
export interface ReleaseManifest {
  /** The git tag, and so equal to that build's `VERSION`: `v0.5.0`. */
  version: string;
  files: ReleaseFile[];
  /** The oldest launcher that can start this server; absent: any. */
  minLauncher?: string;
}

export const RELEASE_MANIFEST_NAME = 'release.json';
/** The raw DER signature over the exact bytes of `release.json`. */
export const RELEASE_SIGNATURE_NAME = 'release.json.sig';

// Only these pre-release suffixes, because `git describe` of a development
// build (`v0.4.0-3-gabc1234`) is a valid semver pre-release too.
const RELEASE_VERSION =
  /^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-(alpha|beta|rc)\.(0|[1-9]\d{0,5}))?$/;

function versionParts(version: string): number[] | null {
  const match = RELEASE_VERSION.exec(version);
  if (!match) return null;
  const [, major, minor, patch, stage, number] = match;
  return [
    Number(major),
    Number(minor),
    Number(patch),
    stage ? ['alpha', 'beta', 'rc'].indexOf(stage) : 3,
    Number(number ?? 0),
  ];
}

/** False for development builds, `dev` and `unknown`. */
export function isReleaseVersion(version: string): boolean {
  return versionParts(version) !== null;
}

/** False also when either one is not a release: those are never updated. */
export function isNewerRelease(candidate: string, current: string): boolean {
  const a = versionParts(candidate);
  const b = versionParts(current);
  if (!a || !b) return false;
  const i = a.findIndex((part, index) => part !== b[index]);
  return i >= 0 && a[i] > b[i];
}
