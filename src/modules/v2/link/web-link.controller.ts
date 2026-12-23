import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { clientIp } from '../../../common/client-ip';
import { AppCheckGuard } from '../app-check.guard';
import { InstallThrottlerGuard } from '../install-throttler.guard';
import { JwtUserGuard } from '../sync/jwt-user.guard';
import {
  QrCodeDto,
  QrPollDto,
  QrStartDto,
  SessionStartDto,
  WebGoogleLoginDto,
  WebPasswordLoginDto,
  WebRefreshDto,
} from './web-link.dto';
import { ExpensifyAuthService } from '../../expensify/auth/expensify-auth.service';
import { GoogleIdTokenService } from '../sync/google-id-token.service';
import { SessionService } from './session.service';
import { WebClientGuard } from './web-client.guard';
import { describeBrowser, WebLinkService } from './web-link.service';

type AuthedRequest = {
  user: { exp_us_id: string; exp_us_email: string | null; exp_us_name: string | null };
  sessionId?: string;
  sessionKind?: 'app' | 'web';
};

/** Browsers can't manage devices or approve sign-ins: only the phone app can. */
function phoneUser(req: AuthedRequest) {
  if (req.sessionKind === 'web') {
    throw new ForbiddenException('Use the KanakkuKit app on your phone for this');
  }
  return req.user.exp_us_id;
}

/**
 * KanakkuKit web sign-in, called only by the web app's own server (WebClientGuard):
 * it keeps tokens in httpOnly cookies and forwards the browser's IP for rate limits.
 */
@ApiTags('v2 web')
@UseGuards(WebClientGuard)
@Controller('v2/web')
export class WebAuthController {
  constructor(
    private readonly link: WebLinkService,
    private readonly sessions: SessionService,
    private readonly auth: ExpensifyAuthService,
    private readonly google: GoogleIdTokenService,
  ) {}

  /*
   * Sign-in without the phone. Same account checks and rate limits as the
   * phone's own sign-in; the result is an ordinary web session, so it shows in
   * the phone's Devices list (label says how it signed in) and can be logged
   * out there. Existing accounts only: an account and its data start on the phone.
   */

