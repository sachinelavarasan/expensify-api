import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';

import { KkDb } from '../../../kk-database/kk-db';
import { SyncService } from '../sync/sync.service';
import {
  TransferCreateDto,
  TXN_PAGE_MAX,
  TxnCreateDto,
  TxnListQueryDto,
  TxnSort,
  TxnUpdateDto,
} from './web-transactions.dto';

/** The phone's fixed Transfer category (packages/shared SYSTEM_CATEGORY_IDS.TRANSFER). */
const TRANSFER_CATEGORY_ID = '00000000-0000-4000-8000-000000000300';
const TYPE_TRANSFER = 3;

type Row = Record<string, unknown>;

/** Keyset order per sort: SQL expressions, direction, and how to read them back from a row. */
const ORDER: Record<TxnSort, { cols: string[]; desc: boolean }> = {
  newest: {
    cols: ['x.date', "COALESCE(x.time, '')", 'COALESCE(x.created_at, 0)', 'x.id'],
    desc: true,
  },
  oldest: {
    cols: ['x.date', "COALESCE(x.time, '')", 'COALESCE(x.created_at, 0)', 'x.id'],
    desc: false,
  },
  high: { cols: ['x.amount_minor', 'x.id'], desc: true },
  low: { cols: ['x.amount_minor', 'x.id'], desc: false },
};

function cursorValues(sort: TxnSort, row: Row): unknown[] {
  if (sort === 'high' || sort === 'low') return [Number(row.amount_minor ?? 0), row.id];
  return [row.date, row.time ?? '', Number(row.created_at ?? 0), row.id];
}

function encodeCursor(values: unknown[]) {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}

function decodeCursor(cursor: string, size: number): unknown[] {
  try {
    const values = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(values) && values.length === size) return values;
  } catch {
    // fall through
  }
  throw new BadRequestException('Bad cursor');
}

