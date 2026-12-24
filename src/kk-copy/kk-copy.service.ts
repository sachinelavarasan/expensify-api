import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, asc, count, eq, gt, isNull, or, SQL } from 'drizzle-orm';

import { BackupService } from '../backup/backup.service';
import { DB } from '../database/database.constants';
import { ExpensifyUserRepository } from '../database/repositories/ExpensifyUser.repository';
import {
  expensifyUsers,
  expTransactionCategories,
  SelectExpensifyUser,
} from '../database/schemas/schema';
import { Database } from '../database/types/Database';
import { KkDb } from '../kk-database/kk-db';
import { KkUsers } from '../kk-database/kk-users';
import { ident, KK_TABLE_NAMES, KkTable } from '../kk-database/tables';
import { SyncService } from '../modules/v2/sync/sync.service';
import { StorageService } from '../storage/storage.service';
import {
  COPY_WRITER,
  isBuiltInCategoryId,
  mapBundle,
  othersFor,
  planDefaultCategories,
} from './expensify-to-kk';

export type CopyStatus =
  | 'would_copy'
  | 'copied'
  | 'would_replace'
  | 'replaced'
  | 'skipped_has_kk_data'
  | 'skipped_deleted'
  | 'skipped_deleted_in_kk'
  | 'failed';

export type UserCopyResult = {
  userId: string;
  /** Set when the data goes to a KanakkuKit account with another id (same email). */
  kkUserId?: string;
  email: string | null;
  status: CopyStatus;
  /** Sign-in copied to kk_users: 'copied' | 'already_there' | 'would_copy' | 'no_email' | 'skipped'. */
  login: string;
  counts?: Record<string, number>;
  rowsWritten?: number;
  /** Replace mode: the user's KanakkuKit rows that weren't from Expensify, now deleted. */
  rowsRemoved?: number;
  /** Replace dry run: live KanakkuKit rows this user has now (all are replaced or removed). */
  existingRows?: number;
  attachments?: { copied: number; failed: number };
  notes?: string[];
  error?: string;
};

const FILE_CONCURRENCY = 4;

/**
 * Admin-only copy of Expensify accounts and their data into the KanakkuKit
 * database (POST /v2/admin/copy-expensify). Rows go in through the normal
 * sync write path, so phones pull them like any other change. A user who
 * already has KanakkuKit data is never touched (their data is already there,
 * and newer). Sign-ins are copied to kk_users for everyone, keeping the id
 * and password hash.
 */
@Injectable()
export class KkCopyService {
  private readonly logger = new Logger(KkCopyService.name);

  constructor(
    @Inject(DB) private readonly dbObject: Database,
    private readonly users: ExpensifyUserRepository,
    private readonly backup: BackupService,
    private readonly sync: SyncService,
    private readonly storage: StorageService,
    private readonly kk: KkDb,
    private readonly kkUsers: KkUsers,
  ) {}

  private globalsCache: { at: number; rows: Record<string, unknown>[] } | null = null;

  /** Expensify's default categories (no user id); cached briefly across a paged run. */
  private async globals() {
    if (this.globalsCache && Date.now() - this.globalsCache.at < 60_000) {
      return this.globalsCache.rows;
    }
    const rows = await this.dbObject.db
      .select()
      .from(expTransactionCategories)
      .where(isNull(expTransactionCategories.exp_tc_user_id));
    this.globalsCache = { at: Date.now(), rows };
    return rows;
  }

  private get pool() {
    if (!this.kk.pool)
      throw new ServiceUnavailableException('KanakkuKit database is not configured');
    return this.kk.pool;
  }

