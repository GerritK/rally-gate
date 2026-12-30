import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  cookieValue,
  CurrentPrincipal,
  DEVICE_COOKIE,
  Private,
  Public,
  setDeviceCookie,
} from './auth.guard';
import { AuthService, type Principal } from './auth.service';
import {
  CreateInvitationDto,
  LoginDto,
  RedeemDto,
  SetBlockedDto,
  SetPasswordDto,
  SetupDto,
} from './dto';
import { serverUrls, setFirstPassword, setPassword } from './organiser';
import { PasswordLogins } from './password-logins';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly logins: PasswordLogins,
  ) {}

  @Public()
  @Get('session')
  session(@CurrentPrincipal() principal: Principal | null) {
    return this.auth.session(principal);
  }

  @Public()
  @Post('redeem')
  @HttpCode(200)
  async redeem(
    @Body() body: RedeemDto,
    @CurrentPrincipal() current: Principal | null,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { token, principal } = await this.auth.redeem(body.code, current);
    if (token) {
      this.logins.end(cookieValue(req, DEVICE_COOKIE));
      setDeviceCookie(res, token);
    }
    return this.auth.session(principal);
  }

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = this.logins.login(
      body.password,
      req.socket.remoteAddress ?? '',
    );
    this.logins.end(cookieValue(req, DEVICE_COOKIE));
    setDeviceCookie(res, token);
    return this.auth.session(await this.auth.principalForToken(token));
  }

  /** Ends a password login. An invitation's device stays listed; this browser
   *  just forgets it. */
  @Public()
  @Post('logout')
  @HttpCode(204)
  logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    this.logins.end(cookieValue(req, DEVICE_COOKIE));
    res.clearCookie(DEVICE_COOKIE, { path: '/' });
  }

  /** The first password, from the setup link the server logs. */
  @Public()
  @Post('setup')
  @HttpCode(204)
  setup(@Body() body: SetupDto) {
    setFirstPassword(body.token, body.password);
  }

  /** Organiser only, e.g. on the standalone laptop after forgetting it. Logs
   *  out every other password login. */
  @Put('password')
  @HttpCode(204)
  password(
    @Body() body: SetPasswordDto,
    @CurrentPrincipal() principal: Principal,
  ) {
    setPassword(body.password, principal.device?.id);
  }

  /** What an invitation's QR code links to: the LAN address, never localhost. */
  @Private()
  @Get('server-urls')
  serverUrls() {
    return serverUrls();
  }

  @Private()
  @Get('invitations')
  invitations() {
    return this.auth.listInvitations();
  }

  @Post('invitations')
  createInvitation(@Body() body: CreateInvitationDto) {
    return this.auth.createInvitation(body);
  }

  @Patch('invitations/:id')
  setInvitationBlocked(@Param('id') id: string, @Body() body: SetBlockedDto) {
    return this.auth.setInvitationBlocked(id, body.blocked);
  }

  @Private()
  @Get('devices')
  devices() {
    return this.auth.listDevices();
  }

  @Patch('devices/:id')
  setDeviceBlocked(@Param('id') id: string, @Body() body: SetBlockedDto) {
    return this.auth.setDeviceBlocked(id, body.blocked);
  }
}
