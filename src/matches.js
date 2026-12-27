// Match reads shared by the REST API and, later, the WebSocket hub.
import { readyMadeLine } from './commentary.js';
import { query } from './db.js';
import { ballTotal, buildScorecard } from './scorecard.js';

// The one public shape of a ball, for every client-facing channel.
export function publicBall(row) {
  return {
    seq: row.seq,
    game: row.game,
    innings: row.innings,
    over: row.over_no,
    ball: row.ball_in_over,
    battingTeam: row.batting_team,
    batter: row.batter,
    nonStriker: row.non_striker,
    bowler: row.bowler,
    runs: ballTotal(row),
    runsBat: row.runs_bat,
    extras: row.extras,
    extraType: row.extra_type,
    isLegal: row.is_legal,
    wicketKind: row.wicket_kind,
    dismissed: row.dismissed,
    at: row.created_at,
    commentary: row.commentary ?? readyMadeLine(row),
  };
}

const publicMatch = (row) => ({
  id: row.id,
  title: row.title,
  teamA: row.team_a,
  teamB: row.team_b,
  oversPerInnings: row.overs_per_innings,
  status: row.status,
  game: row.game,
});

// Balls with their AI line, if they have one.
const BALLS = `SELECT b.*, c.text AS commentary FROM balls b
  LEFT JOIN commentary c ON (c.match_id, c.seq) = (b.match_id, b.seq)`;

// Checks since and matchId values that come from clients.
export const isSeq = (value) => typeof value === 'string' && /^\d{1,15}$/.test(value);

export async function getMatch(id) {
  if (!/^[\w-]{1,64}$/.test(id ?? '')) return null;
  const { rows } = await query('SELECT * FROM matches WHERE id = $1', [id]);
  return rows[0] ?? null;
}

// Live matches first, each with the score of its current game. One query for
// all balls, so the cost doesn't grow by a query per match.
export async function listMatches() {
  const { rows: matches } = await query(
    `SELECT * FROM matches ORDER BY status = 'live' DESC, created_at DESC, id LIMIT 50`,
  );
  const { rows: balls } = await query(
    `SELECT b.* FROM unnest($1::text[], $2::int[]) AS m (id, game)
     JOIN balls b ON b.match_id = m.id AND b.game = m.game`,
    [matches.map((m) => m.id), matches.map((m) => m.game)],
  );
  const byMatch = Map.groupBy(balls, (b) => b.match_id);
  return matches.map((m) => {
    const { current, target } = buildScorecard(byMatch.get(m.id) ?? []);
    const score = current && {
      innings: current.innings,
      battingTeam: current.battingTeam,
      runs: current.runs,
      wickets: current.wickets,
      overs: current.overs,
      runRate: current.runRate,
      target,
    };
    return { ...publicMatch(m), score };
  });
}

export async function gameBalls(match) {
  const { rows } = await query(
    `${BALLS} WHERE b.match_id = $1 AND b.game = $2 ORDER BY b.seq`, [match.id, match.game],
  );
  return rows;
}

// Every ball after seq, across games: this is what a reconnecting fan missed.
export async function ballsSince(matchId, seq, limit = null) {
  const { rows } = await query(
    `${BALLS} WHERE b.match_id = $1 AND b.seq > $2::bigint ORDER BY b.seq LIMIT $3`, [matchId, seq, limit],
  );
  return rows;
}

// The demo match never stops, and would add 35,000 balls a day. Called after each
// game, this keeps the last 3, about half an hour of play, so a fan who was away for less
// still gets every ball. More would be slow to send to many fans at once. Predictions stay, because the leaderboard adds them all up.
export const KEEP_GAMES = 3;
export async function clearOldGames(matchId, batch = 2000) {
  try {
    const { rows: [match] } = await query('SELECT game FROM matches WHERE id = $1', [matchId]);
    const oldest = match.game - KEEP_GAMES + 1; // the oldest game to keep
    const { rows: [seqs] } = await query(
      `SELECT (SELECT min(seq) FROM balls WHERE match_id = $1) AS first,
         (SELECT min(seq) FROM balls WHERE match_id = $1 AND game = $2) AS keep`, [matchId, oldest],
    );
    // In batches by seq, so the first run on a big table stays inside the query time limit.
    // AI lines go with their balls.
    for (let end = seqs.first; end < seqs.keep;) {
      end = Math.min(end + batch, seqs.keep);
      await query('DELETE FROM balls WHERE match_id = $1 AND seq < $2', [matchId, end]);
    }
    await query('DELETE FROM innings_summaries WHERE match_id = $1 AND game < $2', [matchId, oldest]);
  } catch (err) {
    console.error('could not clear old games:', err.message); // the next game's end tries again
  }
}

export async function matchDetail(match) {
  return { match: publicMatch(match), scorecard: buildScorecard(await gameBalls(match)) };
}
