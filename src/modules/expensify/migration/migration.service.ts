import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { DB } from '../../../database/database.constants';
import { Database } from '../../../database/types/Database';
import { expensifyUsers } from '../../../database/schemas/schema';

@Injectable()
export class MigrationService {
  private readonly logger = new Logger(MigrationService.name);

  constructor(@Inject(DB) private readonly dbObject: Database) {}

  /**
   * Idempotent: the first call stamps exp_us_migrated_at, later calls (a
   * retry, a second phone) keep the original time. Data is NOT deleted here -
   * that is the separate, dated cleanup in plan §9.
   */
  async complete(userId: string, counts?: Record<string, number>) {
    await this.dbObject.db
      .update(expensifyUsers)
      .set({ exp_us_migrated_at: sql`now()` })
      .where(and(eq(expensifyUsers.exp_us_id, userId), isNull(expensifyUsers.exp_us_migrated_at)));

    const [row] = await this.dbObject.db
      .select({ migratedAt: expensifyUsers.exp_us_migrated_at })
      .from(expensifyUsers)
      .where(eq(expensifyUsers.exp_us_id, userId));

    if (counts) {
      // Counts only (no content), to spot incomplete migrations in logs.
      this.logger.log(`User migrated; counts=${JSON.stringify(counts).slice(0, 500)}`);
    }
    return { migrated: true, migratedAt: row?.migratedAt ?? null };
  }
}
