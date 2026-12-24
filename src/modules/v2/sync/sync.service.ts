import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { PoolClient } from 'pg';

import { KkDb } from '../../../kk-database/kk-db';
import { ColumnType, ident, KK_TABLE_NAMES, KK_TABLES, KkTable } from '../../../kk-database/tables';
import { MAX_PULL_ROWS, SyncChangeDto } from './sync.dto';

const ROW_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** One row's JSON; real rows are well under 1 KB, AI summaries a few KB. */
const MAX_ROW_BYTES = 64 * 1024;
const UPSERT_CHUNK = 100;
/** Handled by the sync code itself, not by the table's column list. */
const SYNC_FIELDS = new Set(['id', 'updated_at', 'updated_by', 'tombstone']);

type Version = { updated_at: number; updated_by: string };
type Change = { table: KkTable; id: string; row: Record<string, unknown> } & Version;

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

function fits(type: ColumnType, value: unknown) {
  if (value === null || value === undefined) return true;
  return type === 'int' ? Number.isSafeInteger(value) : typeof value === 'string';
}

/**
 * Splits an app row into typed column values and `extra`: unknown fields
 * (a newer app version) and values of the wrong type go to extra, so nothing
 * the phone sent is ever dropped. On pull, extra is merged back on top.
 */
export function splitRow(table: KkTable, row: Record<string, unknown>) {
  const columns = KK_TABLES[table] as Record<string, ColumnType>;
  const values: Record<string, unknown> = {};
  const extra: Record<string, unknown> = {};
  for (const [name, type] of Object.entries(columns)) {
    const v = row[name];
    if (fits(type, v)) values[name] = v ?? null;
    else {
      values[name] = null;
      extra[name] = v;
    }
  }
  const updatedBy = row.updated_by;
  values.updated_by = updatedBy === null || updatedBy === undefined ? null : updatedBy;
  if (values.updated_by !== null && typeof values.updated_by !== 'string') {
    extra.updated_by = updatedBy;
    values.updated_by = String(updatedBy);
  }
  const tombstone = row.tombstone ?? 0;
  values.tombstone = Number.isSafeInteger(tombstone) ? tombstone : 0;
  if (values.tombstone !== tombstone) extra.tombstone = tombstone;

  for (const [name, v] of Object.entries(row)) {
    if (name in columns || SYNC_FIELDS.has(name)) continue;
    // Unknown (newer app) or server-only names like user_id: kept in extra.
    extra[name] = v;
  }
  return { values, extra };
}

/**
 * Server sync for KanakkuKit (app docs/SERVER_SYNC_PLAN.md). Rows go into
 * KanakkuKit's own database, one real table per app table
 * (src/kk-database/tables.ts); never into the v1 exp_* tables.
 */
@Injectable()
export class SyncService {
  constructor(private readonly kk: KkDb) {}

  private get pool() {
    this.assertAvailable();
    return this.kk.pool!;
  }

  private assertAvailable() {
    if (!this.kk.pool) throw new ServiceUnavailableException('Sync is not available right now');
  }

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
   * this user's sync_state row lock, so this user's changes get their seq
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
    this.assertAvailable();

