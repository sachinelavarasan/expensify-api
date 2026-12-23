import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';

import { DB } from '../database.constants';
import { Database } from '../types/Database';
import { expMerchantAliases } from '../schemas/schema';

@Injectable()
export class MerchantAliasesRepository {
  constructor(
    @Inject(DB)
    private readonly dbObject: Database,
  ) {}

  async getMany(userId: string, raws: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (raws.length === 0) return result;
    const rows = await this.dbObject.db
      .select({ raw: expMerchantAliases.exp_ma_raw, clean: expMerchantAliases.exp_ma_clean })
      .from(expMerchantAliases)
      .where(
        and(
          eq(expMerchantAliases.exp_ma_user_id, userId),
          inArray(expMerchantAliases.exp_ma_raw, raws),
        ),
      );
    rows.forEach((r) => result.set(r.raw, r.clean));
    return result;
  }

  async saveMany(userId: string, entries: { raw: string; clean: string }[]) {
    if (entries.length === 0) return;
    await this.dbObject.db
      .insert(expMerchantAliases)
      .values(
        entries.map((e) => ({ exp_ma_user_id: userId, exp_ma_raw: e.raw, exp_ma_clean: e.clean })),
      )
      .onConflictDoNothing();
  }
}
