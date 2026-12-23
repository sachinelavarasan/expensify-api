import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ExpensifyAuthService } from '../../expensify/auth/expensify-auth.service';
import { ExpensifyService } from '../../expensify/expensify.service';
import { AppCheckGuard } from '../app-check.guard';
import { InstallThrottlerGuard } from '../install-throttler.guard';
import { WebClientGuard } from '../link/web-client.guard';
import { GoogleIdTokenService } from './google-id-token.service';
import { JwtUserGuard } from './jwt-user.guard';
import {
  DeleteAccountV2Dto,
  GoogleSignInDto,
  MAX_PULL_ROWS,
  SyncPullQueryDto,
  SyncPushDto,
} from './sync.dto';
import { SyncService } from './sync.service';

type AuthedRequest = { user: { exp_us_id: string }; sessionKind?: 'app' | 'web' };

/**
 * KanakkuKit server sync. The app writes locally first and calls these when it
 * has a network: push its outbox, then pull what changed since its cursor.
 * Sign-in uses the existing /expensify/auth endpoints.
 */
@ApiTags('v2 sync')
@ApiBearerAuth('access-token')
@UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
@Controller('v2/sync')
export class SyncController {
  constructor(private readonly sync: SyncService) {}

  @ApiOperation({ summary: 'Store changed rows (newer version wins, safe to retry)' })
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(200)
  @Post('push')
  push(@Req() req: AuthedRequest, @Body() dto: SyncPushDto) {
    return this.sync.push(req.user.exp_us_id, dto.changes);
  }

  @ApiOperation({ summary: 'Rows changed after a cursor, oldest first' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('pull')
  pull(@Req() req: AuthedRequest, @Query() query: SyncPullQueryDto) {
    // The global ValidationPipe checks but does not convert query strings.
    const after = Number(query.after ?? 0);
    const limit = Number(query.limit ?? MAX_PULL_ROWS);
    return this.sync.pull(req.user.exp_us_id, after, limit);
  }

  @ApiOperation({ summary: 'Server cursor and row count, for the app’s status screen' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get('status')
  status(@Req() req: AuthedRequest) {
    return this.sync.status(req.user.exp_us_id);
  }
}

/**
 * The same sync for the KanakkuKit web app. Browsers have no App Check, so only
 * the web app's own server may call these (WebClientGuard: shared secret), with
 * a web session's token from its httpOnly cookie. Same merge rule as the phone:
 * the web is just another device of the account.
 */
@ApiTags('v2 web')
@ApiBearerAuth('access-token')
@UseGuards(WebClientGuard, JwtUserGuard)
@Controller('v2/web/sync')
export class WebSyncController {
  constructor(private readonly sync: SyncService) {}

  private webUser(req: AuthedRequest) {
    if (req.sessionKind !== 'web') throw new ForbiddenException('Web sessions only');
    return req.user.exp_us_id;
  }

  @ApiOperation({ summary: 'Store rows changed in the browser (newer version wins)' })
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(200)
  @Post('push')
  push(@Req() req: AuthedRequest, @Body() dto: SyncPushDto) {
    return this.sync.push(this.webUser(req), dto.changes);
  }

  @ApiOperation({ summary: 'Rows changed after a cursor, oldest first' })
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Get('pull')
  pull(@Req() req: AuthedRequest, @Query() query: SyncPullQueryDto) {
    const after = Number(query.after ?? 0);
    const limit = Number(query.limit ?? MAX_PULL_ROWS);
    return this.sync.pull(this.webUser(req), after, limit);
  }
}

/** Play requires in-app account deletion. Deletes the user, then its KanakkuKit data (separate database). */
@ApiTags('v2 sync')
@ApiBearerAuth('access-token')
@UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
@Controller('v2/account')
export class AccountV2Controller {
  constructor(private readonly expensify: ExpensifyService) {}

  @ApiOperation({ summary: 'Delete the account and everything stored for it' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('delete')
  delete(@Req() req: AuthedRequest, @Body() dto: DeleteAccountV2Dto) {
    // Same as v1: checks the password when the account has one, deletes the
    // user, then its synced data in the KanakkuKit database, then stored files.
    return this.expensify.deleteAccount(req.user.exp_us_id, dto.password ?? '');
  }
}

/**
 * "Continue with Google": the app sends the Google ID token; the server checks
 * it and signs in (or creates) the account with that verified email. Returns
 * the same tokens as /expensify/auth/login, so email + password and Google are
 * one account. Refresh still goes through /expensify/auth/refresh-token.
 */
@ApiTags('v2 sync')
@UseGuards(AppCheckGuard, InstallThrottlerGuard)
@Controller('v2/auth')
export class AuthV2Controller {
  constructor(
    private readonly google: GoogleIdTokenService,
    private readonly auth: ExpensifyAuthService,
  ) {}

  @ApiOperation({ summary: 'Sign in or sign up with a Google ID token' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('google')
  async signInWithGoogle(@Body() dto: GoogleSignInDto) {
    const profile = await this.google.verify(dto.idToken);
    return this.auth.loginWithVerifiedGoogleEmail(profile);
  }
}
