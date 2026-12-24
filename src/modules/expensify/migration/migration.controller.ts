import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsObject, IsOptional, Min } from 'class-validator';

import { BackupService } from '../../../backup/backup.service';
import { MigrationService } from './migration.service';
import { ExpressWithUser } from '../type';

class CompleteMigrationDto {
  /** Row counts the app inserted, for the server log only. */
  @IsOptional()
  @IsObject()
  counts?: Record<string, number>;

  @IsOptional()
  @IsInt()
  @Min(0)
  schemaVersion?: number;
}

/**
 * Plan §9: lets a signed-in user copy their own data into the local-first
 * app (KanakkuKit), then mark the account migrated. Protected by the user's own
 * JWT (AuthExpensifyMiddleware), unlike the admin-only /backup/export.
 */
@ApiTags('Expensify Migration')
@Controller('expensify/migration')
export class MigrationController {
  constructor(
    private readonly backupService: BackupService,
    private readonly migrationService: MigrationService,
  ) {}

  @ApiOperation({ summary: 'Counts of old data, so the new app knows whether to offer a copy' })
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Get('summary')
  async summary(@Req() req: ExpressWithUser) {
    return this.migrationService.summary(req.user.exp_us_id);
  }

  @ApiOperation({ summary: "Export the signed-in user's data for the local-first app" })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Get('export')
  async export(@Req() req: ExpressWithUser) {
    const userId: string = req.user.exp_us_id;
    return this.backupService.exportUserData({ userId });
  }

  @ApiOperation({ summary: 'Mark the user as migrated (informational; v1 keeps working)' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('complete')
  async complete(@Req() req: ExpressWithUser, @Body() dto: CompleteMigrationDto) {
    return this.migrationService.complete(req.user.exp_us_id, dto?.counts);
  }
}
