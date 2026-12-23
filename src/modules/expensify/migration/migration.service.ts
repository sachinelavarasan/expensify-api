import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { DB } from '../../../database/database.constants';
import { Database } from '../../../database/types/Database';
import { expBankAccounts, expTransactions, expensifyUsers } from '../../../database/schemas/schema';

@Injectable()
export class MigrationService {
  private readonly logger = new Logger(MigrationService.name);

  constructor(@Inject(DB) private readonly dbObject: Database) {}

  /**
   * Idempotent: the first call stamps exp_us_migrated_at, later calls (a
   * retry, a second phone) keep the original time. Data is NOT deleted here -
   * that is the separate, dated cleanup in plan §9.
   */
  /**
   * Cheap check for the new app: does this account have old Expensify data
   * worth copying? Counts only, no content.
   */
  async summary(userId: string) {
    const [[tx], [acc], [user]] = await Promise.all([
      this.dbObject.db
        .select({ n: sql<number>`count(*)::int` })
        .from(expTransactions)
        .where(and(eq(expTransactions.exp_ts_user_id, userId), isNull(expTransactions.exp_ts_deleted_at))),
      this.dbObject.db
        .select({ n: sql<number>`count(*)::int` })
        .from(expBankAccounts)
        .where(eq(expBankAccounts.exp_ba_user_id, userId)),
      this.dbObject.db
        .select({ migratedAt: expensifyUsers.exp_us_migrated_at })
        .from(expensifyUsers)
        .where(eq(expensifyUsers.exp_us_id, userId)),
    ]);
    return {
      transactions: tx?.n ?? 0,
      accounts: acc?.n ?? 0,
      migratedAt: user?.migratedAt ?? null,
    };
  }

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
