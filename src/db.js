import pg from 'pg';
import { config } from './config.js';

// One shared pool per process. Small max keeps us under hosted Postgres
// connection limits when two instances run side by side.
export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: config.dbPoolSize,
  // Fail instead of waiting forever on a frozen connection. The pool discards
  // a connection whose query failed.
  connectionTimeoutMillis: config.dbTimeoutMs,
  query_timeout: config.dbTimeoutMs,
  statement_timeout: config.dbTimeoutMs, // ends it on the server too
});

pool.on('error', (err) => console.error('postgres pool error:', err.message));

export function query(text, params) {
  return pool.query(text, params);
}
