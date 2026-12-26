import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { SUMMARY_WORDS } from '../src/commentary.js';
import { afterBall } from '../src/live.js';
import { createSimulator } from '../src/simulator/runner.js';
import { seededRandom } from '../src/simulator/engine.js';
import { pool, query } from '../src/db.js';
import { createSummarizer, highlightsOf, readPick, summaries } from '../src/summary.js';
import { buildScorecard } from '../src/scorecard.js';
import { migrate } from '../scripts/migrate.js';

const RUN = `sum-${process.pid}-${Date.now()}`;
const limits = () => query(`DELETE FROM rate_limits WHERE key LIKE 'ai-summary-%'`);
let dbUp;
before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (dbUp) { await migrate({ log: () => {} }); await limits(); }
});
after(async () => {
  if (dbUp) { await query('DELETE FROM matches WHERE starts_with(id, $1)', [RUN]); await limits(); }
  await pool.end();
});

// "4" is runs off the bat, "w" a wide and "W" a wicket.
let seq = 0;
const over = (innings, overNo, bowler, [batter, other], balls, game = 1) => balls.split(' ').map((what, i) => ({
  seq: ++seq, game, innings, over_no: overNo, ball_in_over: i + 1, batting_team: innings === 1 ? 'Krikbuzz XI' : 'Simulator XI',
  batter, non_striker: other, bowler, runs_bat: Number(what) || 0, extras: what === 'w' ? 1 : 0, extra_type: what === 'w' ? 'wide' : null,
  is_legal: what !== 'w', wicket_kind: what === 'W' ? 'bowled' : null, dismissed: what === 'W' ? batter : null,
}));
const FIRST = [...over(1, 0, 'Ash Reddy', ['Arjun Rao', 'Vikram Shah'], '4 6 1 w 0 0 W'), ...over(1, 1, 'Ben Cole', ['Vikram Shah', 'Rohan Iyer'], '6 6 0 0 0 0')];
const CHASE = [...over(2, 0, 'Yash Pillai', ['Leo Grant', 'Sam Okafor'], '6 6 6 0 0 0'), ...over(2, 1, 'Tariq Khan', ['Sam Okafor', 'Leo Grant'], '6 1')];

test('every highlight is true, and only a clear best is called the most', () => {
  assert.deepEqual(highlightsOf(buildScorecard(FIRST).current, FIRST, 2), [
    'Vikram Shah made 12 runs off 6 balls, the most in the innings.',
    'Ash Reddy took 1 wicket for 12 runs in 1.0 overs.',
    'Over 1, bowled by Ash Reddy, went for 12 runs.', // over 2 did too
    'Arjun Rao and Vikram Shah put on 12 runs together.',
    'Krikbuzz XI hit 1 four and 3 sixes, worth 22 runs.',
    '1 run came from extras.',
    'Krikbuzz XI lost 1 wicket.',
  ]);
  // 20 overs: 8 off each of the first 6, then 2 off each, with a wicket in the second and the last.
  const pair = ['Arjun Rao', 'Vikram Shah'];
  const long = Array.from({ length: 20 }, (_, n) => over(1, n, n % 2 ? 'Ben Cole' : 'Ash Reddy', n > 9 ? ['Kabir Das', 'Rohan Iyer'] : pair,
    n === 1 ? '4 4 0 0 0 W' : n < 6 ? '4 4 0 0 0 0' : n === 19 ? '1 1 0 0 0 W' : n === 12 ? '0 0 0 0 0 0' : '1 1 0 0 0 0')).flat();
  const facts = highlightsOf(buildScorecard(long).current, long, 20);
  for (const fact of ['Ash Reddy gave away only 36 runs in 10.0 overs.', 'Krikbuzz XI were 48/1 after 6 overs.', 'The last 5 overs brought 10 runs and 1 wicket.', 'Krikbuzz XI lost 2 wickets.']) assert.ok(facts.includes(fact), `${fact}\n${facts.join('\n')}`);
  const costly = [...FIRST, ...over(1, 2, 'Hugo Lane', ['Rohan Iyer', 'Vikram Shah'], '6 6 6 0 0 0')];
  assert.ok(highlightsOf(buildScorecard(costly).current, costly, 20).includes('Ash Reddy took 1 wicket for 12 runs in 1.0 overs.'));
  const quick = [...FIRST, ...over(1, 2, 'Ash Reddy', ['Rohan Iyer', 'Vikram Shah'], '6 2 2 0 0 0'), ...over(1, 3, 'Ben Cole', ['Vikram Shah', 'Rohan Iyer'], '6 6 0 0 0 0'), ...over(1, 4, 'Ash Reddy', ['Rohan Iyer', 'Vikram Shah'], '6 0')];
  assert.ok(highlightsOf(buildScorecard(quick).current, quick, 20).includes('Rohan Iyer hit 16 runs off only 8 balls.'));
});

