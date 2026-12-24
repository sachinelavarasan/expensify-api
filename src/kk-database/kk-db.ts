import {
  Global,
  Injectable,
  Logger,
  Module,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, PoolClient, PoolConfig } from 'pg';

import * as kkSchema from './kk-schema';
import { ident, KK_TABLE_NAMES } from './tables';

/**
 * KanakkuKit's own Postgres database (separate Neon project): synced app data
 * (/v2/sync), signed-in devices, web QR sign-in and push tokens. Accounts
 * (exp_users) still live in the main database, shared with the Expensify app.
 *
 * Env: KK_DB_HOST, KK_DB_NAME, KK_DB_USER, KK_DB_PASSWORD, KK_DB_PORT (5432).
 * Migrations use KK_DB_HOST_UNPOOLED when set (Neon's direct host).
 */
export const KK_DB = Symbol('KK_DB');

function useSsl(host: string) {
  const flag = process.env.KK_DB_SSL?.trim().toLowerCase();
  if (flag === 'true') return true;
  if (flag === 'false') return false;
  return !['localhost', '127.0.0.1', '::1'].includes(host);
}

export function kkPoolConfig(direct = false): PoolConfig | null {
  const host = (direct && process.env.KK_DB_HOST_UNPOOLED) || process.env.KK_DB_HOST;
  if (!host || !process.env.KK_DB_NAME || !process.env.KK_DB_USER) return null;
  return {
    host,
    database: process.env.KK_DB_NAME,
    user: process.env.KK_DB_USER,
    password: process.env.KK_DB_PASSWORD,
    port: Number(process.env.KK_DB_PORT || 5432),
    // TLS for hosted databases (Neon requires it), not for a local Postgres.
    // KK_DB_SSL=true|false overrides.
    ssl: useSsl(host) ? { rejectUnauthorized: true } : false,
    max: 5,
    idleTimeoutMillis: 10_000,
  };
}

@Injectable()
export class KkDb implements OnModuleDestroy {
  private readonly logger = new Logger('KkDb');
  /** Null when KK_DB_* isn't configured; sync then answers 503. */
  readonly pool: Pool | null;
  private readonly db: NodePgDatabase<typeof kkSchema> | null;

  constructor() {
    const config = kkPoolConfig();
    this.pool = config ? new Pool(config) : null;
    if (!this.pool) {
      this.logger.warn('KK_DB_* not set: /v2/sync, device sessions and push are unavailable');
    }
    this.pool?.on('error', (err) => this.logger.error(`Idle client error: ${err.message}`));
    this.db = this.pool ? drizzle(this.pool, { schema: kkSchema }) : null;
  }

  /** Drizzle on the same pool, for kk-schema.ts tables (sessions, QR, devices). */
  get orm(): NodePgDatabase<typeof kkSchema> {
    if (!this.db) throw new ServiceUnavailableException('KanakkuKit database not configured');
    return this.db;
  }

  /** Runs fn in one transaction on one connection. */
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.pool) throw new Error('KK database not configured');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Everything stored for a user, for account deletion: synced data and
   * signed-in devices. Accounts live in the main database, so this can't
   * cascade from there: callers run it after the user is deleted (requests
   * from a leftover session are still refused: JwtUserGuard checks the user). Safe to call again; a no-op when not configured.
   */
  async deleteUserData(userId: string) {
    if (!this.pool) return;
    await this.transaction(async (client) => {
      for (const t of KK_TABLE_NAMES) {
        await client.query(`DELETE FROM ${ident(t)} WHERE user_id = $1`, [userId]);
      }
      await client.query('DELETE FROM sync_state WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM kk_sessions WHERE kk_se_user_id = $1', [userId]);
      await client.query('DELETE FROM kk_qr_logins WHERE kk_ql_user_id = $1', [userId]);
    });
  }

  async onModuleDestroy() {
    await this.pool?.end().catch(() => {});
  }
}

@Global()
@Module({
  providers: [KkDb, { provide: KK_DB, useExisting: KkDb }],
  exports: [KkDb, KK_DB],
})
export class KkDatabaseModule {}
