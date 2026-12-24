import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from './common/client-ip-throttler.guard';

import { DatabaseModule } from './database/database.module';
import { CommonModule } from './common/common.module';
import { CronjobsModule } from './cronjobs/cronjobs.module';
import { ExpensifyModule } from './modules/expensify/expensify.module';
import { NotificationModule } from './notification/notification.module';
import { BackupModule } from './backup/backup.module';
import { V2Module } from './modules/v2/v2.module';
import { KkCopyModule } from './kk-copy/kk-copy.module';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { KkDatabaseModule } from './kk-database/kk-db';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([
      {
        // Default budget for the API as a whole; the sensitive auth routes
        // apply their own tighter @Throttle() overrides on top of this.
        ttl: 60000,
        limit: 60,
      },
    ]),
    DatabaseModule,
    KkDatabaseModule,
    CommonModule,
    CronjobsModule,
    ExpensifyModule,
    NotificationModule,
    BackupModule,
    V2Module,
    KkCopyModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: ClientIpThrottlerGuard,
    },
  ],
})
export class AppModule {}
