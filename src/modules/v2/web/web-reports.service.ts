import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { KkDb } from '../../../kk-database/kk-db';

/** Live entries only: not deleted for good, not in the trash. */
const LIVE = 'x.user_id = $1 AND x.tombstone = 0 AND x.deleted_at IS NULL';
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 'YYYY-MM' moved by n months. */
export function shiftMonth(month: string, n: number) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function monthsBetween(from: string, to: string) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm) + 1;
}

function assertMonth(month: string | undefined, name: string): string {
  if (!month || !MONTH.test(month)) throw new BadRequestException(`${name} must be YYYY-MM`);
  return month;
}

type Totals = { income: number; expense: number; count: number };

/**
 * Totals for the web app's Home and Stats, worked out in SQL so the browser
 * never needs every transaction. Grouped by raw ids (category_id, account_id):
 * names, Others for deleted categories, budgets and rollover stay in the app,
 * which shares those rules with the phone (lib/kk/useFinance.ts).
 *
 * Same counting as the app: income = type 2, expense = type 1, transfers
 * (type 3) only move money between accounts.
 */
@Injectable()
export class WebReportsService {
  constructor(private readonly kk: KkDb) {}

  private get pool() {
    if (!this.kk.pool) throw new ServiceUnavailableException('Not available right now');
    return this.kk.pool;
  }

  private async totals(userId: string, from: string, to: string): Promise<Totals> {
    const r = await this.pool.query(
      `SELECT
         COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 2), 0) AS income,
         COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 1), 0) AS expense,
         COUNT(*) AS count
       FROM transactions x WHERE ${LIVE} AND x.date >= $2 AND x.date <= $3`,
      [userId, from, to],
    );
    const row = r.rows[0] ?? {};
    return { income: Number(row.income), expense: Number(row.expense), count: Number(row.count) };
  }

  /** Income / expense per month, oldest first, months without entries included as 0. */
  private async series(userId: string, endMonth: string, count: number) {
    const months = Array.from({ length: count }, (_, i) => shiftMonth(endMonth, i - count + 1));
    const r = await this.pool.query(
      `SELECT substr(x.date, 1, 7) AS month,
         COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 2), 0) AS income,
         COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 1), 0) AS expense
       FROM transactions x WHERE ${LIVE} AND x.date >= $2 AND x.date <= $3
       GROUP BY 1`,
      [userId, `${months[0]}-01`, `${endMonth}-31`],
    );
    const by = new Map(r.rows.map((row) => [row.month, row]));
    return months.map((month) => ({
      month,
      income: Number(by.get(month)?.income ?? 0),
      expense: Number(by.get(month)?.expense ?? 0),
    }));
  }

  private async byCategory(userId: string, from: string, to: string, types: number[]) {
    const r = await this.pool.query(
      `SELECT x.category_id, x.transaction_type AS type, SUM(amount_minor) AS amount, COUNT(*) AS count
       FROM transactions x
       WHERE ${LIVE} AND x.date >= $2 AND x.date <= $3 AND x.transaction_type = ANY($4::bigint[])
       GROUP BY 1, 2`,
      [userId, from, to, types],
    );
    return r.rows.map((row) => ({
      category_id: String(row.category_id ?? ''),
      type: Number(row.type),
      amount: Number(row.amount),
      count: Number(row.count),
    }));
  }

  /** Home: one month, plus what budgets, balances and the cash-flow chart need. */
  async summary(userId: string, monthParam: string | undefined, periodsParam: unknown) {
    const month = assertMonth(monthParam, 'month');
    const periods = Math.min(Math.max(Number(periodsParam) || 6, 1), 12);
    const prev = shiftMonth(month, -1);
    const carryFrom = shiftMonth(month, -12);

    const [current, previous, monthCats, prevCats, flows, carry, balances, series, recent, any] =
      await Promise.all([
        this.totals(userId, `${month}-01`, `${month}-31`),
        this.totals(userId, `${prev}-01`, `${prev}-31`),
        this.byCategory(userId, `${month}-01`, `${month}-31`, [1, 2]),
        this.byCategory(userId, `${prev}-01`, `${prev}-31`, [1, 2]),
        // Money in / out per account this month (transfers included), for Accounts.
        this.pool.query(
          `SELECT x.account_id,
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 2
             OR (transaction_type = 3 AND transfer_direction = 'in')), 0) AS inflow,
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 1
             OR (transaction_type = 3 AND transfer_direction = 'out')), 0) AS outflow
         FROM transactions x
         WHERE ${LIVE} AND x.account_id IS NOT NULL AND x.date >= $2 AND x.date <= $3
         GROUP BY 1`,
          [userId, `${month}-01`, `${month}-31`],
        ),
        // Expenses per category per month for the 12 months before: budget rollover.
        this.pool.query(
          `SELECT x.category_id, substr(x.date, 1, 7) AS month, SUM(amount_minor) AS amount
         FROM transactions x
         WHERE ${LIVE} AND x.transaction_type = 1 AND x.date >= $2 AND x.date <= $3
         GROUP BY 1, 2`,
          [userId, `${carryFrom}-01`, `${prev}-31`],
        ),
        // Account balances move by every entry ever (opening balance is added by the app).
        this.pool.query(
          `SELECT x.account_id,
           SUM(CASE WHEN x.transaction_type = 1
                      OR (x.transaction_type = 3 AND x.transfer_direction = 'out')
                    THEN -x.amount_minor ELSE x.amount_minor END) AS delta
         FROM transactions x WHERE ${LIVE} AND x.account_id IS NOT NULL
         GROUP BY 1`,
          [userId],
        ),
        this.series(userId, month, periods),
        this.pool.query(
          `SELECT (to_jsonb(x) - 'user_id' - 'seq' - 'extra') || x.extra AS data
         FROM transactions x WHERE ${LIVE} AND x.date >= $2 AND x.date <= $3
         ORDER BY x.date DESC, COALESCE(x.time, '') DESC, COALESCE(x.created_at, 0) DESC, x.id DESC
         LIMIT 5`,
          [userId, `${month}-01`, `${month}-31`],
        ),
        this.pool.query(`SELECT EXISTS (SELECT 1 FROM transactions x WHERE ${LIVE}) AS any`, [
          userId,
        ]),
      ]);

    return {
      month: current,
      prev: previous,
      spentByCategory: monthCats
        .filter((c) => c.type === 1)
        .map(({ category_id, amount, count }) => ({ category_id, amount, count })),
      /** Income and expense per category, this month and last (Categories screen). */
      categoryTotals: monthCats,
      prevCategoryTotals: prevCats,
      accountFlows: flows.rows.map((r) => ({
        account_id: String(r.account_id),
        inflow: Number(r.inflow),
        outflow: Number(r.outflow),
      })),
      carrySpent: carry.rows.map((r) => ({
        category_id: String(r.category_id ?? ''),
        month: String(r.month),
        amount: Number(r.amount),
      })),
      balances: balances.rows.map((r) => ({
        account_id: String(r.account_id),
        delta: Number(r.delta),
      })),
      series,
      recent: recent.rows.map((r) => r.data),
      hasTransactions: Boolean(any.rows[0]?.any),
    };
  }

