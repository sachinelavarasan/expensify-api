import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { and, asc, count, eq, gt, inArray, or, sql } from 'drizzle-orm';

import { DB } from '../../../database/database.constants';
import { Database } from '../../../database/types/Database';
import { kkRows, kkSyncState } from '../../../database/schemas/schema';
import { MAX_PULL_ROWS, SyncChangeDto, SyncTable } from './sync.dto';

const ROW_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** One row's JSON; real rows are well under 1 KB, AI summaries a few KB. */
const MAX_ROW_BYTES = 64 * 1024;
const UPSERT_CHUNK = 100;

type Version = { updated_at: number; updated_by: string };
type Change = { table: SyncTable; id: string; row: Record<string, unknown> } & Version;

/**
 * The app's merge rule (lib/sync/merge.ts `remoteWins`), kept identical so the
 * server and every phone pick the same winner: newer updated_at wins; on a tie
 * the higher updated_by (install id) wins, compared as JS strings. Equal
 * versions do not win, which makes a repeated push a no-op.
 */
export function incomingWins(incoming: Version, current: Version | undefined): boolean {
  if (!current) return true;
  if (incoming.updated_at !== current.updated_at) return incoming.updated_at > current.updated_at;
  return incoming.updated_by > current.updated_by;
}

const key = (table: string, id: string) => `${table}\u0000${id}`;

/**
 * Server sync for KanakkuKit (app docs/SERVER_SYNC_PLAN.md). Stores the app's
 * rows as JSON; never maps them into the v1 exp_* tables.
 */
@Injectable()
export class SyncService {
  constructor(@Inject(DB) private readonly dbObject: Database) {}

  /** Check and normalise one change from the app. */
  private toChange(dto: SyncChangeDto): Change {
    const row = dto.row;
    const id = row.id;
    if (typeof id !== 'string' || !ROW_ID.test(id)) {
      throw new BadRequestException(`Bad row id in ${dto.table}`);
    }
    const updatedAt = Number(row.updated_at);
    if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
      throw new BadRequestException(`Bad updated_at for ${dto.table}/${id}`);
    }
    const updatedBy = row.updated_by == null ? '' : String(row.updated_by);
    if (updatedBy.length > 64)
      throw new BadRequestException(`Bad updated_by for ${dto.table}/${id}`);
    if (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES) {
      throw new BadRequestException(`Row too large: ${dto.table}/${id}`);
    }
    return { table: dto.table, id, row, updated_at: updatedAt, updated_by: updatedBy };
  }

  /**
   * Store the newer version of each row. One transaction per push, holding
   * this user's kk_sync_state row lock, so this user's changes get their seq
   * numbers in commit order and a pull can never skip one.
   */
  async push(userId: string, dtos: SyncChangeDto[]) {
    // Within one batch, keep only the winning version of each row.
    const batch = new Map<string, Change>();
    for (const dto of dtos) {
      const change = this.toChange(dto);
      const k = key(change.table, change.id);
      if (incomingWins(change, batch.get(k))) batch.set(k, change);
    }
    const changes = [...batch.values()];

    return this.dbObject.db.transaction(async (tx) => {
      await tx.insert(kkSyncState).values({ kk_ss_user_id: userId }).onConflictDoNothing();
      const locked = await tx.execute(
        sql`SELECT kk_ss_last_seq FROM kk_sync_state WHERE kk_ss_user_id = ${userId} FOR UPDATE`,
      );
      let seq = Number(locked.rows[0]?.kk_ss_last_seq ?? 0);
      if (!changes.length) return { accepted: 0, skipped: 0, lastSeq: seq };

      // Current versions of the rows in this batch.
      const byTable = new Map<string, string[]>();
      for (const c of changes) byTable.set(c.table, [...(byTable.get(c.table) ?? []), c.id]);
      const existing = await tx
        .select({
          table: kkRows.kk_rw_table,
          id: kkRows.kk_rw_row_id,
          updated_at: kkRows.kk_rw_updated_at,
          updated_by: kkRows.kk_rw_updated_by,
        })
        .from(kkRows)
        .where(
          and(
            eq(kkRows.kk_rw_user_id, userId),
            or(
              ...[...byTable].map(([table, ids]) =>
                and(eq(kkRows.kk_rw_table, table), inArray(kkRows.kk_rw_row_id, ids)),
              ),
            ),
          ),
        );
      const current = new Map(existing.map((e) => [key(e.table, e.id), e as Version]));

      const winners = changes.filter((c) => incomingWins(c, current.get(key(c.table, c.id))));
      const values = winners.map((c) => ({
        kk_rw_user_id: userId,
        kk_rw_table: c.table,
        kk_rw_row_id: c.id,
        kk_rw_data: c.row,
        kk_rw_updated_at: c.updated_at,
        kk_rw_updated_by: c.updated_by,
        kk_rw_seq: ++seq,
      }));

      for (let i = 0; i < values.length; i += UPSERT_CHUNK) {
        await tx
          .insert(kkRows)
          .values(values.slice(i, i + UPSERT_CHUNK))
          .onConflictDoUpdate({
            target: [kkRows.kk_rw_user_id, kkRows.kk_rw_table, kkRows.kk_rw_row_id],
            set: {
              kk_rw_data: sql`excluded.kk_rw_data`,
              kk_rw_updated_at: sql`excluded.kk_rw_updated_at`,
              kk_rw_updated_by: sql`excluded.kk_rw_updated_by`,
              kk_rw_seq: sql`excluded.kk_rw_seq`,
            },
          });
      }

      if (values.length) {
        await tx
          .update(kkSyncState)
          .set({ kk_ss_last_seq: seq, kk_ss_updated_at: sql`now()` })
          .where(eq(kkSyncState.kk_ss_user_id, userId));
      }

      return {
        accepted: values.length,
        // Includes duplicates dropped within the batch: the server already
        // has (or just took) a version at least as new.
        skipped: dtos.length - values.length,
        lastSeq: seq,
      };
    });
  }

  /** Rows changed after `after`, oldest first, grouped by table for the app's mergeRows. */
  async pull(userId: string, after = 0, limit = MAX_PULL_ROWS) {
    const page = await this.dbObject.db
      .select({ table: kkRows.kk_rw_table, data: kkRows.kk_rw_data, seq: kkRows.kk_rw_seq })
      .from(kkRows)
      .where(and(eq(kkRows.kk_rw_user_id, userId), gt(kkRows.kk_rw_seq, after)))
      .orderBy(asc(kkRows.kk_rw_seq))
      .limit(limit + 1);

    const done = page.length <= limit;
    const rows = done ? page : page.slice(0, limit);
    const grouped: Record<string, unknown[]> = {};
    for (const r of rows) (grouped[r.table] ??= []).push(r.data);
    return {
      rows: grouped,
      next: rows.length ? rows[rows.length - 1].seq : after,
      done,
    };
  }

  async status(userId: string) {
    const [state] = await this.dbObject.db
      .select({ lastSeq: kkSyncState.kk_ss_last_seq, updatedAt: kkSyncState.kk_ss_updated_at })
      .from(kkSyncState)
      .where(eq(kkSyncState.kk_ss_user_id, userId));
    const [{ n }] = await this.dbObject.db
      .select({ n: count() })
      .from(kkRows)
      .where(eq(kkRows.kk_rw_user_id, userId));
    return { lastSeq: state?.lastSeq ?? 0, rows: Number(n), lastPushAt: state?.updatedAt ?? null };
  }
}
