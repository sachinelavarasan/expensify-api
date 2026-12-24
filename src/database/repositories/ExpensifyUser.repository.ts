import { Inject } from '@nestjs/common';
import { and, eq, isNotNull, sql } from 'drizzle-orm';

import { DB } from '../database.constants';
import { Database } from '../types/Database';

import {
  expBankAccounts,
  expBudgets,
  expDebts,
  expensifyUsers,
  expGoals,
  expNotificationLog,
  expRecurringTransactions,
  expTransactionCategories,
  expTransactions,
  InsertExpensifyUser,
} from '../schemas/schema';

export class ExpensifyUserRepository {
  constructor(
    @Inject(DB)
    private readonly dbObject: Database,
  ) {}

  async getOne(args: { phone?: string; user_id?: string; email?: string }) {
    return await this.dbObject.db.query.expensifyUsers.findFirst({
      where: (expensifyUsers, { eq }) => {
        const conditions: any = [];
        if (args && args.user_id) conditions.push(eq(expensifyUsers.exp_us_id, args.user_id));
        if (args && args.phone) conditions.push(eq(expensifyUsers.exp_us_phone_no, args.phone));
        if (args && args.email) conditions.push(eq(expensifyUsers.exp_us_email, args.email));
        return and(conditions);
      },
    });
  }

  /**
   * Email lookup ignoring case and surrounding spaces. New accounts are stored
   * lowercase; older ones as typed, so the stored side is lowered too. Oldest
   * account first, should two older ones differ only in case.
   */
  async getOneByEmailCi(email: string) {
    return await this.dbObject.db.query.expensifyUsers.findFirst({
      where: (users) => sql`lower(trim(${users.exp_us_email})) = ${email.trim().toLowerCase()}`,
      orderBy: (users, { asc }) => [asc(users.exp_us_created_at)],
    });
  }

  async setOtp(userId: string, args: { hash: string; purpose: string; expiresAt: string }) {
    return this.updateUser(
      {
        exp_us_otp_code_hash: args.hash,
        exp_us_otp_purpose: args.purpose,
        exp_us_otp_expires_at: args.expiresAt,
        exp_us_otp_attempts: 0,
      },
      { exp_user_id: userId },
    );
  }

  async clearOtp(userId: string) {
    return this.updateUser(
      {
        exp_us_otp_code_hash: null,
        exp_us_otp_purpose: null,
        exp_us_otp_expires_at: null,
        exp_us_otp_attempts: 0,
      },
      { exp_user_id: userId },
    );
  }

  async incrementOtpAttempts(userId: string) {
    return await this.dbObject.db
      .update(expensifyUsers)
      .set({ exp_us_otp_attempts: sql`${expensifyUsers.exp_us_otp_attempts} + 1` })
      .where(eq(expensifyUsers.exp_us_id, userId))
      .returning();
  }

  async setPasswordHash(userId: string, hash: string | null) {
    return this.updateUser({ exp_us_password_hash: hash }, { exp_user_id: userId });
  }

  async markEmailVerified(userId: string) {
    return this.updateUser({ exp_us_email_verified: true }, { exp_user_id: userId });
  }
  async createUser(data: any) {
    return await this.dbObject.db.insert(expensifyUsers).values(data).returning();
  }
  async updateUser(
    data: Partial<InsertExpensifyUser>,
    args: { exp_us_phone_no?: string; exp_user_id?: string },
  ) {
    return await this.dbObject.db
      .update(expensifyUsers)
      .set(data)
      .where(
        and(
          args.exp_us_phone_no
            ? eq(expensifyUsers.exp_us_phone_no, args.exp_us_phone_no)
            : undefined,
          args.exp_user_id ? eq(expensifyUsers.exp_us_id, args.exp_user_id) : undefined,
        ),
      )
      .returning();
  }

  /**
   * Permanently deletes a user and all of their data in one transaction.
   * Deleting the user row cascades to transactions, accounts, budgets,
   * recurring transactions, debts, goals, starred items, notification tokens,
   * merchant aliases and AI summaries. Custom categories and the notification
   * log have no foreign key to the user, so they are removed explicitly
   * (categories after the transactions that reference them are gone).
   * Returns the stored file URLs (profile photo, attachments) so the caller can
   * clean them up after the commit.
   */
  async deleteUserAndData(userId: string): Promise<string[]> {
    return await this.dbObject.db.transaction(async (tx) => {
      const user = await tx
        .select({ profileUrl: expensifyUsers.exp_us_profile_url })
        .from(expensifyUsers)
        .where(eq(expensifyUsers.exp_us_id, userId));
      const attachments = await tx
        .select({ url: expTransactions.exp_ts_attachment_url })
        .from(expTransactions)
        .where(
          and(
            eq(expTransactions.exp_ts_user_id, userId),
            isNotNull(expTransactions.exp_ts_attachment_url),
          ),
        );

      await tx.delete(expensifyUsers).where(eq(expensifyUsers.exp_us_id, userId));
      await tx
        .delete(expTransactionCategories)
        .where(eq(expTransactionCategories.exp_tc_user_id, userId));
      await tx.delete(expNotificationLog).where(eq(expNotificationLog.exp_nl_user_id, userId));

      return [user[0]?.profileUrl, ...attachments.map((a) => a.url)].filter(
        (url): url is string => !!url,
      );
    });
  }

  /**
   * Whether the user has anything of their own in Expensify. Sign-up creates
   * one empty "Main Account", so a single untouched account with a zero
   * balance doesn't count; any transaction, budget, goal, debt, recurring
   * payment, custom category or other account does.
   */
  async hasExpensifyData(userId: string): Promise<boolean> {
    const db = this.dbObject.db;
    const exists = async (q: Promise<unknown[]>) => (await q).length > 0;
    const owned = await Promise.all([
      exists(
        db
          .select({ id: expTransactions.exp_ts_id })
          .from(expTransactions)
          .where(eq(expTransactions.exp_ts_user_id, userId))
          .limit(1),
      ),
      exists(
        db
          .select({ id: expBudgets.exp_bg_id })
          .from(expBudgets)
          .where(eq(expBudgets.exp_bg_user_id, userId))
          .limit(1),
      ),
      exists(
        db
          .select({ id: expGoals.exp_gl_id })
          .from(expGoals)
          .where(eq(expGoals.exp_gl_user_id, userId))
          .limit(1),
      ),
      exists(
        db
          .select({ id: expDebts.exp_dt_id })
          .from(expDebts)
          .where(eq(expDebts.exp_dt_user_id, userId))
          .limit(1),
      ),
      exists(
        db
          .select({ id: expRecurringTransactions.exp_rt_id })
          .from(expRecurringTransactions)
          .where(eq(expRecurringTransactions.exp_rt_user_id, userId))
          .limit(1),
      ),
      exists(
        db
          .select({ id: expTransactionCategories.exp_tc_id })
          .from(expTransactionCategories)
          .where(eq(expTransactionCategories.exp_tc_user_id, userId))
          .limit(1),
      ),
    ]);
    if (owned.some(Boolean)) return true;

    const accounts = await db
      .select({ name: expBankAccounts.exp_ba_name, balance: expBankAccounts.exp_ba_balance })
      .from(expBankAccounts)
      .where(eq(expBankAccounts.exp_ba_user_id, userId));
    if (accounts.length > 1) return true;
    const [only] = accounts;
    return !!only && (only.name !== 'Main Account' || Number(only.balance ?? 0) !== 0);
  }
}