  async findUser(args: { userId?: string; email?: string }) {
    const user = args.userId
      ? await this.users.getOne({ user_id: args.userId })
      : await this.users.getOneByEmailCi(args.email!);
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  /** One page of Expensify users, by id, for the "all users" mode. */
  async listUsers(after: string | undefined, limit: number) {
    const where: SQL[] = [
      or(eq(expensifyUsers.exp_us_is_deleted, false), isNull(expensifyUsers.exp_us_is_deleted))!,
    ];
    if (after) where.push(gt(expensifyUsers.exp_us_id, after));
    const rows = await this.dbObject.db
      .select()
      .from(expensifyUsers)
      .where(and(...where))
      .orderBy(asc(expensifyUsers.exp_us_id))
      .limit(limit + 1);
    return {
      users: rows.slice(0, limit),
      nextCursor: rows.length > limit ? rows[limit - 1].exp_us_id : null,
    };
  }

  async countUsers() {
    const [r] = await this.dbObject.db
      .select({ n: count() })
      .from(expensifyUsers)
      .where(
        or(eq(expensifyUsers.exp_us_is_deleted, false), isNull(expensifyUsers.exp_us_is_deleted)),
      );
    return Number(r?.n ?? 0);
  }

  /** Fails early (before anything is written) if kk_users hasn't been created yet. */
  async assertReady() {
    const r = await this.pool.query(`SELECT to_regclass('kk_users') AS t`);
    if (!r.rows[0]?.t) {
      throw new ServiceUnavailableException(
        'kk_users table is missing: run the KanakkuKit migrations (npm run kk:migrate) first',
      );
    }
  }

  private async hasKkData(userId: string) {
    const checks = KK_TABLE_NAMES.map((t) => `SELECT 1 FROM ${ident(t)} WHERE user_id = $1`).join(
      ' UNION ALL ',
    );
    const r = await this.pool.query(`SELECT EXISTS (${checks}) AS has`, [userId]);
    return Boolean(r.rows[0]?.has);
  }

  /**
   * The KanakkuKit account this Expensify user's data belongs to: the same id,
   * or (made in KanakkuKit before Expensify copied it) the account with the
   * same email. Data always goes under that id, never a second one.
   */
  private async kkAccountId(user: SelectExpensifyUser): Promise<string | null> {
    const r = await this.pool.query<{ kk_us_id: string }>(
      `SELECT kk_us_id FROM kk_users WHERE kk_us_id = $1 OR lower(kk_us_email) = lower($2)
       ORDER BY (kk_us_id = $1) DESC LIMIT 1`,
      [user.exp_us_id, user.exp_us_email?.trim() ?? ''],
    );
    return r.rows[0]?.kk_us_id ?? null;
  }

  private async copyLogin(user: SelectExpensifyUser): Promise<string> {
    if (!user.exp_us_email?.trim()) return 'no_email';
    const r = await this.pool.query(
      `INSERT INTO kk_users (kk_us_id, kk_us_email, kk_us_name, kk_us_password_hash,
         kk_us_email_verified, kk_us_source, kk_us_created_at)
       VALUES ($1, $2, $3, $4, $5, 'expensify', COALESCE($6::timestamptz, now()))
       ON CONFLICT DO NOTHING`,
      [
        user.exp_us_id,
        user.exp_us_email.trim(),
        user.exp_us_name ?? null,
        user.exp_us_password_hash ?? null,
        user.exp_us_email_verified,
        user.exp_us_created_at ? `${user.exp_us_created_at.replace(' ', 'T')}Z` : null,
      ],
    );
    return r.rowCount ? 'copied' : 'already_there';
  }

  private async copyFiles(userId: string, files: ReturnType<typeof mapBundle>['files']) {
    let copied = 0;
    let failed = 0;
    for (let i = 0; i < files.length; i += FILE_CONCURRENCY) {
      await Promise.all(
        files.slice(i, i + FILE_CONCURRENCY).map(async (f) => {
          try {
            await this.storage.copyReceiptFromUrl(userId, f.path, f.url);
            f.row.attachment_path = f.path;
            copied += 1;
          } catch (e) {
            // Fallback over failure: the transaction is still copied, just
            // without its receipt.
            failed += 1;
            this.logger.warn(`Receipt copy failed for ${userId}: ${(e as Error)?.message}`);
          }
        }),
      );
    }
    return { copied, failed };
  }

  /**
   * Tables a replace clears. `settings` (app preferences: theme, lock,
   * reminders) is kept: it isn't financial data and Expensify has none.
   */
  private readonly replaceTables = KK_TABLE_NAMES.filter((t) => t !== 'settings');

  private async liveIds(userId: string, table: KkTable): Promise<string[]> {
    const r = await this.pool.query<{ id: string }>(
      `SELECT id FROM ${ident(table)} WHERE user_id = $1 AND tombstone = 0`,
      [userId],
    );
    return r.rows.map((row) => row.id);
  }

  private async countLive(userId: string) {
    let n = 0;
    for (const t of this.replaceTables) n += (await this.liveIds(userId, t)).length;
    return n;
  }

  /**
   * Replace mode: this user's KanakkuKit data becomes exactly the Expensify
   * copy. Not a hard delete: rows not from Expensify are tombstoned and the
   * copied rows written, all stamped now (newer than anything stored), so
   * every phone deletes and updates the same rows on its next sync, instead
   * of keeping old rows or pushing them back. One transaction per table; a
   * failure part-way is fixed by running the same request again.
   */
  private async replaceRows(userId: string, changes: ReturnType<typeof mapBundle>['changes']) {
    let written = 0;
    let removed = 0;
    for (const table of this.replaceTables) {
      const fresh = changes.filter((c) => c.table === table).map((c) => c.row);
      const freshIds = new Set(fresh.map((r) => r.id));
      // Built-in categories stay: they're the app's, not data (an edited one,
      // e.g. a renamed Transport, is the person's).
      const stale = (await this.liveIds(userId, table)).filter(
        (id) => !freshIds.has(id) && !(table === 'categories' && isBuiltInCategoryId(id)),
      );
      if (!fresh.length && !stale.length) continue;
      await this.sync.writeRows(userId, table, [...freshIds, ...stale], COPY_WRITER, (current) => [
        ...fresh,
        ...stale
          .map((id) => current.get(id))
          .filter((row): row is Record<string, unknown> => !!row)
          .map((row) => ({ ...row, tombstone: 1 })),
      ]);
      written += fresh.length;
      removed += stale.length;
    }
    return { written, removed };
  }

  /**
   * Dry run (apply=false) changes nothing; apply=true writes. A user who
   * already has KanakkuKit data is skipped, unless `replace`: then their
   * KanakkuKit data is cleared and the Expensify copy written in its place.
   */
  async copyUser(
    user: SelectExpensifyUser,
    opts: { apply: boolean; files: boolean; replace?: boolean },
  ): Promise<UserCopyResult> {
    const base: Pick<UserCopyResult, 'userId' | 'email' | 'kkUserId'> = {
      userId: user.exp_us_id,
      email: user.exp_us_email ?? null,
    };
    let login = 'skipped';
    try {
      if (user.exp_us_is_deleted) {
        return { ...base, status: 'skipped_deleted', login: 'skipped' };
      }
      // Deleted in KanakkuKit by its owner: never brought back.
      if (await this.kkUsers.wasDeleted(user.exp_us_id, user.exp_us_email)) {
        return { ...base, status: 'skipped_deleted_in_kk', login: 'skipped' };
      }
      const existing = await this.kkAccountId(user);
      const target = existing ?? user.exp_us_id;
      if (target !== user.exp_us_id) base.kkUserId = target;
      const hasData = await this.hasKkData(target);

      if (!opts.apply) {
        login = existing ? 'already_there' : user.exp_us_email?.trim() ? 'would_copy' : 'no_email';
        if (hasData && !opts.replace) return { ...base, status: 'skipped_has_kk_data', login };
        const mapped = mapBundle(
          await this.backup.exportUserData({ userId: user.exp_us_id }),
          Date.now(),
          await this.globals(),
        );
        if (hasData) {
          return {
            ...base,
            status: 'would_replace',
            login,
            existingRows: await this.countLive(target),
            counts: mapped.counts,
            notes: mapped.notes,
          };
        }
        return { ...base, status: 'would_copy', login, counts: mapped.counts, notes: mapped.notes };
      }

      // Sign-in first: harmless on its own, and a person whose data is
      // already in KanakkuKit still needs it.
      login = await this.copyLogin(user);
      if (hasData && !opts.replace) return { ...base, status: 'skipped_has_kk_data', login };

      const mapped = mapBundle(
        await this.backup.exportUserData({ userId: user.exp_us_id }),
        Date.now(),
        await this.globals(),
      );
      const attachments = opts.files
        ? await this.copyFiles(target, mapped.files)
        : { copied: 0, failed: 0 };
      if (!opts.files && mapped.files.length) {
        mapped.notes.push(`${mapped.files.length} receipts not copied (files=false).`);
      }
      if (hasData) {
        const { written, removed } = await this.replaceRows(target, mapped.changes);
        return {
          ...base,
          status: 'replaced',
          login,
          counts: mapped.counts,
          rowsWritten: written,
          rowsRemoved: removed,
          attachments,
          notes: mapped.notes,
        };
      }
      // One transaction: all of this user's rows, or none.
      const result = await this.sync.push(
        target,
        mapped.changes.map((c) => ({ table: c.table, row: c.row })),
      );
      return {
        ...base,
        status: 'copied',
        login,
        counts: mapped.counts,
        rowsWritten: result.accepted,
        attachments,
        notes: mapped.notes,
      };
    } catch (e) {
      this.logger.error(`Copy failed for ${user.exp_us_id}`, (e as Error)?.stack);
      return {
        ...base,
        status: 'failed',
        login,
        error: (e as Error)?.message || 'Unknown error',
      };
    }
  }

  /**
   * Separate fix-up (POST /v2/admin/copy-expensify-categories) for users
   * already copied: adds Expensify's default categories that KanakkuKit
   * doesn't have built in (planDefaultCategories), and moves records the copy
   * had put in Others back to their real category. A record the person has
   * re-categorised in KanakkuKit since is left alone. Users not copied yet
   * are skipped: the main copy now does this itself.
   */
  async copyDefaultCategories(
    user: SelectExpensifyUser,
    opts: { apply: boolean },
  ): Promise<DefaultsResult> {
    const base: DefaultsResult = {
      userId: user.exp_us_id,
      email: user.exp_us_email ?? null,
      status: 'nothing_to_do',
    };
    try {
      if (user.exp_us_is_deleted) return { ...base, status: 'skipped_deleted' };
      if (await this.kkUsers.wasDeleted(user.exp_us_id, user.exp_us_email)) {
        return { ...base, status: 'skipped_deleted_in_kk' };
      }
      const target = (await this.kkAccountId(user)) ?? user.exp_us_id;
      if (target !== user.exp_us_id) base.kkUserId = target;
      if (!(await this.hasKkData(target))) return { ...base, status: 'skipped_not_copied' };

      const b = await this.backup.exportUserData({ userId: user.exp_us_id });
      const plan = planDefaultCategories(
        await this.globals(),
        new Set((b.globalCategoryRefs ?? []).map((r: any) => String(r.exp_tc_id))),
      );
      const own = new Set(plan.rows.map((r) => r.id));
      const live = new Set(await this.liveIds(target, 'categories'));
      const newCats = plan.rows.filter((r) => !live.has(r.id));
      // Records that used one of those defaults in Expensify: the copy sent
      // them to Others of their type.
      type Move = { id: string; to: string; from: string };
      const wanted: Record<'transactions' | 'budgets' | 'recurring_transactions', Move[]> = {
        transactions: (b.transactions ?? [])
          .filter((t: any) => own.has(t.exp_ts_category))
          .map((t: any) => ({
            id: t.exp_ts_id,
            to: t.exp_ts_category,
            from: othersFor(Number(t.exp_ts_transaction_type) || 1),
          })),
        budgets: (b.budgets ?? [])
          .filter((g: any) => own.has(g.exp_bg_category_id))
          .map((g: any) => ({ id: g.exp_bg_id, to: g.exp_bg_category_id, from: othersFor(1) })),
        recurring_transactions: (b.recurringTransactions ?? [])
          .filter((r: any) => own.has(r.exp_rt_category_id))
          .map((r: any) => ({
            id: r.exp_rt_id,
            to: r.exp_rt_category_id,
            from: othersFor(Number(r.exp_rt_transaction_type_id) || 1),
          })),
      };
      const moves: Record<string, Move[]> = {};
      for (const [table, list] of Object.entries(wanted) as [KkTable, Move[]][]) {
        if (!list.length) continue;
        const current = await this.sync.readRows(
          target,
          table,
          list.map((m) => m.id),
        );
        const byId = new Map(current.map((r) => [String(r.id), r]));
        moves[table] = list.filter((m) => {
          const row = byId.get(m.id);
          return row && !Number(row.tombstone) && row.category_id === m.from;
        });
      }
      const counts = {
        categoriesAdded: newCats.length,
        transactions: moves.transactions?.length ?? 0,
        budgets: moves.budgets?.length ?? 0,
        recurring: moves.recurring_transactions?.length ?? 0,
      };
      const any = Object.values(counts).some((n) => n > 0);
      if (!any) return { ...base, status: 'nothing_to_do', counts };
      if (!opts.apply) return { ...base, status: 'would_update', counts };

      // Categories first, so no phone ever sees a record pointing at a
      // category it doesn't have yet.
      if (newCats.length) {
        await this.sync.writeRows(
          target,
          'categories',
          newCats.map((r) => r.id),
          COPY_WRITER,
          () => newCats,
        );
      }
      for (const [table, list] of Object.entries(moves) as [KkTable, Move[]][]) {
        if (!list.length) continue;
        const to = new Map(list.map((m) => [m.id, m]));
        await this.sync.writeRows(target, table, [...to.keys()], COPY_WRITER, (current) =>
          [...current.values()]
            // Re-checked inside the write: a change made meanwhile wins.
            .filter((row) => row.category_id === to.get(String(row.id))?.from)
            .map((row) => ({ ...row, category_id: to.get(String(row.id))!.to })),
        );
      }
      return { ...base, status: 'updated', counts };
    } catch (e) {
      this.logger.error(`Default categories failed for ${user.exp_us_id}`, (e as Error)?.stack);
      return { ...base, status: 'failed', error: (e as Error)?.message || 'Unknown error' };
    }
  }
}

export type DefaultsResult = {
  userId: string;
  kkUserId?: string;
  email: string | null;
  status:
    | 'would_update'
    | 'updated'
    | 'nothing_to_do'
    | 'skipped_not_copied'
    | 'skipped_deleted'
    | 'skipped_deleted_in_kk'
    | 'failed';
  counts?: {
    categoriesAdded: number;
    transactions: number;
    budgets: number;
    recurring: number;
  };
  error?: string;
};
