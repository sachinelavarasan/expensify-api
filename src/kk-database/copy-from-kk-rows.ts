/**
 * One-time copy: main database kk_rows / kk_sync_state -> KanakkuKit database
 * (one table per type). Keeps every row's seq and each user's last_seq, so
 * phones that already synced continue from their saved cursor. Safe to run
 * again: a row already in the KanakkuKit database is replaced only by a newer
 * one. The main database is only read, never changed. Check with
 * `npm run kk:verify-copy` before dropping the main tables (migration 0019).
 *
 * Run: npm run kk:copy-from-kk-rows
 */
import { config } from 'dotenv';
import { Client } from 'pg';

import connectionOptions from '../database/config/database.config';
import { kkPoolConfig } from './kk-db';
import { ident, KK_TABLES, KkTable } from './tables';
import { splitRow } from '../modules/v2/sync/sync.service';

config({ quiet: true });

const BATCH = 200;

async function main() {
  const kkCfg = kkPoolConfig(true);
  if (!kkCfg) throw new Error('KK_DB_* is not set');
  // Same settings as `npm run migration:run` (SSL only in production).
  const source = new Client(connectionOptions);
  const kk = new Client(kkCfg);
  await source.connect();
  await kk.connect();
  try {
    const states = (
      await source.query(
        'SELECT kk_ss_user_id AS user_id, kk_ss_last_seq AS last_seq FROM kk_sync_state',
      )
    ).rows;
    let copied = 0;
    let skipped = 0;
    for (const { user_id: userId, last_seq: lastSeq } of states) {
      let after = 0;
      for (;;) {
        const rows = (
          await source.query(
            `SELECT kk_rw_table AS t, kk_rw_row_id AS id, kk_rw_data AS data,
                    kk_rw_updated_at AS updated_at, kk_rw_seq AS seq
             FROM kk_rows WHERE kk_rw_user_id = $1 AND kk_rw_seq > $2
             ORDER BY kk_rw_seq LIMIT $3`,
            [userId, after, BATCH],
          )
        ).rows;
        if (!rows.length) break;
        after = Number(rows[rows.length - 1].seq);
        await kk.query('BEGIN');
        for (const r of rows) {
          if (!(r.t in KK_TABLES)) {
            skipped++;
            continue;
          }
          const table = r.t as KkTable;
          const { values, extra } = splitRow(table, r.data);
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
          const vals = [
            userId,
            r.id,
            ...typed.map((c) => values[c]),
            Number(r.updated_at),
            values.updated_by,
            values.tombstone,
            Number(r.seq),
            JSON.stringify(extra),
          ];
          const placeholders = vals.map((_, i) => '$' + (i + 1)).join(', ');
          const updates = cols
            .slice(2)
            .map((c) => ident(c) + ' = EXCLUDED.' + ident(c))
            .join(', ');
          await kk.query(
            'INSERT INTO ' +
              ident(table) +
              ' (' +
              cols.map(ident).join(', ') +
              ') VALUES (' +
              placeholders +
              ') ON CONFLICT (user_id, id) DO UPDATE SET ' +
              updates +
              // Never replace a newer row (edited in the KanakkuKit database since).
              ' WHERE ' +
              ident(table) +
              '.updated_at < EXCLUDED.updated_at',
            vals,
          );
          copied++;
        }
        await kk.query('COMMIT');
      }
      await kk.query(
        `INSERT INTO sync_state (user_id, last_seq) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET last_seq = GREATEST(sync_state.last_seq, EXCLUDED.last_seq)`,
        [userId, Number(lastSeq)],
      );
    }
    console.log(
      `users: ${states.length}, rows copied: ${copied}, skipped (unknown table): ${skipped}`,
    );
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
