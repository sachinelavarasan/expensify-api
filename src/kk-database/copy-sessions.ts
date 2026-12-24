/**
 * One-time copy: main database kk_sessions / exp_devices -> KanakkuKit
 * database (kk_sessions / kk_devices). Without it every signed-in phone and
 * browser would be signed out by the move. The main database is only read.
 *
 * Safe to run again, and meant to be: run it before deploying (most rows),
 * then once more right after (rows the old server wrote in between). A row
 * already in the KanakkuKit database is merged, never rolled back: a sign-out
 * on either side sticks, and the later last-seen / expiry wins.
 *
 * kk_qr_logins isn't copied: a QR sign-in lives about a minute; anyone mid-scan
 * during the deploy just scans a new code.
 *
 * Run: npm run kk:copy-sessions
 */
import { config } from 'dotenv';
import { Client } from 'pg';

import connectionOptions from '../database/config/database.config';
import { kkPoolConfig } from './kk-db';

config({ quiet: true });

async function main() {
  const kkCfg = kkPoolConfig(true);
  if (!kkCfg) throw new Error('KK_DB_* is not set');
  // Same settings as `npm run migration:run` (SSL only in production).
  const source = new Client(connectionOptions);
  const kk = new Client(kkCfg);
  await source.connect();
  await kk.connect();
  try {
    // Expired sessions can never be used again: not worth copying.
    const sessions = (
      await source.query(
        `SELECT kk_se_id, kk_se_user_id, kk_se_kind, kk_se_label, kk_se_created_at,
                kk_se_last_seen_at, kk_se_expires_at, kk_se_revoked_at
         FROM kk_sessions WHERE kk_se_expires_at > now()`,
      )
    ).rows;
    const devices = (
      await source.query(
        `SELECT exp_dv_install_id, exp_dv_push_token, exp_dv_platform, exp_dv_app_version,
                exp_dv_created_at, exp_dv_updated_at
         FROM exp_devices`,
      )
    ).rows;

    await kk.query('BEGIN');
    for (const s of sessions) {
      // Revoked before reasons existed: reason stays NULL (counts as 'user').
      await kk.query(
        `INSERT INTO kk_sessions (kk_se_id, kk_se_user_id, kk_se_kind, kk_se_label,
           kk_se_created_at, kk_se_last_seen_at, kk_se_expires_at, kk_se_revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (kk_se_id) DO UPDATE SET
           kk_se_last_seen_at = GREATEST(kk_sessions.kk_se_last_seen_at, EXCLUDED.kk_se_last_seen_at),
           kk_se_expires_at = GREATEST(kk_sessions.kk_se_expires_at, EXCLUDED.kk_se_expires_at),
           kk_se_revoked_at = COALESCE(kk_sessions.kk_se_revoked_at, EXCLUDED.kk_se_revoked_at)`,
        [
          s.kk_se_id,
          s.kk_se_user_id,
          s.kk_se_kind,
          s.kk_se_label,
          s.kk_se_created_at,
          s.kk_se_last_seen_at,
          s.kk_se_expires_at,
          s.kk_se_revoked_at,
        ],
      );
    }
    for (const d of devices) {
      await kk.query(
        `INSERT INTO kk_devices (kk_dv_install_id, kk_dv_push_token, kk_dv_platform,
           kk_dv_app_version, kk_dv_created_at, kk_dv_updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (kk_dv_install_id) DO UPDATE SET
           kk_dv_push_token = EXCLUDED.kk_dv_push_token,
           kk_dv_platform = EXCLUDED.kk_dv_platform,
           kk_dv_app_version = EXCLUDED.kk_dv_app_version,
           kk_dv_updated_at = EXCLUDED.kk_dv_updated_at
         WHERE EXCLUDED.kk_dv_updated_at > kk_devices.kk_dv_updated_at`,
        [
          d.exp_dv_install_id,
          d.exp_dv_push_token,
          d.exp_dv_platform,
          d.exp_dv_app_version,
          d.exp_dv_created_at,
          d.exp_dv_updated_at,
        ],
      );
    }
    await kk.query('COMMIT');
    console.log(`sessions copied: ${sessions.length}, devices copied: ${devices.length}`);
  } catch (err) {
    await kk.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await source.end();
    await kk.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
