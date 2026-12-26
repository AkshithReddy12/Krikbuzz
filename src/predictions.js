// Predictions: fans guess how many runs an over will bring.
import { query } from './db.js';

export const BUCKETS = ['0-5', '6-10', '11+'];
const PUBLIC_COLUMNS = 'game, innings, over_no AS "over", bucket, points';

// Stores a prediction, or returns why not: 'locked' or 'already_predicted'.
// The lock check and the insert are one statement, and a ball is only sent to
// fans once it is stored, so anyone who has seen the over's first ball is too
// late. A UNIQUE constraint stops a second prediction, even in a race.
//
// A prediction is for the current game unless `game` names the next one. That
// is open for innings 1 while innings 2 is under way: a new game only starts
// with its first ball, which is too late to predict its first over.
export async function predict({ match, userId, game = null, innings, over, bucket }) {
  try {
    const { rows } = await query(
      `WITH target AS (
         SELECT m.id, coalesce($6::int, m.game) AS game FROM matches m
         WHERE m.id = $1 AND m.status <> 'completed' AND (coalesce($6::int, m.game) = m.game
           OR ($6::int = m.game + 1 AND $3 = 1 AND EXISTS (
             SELECT 1 FROM balls b WHERE b.match_id = m.id AND b.game = m.game AND b.innings = 2))))
       INSERT INTO predictions (match_id, user_id, game, innings, over_no, bucket)
       SELECT t.id, $2, t.game, $3::smallint, $4::smallint, $5 FROM target t
       WHERE NOT EXISTS (
         SELECT 1 FROM balls b WHERE b.match_id = t.id AND b.game = t.game
         AND (b.innings, b.over_no) >= ($3::smallint, $4::smallint))
       RETURNING ${PUBLIC_COLUMNS}`,
      [match.id, userId, innings, over, bucket, game],
    );
    return rows[0] ? { prediction: rows[0] } : { refused: 'locked' };
  } catch (err) {
    if (err.constraint === 'predictions_one_per_over') return { refused: 'already_predicted' };
    throw err;
  }
}

// Scores every unscored prediction whose over is finished: it has six legal
// balls, or play has moved past it (an innings can end mid-over). Safe to
// repeat, so an over missed in a crash is scored next time. Returns the count.
export async function scoreFinishedOvers(matchId) {
  const { rowCount } = await query(
    `WITH overs AS (
       SELECT b.game, b.innings, b.over_no, sum(b.runs_bat + b.extras) AS runs,
         count(*) FILTER (WHERE b.is_legal) = 6
           OR (b.game, b.innings, b.over_no) <> last_value((b.game, b.innings, b.over_no)) OVER (
             ORDER BY b.game, b.innings, b.over_no ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
           ) AS finished
       FROM balls b JOIN matches m ON m.id = b.match_id
       WHERE b.match_id = $1 AND b.game >= m.game - 1
       GROUP BY b.game, b.innings, b.over_no
     )
     UPDATE predictions p SET points = CASE
         abs(array_position($2::text[], p.bucket) - CASE WHEN o.runs <= 5 THEN 1 WHEN o.runs <= 10 THEN 2 ELSE 3 END)
         WHEN 0 THEN 10 WHEN 1 THEN 3 ELSE 0 END
     FROM overs o
     WHERE p.match_id = $1 AND p.points IS NULL AND o.finished
       AND (p.game, p.innings, p.over_no) = (o.game, o.innings, o.over_no)`,
    [matchId, BUCKETS],
  );
  return rowCount;
}

// The top 50. Fans with equal points share a rank. Adds up every game of the
// match, so points survive when the demo loops.
export async function leaderboard(matchId) {
  const { rows } = await query(
    `SELECT rank() OVER (ORDER BY sum(coalesce(p.points, 0)) DESC)::int AS rank,
       u.id::int AS "userId", u.name, sum(coalesce(p.points, 0))::int AS points,
       count(p.points)::int AS scored
     FROM predictions p JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY u.id ORDER BY points DESC, scored, u.id LIMIT 50`,
    [matchId],
  );
  return rows;
}

export async function myPredictions(matchId, userId) {
  const { rows } = await query(
    `SELECT ${PUBLIC_COLUMNS} FROM predictions WHERE match_id = $1 AND user_id = $2
     ORDER BY game DESC, innings DESC, over_no DESC LIMIT 40`,
    [matchId, userId],
  );
  return rows;
}
