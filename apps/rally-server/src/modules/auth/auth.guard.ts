import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AccessRole,
  ApiErrorCode,
  PERMISSIONS,
  type Permission,
} from '@rally-gate/shared';
import type { Request, Response } from 'express';
import { apiError } from '../../common/api-error';
import { AuthService, type Principal } from './auth.service';

/** One for invitations and password logins: the last login counts, so a tablet
 *  handed to a marshal who scans an invitation is no organiser any more. */
export const DEVICE_COOKIE = 'rally_gate_device';

/**
 * No expiry: a marshal logged out mid-stage is worse than the remaining
 * risk. Strict, because `EventSource` can't send a header, so a cookie it is.
 */
export function setDeviceCookie(res: Response, token: string): void {
  res.cookie(DEVICE_COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    maxAge: 10 * 365 * 24 * 3600 * 1000,
  });
}

const ROLES = 'roles';
export const PUBLIC = 'public';
const PRIVATE = 'private';

/**
 * Which `PERMISSIONS` entry a changing route needs. A changing route without
 * it is the organiser's only, so a new endpoint is closed by default. A stage
 * marshal's stage is checked in the handler (`assertMay`), which knows it.
 */
export const Requires = (...permissions: Permission[]) =>
  SetMetadata(
    ROLES,
    permissions.flatMap((p): AccessRole[] => PERMISSIONS[p]),
  );

/** Routes anyone may call, logged in or not: logging in, and what the public page reads. */
export const Public = () => SetMetadata(PUBLIC, true);

/** A read that needs the role check too, not just any login: invitation codes, devices. */
export const Private = () => SetMetadata(PRIVATE, true);

type AuthedRequest = Request & { principal?: Principal | null };

/** The request's login, null when there is none. */
export const CurrentPrincipal = createParamDecorator(
  (_: unknown, context: ExecutionContext) =>
    context.switchToHttp().getRequest<AuthedRequest>().principal ?? null,
);

// Checked on the socket, never a header: anyone can send X-Forwarded-For.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** The request comes from the server machine itself. */
export const isLoopback = (req: Request) =>
  LOOPBACK.has(req.socket.remoteAddress ?? '');

export function cookieValue(req: Request, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return null;
}

/**
 * Without CORS a foreign page still gets a plain form POST through, and on
 * the server machine that would be the organiser. Browsers always send
 * Origin on a POST; curl and the seed script send none.
 */
export function assertSameOrigin(req: Request): void {
  const origin = req.headers.origin;
  const read = req.method === 'GET' || req.method === 'HEAD';
  if (!read && origin && new URL(origin).host !== req.headers.host) {
    throw new ForbiddenException(
      apiError(ApiErrorCode.FOREIGN_ORIGIN, `Refused request from ${origin}`),
    );
  }
}

/**
 * Global (`APP_GUARD`). Every route needs a login unless `@Public`: any login
 * for a read, one whose role the route allows for a change or a `@Private`
 * read (`docs/auth.md` "Who sees what").
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    req.principal = await this.resolve(req);

    const targets = [context.getHandler(), context.getClass()];
    const read = req.method === 'GET' || req.method === 'HEAD';
    assertSameOrigin(req);
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;

    const principal = req.principal;
    if (!principal) {
      throw new UnauthorizedException(
        apiError(ApiErrorCode.LOGIN_REQUIRED, 'Log in first'),
      );
    }
    if (read && !this.reflector.getAllAndOverride<boolean>(PRIVATE, targets)) {
      return true;
    }
    const roles =
      this.reflector.getAllAndOverride<AccessRole[]>(ROLES, targets) ?? [];
    if (
      principal.role === AccessRole.ORGANISER ||
      roles.includes(principal.role)
    ) {
      return true;
    }
    throw new ForbiddenException(
      apiError(
        ApiErrorCode.ROLE_NOT_ALLOWED,
        `${principal.role} may not do this`,
      ),
    );
  }

  private async resolve(req: Request): Promise<Principal | null> {
    if (isLoopback(req)) {
      return { role: AccessRole.ORGANISER, device: null, invitation: null };
    }
    const token = cookieValue(req, DEVICE_COOKIE);
    return token ? this.auth.principalForToken(token) : null;
  }
}
