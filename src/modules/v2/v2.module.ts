import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

import { DatabaseModule } from '../../database/database.module';
import { AiModule } from '../../ai/ai.module';
import { AppCheckGuard } from './app-check.guard';
import { InstallThrottlerGuard } from './install-throttler.guard';
import { V2Controller } from './v2.controller';
import { ReceiptsController } from './receipts/receipts.controller';
import { StorageModule } from '../../storage/storage.module';
import { V2Service } from './v2.service';
import { JwtUserGuard } from './sync/jwt-user.guard';
import { AccountV2Controller, AuthV2Controller, SyncController } from './sync/sync.controller';
import { GoogleIdTokenService } from './sync/google-id-token.service';
import { SyncService } from './sync/sync.service';
import { LinkController, SessionsController, WebAuthController } from './link/web-link.controller';
import { SessionService } from './link/session.service';
import { WebClientGuard } from './link/web-client.guard';
import { WebLinkService } from './link/web-link.service';
import { WebTransactionsController } from './web/web-transactions.controller';
import { WebDataService } from './web/web-data.service';
import { WebReportsService } from './web/web-reports.service';
import { WebTransactionsService } from './web/web-transactions.service';

/**
 * API for the local-first app (KanakkuKit). Additive to v1. AI and devices are
 * account-less; /v2/sync and /v2/account need the user's access token.
 */
@Module({
  imports: [JwtModule.register({}), DatabaseModule, AiModule, StorageModule],
  controllers: [
    V2Controller,
    SyncController,
    AccountV2Controller,
    AuthV2Controller,
    WebAuthController,
    WebTransactionsController,
    LinkController,
    SessionsController,
    ReceiptsController,
  ],
  providers: [
    V2Service,
    SyncService,
    GoogleIdTokenService,
    AppCheckGuard,
    InstallThrottlerGuard,
    JwtUserGuard,
    WebLinkService,
    WebTransactionsService,
    WebReportsService,
    WebDataService,
    SessionService,
    WebClientGuard,
  ],
})
export class V2Module {}
