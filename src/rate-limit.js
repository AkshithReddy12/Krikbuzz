// Limits such as "5 messages in any 10 seconds", counted in the database so they
// hold across instances.
import { query } from './db.js';

const RECENT = `SELECT h FROM unnest(r.hits) h WHERE h > clock_timestamp() - $3 * interval '1 second'`;

// Checks and counts in one statement. Postgres locks the row first, so requests
// arriving together can't all take the last place. Keys ignore case the same way
// the email lookup does.
async function takeOne(key, max, seconds) {
  const { rows } = await query(
    `INSERT INTO rate_limits AS r (key, hits, expires_at)
     VALUES (lower($1), ARRAY[clock_timestamp()], clock_timestamp() + $3 * interval '1 second')
     ON CONFLICT (key) DO UPDATE
       SET hits = ARRAY(${RECENT} ORDER BY h) || clock_timestamp(), expires_at = excluded.expires_at
       WHERE (SELECT count(*) FROM (${RECENT}) recent) < $2
     RETURNING hits[cardinality(hits)]::text AS at`,
    [key, max, seconds],
  );
  return rows[0]?.at;
}

// Takes a place under every [key, max] limit. Returns { release } to give the
// places back, or { retryAfter } in seconds when any limit is full.
export async function take(limits, seconds) {
  const taken = [];
  const release = () => Promise.all(taken.map(([key, at]) => query(
    'UPDATE rate_limits SET hits = array_remove(hits, $2::timestamptz) WHERE key = lower($1)', [key, at],
  )));
  for (const [key, max] of limits) {
    const at = await takeOne(key, max, seconds);
    if (!at) {
      await release();
      const { rows } = await query(
        `SELECT ceil(extract(epoch FROM hits[1] - clock_timestamp()) + $2)::int AS wait
         FROM rate_limits WHERE key = lower($1)`, [key, seconds],
      );
      return { retryAfter: Math.max(1, rows[0]?.wait ?? 1) };
    }
    taken.push([key, at]);
  }
  return { release };
}

export const clearExpiredLimits = () => query('DELETE FROM rate_limits WHERE expires_at < now()');

export function tooMany(res, error, retryAfter) {
  res.set('Retry-After', String(retryAfter)).status(429).json({ error, retryAfter });
}
