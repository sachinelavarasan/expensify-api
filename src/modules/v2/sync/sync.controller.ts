import { Body, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { KkAuthService } from '../auth/kk-auth.service';
import { AppCheckGuard } from '../app-check.guard';
import { InstallThrottlerGuard } from '../install-throttler.guard';
import { JwtUserGuard } from './jwt-user.guard';
import { DeleteAccountV2Dto, MAX_PULL_ROWS, SyncPullQueryDto, SyncPushDto } from './sync.dto';
import { SyncService } from './sync.service';

type AuthedRequest = { user: { exp_us_id: string }; sessionKind?: 'app' | 'web' };

/**
 * KanakkuKit server sync. The app writes locally first and calls these when it
 * has a network: push its outbox, then pull what changed since its cursor.
 * Sign-in: /v2/auth (KanakkuKit's own accounts, kk_users).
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

/** Play requires in-app account deletion. Deletes the KanakkuKit account and data; Expensify's stays (KkAuthService.deleteAccount). */
@ApiTags('v2 sync')
@ApiBearerAuth('access-token')
@UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
@Controller('v2/account')
export class AccountV2Controller {
  constructor(private readonly auth: KkAuthService) {}

  @ApiOperation({
    summary: 'Delete the KanakkuKit account and its synced data (Expensify data stays)',
  })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('delete')
  delete(@Req() req: AuthedRequest, @Body() dto: DeleteAccountV2Dto) {
    return this.auth.deleteAccount(req.user.exp_us_id, dto.password ?? '');
  }
}
