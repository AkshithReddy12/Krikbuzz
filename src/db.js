import pg from 'pg';
import { config } from './config.js';

// One shared pool per process. Small max keeps us under hosted Postgres
// connection limits when two instances run side by side.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolSize,
});

pool.on('error', (err) => console.error('postgres pool error', err));

export function query(text, params) {
  return pool.query(text, params);
}

// Runs fn(client) inside BEGIN/COMMIT, rolling back on any error.
export async function withTransaction(fn) {
  const client = await pool.connect();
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
