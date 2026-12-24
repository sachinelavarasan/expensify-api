import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { KkDb } from '../../../kk-database/kk-db';
import { ident, KK_TABLE_NAMES, KkTable } from '../../../kk-database/tables';
import { SyncService } from '../sync/sync.service';
import { shiftMonth } from './web-reports.service';

/** Everything except transactions: small enough to load whole. */
const SMALL_TABLES = KK_TABLE_NAMES.filter((t) => t !== 'transactions');
const ROW_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Set by the server on every write; never taken from the browser. */
const SERVER_FIELDS = ['updated_at', 'updated_by', 'user_id', 'seq', 'extra'];
const MAX_ROW_BYTES = 64 * 1024;

export type RowChange = { table: string; row: Record<string, unknown> };

/**
 * The web app's small tables (accounts, categories, budgets, goals, debts,
 * recurring, starred, profile, ...) as a plain API: loaded whole in one
 * request, saved as changed rows. Saves merge over the stored row and go
 * through SyncService.writeRows, so phones receive them like any change.
 */
@Injectable()
export class WebDataService {
  constructor(
    private readonly kk: KkDb,
    private readonly sync: SyncService,
  ) {}

  private get pool() {
    if (!this.kk.pool) throw new ServiceUnavailableException('Not available right now');
    return this.kk.pool;
  }

