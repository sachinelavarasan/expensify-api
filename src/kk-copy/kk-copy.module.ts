import { Module } from '@nestjs/common';

import { BackupModule } from '../backup/backup.module';
import { DatabaseModule } from '../database/database.module';
import { SyncService } from '../modules/v2/sync/sync.service';
import { StorageModule } from '../storage/storage.module';
import { KkCopyController } from './kk-copy.controller';
import { KkCopyService } from './kk-copy.service';
import { KkUsers } from '../kk-database/kk-users';

@Module({
  imports: [DatabaseModule, BackupModule, StorageModule],
  controllers: [KkCopyController],
  // SyncService only needs the global KkDb, so its own instance is fine here.
  providers: [KkCopyService, SyncService, KkUsers],
})
export class KkCopyModule {}
