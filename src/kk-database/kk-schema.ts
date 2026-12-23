import { sql } from 'drizzle-orm';
import { index, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

/**
 * Drizzle definitions for the KanakkuKit database's account-side tables
 * (migrations/0002_sessions_qr_devices.sql). The synced app tables are
 * handled with plain SQL (tables.ts); these are queried through KkDb.orm.
 *
 * No references to exp_users: accounts live in the main database.
 */

export const kkSessions = pgTable(
  'kk_sessions',
  {
    kk_se_id: uuid('kk_se_id').primaryKey().defaultRandom(),
    kk_se_user_id: uuid('kk_se_user_id').notNull(),
    kk_se_kind: varchar('kk_se_kind', { length: 8 }).notNull(),
    kk_se_label: varchar('kk_se_label', { length: 120 }).notNull().default(''),
    kk_se_created_at: timestamp('kk_se_created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .default(sql`now()`),
    kk_se_last_seen_at: timestamp('kk_se_last_seen_at', { mode: 'string', withTimezone: true })
      .notNull()
      .default(sql`now()`),
    kk_se_expires_at: timestamp('kk_se_expires_at', {
      mode: 'string',
      withTimezone: true,
    }).notNull(),
    kk_se_revoked_at: timestamp('kk_se_revoked_at', { mode: 'string', withTimezone: true }),
    // 'user' (signed out from Linked devices or on the device) or 'limit'
    // (oldest over the device cap). Phones clear their data only for 'user'.
    kk_se_revoke_reason: varchar('kk_se_revoke_reason', { length: 16 }),
  },
  (t) => ({ userIdx: index('kk_sessions_user_idx').on(t.kk_se_user_id) }),
);

export const kkQrLogins = pgTable(
  'kk_qr_logins',
  {
    kk_ql_id: uuid('kk_ql_id').primaryKey().defaultRandom(),
    kk_ql_code_hash: varchar('kk_ql_code_hash', { length: 64 }).notNull().unique(),
    kk_ql_poll_hash: varchar('kk_ql_poll_hash', { length: 64 }).notNull().unique(),
    kk_ql_status: varchar('kk_ql_status', { length: 16 }).notNull().default('pending'),
    kk_ql_user_id: uuid('kk_ql_user_id'),
    kk_ql_label: varchar('kk_ql_label', { length: 120 }).notNull().default(''),
    kk_ql_ip: varchar('kk_ql_ip', { length: 64 }).notNull().default(''),
    kk_ql_created_at: timestamp('kk_ql_created_at', { mode: 'string', withTimezone: true })
      .notNull()
      .default(sql`now()`),
    kk_ql_expires_at: timestamp('kk_ql_expires_at', {
      mode: 'string',
      withTimezone: true,
    }).notNull(),
  },
  (t) => ({ expiresIdx: index('kk_qr_logins_expires_idx').on(t.kk_ql_expires_at) }),
);

/** Push tokens per app install (was exp_devices in the main database). */
export const kkDevices = pgTable('kk_devices', {
  kk_dv_install_id: varchar('kk_dv_install_id', { length: 64 }).primaryKey(),
  kk_dv_push_token: varchar('kk_dv_push_token', { length: 255 }).notNull(),
  kk_dv_platform: varchar('kk_dv_platform', { length: 16 }),
  kk_dv_app_version: varchar('kk_dv_app_version', { length: 32 }),
  kk_dv_created_at: timestamp('kk_dv_created_at', { mode: 'string' })
    .notNull()
    .default(sql`now()`),
  kk_dv_updated_at: timestamp('kk_dv_updated_at', { mode: 'string' })
    .notNull()
    .default(sql`now()`),
});