  /**
   * Live rows of every small table (categories with deleted ones too: a
   * deleted default must keep hiding the built-in one), plus counts the app
   * shows without loading transactions.
   */
  async load(userId: string) {
    const [tables, counts, categories, accounts] = await Promise.all([
      Promise.all(
        SMALL_TABLES.map(async (t) => {
          const r = await this.pool.query(
            `SELECT (to_jsonb(x) - 'user_id' - 'seq' - 'extra') || x.extra AS data
             FROM ${ident(t)} x
             WHERE x.user_id = $1 ${t === 'categories' ? '' : 'AND x.tombstone = 0'}`,
            [userId],
          );
          return [t, r.rows.map((row) => row.data)] as const;
        }),
      ),
      this.pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE x.deleted_at IS NULL) AS transactions,
           COUNT(*) FILTER (WHERE x.deleted_at IS NOT NULL) AS trash,
           COUNT(*) FILTER (WHERE x.deleted_at IS NULL AND EXISTS (
             SELECT 1 FROM starred_transactions s
             WHERE s.user_id = x.user_id AND s.id = x.id AND s.tombstone = 0)) AS starred
         FROM transactions x WHERE x.user_id = $1 AND x.tombstone = 0`,
        [userId],
      ),
      // How many entries (trash included) use each category / account: delete checks.
      this.pool.query(
        `SELECT category_id AS id, COUNT(*) AS n FROM transactions
         WHERE user_id = $1 AND tombstone = 0 GROUP BY 1`,
        [userId],
      ),
      this.pool.query(
        `SELECT account_id AS id, COUNT(*) AS n FROM transactions
         WHERE user_id = $1 AND tombstone = 0 AND account_id IS NOT NULL GROUP BY 1`,
        [userId],
      ),
    ]);
    const c = counts.rows[0] ?? {};
    const usage = (rows: { id: string; n: string }[]) =>
      Object.fromEntries(rows.map((r) => [String(r.id), Number(r.n)]));
    return {
      tables: Object.fromEntries(tables),
      counts: {
        transactions: Number(c.transactions ?? 0),
        trash: Number(c.trash ?? 0),
        starred: Number(c.starred ?? 0),
      },
      usage: { categories: usage(categories.rows), accounts: usage(accounts.rows) },
    };
  }

  /**
   * Saves changed rows: each `row` is merged over the stored one (a new id
   * makes a new row). Grouped per table, one transaction each. Returns the
   * rows as stored, grouped by table.
   */
  async save(userId: string, by: string, changes: RowChange[]) {
    const byTable = new Map<KkTable, Map<string, Record<string, unknown>>>();
    for (const { table, row } of changes) {
      if (!(KK_TABLE_NAMES as string[]).includes(table)) {
        throw new BadRequestException(`Unknown table ${table}`);
      }
      const id = row?.id;
      if (typeof id !== 'string' || !ROW_ID.test(id)) {
        throw new BadRequestException(`Bad row id in ${table}`);
      }
      if (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES) {
        throw new BadRequestException(`Row too large: ${table}/${id}`);
      }
      const patch = { ...row };
      for (const f of SERVER_FIELDS) delete patch[f];
      const list = byTable.get(table as KkTable) ?? new Map();
      // Several changes to one row in a batch: later fields win.
      list.set(id, { ...(list.get(id) ?? {}), ...patch });
      byTable.set(table as KkTable, list);
    }

    const out: Record<string, Record<string, unknown>[]> = {};
    for (const [table, patches] of byTable) {
      out[table] = await this.sync.writeRows(userId, table, [...patches.keys()], by, (current) =>
        [...patches.entries()].map(([id, patch]) => ({ ...(current.get(id) ?? {}), ...patch, id })),
      );
    }
    return out;
  }

  /**
   * Deletes a category the way the phone does (repos/categories.ts remove):
   * its entries (trash included) and recurring payments move to `target`,
   * its budgets go, then the category. Safe to repeat if interrupted.
   */
  async deleteCategory(
    userId: string,
    by: string,
    id: string,
    target: string,
    shown: Record<string, unknown> = {},
  ) {
    if (!ROW_ID.test(id) || !ROW_ID.test(target)) throw new BadRequestException('Bad category id');
    if (id === target) throw new BadRequestException('Choose a different category');
    if (Buffer.byteLength(JSON.stringify(shown)) > MAX_ROW_BYTES) {
      throw new BadRequestException('Category too large');
    }
    const ids = async (table: KkTable, column: string) =>
      (
        await this.pool.query(
          `SELECT id FROM ${ident(table)} WHERE user_id = $1 AND tombstone = 0 AND ${ident(column)} = $2`,
          [userId, id],
        )
      ).rows.map((r) => String(r.id));

    const move = async (table: KkTable) => {
      const list = await ids(table, 'category_id');
      if (!list.length) return 0;
      await this.sync.writeRows(userId, table, list, by, (current) =>
        list
          .map((rowId) => current.get(rowId))
          .filter((row): row is Record<string, unknown> => !!row)
          .map((row) => ({ ...row, category_id: target })),
      );
      return list.length;
    };
    const moved = await move('transactions');
    const recurring = await move('recurring_transactions');

    const budgets = await ids('budgets', 'category_id');
    if (budgets.length) {
      await this.sync.writeRows(userId, 'budgets', budgets, by, (current) =>
        budgets
          .map((b) => current.get(b))
          .filter((row): row is Record<string, unknown> => !!row)
          .map((row) => ({ ...row, tombstone: 1 })),
      );
    }
    // A default nobody edited isn't stored yet: write it whole (as the app showed it), deleted.
    const base = { ...shown };
    for (const f of SERVER_FIELDS) delete base[f];
    await this.sync.writeRows(userId, 'categories', [id], by, (current) => [
      { ...base, ...(current.get(id) ?? {}), id, tombstone: 1 },
    ]);
    return { moved, recurring, budgets: budgets.length };
  }

  /** One account's last 6 months of income / expense, and this month's money in and out. */
  async accountActivity(userId: string, accountId: string, month: string) {
    if (!ROW_ID.test(accountId)) throw new BadRequestException('Bad account id');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
      throw new BadRequestException('month must be YYYY-MM');
    const months = Array.from({ length: 6 }, (_, i) => shiftMonth(month, i - 5));
    const live =
      'x.user_id = $1 AND x.account_id = $2 AND x.tombstone = 0 AND x.deleted_at IS NULL';
    const [series, flows] = await Promise.all([
      this.pool.query(
        `SELECT substr(x.date, 1, 7) AS month,
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 2), 0) AS income,
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 1), 0) AS expense
         FROM transactions x WHERE ${live} AND x.date >= $3 AND x.date <= $4 GROUP BY 1`,
        [userId, accountId, `${months[0]}-01`, `${month}-31`],
      ),
      this.pool.query(
        `SELECT
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 2
             OR (transaction_type = 3 AND transfer_direction = 'in')), 0) AS inflow,
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 1
             OR (transaction_type = 3 AND transfer_direction = 'out')), 0) AS outflow
         FROM transactions x WHERE ${live} AND x.date >= $3 AND x.date <= $4`,
        [userId, accountId, `${month}-01`, `${month}-31`],
      ),
    ]);
    const by = new Map(series.rows.map((r) => [r.month, r]));
    return {
      series: months.map((m) => ({
        month: m,
        income: Number(by.get(m)?.income ?? 0),
        expense: Number(by.get(m)?.expense ?? 0),
      })),
      inflow: Number(flows.rows[0]?.inflow ?? 0),
      outflow: Number(flows.rows[0]?.outflow ?? 0),
    };
  }
}
