import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, Matches, MaxLength } from 'class-validator';

import { RECEIPT_PATH, StorageService } from '../../../storage/storage.service';
import { AppCheckGuard } from '../app-check.guard';
import { InstallThrottlerGuard } from '../install-throttler.guard';
import { JwtUserGuard } from '../sync/jwt-user.guard';

type AuthedRequest = { user: { exp_us_id: string } };

/** Links per request; the phone asks in batches. */
const MAX_LINK_PATHS = 50;
const MAX_DELETE_PATHS = 100;
/** 1 MB of file as base64, plus slack. */
const MAX_BASE64_CHARS = 1_400_000;

class UploadReceiptDto {
  @IsString()
  @Matches(RECEIPT_PATH)
  path!: string;

  @IsString()
  @MaxLength(40)
  mime!: string;

  @IsString()
  @MaxLength(MAX_BASE64_CHARS)
  base64!: string;
}

class ReceiptPathsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_DELETE_PATHS)
  @IsString({ each: true })
  @Matches(RECEIPT_PATH, { each: true })
  paths!: string[];
}

/**
 * Receipt files for KanakkuKit sync (docs/SYNC_AND_AUTH_STATUS.md). Rows sync
 * through /v2/sync and already carry each receipt's path; this moves the files
 * themselves. Stored privately on Cloudinary under the token's user; links are
 * signed and expire after 10 minutes.
 */
@ApiTags('v2 receipts')
@ApiBearerAuth('access-token')
@UseGuards(AppCheckGuard, InstallThrottlerGuard, JwtUserGuard)
@Controller('v2/receipts')
export class ReceiptsController {
  constructor(private readonly storage: StorageService) {}

  @ApiOperation({ summary: 'Store one receipt (safe to retry)' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('upload')
  upload(@Req() req: AuthedRequest, @Body() dto: UploadReceiptDto) {
    return this.storage.uploadReceipt(req.user.exp_us_id, dto.path, dto.mime, dto.base64);
  }

  @ApiOperation({ summary: 'Short-lived download links for receipts' })
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @HttpCode(200)
  @Post('links')
  links(@Req() req: AuthedRequest, @Body() dto: ReceiptPathsDto) {
    return this.storage.receiptLinks(req.user.exp_us_id, dto.paths.slice(0, MAX_LINK_PATHS));
  }

  @ApiOperation({ summary: 'Delete receipts removed on the phone' })
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(200)
  @Post('delete')
  delete(@Req() req: AuthedRequest, @Body() dto: ReceiptPathsDto) {
    return this.storage.deleteReceipts(req.user.exp_us_id, dto.paths);
  }
}
