import {
  Body,
  Controller,
  Get,
  HttpCode,
  OnApplicationBootstrap,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AccessRole, ApiErrorCode, type AuthSession } from '@rally-gate/shared';
import type { Request, Response } from 'express';
import { apiError } from '../../common/api-error';
import {
  cookieValue,
  DEVICE_COOKIE,
  isLoopback,
  Public,
  setDeviceCookie,
} from '../auth/auth.guard';
import { LoginDto, SetupDto } from '../auth/dto';
import {
  passwordSet,
  printSetupLink,
  setFirstPassword,
  type PasswordLogin,
} from '../auth/organiser';
import { PasswordLogins } from '../auth/password-logins';

/** The lobby's stand-in for `AuthController`: the organiser only. */
@Public()
@Controller('auth')
export class LobbyAuthController implements OnApplicationBootstrap {
  constructor(private readonly logins: PasswordLogins) {}

  onApplicationBootstrap() {
    return printSetupLink();
  }

  @Get('session')
  session(@Req() req: Request): AuthSession {
    if (isLoopback(req)) return this.sessionOf(true);
    const login = this.logins.find(cookieValue(req, DEVICE_COOKIE));
    return this.sessionOf(!!login, login);
  }

  @Post('login')
  @HttpCode(200)
  login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): AuthSession {
    const token = this.logins.login(
      body.password,
      req.socket.remoteAddress ?? '',
    );
    this.logins.end(cookieValue(req, DEVICE_COOKIE));
    setDeviceCookie(res, token);
    return this.sessionOf(true, this.logins.find(token));
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.logins.end(cookieValue(req, DEVICE_COOKIE));
    res.clearCookie(DEVICE_COOKIE, { path: '/' });
  }

  /** As in an event: the first password, from the setup link. */
  @Post('setup')
  @HttpCode(204)
  setup(@Body() body: SetupDto) {
    setFirstPassword(body.token, body.password);
  }

  /** Invitations live in the event, so none is known yet. */
  @Post('redeem')
  redeem() {
    throw new ServiceUnavailableException(
      apiError(ApiErrorCode.NO_EVENT_OPEN, 'No event is open yet'),
    );
  }

  /** No number: those are the event's. */
  private sessionOf(
    organiser: boolean,
    login: PasswordLogin | null = null,
  ): AuthSession {
    return {
      role: organiser ? AccessRole.ORGANISER : null,
      deviceId: login?.id ?? null,
      label: null,
      deviceNumber: null,
      stageIds: [],
      passwordSet: passwordSet(),
      lobby: true,
    };
  }
}
