import { UnauthorizedException } from '@nestjs/common';
import { ApiErrorCode } from '@rally-gate/shared';
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
} from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toString as qrToString } from 'qrcode';
import { apiError } from '../../common/api-error';
import { lanAddresses, mdnsHost } from '../discovery/discovery.service';
import { eventsDir } from '../event-files/event-files';

/** Outside the event database, so the password survives switching events. */
export function configDir(): string {
  return eventsDir() || process.cwd();
}

export function organiserFile(): string {
  return join(configDir(), 'organiser.json');
}

/** One browser logged in with the password (`PasswordLogins`). */
export interface PasswordLogin {
  id: string;
  /** SHA-256 of the cookie. */
  tokenHash: string;
  blocked: boolean;
  createdAt: string;
}

interface OrganiserFile {
  /** `salt:hash`, scrypt, both hex. */
  passwordHash?: string;
  /** For the `/login?setup=` link while no password is set. */
  setupToken?: string;
  logins?: PasswordLogin[];
}

let unreadable = false;

// Read on every use, not cached: `npm run reset-admin` changes it under a
// running server.
export function readOrganiser(): OrganiserFile {
  const path = organiserFile();
  if (!existsSync(path)) return {};
  try {
    const file = JSON.parse(readFileSync(path, 'utf8')) as OrganiserFile | null;
    unreadable = false;
    return file ?? {};
  } catch (err) {
    // As without a password, so the server still starts and its own browser
    // can set a new one. Said once: every request reads the file.
    if (!unreadable) {
      console.error(
        `Unreadable ${path}, set the password again: ${String(err)}`,
      );
    }
    unreadable = true;
    return {};
  }
}

/** In one step, so a power cut leaves the old file or the new one. */
export function writeOrganiser(file: OrganiserFile): void {
  const path = organiserFile();
  writeFileSync(`${path}.new`, `${JSON.stringify(file, null, 2)}\n`, {
    flush: true,
    mode: 0o600,
  });
  renameSync(`${path}.new`, path);
}

export function passwordSet(): boolean {
  return !!readOrganiser().passwordHash;
}

export function verifyPassword(password: string): boolean {
  const [salt, hash] = (readOrganiser().passwordHash ?? '').split(':');
  if (!salt || !hash) return false;
  return timingSafeEqual(
    Buffer.from(hash, 'hex'),
    scryptSync(password, salt, 32),
  );
}

/**
 * Also ends the setup link: it was only for setting the first password. And
 * every password login but `keepLogin`, the one that changed it.
 */
export function setPassword(password: string, keepLogin?: string): void {
  const salt = randomBytes(16).toString('hex');
  writeOrganiser({
    passwordHash: `${salt}:${scryptSync(password, salt, 32).toString('hex')}`,
    logins: readOrganiser().logins?.filter((l) => l.id === keepLogin),
  });
}

export function setupTokenMatches(token: string): boolean {
  const { setupToken, passwordHash } = readOrganiser();
  if (!setupToken || passwordHash) return false;
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(token), digest(setupToken));
}

/** The first password, from the setup link; 401 once one is set. */
export function setFirstPassword(token: string, password: string): void {
  if (!setupTokenMatches(token)) {
    throw new UnauthorizedException(
      apiError(ApiErrorCode.SETUP_LINK_INVALID, 'Setup link not valid'),
    );
  }
  setPassword(password);
}

/**
 * Forgets the password with its logins and makes a new setup link: first
 * start, or `npm run reset-admin`. Keeps an existing link while no password is set, so
 * a restart doesn't void a QR code someone is about to scan.
 */
export function ensureSetupToken(reset = false): string {
  const file = readOrganiser();
  if (!reset && file.setupToken && !file.passwordHash) return file.setupToken;
  const setupToken = randomBytes(16).toString('base64url');
  writeOrganiser({ setupToken });
  return setupToken;
}

/**
 * One link per LAN IP, since which one a phone reaches is unknown here.
 * Right now only: the IP changes with the network.
 */
function lanUrls(): string[] {
  const port = process.env.PORT ?? 57430;
  return (lanAddresses().length ? lanAddresses() : ['localhost']).map(
    (ip) => `http://${ip}:${port}`,
  );
}

/**
 * For printed invitations: the mDNS name first, since sheets are often
 * printed at home and the IP there is not the one at the rally. The IPs
 * follow for phones that can't resolve `.local` (older Android).
 */
export function serverUrls(): string[] {
  const host = mdnsHost();
  const port = process.env.PORT ?? 57430;
  return [...(host ? [`http://${host}:${port}`] : []), ...lanUrls()];
}

/**
 * On start, in an event and in the lobby. Not on a standalone laptop, which
 * is the organiser by itself (its password is set on the dashboard), unless
 * `NO_SCREEN=1` says it has no browser of its own (`deploy/standalone/start.js`).
 */
export async function printSetupLink(): Promise<void> {
  if (eventsDir() && process.env.NO_SCREEN !== '1') return;
  if (passwordSet()) return;
  // Not through the logger: the line has to survive LOG_LEVEL=warn.
  console.log(await setupInstructions(ensureSetupToken()));
}

/** Scanned off the live log, so the current IP is the safe choice. */
export async function setupInstructions(token: string): Promise<string> {
  const urls = lanUrls().map((url) => `${url}/login?setup=${token}`);
  const qr = await qrToString(urls[0], { type: 'terminal', small: true });
  return [
    'No organiser password yet. Scan this QR code with a phone on the rally network to set it:',
    qr,
    ...urls,
  ].join('\n');
}
