/**
 * Read-only check before dropping the main database's kk_rows / kk_sync_state
 * (migration 0019): every row there must exist in the KanakkuKit database at
 * the same or a newer version, and every user's cursor must be at least as
 * far. Changes nothing in either database. Exits with code 1 on any gap.
 *
 * Run: npm run kk:verify-copy
 */
import { config } from 'dotenv';
import { Client } from 'pg';

import connectionOptions from '../database/config/database.config';
import { kkPoolConfig } from './kk-db';
import { ident, KK_TABLES, KkTable } from './tables';

config({ quiet: true });

const BATCH = 1000;

async function main() {
  const kkCfg = kkPoolConfig(true);
  if (!kkCfg) throw new Error('KK_DB_* is not set');
  // Same settings as `npm run migration:run` (SSL only in production).
  const source = new Client(connectionOptions);
  const kk = new Client(kkCfg);
  await source.connect();
  await kk.connect();
  try {
    const exists = await source.query(`SELECT to_regclass('public.kk_rows') AS t`);
    if (!exists.rows[0]?.t) {
      console.log('kk_rows is not in the main database (already dropped). Nothing to check.');
      return;
    }
    const states = (
      await source.query(
        'SELECT kk_ss_user_id AS user_id, kk_ss_last_seq AS last_seq FROM kk_sync_state',
      )
    ).rows;
    let checked = 0;
    let missing = 0;
    let older = 0;
    let unknown = 0;
    let behind = 0;
    const examples: string[] = [];

    for (const { user_id: userId, last_seq: lastSeq } of states) {
      const cur = await kk.query('SELECT last_seq FROM sync_state WHERE user_id = $1', [userId]);
      if (Number(cur.rows[0]?.last_seq ?? -1) < Number(lastSeq)) behind++;

      let after = 0;
      for (;;) {
        const rows = (
          await source.query(
            `SELECT kk_rw_table AS t, kk_rw_row_id AS id, kk_rw_updated_at AS updated_at, kk_rw_seq AS seq
             FROM kk_rows WHERE kk_rw_user_id = $1 AND kk_rw_seq > $2
             ORDER BY kk_rw_seq LIMIT $3`,
            [userId, after, BATCH],
          )
        ).rows;
        if (!rows.length) break;
        after = Number(rows[rows.length - 1].seq);

        const byTable = new Map<KkTable, Map<string, number>>();
        for (const r of rows) {
          if (!(r.t in KK_TABLES)) {
            unknown++;
            continue;
          }
          const list = byTable.get(r.t as KkTable) ?? new Map<string, number>();
          list.set(String(r.id), Number(r.updated_at));
          byTable.set(r.t as KkTable, list);
        }
        for (const [table, want] of byTable) {
          const have = new Map(
            (
              await kk.query(
                `SELECT id, updated_at FROM ${ident(table)} WHERE user_id = $1 AND id = ANY($2)`,
                [userId, [...want.keys()]],
              )
            ).rows.map((r) => [String(r.id), Number(r.updated_at)]),
          );
          for (const [id, at] of want) {
            checked++;
            const got = have.get(id);
            if (got === undefined) missing++;
            else if (got < at) older++;
            else continue;
            if (examples.length < 10) {
              examples.push(
                `${table}/${id} (user ${userId}): ${got === undefined ? 'missing' : 'older'}`,
              );
            }
          }
        }
      }
    }

    console.log(`users: ${states.length}, rows checked: ${checked}`);
    console.log(`missing in KanakkuKit DB: ${missing}, older there: ${older}`);
    console.log(
      `users whose cursor is behind: ${behind}, rows of unknown tables (ignored): ${unknown}`,
    );
    for (const e of examples) console.log(`  ${e}`);
    if (missing || older || behind) {
      console.log('NOT SAFE to drop: run `npm run kk:copy-from-kk-rows`, then check again.');
      process.exitCode = 1;
    } else {
      console.log('OK: safe to drop the main kk_rows / kk_sync_state (npm run migration:run).');
    }
  } finally {
    await source.end();
    await kk.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
