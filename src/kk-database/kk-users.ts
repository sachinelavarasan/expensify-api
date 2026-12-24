import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';

import { KkDb } from './kk-db';

/** A row of kk_users (migrations/0003_kk_users.sql). */
export type KkUser = {
  kk_us_id: string;
  kk_us_email: string;
  kk_us_name: string | null;
  kk_us_password_hash: string | null;
  kk_us_email_verified: boolean;
  kk_us_otp_code_hash: string | null;
  kk_us_otp_purpose: string | null;
  kk_us_otp_expires_at: Date | null;
  kk_us_otp_attempts: number;
  kk_us_source: string;
  kk_us_created_at: Date;
};

/**
 * What a signed-in request carries as `req.user`, and the `user` the auth
 * endpoints return. Keeps the field names the app and controllers already
 * read (from the shared-login days), so they work unchanged.
 */
export type AccountUser = {
  exp_us_id: string;
  exp_us_email: string;
  exp_us_name: string | null;
  exp_us_email_verified: boolean;
};

export const asAccountUser = (u: KkUser): AccountUser => ({
  exp_us_id: u.kk_us_id,
  exp_us_email: u.kk_us_email,
  exp_us_name: u.kk_us_name,
  exp_us_email_verified: u.kk_us_email_verified,
});

/** How emails are stored: trimmed and lowercase. */
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export const emailHash = (email: string) =>
  createHash('sha256').update(normalizeEmail(email)).digest('hex');

/**
 * KanakkuKit's accounts, in the KanakkuKit database only. Nothing here reads
 * or writes the Expensify database: Expensify accounts reach KanakkuKit only
 * through the admin copy (POST /v2/admin/copy-expensify), run by hand.
 */
@Injectable()
export class KkUsers {
  constructor(private readonly kk: KkDb) {}

  private get pool() {
    if (!this.kk.pool)
      throw new ServiceUnavailableException('Accounts are not available right now');
    return this.kk.pool;
  }

  private async one(sql: string, params: unknown[]): Promise<KkUser | null> {
    const r = await this.pool.query<KkUser>(sql, params);
    return r.rows[0] ?? null;
  }

  async byId(id: string): Promise<KkUser | null> {
    return this.one('SELECT * FROM kk_users WHERE kk_us_id = $1', [id]);
  }

  async byEmail(email: string): Promise<KkUser | null> {
    return this.one(
      'SELECT * FROM kk_users WHERE lower(kk_us_email) = $1 ORDER BY kk_us_created_at LIMIT 1',
      [normalizeEmail(email)],
    );
  }

  /** Deleted in KanakkuKit (kk_deleted_logins): the admin copy never brings it back. */
  async wasDeleted(id: string, email: string | null) {
    const r = await this.pool.query(
      'SELECT 1 FROM kk_deleted_logins WHERE kk_dl_user_id = $1 OR kk_dl_email_sha256 = $2 LIMIT 1',
      [id, email ? emailHash(email) : ''],
    );
    return r.rows.length > 0;
  }

  /**
   * Removes the account and everything KanakkuKit stores for it, in one
   * transaction, and remembers it as deleted. KanakkuKit database only.
   */
  async deleteAccount(user: KkUser) {
    await this.kk.deleteUserData(user.kk_us_id);
    await this.kk.transaction(async (client) => {
      await client.query('DELETE FROM kk_users WHERE kk_us_id = $1', [user.kk_us_id]);
      await client.query(
        `INSERT INTO kk_deleted_logins (kk_dl_user_id, kk_dl_email_sha256) VALUES ($1, $2)
         ON CONFLICT (kk_dl_user_id) DO UPDATE SET kk_dl_deleted_at = now()`,
        [user.kk_us_id, emailHash(user.kk_us_email)],
      );
    });
  }

  async create(args: {
    email: string;
    name: string | null;
    passwordHash: string | null;
    emailVerified: boolean;
  }): Promise<KkUser> {
    const user = await this.one(
      `INSERT INTO kk_users (kk_us_id, kk_us_email, kk_us_name, kk_us_password_hash, kk_us_email_verified)
       VALUES (gen_random_uuid(), $1, $2, $3, $4)
       RETURNING *`,
      [normalizeEmail(args.email), args.name, args.passwordHash, args.emailVerified],
    );
    return user!;
  }

  async setOtp(id: string, otp: { hash: string; purpose: string; expiresAt: Date }) {
    await this.pool.query(
      `UPDATE kk_users SET kk_us_otp_code_hash = $2, kk_us_otp_purpose = $3,
         kk_us_otp_expires_at = $4, kk_us_otp_attempts = 0, kk_us_updated_at = now()
       WHERE kk_us_id = $1`,
      [id, otp.hash, otp.purpose, otp.expiresAt],
    );
  }

  async incrementOtpAttempts(id: string) {
    await this.pool.query(
      'UPDATE kk_users SET kk_us_otp_attempts = kk_us_otp_attempts + 1 WHERE kk_us_id = $1',
      [id],
    );
  }

  async clearOtp(id: string) {
    await this.pool.query(
      `UPDATE kk_users SET kk_us_otp_code_hash = NULL, kk_us_otp_purpose = NULL,
         kk_us_otp_expires_at = NULL, kk_us_otp_attempts = 0, kk_us_updated_at = now()
       WHERE kk_us_id = $1`,
      [id],
    );
  }

  async markEmailVerified(id: string) {
    await this.pool.query(
      'UPDATE kk_users SET kk_us_email_verified = true, kk_us_updated_at = now() WHERE kk_us_id = $1',
      [id],
    );
  }

  async setPasswordHash(id: string, hash: string | null) {
    await this.pool.query(
      'UPDATE kk_users SET kk_us_password_hash = $2, kk_us_updated_at = now() WHERE kk_us_id = $1',
      [id, hash],
    );
  }
}
