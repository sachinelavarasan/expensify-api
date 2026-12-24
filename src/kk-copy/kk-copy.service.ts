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
import { expensifyUsers, SelectExpensifyUser } from '../database/schemas/schema';
import { Database } from '../database/types/Database';
import { KkDb } from '../kk-database/kk-db';
import { KkUsers } from '../kk-database/kk-users';
import { ident, KK_TABLE_NAMES } from '../kk-database/tables';
import { SyncService } from '../modules/v2/sync/sync.service';
import { StorageService } from '../storage/storage.service';
import { mapBundle } from './expensify-to-kk';

export type CopyStatus =
  | 'would_copy'
  | 'copied'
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

  /** Dry run (apply=false) changes nothing; apply=true writes. */
  async copyUser(
    user: SelectExpensifyUser,
    opts: { apply: boolean; files: boolean },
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
        if (hasData) return { ...base, status: 'skipped_has_kk_data', login };
        const mapped = mapBundle(await this.backup.exportUserData({ userId: user.exp_us_id }));
        return { ...base, status: 'would_copy', login, counts: mapped.counts, notes: mapped.notes };
      }

      // Sign-in first: harmless on its own, and a person whose data is
      // already in KanakkuKit still needs it.
      login = await this.copyLogin(user);
      if (hasData) return { ...base, status: 'skipped_has_kk_data', login };

      const mapped = mapBundle(await this.backup.exportUserData({ userId: user.exp_us_id }));
      const attachments = opts.files
        ? await this.copyFiles(target, mapped.files)
        : { copied: 0, failed: 0 };
      if (!opts.files && mapped.files.length) {
        mapped.notes.push(`${mapped.files.length} receipts not copied (files=false).`);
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
}
