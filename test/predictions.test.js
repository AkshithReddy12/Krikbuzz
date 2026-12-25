import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { signUp } from '../src/auth.js';
import { pool, query } from '../src/db.js';
import { scoreFinishedOvers } from '../src/predictions.js';
import { migrate } from '../scripts/migrate.js';
import { createSimulator } from '../src/simulator/runner.js';

const RUN = `pred-${process.pid}-${Date.now()}`;
let dbUp, server, count = 0;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (!dbUp) return;
  await migrate({ log: () => {} });
  server = createApp().listen(0);
});

after(async () => {
  if (dbUp) {
    await new Promise((resolve) => server.close(resolve));
    await query('DELETE FROM matches WHERE starts_with(id, $1)', [RUN]);
    await query('DELETE FROM users WHERE starts_with(email, $1)', [RUN]);
  }
  await pool.end();
});

async function until(check) {
  for (let i = 0; !(await check()); i++) assert.ok(await sleep(10, i < 300), 'timed out');
}

// Gives each test its own match of three-over innings, and a way to add fans.
function predictionTest(name, fn) {
  test(name, async (t) => {
    if (!dbUp) return t.skip('Postgres is not running');
    const id = `${RUN}-${++count}`;
    await query(
      `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings, status)
       VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI', 3, 'live')`, [id],
    );
    const call = async (method, path, token, body) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/matches/${id}/${path}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: body && JSON.stringify(body),
      });
      return { status: res.status, ...(await res.json()) };
    };
    const fan = async (who) => {
      const { token, user } = await signUp({ email: `${id}-${who}@test.local`, password: 'correct horse', name: who });
      const predict = (innings, over, bucket) => call('POST', 'predictions', token, { innings, over, bucket });
      return { user, predict, mine: async () => (await call('GET', 'predictions', token)).predictions };
    };
    let seq = 0;
    // Stores one over with these runs per ball, all legal. A 5 is stored as byes.
    const over = async (innings, overNo, runs, game = 1) => {
      for (const [i, r] of runs.entries()) {
        await query(
          `INSERT INTO balls (match_id, seq, game, innings, over_no, ball_in_over, batting_team, batter, non_striker,
             bowler, runs_bat, extras, extra_type, is_legal) VALUES ($1, $2, $3, $4, $5, $6, 'A', 'B', 'C', 'D', $7, $8, $9, true)`,
          [id, ++seq, game, innings, overNo, i + 1, ...(r === 5 ? [0, 5, 'bye'] : [r, 0, null])],
        );
      }
    };
    await fn({ id, fan, over, score: () => scoreFinishedOvers(id) });
  });
}

predictionTest('an over locks at its first ball, and so do all earlier overs', async ({ fan, over }) => {
  const { predict } = await fan('asha');
  assert.equal((await predict(1, 0, '0-5')).status, 201);
  await over(1, 1, [1]);
  for (const [innings, overNo] of [[1, 0], [1, 1]]) {
    const { status, error } = await predict(innings, overNo, '6-10');
    assert.deepEqual([status, error], [409, 'locked']);
  }
  const { status, prediction } = await predict(1, 2, '11+');
  assert.equal(status, 201);
  assert.deepEqual(prediction, { game: 1, innings: 1, over: 2, bucket: '11+', points: null });
  assert.equal((await predict(2, 0, '0-5')).status, 201);
  await over(2, 0, [1]);
  assert.equal((await predict(1, 2, '0-5')).error, 'locked');
});

predictionTest('ten racing requests store one prediction', async ({ fan }) => {
  const { predict, mine } = await fan('racer');
  const results = await Promise.all(Array.from({ length: 10 }, () => predict(1, 0, '6-10')));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, ...Array(9).fill(409)]);
  assert.ok(results.every((r) => r.status === 201 || r.error === 'already_predicted'));
  assert.equal((await mine()).length, 1);
});

