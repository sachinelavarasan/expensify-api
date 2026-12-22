/**
 * Applies src/kk-database/migrations/*.sql to the KanakkuKit database, in
 * name order, each once (tracked in kk_migrations). Run: npm run kk:migrate
 */
import { config } from 'dotenv';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { Client } from 'pg';

import { kkPoolConfig } from './kk-db';

config({ quiet: true });

async function main() {
  const cfg = kkPoolConfig(true);
  if (!cfg) throw new Error('KK_DB_HOST / KK_DB_NAME / KK_DB_USER are not set');
  const client = new Client(cfg);
  await client.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS kk_migrations (
      name text PRIMARY KEY,
      hash text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const done = new Map(
      (await client.query('SELECT name, hash FROM kk_migrations')).rows.map((r) => [
        r.name,
        r.hash,
      ]),
    );
    const dir = join(__dirname, 'migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const sql = readFileSync(join(dir, file), 'utf8');
      const hash = createHash('sha256').update(sql).digest('hex');
      if (done.has(file)) {
        if (done.get(file) !== hash)
          console.warn(`! ${file} changed after it was applied (not re-run)`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO kk_migrations (name, hash) VALUES ($1, $2)', [file, hash]);
        await client.query('COMMIT');
        console.log(`applied ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }
    console.log('KK migrations up to date');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
