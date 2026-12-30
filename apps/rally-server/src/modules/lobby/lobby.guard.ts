import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiErrorCode } from '@rally-gate/shared';
import type { Request } from 'express';
import { apiError } from '../../common/api-error';
import {
  assertSameOrigin,
  cookieValue,
  DEVICE_COOKIE,
  isLoopback,
  PUBLIC,
} from '../auth/auth.guard';
import { PasswordLogins } from '../auth/password-logins';

/** Global in the lobby: the organiser picks an event, everyone else waits. */
@Injectable()
export class LobbyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly logins: PasswordLogins,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    assertSameOrigin(req);
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, targets)) return true;
    if (isLoopback(req) || this.logins.find(cookieValue(req, DEVICE_COOKIE))) {
      return true;
    }
    throw new ServiceUnavailableException(
      apiError(ApiErrorCode.NO_EVENT_OPEN, 'No event is open yet'),
    );
  }
}
