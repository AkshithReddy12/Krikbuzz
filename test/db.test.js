// Schema integration tests. Need Postgres (npm run db:up); skipped when it is down.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, query } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';

const MATCH = `test-${process.pid}-${Date.now()}`;
let dbUp = true;
let userId;

before(async () => {
  try {
    await query('SELECT 1');
  } catch {
    dbUp = false;
    console.log('# Postgres not reachable, skipping DB tests (run: npm run db:up)');
    return;
  }
  await migrate({ log: () => {} });
  await query(`INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, 't', 'A', 'B')`, [MATCH]);
  const { rows } = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Tester') RETURNING id`,
    [`${MATCH}@test.local`],
  );
  userId = rows[0].id;
});

after(async () => {
  if (dbUp) {
    await query('DELETE FROM matches WHERE id = $1', [MATCH]);
    await query('DELETE FROM users WHERE id = $1', [userId]);
  }
  await pool.end();
});

const ball = (seq, extra = {}) => {
  const b = { seq, innings: 1, over_no: 0, ball_in_over: seq, runs_bat: 1, extra_type: null, is_legal: true, ...extra };
  return query(
    `INSERT INTO balls (match_id, seq, innings, over_no, ball_in_over, batting_team, batter, non_striker,
       bowler, runs_bat, extra_type, is_legal) VALUES ($1,$2,$3,$4,$5,'A','Bat','Non','Bowl',$6,$7,$8)`,
    [MATCH, b.seq, b.innings, b.over_no, b.ball_in_over, b.runs_bat, b.extra_type, b.is_legal],
  );
};

const rejects = (promise, code) => assert.rejects(promise, (err) => err.code === code);

test('migrations are idempotent and seed the demo match', async (t) => {
  if (!dbUp) return t.skip();
  assert.deepEqual(await migrate({ log: () => {} }), []);
  const { rows } = await query(`SELECT status FROM matches WHERE id = 'demo'`);
  assert.equal(rows[0].status, 'live');
});

test('a seq can be stored only once per match', async (t) => {
  if (!dbUp) return t.skip();
  await ball(1);
  await rejects(ball(1), '23505'); // unique_violation
});

test('a wide must be marked illegal', async (t) => {
  if (!dbUp) return t.skip();
  await rejects(ball(2, { extra_type: 'wide', is_legal: true }), '23514'); // check_violation
  await ball(2, { extra_type: 'wide', is_legal: false, runs_bat: 0 });
});

test('one prediction per fan per over', async (t) => {
  if (!dbUp) return t.skip();
  const predict = (bucket) =>
    query(`INSERT INTO predictions (match_id, user_id, innings, over_no, bucket) VALUES ($1,$2,1,3,$3)`, [
      MATCH, userId, bucket,
    ]);
  await predict('6-10');
  await rejects(predict('11+'), '23505');
});

test('invalid enum values are rejected', async (t) => {
  if (!dbUp) return t.skip();
  await rejects(
    query(`INSERT INTO predictions (match_id, user_id, innings, over_no, bucket) VALUES ($1,$2,1,4,'7')`, [MATCH, userId]),
    '23514',
  );
  await rejects(
    query(`INSERT INTO users (email, password_hash, name, role) VALUES ('r@x.y','x','R','root')`),
    '23514',
  );
});

test('emails are unique regardless of case', async (t) => {
  if (!dbUp) return t.skip();
  await rejects(
    query(`INSERT INTO users (email, password_hash, name) VALUES ($1, 'x', 'Dup')`, [`${MATCH.toUpperCase()}@TEST.LOCAL`]),
    '23505',
  );
});
