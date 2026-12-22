// Applies every migrations/*.sql file not yet recorded, in name order.
// Safe to run on every deploy and from two instances at once: an advisory
// lock makes the second runner wait, then find nothing left to do.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from '../src/config.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
const LOCK_ID = 7_120_001;

export async function migrate({ log = console.log } = {}) {
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  // Own connection: migrations may run longer than the pool's query timeout.
  const client = new pg.Client({
    connectionString: config.databaseUrl, connectionTimeoutMillis: config.dbTimeoutMs,
  });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const { rows } = await client.query('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name));
    const applied = [];
    for (const file of files) {
      if (done.has(file)) continue;
      await client.query(await readFile(MIGRATIONS_DIR + file, 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      applied.push(file);
      log(`applied ${file}`);
    }
    await client.query('COMMIT');
    if (applied.length === 0) log('database is up to date');
    return applied;
  } finally {
    await client.end(); // rolls back if we did not reach COMMIT
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate().catch((err) => {
    console.error('migration failed:', err.message);
    process.exitCode = 1;
  });
}