  @ApiOperation({ summary: 'Web sign-in with email and password: a new web session' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('login')
  async passwordLogin(@Body() dto: WebPasswordLoginDto) {
    const user = await this.auth.verifyPassword({ email: dto.email, password: dto.password });
    const { accessToken, refreshToken } = await this.sessions.create(
      user.exp_us_id,
      user.exp_us_email ?? '',
      'web',
      `${describeBrowser(dto.userAgent ?? '')} · email sign-in`,
    );
    return { accessToken, refreshToken };
  }

  @ApiOperation({ summary: 'Web sign-in with Google (existing accounts only): a new web session' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('google')
  async googleLogin(@Body() dto: WebGoogleLoginDto) {
    const profile = await this.google.verify(dto.idToken);
    const user = await this.auth.findAccountForGoogleEmail(profile);
    const { accessToken, refreshToken } = await this.sessions.create(
      user.exp_us_id,
      user.exp_us_email ?? '',
      'web',
      `${describeBrowser(dto.userAgent ?? '')} · Google sign-in`,
    );
    return { accessToken, refreshToken };
  }

  @ApiOperation({
    summary: 'New QR sign-in: the code goes in the QR, the poll token stays on the web server',
  })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(200)
  @Post('qr/start')
  start(@Req() req: Record<string, any>, @Body() dto: QrStartDto) {
    return this.link.start(dto.userAgent ?? '', clientIp(req));
  }

  @ApiOperation({
    summary: 'pending | scanned | rejected | expired, or approved with tokens (once)',
  })
  @Throttle({ default: { limit: 90, ttl: 60000 } })
  @HttpCode(200)
  @Post('qr/status')
  status(@Body() dto: QrPollDto) {
    return this.link.status(dto.pollToken);
  }

  @ApiOperation({ summary: 'New web tokens; fails once the phone logged this browser out' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('refresh')
  refresh(@Body() dto: WebRefreshDto) {
    return this.sessions.refresh(dto.refreshToken, 'web');
  }

  @ApiOperation({ summary: 'Sign this browser out' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('logout')
  logout(@Body() dto: WebRefreshDto) {
    return this.sessions.logoutWithRefreshToken(dto.refreshToken);
  }

  @ApiOperation({ summary: 'The signed-in web user' })
  @ApiBearerAuth('access-token')
  @UseGuards(JwtUserGuard)
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('me')
  me(@Req() req: AuthedRequest) {
    if (req.sessionKind !== 'web') throw new ForbiddenException('Web sessions only');
    return { email: req.user.exp_us_email, name: req.user.exp_us_name };
  }

  /*
   * Read-only: a browser may see which phones and computers are signed in
   * (so a newly linked computer shows up in its Settings), but signing a
   * device out stays phone-only (SessionsController).
   */
  @ApiOperation({ summary: 'Phones and browsers signed in to this account (read-only)' })
  @ApiBearerAuth('access-token')
  @UseGuards(JwtUserGuard)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get('sessions')
  listSessions(@Req() req: AuthedRequest) {
    if (req.sessionKind !== 'web') throw new ForbiddenException('Web sessions only');
    return this.sessions.list(req.user.exp_us_id, req.sessionId);
  }
}

/** The phone side of QR sign-in: read a scanned code, then approve or decline. */
@ApiTags('v2 web')
@ApiBearerAuth('access-token')
@UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
@Controller('v2/link')
export class LinkController {
  constructor(private readonly link: WebLinkService) {}

  @ApiOperation({ summary: 'Read a scanned QR code: which browser is asking' })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(200)
  @Post('scan')
  scan(@Req() req: AuthedRequest, @Body() dto: QrCodeDto) {
    return this.link.scan(phoneUser(req), dto.code);
  }

  @ApiOperation({ summary: 'Approve the scanned browser' })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(200)
  @Post('approve')
  approve(@Req() req: AuthedRequest, @Body() dto: QrCodeDto) {
    return this.link.approve(phoneUser(req), dto.code);
  }

  @ApiOperation({ summary: 'Decline the scanned browser' })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(200)
  @Post('reject')
  reject(@Req() req: AuthedRequest, @Body() dto: QrCodeDto) {
    return this.link.reject(phoneUser(req), dto.code);
  }
}

/**
 * Signed-in devices ("Devices" in the app): this phone, other phones and
 * QR-linked browsers. KanakkuKit swaps its sign-in token for a phone session
 * (start), renews it (refresh) and ends it on sign-out (logout).
 */
@ApiTags('v2 sessions')
@Controller('v2/sessions')
export class SessionsController {
  constructor(private readonly sessions: SessionService) {}

  @ApiOperation({ summary: 'Turn a fresh sign-in token into a phone session (listed in Devices)' })
  @ApiBearerAuth('access-token')
  @UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('start')
  start(@Req() req: AuthedRequest, @Body() dto: SessionStartDto) {
    this.sessions.assertPlainToken(req.sessionId);
    return this.sessions.create(
      req.user.exp_us_id,
      req.user.exp_us_email ?? '',
      'app',
      dto.label?.trim() || 'Phone',
    );
  }

  @ApiOperation({ summary: 'New phone tokens; fails once the phone was logged out' })
  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('refresh')
  refresh(@Body() dto: WebRefreshDto) {
    return this.sessions.refresh(dto.refreshToken, 'app');
  }

  @ApiOperation({ summary: 'Sign this phone out' })
  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('logout')
  logout(@Body() dto: WebRefreshDto) {
    return this.sessions.logoutWithRefreshToken(dto.refreshToken);
  }

  @ApiOperation({ summary: 'Phones and browsers signed in to this account' })
  @ApiBearerAuth('access-token')
  @UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get()
  list(@Req() req: AuthedRequest) {
    return this.sessions.list(phoneUser(req), req.sessionId);
  }

  @ApiOperation({ summary: 'Log one device out' })
  @ApiBearerAuth('access-token')
  @UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Delete(':id')
  revoke(@Req() req: AuthedRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.sessions.revoke(phoneUser(req), id);
  }

  @ApiOperation({ summary: 'Log out every other device' })
  @ApiBearerAuth('access-token')
  @UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('revoke-others')
  revokeOthers(@Req() req: AuthedRequest) {
    return this.sessions.revokeOthers(phoneUser(req), req.sessionId);
  }
}
