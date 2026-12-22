import {
  Body,
  Controller,
  Delete,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { secureCompare } from '../../common/secure-compare';
import { AppCheckGuard } from './app-check.guard';
import { InstallThrottlerGuard } from './install-throttler.guard';
import {
  BroadcastDto,
  CleanMerchantsDto,
  MonthlySummaryDto,
  ParseTransactionDto,
  RegisterDeviceDto,
  SuggestCategoryDto,
} from './v2.dto';
import { V2Service } from './v2.service';

/**
 * Account-less API for the local-first app (plan §8). No JWT: App Check
 * proves the caller is the real app, X-Install-Id scopes rate limits.
 */
@ApiTags('v2')
@Controller('v2')
export class V2Controller {
  constructor(private readonly v2: V2Service) {}

  @ApiOperation({ summary: 'Register or refresh this install’s push token' })
  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('devices')
  registerDevice(@Body() dto: RegisterDeviceDto) {
    return this.v2.registerDevice(dto);
  }

  @ApiOperation({ summary: 'Forget this install (erase all data / disable push)' })
  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Delete('devices/:installId')
  removeDevice(
    @Param('installId') installId: string,
    @Headers('x-install-id') caller: string | undefined,
  ) {
    // An install may only remove itself.
    if (!caller || caller !== installId) throw new HttpException('Forbidden', HttpStatus.FORBIDDEN);
    return this.v2.removeDevice(installId);
  }

  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(200)
  @Post('ai/parse-transaction')
  parseTransaction(@Body() dto: ParseTransactionDto) {
    return this.v2.parseTransaction(dto);
  }

  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('ai/suggest-category')
  suggestCategory(@Body() dto: SuggestCategoryDto) {
    return this.v2.suggestCategory(dto);
  }

  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('ai/monthly-summary')
  monthlySummary(@Body() dto: MonthlySummaryDto) {
    return this.v2.monthlySummary(dto.snapshot);
  }

  @UseGuards(AppCheckGuard, InstallThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @HttpCode(200)
  @Post('ai/clean-merchants')
  cleanMerchants(@Body() dto: CleanMerchantsDto) {
    return this.v2.cleanMerchants(dto);
  }

  /** Admin announcement to every install. Requires the x-confirm: true header. */
  @SkipThrottle()
  @HttpCode(200)
  @Post('admin/broadcast')
  broadcast(
    @Headers('x-broadcast-token') token: string,
    @Headers('x-confirm') confirm: string,
    @Body() dto: BroadcastDto,
  ) {
    if (
      !process.env.BROADCAST_ADMIN_TOKEN ||
      !secureCompare(token, process.env.BROADCAST_ADMIN_TOKEN)
    ) {
      throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
    }
    if (confirm !== 'true') {
      throw new HttpException(
        'This sends a push to every install. Send header x-confirm: true to proceed.',
        HttpStatus.BAD_REQUEST,
      );
    }
    return this.v2.broadcast(dto.title, dto.body);
  }
}