test('AI only picks facts by number, and its words must be on the list', () => {
  const facts = ['a', 'b', 'c', 'd'];
  const read = (reply) => readPick(reply, facts, SUMMARY_WORDS);
  assert.deepEqual(read('```json\n{"highlights":[4,1,2],"phrase":"what a gripping contest"}\n```'), { highlights: ['d', 'a', 'b'], colour: 'What a gripping contest.' });
  for (const phrase of ['Rao made 99 runs', 'Krikbuzz won it', undefined]) assert.deepEqual(read(JSON.stringify({ highlights: [1, 2, 3], phrase })), { highlights: ['a', 'b', 'c'], colour: null });
  for (const reply of ['', 'none', '{}', '{"highlights":[1,2]}', '{"highlights":[1,2,3,3]}', '{"highlights":[1,1,2]}', '{"highlights":[0,1,2]}', '{"highlights":[1,2,5]}', '{"highlights":["1","2","3"]}', '{"highlights":["Rao made 99.",2,3]}']) {
    assert.equal(read(reply), null, reply);
  }
});

test('finished innings are summed up, with AI or without', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  await query(`INSERT INTO matches (id, title, team_a, team_b, overs_per_innings) VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI', 2)`, [RUN]);
  const bowl = async (balls) => {
    for (const ball of balls) {
      const row = { match_id: RUN, ...ball };
      await query(`INSERT INTO balls (${Object.keys(row)}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`)})`, Object.values(row));
    }
  };
  const list = async (game = 1) => summaries({ id: RUN, game, overs_per_innings: 2, team_a: 'Krikbuzz XI', team_b: 'Simulator XI' });
  const sent = [], asked = [];
  let reply = null;
  const make = (options) => createSummarizer({ words: SUMMARY_WORDS, perMinute: 99, perDay: 99, ...options, onSummary: (id, m) => sent.push([id, m]),
    ask: async (q) => { asked.push(q.prompt); if (reply instanceof Error) throw reply; return reply; } });
  await bowl(FIRST.slice(0, 9));
  assert.deepEqual(await list(), [], 'still being played');
  await bowl(FIRST.slice(9));
  const [plain] = await list();
  assert.deepEqual([plain.innings, plain.game, plain.battingTeam, plain.headline], [1, 1, 'Krikbuzz XI', 'Krikbuzz XI made 24/1 in 2.0 overs.']);
  assert.deepEqual(plain.highlights, highlightsOf(buildScorecard(FIRST).current, FIRST, 2).slice(0, 3));

  const last = { match_id: RUN, ...FIRST.at(-1) };
  await make()(last); // AI is down
  assert.deepEqual(sent, [[RUN, { type: 'summary', summary: plain }]]);
  assert.match(asked[0], /Result: Krikbuzz XI made 24\/1 in 2\.0 overs\.\n.*\nFacts:\n1: Vikram Shah made 12 runs/s);
  await make({ isWatched: () => false })(last);
  for (const limit of [{ perMinute: 1 }, { perDay: 1 }]) await make(limit)(last);
  assert.equal(asked.length, 1);
  reply = new Error('broken');
  await make()(last);
  assert.deepEqual(await list(), [plain]);

  await bowl(CHASE);
  reply = '{"highlights":[2,1,5],"phrase":"pure drama"}';
  await make()({ match_id: RUN, ...CHASE.at(-1) });
  const [chase, first] = await list();
  assert.deepEqual(first, plain);
  assert.equal(chase.headline, 'Simulator XI won by 10 wickets. Simulator XI made 25/0 in 1.2 overs. Pure drama.');
  assert.deepEqual(chase.highlights, highlightsOf(buildScorecard([...FIRST, ...CHASE]).current, CHASE, 2).filter((_, i) => [0, 1, 4].includes(i)).map((_, i, all) => all[[1, 0, 2][i]]));
  assert.deepEqual(sent.at(-1), [RUN, { type: 'summary', summary: chase }]);

  // The next game has started, so the last game's summaries are still there.
  await bowl(over(1, 0, 'Ash Reddy', ['Arjun Rao', 'Vikram Shah'], '4', 2));
  assert.deepEqual(await list(2), [chase, first]);
  const server = createApp().listen(0);
  t.after(() => server.close());
  await query('UPDATE matches SET game = 2 WHERE id = $1', [RUN]);
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/matches/${RUN}/summaries`);
  assert.deepEqual(await res.json(), { summaries: [chase, first] });
});

test('the last ball of each innings starts a summary, the last of a game a clear-out, and every ball a wake-up and a comment', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  const id = `${RUN}-live`;
  await query(`INSERT INTO matches (id, title, team_a, team_b, overs_per_innings) VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI', 1)`, [id]);
  const woken = [], commented = [], ended = [], tidied = [];
  const simulator = createSimulator({ matchId: id, rng: seededRandom(5), onBall: afterBall({ wake: (m) => woken.push(m), comment: (b) => commented.push(b.seq), summarize: (b) => ended.push(b), tidy: (m) => tidied.push(m) }) });
  t.after(() => simulator.stop());
  const bowled = [];
  while (bowled.at(-1)?.game !== 2) bowled.push(await simulator.tick());
  const lastOf = (innings) => bowled.findLast((b) => b.game === 1 && b.innings === innings).seq;
  assert.deepEqual(ended.map((b) => [b.game, b.innings, b.seq]), [[1, 1, lastOf(1)], [1, 2, lastOf(2)]]);
  assert.deepEqual(tidied, [id]);
  assert.deepEqual([woken, commented], [bowled.map(() => id), bowled.map((b) => b.seq)]);
});
