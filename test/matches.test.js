import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { readyMadeLine } from '../src/commentary.js';
import { pool, query } from '../src/db.js';
import { clearOldGames, KEEP_GAMES } from '../src/matches.js';
import { migrate } from '../scripts/migrate.js';
import { createSimulator } from '../src/simulator/runner.js';

const LIVE = `api-${process.pid}-${Date.now()}`;
const EMPTY = `${LIVE}-empty`;
let dbUp;
let server;
let rows;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (!dbUp) return;
  await migrate({ log: () => {} });
  await query(
    `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings, status)
     VALUES ($1, 'Live', 'Krikbuzz XI', 'Simulator XI', 1, 'live'),
            ($2, 'Empty', 'Krikbuzz XI', 'Simulator XI', 1, 'scheduled')`, [LIVE, EMPTY],
  );
  const sim = createSimulator({ matchId: LIVE });
  while ((await sim.tick()).game < 3); // two finished games and one ball of the third
  for (let i = 0; i < 3; i++) await sim.tick();
  sim.stop();
  ({ rows } = await query('SELECT * FROM balls WHERE match_id = $1 ORDER BY seq', [LIVE]));
  server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
});

after(async () => {
  if (dbUp) {
    await new Promise((resolve) => server.close(resolve));
    await query('DELETE FROM matches WHERE id = ANY($1)', [[LIVE, EMPTY]]);
  }
  await pool.end();
});

const apiTest = (name, fn) => test(name, (t) => (dbUp ? fn(t) : t.skip('Postgres is not running')));

async function get(path) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/matches${path}`);
  return { status: res.status, body: await res.json() };
}
const seqs = (balls) => balls.map((b) => b.seq);

apiTest('balls?since returns every later ball in order, across games', async () => {
  const all = (await get(`/${LIVE}/balls?since=0`)).body.balls;
  assert.deepEqual(seqs(all), rows.map((_, i) => i + 1));
  assert.deepEqual(seqs((await get(`/${LIVE}/balls?since=5`)).body.balls), seqs(all).slice(5));
  assert.deepEqual((await get(`/${LIVE}/balls?since=${all.length}`)).body, { balls: [] });
  assert.deepEqual((await get(`/${LIVE}/balls?since=999999999999`)).body, { balls: [] });
});

apiTest('a ball is returned exactly as stored', async () => {
  const { balls } = (await get(`/${LIVE}/balls?since=0`)).body;
  balls.forEach((b, i) => {
    const r = rows[i];
    assert.deepEqual(b, {
      seq: r.seq, game: r.game, innings: r.innings, over: r.over_no, ball: r.ball_in_over,
      battingTeam: r.batting_team, batter: r.batter, nonStriker: r.non_striker, bowler: r.bowler,
      runs: r.runs_bat + r.extras, runsBat: r.runs_bat, extras: r.extras, extraType: r.extra_type,
      isLegal: r.is_legal, wicketKind: r.wicket_kind, dismissed: r.dismissed, at: r.created_at.toISOString(),
      commentary: readyMadeLine(r),
    });
  });
});

apiTest('the scorecard, list score and default balls cover the current game only', async () => {
  const current = rows.filter((r) => r.game === 3);
  const runs = current.reduce((sum, r) => sum + r.runs_bat + r.extras, 0);
  assert.deepEqual(seqs((await get(`/${LIVE}/balls`)).body.balls), seqs(current));

  const { match, scorecard } = (await get(`/${LIVE}`)).body;
  assert.equal(match.game, 3);
  assert.equal(scorecard.current.runs, runs);
  assert.equal(scorecard.lastSeq, rows.length);

  const { matches } = (await get('')).body;
  assert.equal(matches.find((m) => m.id === LIVE).score.runs, runs);
  assert.equal(matches.find((m) => m.id === EMPTY).score, null);
  assert.ok(matches.some((m) => m.id === 'demo'));
  assert.equal(matches.findLastIndex((m) => m.status === 'live') < matches.findIndex((m) => m.id === EMPTY), true);
});

apiTest('a match with no balls has an empty scorecard', async () => {
  assert.equal((await get(`/${EMPTY}`)).body.scorecard.current, null);
  assert.deepEqual((await get(`/${EMPTY}/balls?since=0`)).body, { balls: [] });
});

apiTest('old games are cleared, and the last 6 stay with everything about them', async (t) => {
  const ids = [`${LIVE}-old`, `${LIVE}-other`];
  t.after(() => query('DELETE FROM matches WHERE id = ANY($1)', [ids]));
  await query("INSERT INTO matches (id, title, team_a, team_b, overs_per_innings) SELECT unnest($1::text[]), 't', 'Krikbuzz XI', 'Simulator XI', 1", [ids]);
  const last = KEEP_GAMES + 2;
  for (const matchId of ids) {
    const sim = createSimulator({ matchId });
    while ((await sim.tick()).game < last);
    sim.stop();
  }
  await query("INSERT INTO commentary (match_id, seq, text, source) SELECT match_id, seq, 'x', 'llm' FROM balls WHERE match_id = ANY($1)", [ids]);
  await query("INSERT INTO innings_summaries (match_id, game, innings, headline, highlights) SELECT DISTINCT match_id, game, innings, 'x', ARRAY['a', 'b', 'c'] FROM balls WHERE match_id = ANY($1)", [ids]);
  const all = (await query('SELECT match_id, game, seq FROM balls WHERE match_id = ANY($1) ORDER BY seq', [ids])).rows;
  const games = async (table, id) => (await query(`SELECT DISTINCT game FROM ${table} WHERE match_id = $1 ORDER BY game`, [id])).rows.map((r) => r.game);

  await clearOldGames(ids[0], 5); // small batches, so it takes several
  const kept = [3, 4, 5, 6, 7, 8];
  assert.deepEqual([await games('balls', ids[0]), await games('innings_summaries', ids[0])], [kept, kept]);
  const { balls } = (await get(`/${ids[0]}/balls?since=0`)).body;
  assert.deepEqual(seqs(balls), seqs(all.filter((b) => b.match_id === ids[0] && b.game > 2)), 'no gap in what is left');
  assert.ok(balls.every((b) => b.commentary === 'x'));
  for (const table of ['balls', 'innings_summaries']) assert.equal((await games(table, ids[1])).length, last, 'another match is left alone');

  await clearOldGames(EMPTY); // nothing to clear
  const logged = t.mock.method(console, 'error', () => {});
  await clearOldGames('no-such-match'); // must not throw: nothing waits for it
  assert.equal(logged.mock.callCount(), 1);
});

apiTest('bad since values are a 400 and unknown matches a 404', async () => {
  for (const since of ['-1', 'abc', '1.5', '', '1&since=2', '1e3']) {
    assert.equal((await get(`/${LIVE}/balls?since=${since}`)).status, 400, since);
  }
  for (const path of ['/nope', '/nope/balls?since=0', '/%00', `/${'x'.repeat(65)}`]) {
    assert.deepEqual(await get(path), { status: 404, body: { error: 'match_not_found' } });
  }
});
