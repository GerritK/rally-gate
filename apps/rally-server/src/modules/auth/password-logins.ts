import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ApiErrorCode } from '@rally-gate/shared';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { apiError } from '../../common/api-error';
import { LoginLimit } from './login-limit';
import {
  readOrganiser,
  verifyPassword,
  writeOrganiser,
  type PasswordLogin,
} from './organiser';

export const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');

/**
 * The browsers logged in with the organiser password, kept in `organiser.json`:
 * a login belongs to this server, so it holds in the lobby, in every event and
 * after a restart. Invitations are the event's (`AuthService`).
 */
@Injectable()
export class PasswordLogins {
  private readonly loginLimit = new LoginLimit();

  /** Returns the cookie value. `address`: the socket's, never a header. */
  login(password: string, address: string): string {
    this.loginLimit.check(address);
    if (!verifyPassword(password)) {
      this.loginLimit.failed(address);
      throw new UnauthorizedException(
        apiError(ApiErrorCode.PASSWORD_WRONG, 'Wrong password'),
      );
    }
    this.loginLimit.succeeded(address);
    const token = randomBytes(32).toString('base64url');
    this.save([
      ...this.list(),
      {
        id: randomUUID(),
        tokenHash: hashToken(token),
        blocked: false,
        createdAt: new Date().toISOString(),
      },
    ]);
    return token;
  }

  /** Null: an unknown, blocked or missing cookie, or an invitation's. */
  find(token: string | null): PasswordLogin | null {
    if (!token) return null;
    const tokenHash = hashToken(token);
    return (
      this.list().find((l) => l.tokenHash === tokenHash && !l.blocked) ?? null
    );
  }

  /** Blocked ones too. */
  list(): PasswordLogin[] {
    return readOrganiser().logins ?? [];
  }

  /** Logging out, or another login taking this one's place in the browser. A
   *  blocked one stays listed. */
  end(token: string | null): void {
    const login = this.find(token);
    if (login) this.save(this.list().filter((l) => l.id !== login.id));
  }

  /** False: no password login of that id. */
  setBlocked(id: string, blocked: boolean): boolean {
    const logins = this.list();
    if (!logins.some((l) => l.id === id)) return false;
    this.save(logins.map((l) => (l.id === id ? { ...l, blocked } : l)));
    return true;
  }

  private save(logins: PasswordLogin[]): void {
    writeOrganiser({ ...readOrganiser(), logins });
  }
}