predictionTest('bad input and missing login are refused', async ({ fan, id }) => {
  const { predict } = await fan('bad');
  for (const args of [[3, 0, '0-5'], ['1', 0, '0-5'], [1, -1, '0-5'], [1, 3, '0-5'], [1, 0.5, '0-5'], [1, 0, '6'], [1, 0]]) {
    assert.equal((await predict(...args)).status, 400, JSON.stringify(args));
  }
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/matches/${id}/predictions`, { method: 'POST' });
  assert.equal(res.status, 401);
});

predictionTest('scores 10, 3 or 0, and only once', async ({ fan, over, score }) => {
  const fans = { low: await fan('low'), mid: await fan('mid'), high: await fan('high') };
  const buckets = { low: '0-5', mid: '6-10', high: '11+' };
  for (const [who, f] of Object.entries(fans)) for (const o of [0, 1, 2]) await f.predict(1, o, buckets[who]);
  await over(1, 0, [1, 1, 1, 1, 1]);
  assert.equal(await score(), 0, 'the over is not finished');
  await over(1, 0, [0]); // 5 runs, still the lowest bucket
  assert.equal(await score(), 3);
  assert.equal(await score(), 0, 'scoring twice must change nothing');
  await over(1, 1, [6, 0, 0, 0, 0, 0]);
  await over(1, 2, [6, 5, 0]); // the innings ends mid-over, on 11 runs
  assert.equal(await score(), 3);
  await over(2, 0, [1]);
  assert.equal(await score(), 3);
  const points = async (f) => (await f.mine()).map((p) => p.points).reverse();
  assert.deepEqual(await points(fans.low), [10, 3, 0]);
  assert.deepEqual(await points(fans.mid), [3, 10, 3]);
  assert.deepEqual(await points(fans.high), [0, 3, 10]);
});

predictionTest('a running match scores overs by itself, across games', async ({ id, fan }) => {
  const { predict } = await fan('live');
  const sim = createSimulator({ matchId: id });
  for (let ball; (ball?.game ?? 1) < 3; ball = await sim.tick()) {
    if (ball && ball.ball_in_over !== 1) continue;
    for (const o of [0, 1, 2]) for (const i of [1, 2]) await predict(i, o, '6-10');
  }
  sim.stop();
  // Overs without the right points. Only over 0 of game 2 can't be predicted yet.
  const wrong = async () => (await query(
    `SELECT 1 FROM (SELECT game, innings, over_no, sum(runs_bat + extras) AS runs FROM balls
       WHERE match_id = $1 AND game < 3 GROUP BY 1, 2, 3) o
     LEFT JOIN (SELECT * FROM predictions WHERE match_id = $1) p USING (game, innings, over_no)
     WHERE points IS DISTINCT FROM CASE WHEN runs BETWEEN 6 AND 10 THEN 10 ELSE 3 END`, [id])).rowCount;
  await until(async () => (await wrong()) === 1);
});

predictionTest('an over cut short by a win is scored when the next ball is bowled', async ({ id, fan }) => {
  const { predict, mine } = await fan('chase');
  await predict(2, 0, '11+');
  let ball;
  // Singles in innings 1, then sixes: the chase is won four balls into over 0.
  const sim = createSimulator({ matchId: id, rng: () => (ball?.innings === 2 ? 0.87 : 0.4) });
  do ball = await sim.tick(); while (ball.game === 1);
  sim.stop();
  assert.equal(ball.seq, 23);
  await until(async () => (await mine())[0].points === 10);
});

predictionTest('balls keep coming while scoring is blocked', async ({ id, fan }) => {
  const { predict, mine } = await fan('stuck');
  await predict(1, 0, '6-10');
  await predict(1, 1, '6-10'); // this over ends while over 0 is still being scored
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM predictions WHERE match_id = $1 FOR UPDATE', [id]);
  const sim = createSimulator({ matchId: id, rng: () => 0.4 });
  const start = Date.now();
  for (let i = 0; i < 15; i++) await sim.tick();
  sim.stop();
  blocker.release(true); // closes the connection, which drops the lock
  assert.ok(Date.now() - start < 1500, 'balls waited for scoring');
  await until(async () => (await mine()).every((p) => p.points === 10));
});