  /** Stats: a range of whole months (up to 36) and the same length before it. */
  async stats(userId: string, fromParam: string | undefined, toParam: string | undefined) {
    let from = assertMonth(fromParam, 'from');
    let to = assertMonth(toParam, 'to');
    if (from > to) [from, to] = [to, from];
    const months = monthsBetween(from, to);
    if (months > 36) throw new BadRequestException('Choose 36 months or fewer');
    const lo = `${from}-01`;
    const hi = `${to}-31`;
    const prevFrom = shiftMonth(from, -months);
    const prevTo = shiftMonth(from, -1);

    const [totals, prev, series, byCategory, prevSpend, weekdays, payees, biggest, frequent] =
      await Promise.all([
        this.totals(userId, lo, hi),
        this.totals(userId, `${prevFrom}-01`, `${prevTo}-31`),
        this.series(userId, to, months),
        this.byCategory(userId, lo, hi, [1, 2]),
        this.byCategory(userId, `${prevFrom}-01`, `${prevTo}-31`, [1]),
        // Expense per day; weekdays are worked out below, like the app does,
        // so one impossible date string can't fail the whole query.
        this.pool.query(
          `SELECT x.date, SUM(amount_minor) AS amount
           FROM transactions x
           WHERE ${LIVE} AND x.transaction_type = 1 AND x.date >= $2 AND x.date <= $3
           GROUP BY 1`,
          [userId, lo, hi],
        ),
        // Payees: expenses grouped by name, case-insensitive, largest total first.
        this.pool.query(
          `SELECT min(trim(x.title)) AS name, COUNT(*) AS n, SUM(amount_minor) AS amount
           FROM transactions x
           WHERE ${LIVE} AND x.transaction_type = 1 AND x.date >= $2 AND x.date <= $3
             AND trim(COALESCE(x.title, '')) <> ''
           GROUP BY lower(trim(x.title))
           ORDER BY amount DESC LIMIT 6`,
          [userId, lo, hi],
        ),
        this.pool.query(
          `SELECT (to_jsonb(x) - 'user_id' - 'seq' - 'extra') || x.extra AS data
           FROM transactions x
           WHERE ${LIVE} AND x.transaction_type = 1 AND x.date >= $2 AND x.date <= $3
           ORDER BY x.amount_minor DESC, x.date DESC LIMIT 1`,
          [userId, lo, hi],
        ),
        // The name paid most often (exact name, as the insight shows it).
        this.pool.query(
          `SELECT trim(x.title) AS name, COUNT(*) AS n, SUM(amount_minor) AS amount
           FROM transactions x
           WHERE ${LIVE} AND x.transaction_type = 1 AND x.date >= $2 AND x.date <= $3
             AND trim(COALESCE(x.title, '')) <> ''
           GROUP BY 1 ORDER BY n DESC, amount DESC LIMIT 1`,
          [userId, lo, hi],
        ),
      ]);

    const weekdayExpense = Array(7).fill(0);
    for (const r of weekdays.rows) {
      const day = new Date(`${r.date}T12:00:00Z`).getUTCDay();
      if (Number.isNaN(day)) continue;
      weekdayExpense[(day + 6) % 7] += Number(r.amount); // Monday first
    }
    const f = frequent.rows[0];

    return {
      totals,
      prev,
      series,
      byCategory,
      prevExpenseByCategory: prevSpend.map(({ category_id, amount }) => ({ category_id, amount })),
      weekdayExpense,
      payees: payees.rows.map((r) => ({ name: r.name, n: Number(r.n), amount: Number(r.amount) })),
      biggestExpense: biggest.rows[0]?.data ?? null,
      frequent: f ? { name: f.name, n: Number(f.n), amount: Number(f.amount) } : null,
    };
  }
}