    return this.kk.transaction(async (client) => {
      await client.query(
        'INSERT INTO sync_state (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
        [userId],
      );
      const locked = await client.query(
        'SELECT last_seq FROM sync_state WHERE user_id = $1 FOR UPDATE',
        [userId],
      );
      let seq = Number(locked.rows[0]?.last_seq ?? 0);
      if (!changes.length) return { accepted: 0, skipped: dtos.length, lastSeq: seq };

      const byTable = new Map<KkTable, Change[]>();
      for (const c of changes) byTable.set(c.table, [...(byTable.get(c.table) ?? []), c]);

      let accepted = 0;
      for (const [table, list] of byTable) {
        const current = await this.versions(
          client,
          table,
          userId,
          list.map((c) => c.id),
        );
        const winners = list.filter((c) => incomingWins(c, current.get(c.id)));
        for (let i = 0; i < winners.length; i += UPSERT_CHUNK) {
          const chunk = winners.slice(i, i + UPSERT_CHUNK);
          await this.upsert(client, table, userId, chunk, () => ++seq);
        }
        accepted += winners.length;
      }

      if (accepted) {
        await client.query(
          'UPDATE sync_state SET last_seq = $2, updated_at = now() WHERE user_id = $1',
          [userId, seq],
        );
      }
      return {
        accepted,
        // Includes duplicates dropped within the batch: the server already
        // has (or just took) a version at least as new.
        skipped: dtos.length - accepted,
        lastSeq: seq,
      };
    });
  }

  /**
   * Server-side writes for the web app's plain API (no client-side sync).
   * Reads the current rows, lets `build` return the new full rows, stamps
   * them here (updated_at newer than what's stored, so the write always wins
   * and phones pull it as an ordinary change) and stores them in the same
   * transaction and seq order as a push. Returns the rows as stored.
   */
  async writeRows(
    userId: string,
    table: KkTable,
    ids: string[],
    updatedBy: string,
    build: (current: Map<string, Record<string, unknown>>) => Record<string, unknown>[],
  ): Promise<Record<string, unknown>[]> {
    this.assertAvailable();
    return this.kk.transaction(async (client) => {
      await client.query(
        'INSERT INTO sync_state (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING',
        [userId],
      );
      const locked = await client.query(
        'SELECT last_seq FROM sync_state WHERE user_id = $1 FOR UPDATE',
        [userId],
      );
      let seq = Number(locked.rows[0]?.last_seq ?? 0);

      const current = new Map<string, Record<string, unknown>>();
      for (const row of await this.readRowsWith(client, table, userId, ids)) {
        current.set(String(row.id), row);
      }
      const now = Date.now();
      const rows = build(current).map((row): Record<string, unknown> & { updated_at: number } => {
        const before = current.get(String(row.id));
        return {
          ...row,
          updated_at: Math.max(now, Number(before?.updated_at ?? 0) + 1),
          updated_by: updatedBy,
          tombstone: Number(row.tombstone ?? 0) ? 1 : 0,
        };
      });
      if (!rows.length) return [];
      for (const r of rows) {
        if (typeof r.id !== 'string' || !ROW_ID.test(r.id)) {
          throw new BadRequestException(`Bad row id in ${table}`);
        }
      }
      for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
        const chunk = rows.slice(i, i + UPSERT_CHUNK).map((row) => ({
          table,
          id: row.id as string,
          row,
          updated_at: row.updated_at,
          updated_by: updatedBy,
        }));
        await this.upsert(client, table, userId, chunk, () => ++seq);
      }
      await client.query(
        'UPDATE sync_state SET last_seq = $2, updated_at = now() WHERE user_id = $1',
        [userId, seq],
      );
      return this.readRowsWith(
        client,
        table,
        userId,
        rows.map((r) => r.id as string),
      );
    });
  }

  /** Rows of one table rebuilt as the app stores them (typed columns + extra). */
  async readRows(userId: string, table: KkTable, ids: string[]) {
    return this.readRowsWith(this.pool, table, userId, ids);
  }

  private async readRowsWith(
    client: Pick<PoolClient, 'query'>,
    table: KkTable,
    userId: string,
    ids: string[],
  ): Promise<Record<string, unknown>[]> {
    if (!ids.length) return [];
    const res = await client.query(
      `SELECT (to_jsonb(x) - 'user_id' - 'seq' - 'extra') || x.extra AS data
       FROM ${ident(table)} x WHERE x.user_id = $1 AND x.id = ANY($2::text[])`,
      [userId, ids],
    );
    return res.rows.map((r) => r.data);
  }

  private async versions(client: PoolClient, table: KkTable, userId: string, ids: string[]) {
    const res = await client.query(
      `SELECT id, updated_at, updated_by FROM ${ident(table)} WHERE user_id = $1 AND id = ANY($2::text[])`,
      [userId, ids],
    );
    return new Map<string, Version>(
      res.rows.map((r) => [
        r.id,
        { updated_at: Number(r.updated_at), updated_by: r.updated_by ?? '' },
      ]),
    );
  }

  private async upsert(
    client: PoolClient,
    table: KkTable,
    userId: string,
    changes: Change[],
    nextSeq: () => number,
  ) {
    const typed = Object.keys(KK_TABLES[table]);
    const cols = [
      'user_id',
      'id',
      ...typed,
      'updated_at',
      'updated_by',
      'tombstone',
      'seq',
      'extra',
    ];
    const params: unknown[] = [];
    const tuples = changes.map((c) => {
      const { values, extra } = splitRow(table, c.row);
      const rowValues = [
        userId,
        c.id,
        ...typed.map((t) => values[t]),
        c.updated_at,
        values.updated_by,
        values.tombstone,
        nextSeq(),
        JSON.stringify(extra),
      ];
      const start = params.length;
      params.push(...rowValues);
      return `(${rowValues.map((_, j) => `$${start + j + 1}`).join(', ')})`;
    });
    const updates = cols
      .filter((c) => c !== 'user_id' && c !== 'id')
      .map((c) => `${ident(c)} = EXCLUDED.${ident(c)}`)
      .join(', ');
    await client.query(
      `INSERT INTO ${ident(table)} (${cols.map(ident).join(', ')}) VALUES ${tuples.join(', ')}
       ON CONFLICT (user_id, id) DO UPDATE SET ${updates}`,
      params,
    );
  }

  /** Rows changed after `after`, oldest first, grouped by table for the app's mergeRows. */
  async pull(userId: string, after = 0, limit = MAX_PULL_ROWS) {
    // Each branch is ordered and limited on its (user_id, seq) index; the row
    // is rebuilt as the app stores it: typed columns, then extra on top.
    const branches = KK_TABLE_NAMES.map(
      (t) => `(SELECT '${t}'::text AS t,
                 (to_jsonb(x) - 'user_id' - 'seq' - 'extra') || x.extra AS data,
                 x.seq
          FROM ${ident(t)} x
          WHERE x.user_id = $1 AND x.seq > $2
          ORDER BY x.seq LIMIT $3)`,
    );
    // Read first: last_seq only grows, so it is >= any cursor this user was
    // ever given. The app compares it with the `after` it sent.
    const state = await this.pool.query('SELECT last_seq FROM sync_state WHERE user_id = $1', [
      userId,
    ]);
    const res = await this.pool.query(
      `SELECT t, data, seq FROM (${branches.join(' UNION ALL ')}) u ORDER BY seq LIMIT $3`,
      [userId, after, limit + 1],
    );

    const page = res.rows;
    const done = page.length <= limit;
    const rows = done ? page : page.slice(0, limit);
    const grouped: Record<string, unknown[]> = {};
    for (const r of rows) (grouped[r.t] ??= []).push(r.data);
    return {
      rows: grouped,
      next: rows.length ? Number(rows[rows.length - 1].seq) : after,
      done,
      // The server's newest change number. Lower than the `after` the app sent
      // means the server was reset or restored: the app then re-syncs from 0.
      lastSeq: Number(state.rows[0]?.last_seq ?? 0),
    };
  }

  async status(userId: string) {
    const [state, counts] = await Promise.all([
      this.pool.query('SELECT last_seq, updated_at FROM sync_state WHERE user_id = $1', [userId]),
      this.pool.query(
        KK_TABLE_NAMES.map(
          (t) => `SELECT '${t}' AS t, count(*) AS n FROM ${ident(t)} WHERE user_id = $1`,
        ).join(' UNION ALL '),
        [userId],
      ),
    ]);
    // Per table too (additive), so a phone restoring the account can show
    // real "4,820 / 7,120" progress. Counts include deleted rows, like a pull.
    const tables: Record<string, number> = {};
    for (const r of counts.rows) tables[r.t] = Number(r.n ?? 0);
    return {
      lastSeq: Number(state.rows[0]?.last_seq ?? 0),
      rows: Object.values(tables).reduce((a, b) => a + b, 0),
      lastPushAt: state.rows[0]?.updated_at ?? null,
      tables,
    };
  }

  /**
   * Everything stored for a user, for account deletion. Accounts live in the
   * main database, so this can't cascade there: called after the user is
   * deleted, and safe to call again.
   */
  async deleteUserData(userId: string) {
    await this.kk.deleteUserData(userId);
  }
}
