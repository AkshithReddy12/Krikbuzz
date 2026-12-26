// Limits such as "5 messages in any 10 seconds", counted in the database so they
// hold across instances.
import { query } from './db.js';

const RECENT = `SELECT h FROM unnest(r.hits) h WHERE h > clock_timestamp() - $3 * interval '1 second'`;

// Takes one of `max` places. Returns 0 if there was one, or how many seconds to
// wait. It checks and counts in one statement, and Postgres locks the row first,
// so requests arriving together can't all take the last place.
export async function take(key, max, seconds) {
  const { rowCount } = await query(
    `INSERT INTO rate_limits AS r (key, hits, expires_at)
     VALUES ($1, ARRAY[clock_timestamp()], clock_timestamp() + $3 * interval '1 second')
     ON CONFLICT (key) DO UPDATE
       SET hits = ARRAY(${RECENT} ORDER BY h) || clock_timestamp(), expires_at = excluded.expires_at
       WHERE (SELECT count(*) FROM (${RECENT}) recent) < $2`,
    [key, max, seconds],
  );
  if (rowCount) return 0;
  const { rows } = await query(
    `SELECT ceil(extract(epoch FROM hits[1] - clock_timestamp()) + $2)::int AS wait
     FROM rate_limits WHERE key = $1`, [key, seconds],
  );
  return Math.max(1, rows[0]?.wait ?? 1);
}

export const clearExpiredLimits = () => query('DELETE FROM rate_limits WHERE expires_at < now()');

export function tooMany(res, error, retryAfter) {
  res.set('Retry-After', String(retryAfter)).status(429).json({ error, retryAfter });
}