/** "₹1,200.50" / "250" -> minor units, or null when the search isn't an amount. */
function searchAmount(q: string): number | null {
  const n = Number(q.replace(/[₹,\s]/g, ''));
  return q.trim() && Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

/**
 * The web app's ledger as a plain API: filtered, paged reads straight from the
 * KanakkuKit database, and writes that go through SyncService.writeRows, so
 * phones receive them on their next sync exactly like a change from another
 * phone. Row shapes match the phone's repos (apps/mobile/lib/db/repos).
 */
@Injectable()
export class WebTransactionsService {
  constructor(
    private readonly kk: KkDb,
    private readonly sync: SyncService,
  ) {}

  private get pool() {
    if (!this.kk.pool) throw new ServiceUnavailableException('Not available right now');
    return this.kk.pool;
  }

  // ------------------------------------------------------------- reads --

  async list(userId: string, q: TxnListQueryDto) {
    const sort: TxnSort = q.sort ?? 'newest';
    // Query values arrive as strings (the ValidationPipe here doesn't transform).
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), TXN_PAGE_MAX);
    const params: unknown[] = [userId];
    const p = (v: unknown) => {
      params.push(v);
      return `$${params.length}`;
    };

    const where: string[] = [
      'x.user_id = $1',
      'x.tombstone = 0',
      q.trashed ? 'x.deleted_at IS NOT NULL' : 'x.deleted_at IS NULL',
    ];
    if (q.from) where.push(`x.date >= ${p(q.from)}`);
    if (q.to) where.push(`x.date <= ${p(q.to)}`);
    if (q.type) where.push(`x.transaction_type = ${p(Number(q.type))}`);
    if (q.category) where.push(`x.category_id = ${p(q.category)}`);
    if (q.account) where.push(`x.account_id = ${p(q.account)}`);
    if (q.group) where.push(`x.transfer_group_id = ${p(q.group)}`);
    if (q.title?.trim()) where.push(`lower(trim(x.title)) = lower(${p(q.title.trim())})`);
    if (q.starred) {
      where.push(
        `EXISTS (SELECT 1 FROM starred_transactions s
                 WHERE s.user_id = x.user_id AND s.id = x.id AND s.tombstone = 0)`,
      );
    }
    const text = q.q?.trim();
    if (text) {
      const like = p(`%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const any = [
        `x.title ILIKE ${like}`,
        `COALESCE(x.note, '') ILIKE ${like}`,
        `COALESCE(x.tags, '') ILIKE ${like}`,
      ];
      const cats = (q.qcat ?? '')
        .split(',')
        .map((c) => c.trim())
        .filter((c) => /^[A-Za-z0-9_.:-]{1,64}$/.test(c))
        .slice(0, 50);
      if (cats.length) any.push(`x.category_id = ANY(${p(cats)}::text[])`);
      const amount = searchAmount(text);
      if (amount !== null) any.push(`x.amount_minor = ${p(amount)}`);
      where.push(`(${any.join(' OR ')})`);
    }
    const filter = where.join(' AND ');
    const filterParams = [...params];

    const order = ORDER[sort];
    const dir = order.desc ? 'DESC' : 'ASC';
    let pageWhere = filter;
    if (q.cursor) {
      const values = decodeCursor(q.cursor, order.cols.length);
      const holders = values.map((v) => p(v));
      pageWhere += ` AND (${order.cols.join(', ')}) ${order.desc ? '<' : '>'} (${holders.join(', ')})`;
    }

    const page = await this.pool.query(
      `SELECT (to_jsonb(x) - 'user_id' - 'seq' - 'extra') || x.extra AS data
       FROM transactions x WHERE ${pageWhere}
       ORDER BY ${order.cols.map((c) => `${c} ${dir}`).join(', ')}
       LIMIT ${p(limit + 1)}`,
      params,
    );
    const rows: Row[] = page.rows.map((r) => r.data);
    const more = rows.length > limit;
    const items = more ? rows.slice(0, limit) : rows;

    // Totals for everything the filters match (the cards above the list),
    // only with the first page: they don't change while scrolling.
    let totals: { income: number; expense: number; count: number; transferLegs: number } | null =
      null;
    if (!q.cursor) {
      const t = await this.pool.query(
        `SELECT
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 2), 0) AS income,
           COALESCE(SUM(amount_minor) FILTER (WHERE transaction_type = 1), 0) AS expense,
           COUNT(*) AS count,
           COUNT(*) FILTER (WHERE transaction_type = 3) AS transfer_legs
         FROM transactions x WHERE ${filter}`,
        filterParams,
      );
      const r = t.rows[0] ?? {};
      totals = {
        income: Number(r.income ?? 0),
        expense: Number(r.expense ?? 0),
        count: Number(r.count ?? 0),
        transferLegs: Number(r.transfer_legs ?? 0),
      };
    }

    return {
      items,
      nextCursor: more ? encodeCursor(cursorValues(sort, items[items.length - 1])) : null,
      totals,
    };
  }

  // ------------------------------------------------------------ writes --

  create(userId: string, by: string, dto: TxnCreateDto) {
    const id = randomUUID();
    return this.sync
      .writeRows(userId, 'transactions', [id], by, () => [
        {
          id,
          title: dto.title.trim(),
          amount_minor: dto.amount_minor,
          date: dto.date,
          time: '',
          note: dto.note?.trim() || null,
          transaction_type: dto.transaction_type,
          category_id: dto.category_id,
          account_id: dto.account_id ?? null,
          tags: JSON.stringify(dto.tags ?? []),
          attachment_path: null,
          transfer_group_id: null,
          transfer_direction: null,
          created_at: Date.now(),
          deleted_at: null,
        },
      ])
      .then((rows) => rows[0]);
  }

  async update(userId: string, by: string, id: string, dto: TxnUpdateDto) {
    const rows = await this.sync.writeRows(userId, 'transactions', [id], by, (current) => {
      const row = current.get(id);
      if (!row || Number(row.tombstone)) throw new NotFoundException('Transaction not found');
      if (Number(row.transaction_type) === TYPE_TRANSFER) {
        throw new BadRequestException('Transfers can’t be edited. Delete it and add it again.');
      }
      const patch: Row = {};
      if (dto.title !== undefined) patch.title = dto.title.trim();
      if (dto.amount_minor !== undefined) patch.amount_minor = dto.amount_minor;
      if (dto.transaction_type !== undefined) patch.transaction_type = dto.transaction_type;
      if (dto.category_id !== undefined) patch.category_id = dto.category_id;
      if (dto.account_id !== undefined) patch.account_id = dto.account_id;
      if (dto.date !== undefined) patch.date = dto.date;
      if (dto.note !== undefined) patch.note = dto.note?.trim() || null;
      if (dto.tags !== undefined) patch.tags = JSON.stringify(dto.tags);
      return [{ ...row, ...patch }];
    });
    return rows[0];
  }

  /** Two linked legs. The balance check stays in the app, which knows opening balances. */
  createTransfer(userId: string, by: string, dto: TransferCreateDto) {
    if (dto.from_account_id === dto.to_account_id) {
      throw new BadRequestException('Source and destination accounts must be different.');
    }
    const group = randomUUID();
    const now = Date.now();
    const legs = (['out', 'in'] as const).map((direction) => ({
      id: randomUUID(),
      title: dto.title?.trim() || 'Transfer',
      amount_minor: dto.amount_minor,
      date: dto.date,
      time: '',
      note: dto.note?.trim() || null,
      transaction_type: TYPE_TRANSFER,
      category_id: TRANSFER_CATEGORY_ID,
      account_id: direction === 'out' ? dto.from_account_id : dto.to_account_id,
      tags: '[]',
      attachment_path: null,
      transfer_group_id: group,
      transfer_direction: direction,
      created_at: now,
      deleted_at: null,
    }));
    return this.sync.writeRows(
      userId,
      'transactions',
      legs.map((l) => l.id),
      by,
      () => legs,
    );
  }

  /** Move to Trash (deleted_at), back out of it, or delete for good (tombstone). */
  async setDeleted(
    userId: string,
    by: string,
    ids: string[],
    action: 'trash' | 'restore' | 'delete',
  ) {
    const all = await this.withTransferSiblings(userId, ids);
    const now = Date.now();
    return this.sync.writeRows(userId, 'transactions', all, by, (current) =>
      all
        .map((id) => current.get(id))
        .filter((row): row is Row => !!row && !Number(row.tombstone))
        .map((row) =>
          action === 'delete'
            ? { ...row, tombstone: 1 }
            : { ...row, deleted_at: action === 'trash' ? now : null },
        ),
    );
  }

  /** A transfer's legs always move together, like on the phone. */
  private async withTransferSiblings(userId: string, ids: string[]) {
    if (!ids.length) return [];
    const res = await this.pool.query(
      `SELECT DISTINCT y.id FROM transactions x
       JOIN transactions y ON y.user_id = x.user_id
         AND (y.id = x.id OR (x.transfer_group_id IS NOT NULL AND y.transfer_group_id = x.transfer_group_id))
       WHERE x.user_id = $1 AND x.id = ANY($2::text[])`,
      [userId, ids],
    );
    return res.rows.map((r) => String(r.id));
  }
}
