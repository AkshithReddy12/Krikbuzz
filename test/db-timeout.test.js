import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

process.env.DB_TIMEOUT_MS = '300'; // read once, when config.js is first loaded
const { config } = await import('../src/config.js');
const { pool, query } = await import('../src/db.js');
const { migrate } = await import('../scripts/migrate.js');
const dbUp = await query('SELECT 1').then(() => true, () => false);

after(() => pool.end());

test('a hung query fails, and the pool keeps working', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  await assert.rejects(query('SELECT pg_sleep(1)'), /timeout/i);
  assert.equal((await query('SELECT 1 AS ok')).rows[0].ok, 1);
});

test('migrations may take longer than the query timeout', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  // Not from the pool: another test run may hold this lock past the timeout.
  const other = new pg.Client(config.databaseUrl);
  await other.connect();
  t.after(() => other.end());
  await other.query('SELECT pg_advisory_lock(7120001)'); // makes migrate() wait
  const done = migrate({ log: () => {} });
  await new Promise((r) => setTimeout(r, 700));
  await other.query('SELECT pg_advisory_unlock(7120001)');
  assert.ok(Array.isArray(await done));
});
