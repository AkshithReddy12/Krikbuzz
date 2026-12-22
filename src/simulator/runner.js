// Drives a live match: one ball per tick, stored with the next seq.
// Only one process may bowl: the leader holds a per-match Postgres advisory
// lock on its own connection. If it dies, another instance resumes the match.
import { pool, withTransaction } from '../db.js';
import { advance, applyBall, generateBall, stateFromBalls } from './engine.js';

const LOCK_CLASS = 7_120_002;
const STANDBY_MS = 250; // how often a standby checks if the leader is gone
const RETRY_MS = 2000; // wait after an error, e.g. the database is down

export function createSimulator({ matchId = 'demo', intervalMs = 2500, rng = Math.random, onBall = () => {} } = {}) {
  let match;
  let state;
  let timer;
  let lockClient;
  let stopped = false;

  // When a game finishes, the next ball belongs to a new game. seq keeps rising.
  function setNext(next) {
    if (next.status === 'match') match.game += 1;
    state = next.state;
  }

  // Rebuilds state from the database, so a new leader resumes mid-over.
  async function load() {
    const { rows } = await pool.query('SELECT * FROM matches WHERE id = $1', [matchId]);
    if (!rows[0]) throw new Error(`match ${matchId} not found`);
    match = rows[0];
    const balls = await pool.query(
      'SELECT * FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq', [matchId, match.game],
    );
    setNext(stateFromBalls(match, balls.rows));
  }

  // Bowls one ball. The seq, the game and the ball commit together or not at all.
  // The last_seq check is a fence: a leader that lost its lock mid-ball, or
  // loaded stale state, matches no row and must reload instead of bowling.
  async function tick() {
    if (!state) await load();
    const current = state;
    state = undefined; // if anything below fails, the next tick reloads
    const fields = { game: match.game, ...generateBall(current, rng) };
    const cols = Object.keys(fields);
    const ball = await withTransaction(async (c) => {
      const { rows } = await c.query(
        `UPDATE matches SET last_seq = last_seq + 1, game = $2
         WHERE id = $1 AND last_seq = $3 RETURNING last_seq`,
        [matchId, match.game, match.last_seq],
      );
      if (!rows[0]) throw new Error('another simulator bowled this ball');
      const inserted = await c.query(
        `INSERT INTO balls (match_id, seq, ${cols.join(', ')})
         VALUES ($1, $2, ${cols.map((_, i) => `$${i + 3}`).join(', ')}) RETURNING *`,
        [matchId, rows[0].last_seq, ...Object.values(fields)],
      );
      return inserted.rows[0];
    });
    match.last_seq = ball.seq;
    const next = advance(applyBall(current, ball), match);
    setNext(next);
    onBall(ball, next.status);
    return ball;
  }

  async function loop() {
    try {
      await tick();
    } catch (err) {
      console.error('simulator tick failed:', err.message);
    }
    if (!stopped && lockClient) timer = setTimeout(loop, intervalMs);
  }

  // Lost the lock or failed to start: stop bowling, then compete again.
  function stepDown() {
    clearTimeout(timer);
    lockClient?.release(true); // closing the connection frees the lock
    lockClient = undefined;
    if (!stopped) timer = setTimeout(start, RETRY_MS);
  }

  async function start() {
    try {
      if (!lockClient) {
        const client = await pool.connect();
        lockClient = client;
        client.on('error', () => lockClient === client && stepDown());
      }
      const { rows } = await lockClient.query(
        'SELECT pg_try_advisory_lock($1, hashtext($2)) AS ok', [LOCK_CLASS, matchId],
      );
      if (!rows[0].ok) {
        if (!stopped) timer = setTimeout(start, STANDBY_MS);
        return;
      }
      await load();
      if (stopped) return stepDown(); // stopped while connecting: free the lock
      console.log(`simulator: leading ${matchId}, one ball every ${intervalMs}ms`);
      loop();
    } catch (err) {
      console.error('simulator could not start, retrying:', err.message);
      stepDown();
    }
  }

  function stop() {
    stopped = true;
    stepDown();
  }

  return { tick, start, stop };
}
