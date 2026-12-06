import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';

import { DB } from '../database.constants';
import { Database } from '../types/Database';
import { expAiSummaries } from '../schemas/schema';

@Injectable()
export class AiSummariesRepository {
  constructor(
    @Inject(DB)
    private readonly dbObject: Database,
  ) {}

  async getOne(userId: string, month: string) {
    const [row] = await this.dbObject.db
      .select()
      .from(expAiSummaries)
      .where(
        and(eq(expAiSummaries.exp_ais_user_id, userId), eq(expAiSummaries.exp_ais_month, month)),
      )
      .limit(1);
    return row ?? null;
  }

  async upsert(userId: string, month: string, dataHash: string, summary: string) {
    // Written explicitly as UTC (not DB now(), which follows the DB session
    // time zone) so the API can always read it back as UTC.
    const createdAt = new Date().toISOString();
    const [row] = await this.dbObject.db
      .insert(expAiSummaries)
      .values({
        exp_ais_user_id: userId,
        exp_ais_month: month,
        exp_ais_data_hash: dataHash,
        exp_ais_summary: summary,
        exp_ais_created_at: createdAt,
      })
      .onConflictDoUpdate({
        target: [expAiSummaries.exp_ais_user_id, expAiSummaries.exp_ais_month],
        set: {
          exp_ais_data_hash: dataHash,
          exp_ais_summary: summary,
          exp_ais_created_at: createdAt,
        },
      })
      .returning();
    return row;
  }
}
