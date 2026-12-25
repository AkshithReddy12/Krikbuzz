// Drives a live match: one ball per tick, stored with the next seq.
// Only one process may bowl: the leader holds a per-match Postgres advisory
// lock. The lock and all ball queries share one dedicated connection, so
// losing that connection always means losing the lead, and never a stuck pool.
import pg from 'pg';
import { config } from '../config.js';
import { scoreFinishedOvers } from '../predictions.js';
import { advance, applyBall, generateBall, stateFromBalls } from './engine.js';

const LOCK_CLASS = 7_120_002;
const STANDBY_MS = 250; // how often a standby checks if the leader is gone
const RETRY_MS = 500; // wait after an error, e.g. the database is down

export function createSimulator({
  matchId = 'demo', intervalMs = 2500, rng = Math.random, onBall = () => {}, onScored = async () => {},
  databaseUrl = config.databaseUrl, dbTimeoutMs = 2000,
} = {}) {
  let client;
  let leading = false;
  let match;
  let state;
  let timer;
  let stopped = false;
  let scoring = false, scoreAgain = false;

  // If the connection goes silent, both ends give up: we do after dbTimeoutMs,
  // Postgres through its own timeouts, which frees the lock for a standby.
  async function connect() {
    if (client) return;
    const idleMs = intervalMs + dbTimeoutMs;
    const c = new pg.Client({
      connectionString: databaseUrl,
      application_name: `simulator:${matchId}`,
      connectionTimeoutMillis: dbTimeoutMs,
      query_timeout: dbTimeoutMs,
      options: `-c statement_timeout=${dbTimeoutMs} -c idle_session_timeout=${idleMs} -c idle_in_transaction_session_timeout=${idleMs}`,
    });
    c.on('error', () => client === c && disconnect());
    client = c;
    await c.connect();
  }

  // Drops the lock, any open transaction and the state built on them.
  function disconnect() {
    client?.end().catch(() => {});
    client = undefined;
    state = undefined;
    leading = false;
  }

  // Rebuilds state from the database, so a new leader resumes mid-over.
  async function load() {
    const { rows } = await client.query('SELECT * FROM matches WHERE id = $1', [matchId]);
    if (!rows[0]) throw new Error(`match ${matchId} not found`);
    match = rows[0];
    const balls = await client.query(
      'SELECT * FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq', [matchId, match.game],
    );
    setNext(stateFromBalls(match, balls.rows));
  }

  // When a game finishes, the next ball belongs to a new game. seq keeps rising.
  function setNext(next) {
    if (next.status === 'match') match.game += 1;
    state = next.state;
  }

  // Stores a ball with its seq and game, or nothing at all. The last_seq check
  // is a fence: a simulator with stale state matches no row and must reload.
  async function store(fields) {
    const cols = Object.keys(fields);
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE matches SET last_seq = last_seq + 1, game = $2
       WHERE id = $1 AND last_seq = $3 RETURNING last_seq`,
      [matchId, match.game, match.last_seq],
    );
    if (!rows[0]) throw Object.assign(new Error('another simulator bowled this ball'), { code: 'MATCH_BUSY' });
    const inserted = await client.query(
      `INSERT INTO balls (match_id, seq, ${cols.join(', ')})
       VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING *`,
      [matchId, rows[0].last_seq, ...Object.values(fields)],
    );
    await client.query('COMMIT');
    return inserted.rows[0];
  }

  // Never awaited, and uses the shared pool: slow scoring, or a slow onScored,
  // can't hold up balls.
  // One run at a time. The next over's call scores anything a failure left.
  async function score() {
    scoreAgain = scoring;
    if (scoring) return;
    scoring = true;
    do {
      scoreAgain = false;
      try {
        if (await scoreFinishedOvers(matchId)) await onScored(matchId);
      } catch (err) {
        console.error('scoring or leaderboard failed:', err.message);
      }
    } while (scoreAgain);
    scoring = false;
  }

  // Bowls one ball. Any failure disconnects, so the next tick starts clean.
  async function tick() {
    try {
      await connect();
      if (!state) await load();
      const ball = await store({ game: match.game, ...generateBall(state, rng) });
      match.last_seq = ball.seq;
      const next = advance(applyBall(state, ball), match);
      setNext(next);
      onBall(ball, next.status);
      if (state.ballsThisOver === 0 || ball.ball_in_over === 1) score();
      return ball;
    } catch (err) {
      disconnect();
      throw err;
    }
  }

  async function tryLead() {
    await connect();
    const { rows } = await client.query(
      'SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok', [LOCK_CLASS, matchId],
    );
    leading = rows[0].ok;
    if (leading) console.log(`simulator: leading ${matchId}, one ball every ${intervalMs}ms`);
  }

  // The only loop: it schedules itself once per run, so two can never overlap.
  async function run() {
    let delay = STANDBY_MS;
    try {
      if (!leading) await tryLead();
      if (leading && !stopped) {
        await tick();
        delay = intervalMs;
      }
    } catch (err) {
      if (!stopped) console.error('simulator error, retrying:', err.message);
      disconnect();
      delay = RETRY_MS;
    }
    if (stopped) disconnect();
    else timer = setTimeout(run, delay);
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    disconnect();
  }

  return { tick, start: run, stop };
}
