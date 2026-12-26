import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { checkColour, createCommentator, kindOf, readyMadeLine } from '../src/commentary.js';
import { pool, query } from '../src/db.js';
import { createGemini } from '../src/gemini.js';
import { ballsSince, publicBall } from '../src/matches.js';
import { migrate } from '../scripts/migrate.js';
import { createSimulator } from '../src/simulator/runner.js';
import { seededRandom } from '../src/simulator/engine.js';

const RUN = `talk-${process.pid}-${Date.now()}`;
let dbUp, balls;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (!dbUp) return;
  await migrate({ log: () => {} });
  await query(`INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI')`, [RUN]);
  const simulator = createSimulator({ matchId: RUN, rng: seededRandom(5) });
  for (let i = 0; i < 60; i++) await simulator.tick();
  simulator.stop();
  ({ rows: balls } = await query('SELECT * FROM balls WHERE match_id = $1 ORDER BY seq', [RUN]));
});

after(async () => {
  if (dbUp) await query('DELETE FROM matches WHERE id = $1', [RUN]);
  await pool.end();
});

const ball = (change) => ({ seq: 1, match_id: RUN, game: 1, innings: 1, batting_team: 'Krikbuzz XI', batter: 'Arjun Rao',
  non_striker: 'Vikram Shah', bowler: 'Ash Reddy', runs_bat: 0, extras: 0, extra_type: null, is_legal: true,
  wicket_kind: null, dismissed: null, ...change });

test('a ready-made line says what happened', () => {
  const line = (change) => readyMadeLine(ball(change));
  assert.match(line({ runs_bat: 6 }), /six/i);
  assert.match(line({ runs_bat: 4 }), /four/i);
  assert.match(line({ runs_bat: 1 }), /Rao.* 1 run\b|1 run .*Rao/);
  assert.equal(line({ extras: 2, extra_type: 'bye' }), 'Byes, Ash Reddy to Arjun Rao. 2 runs.');
  assert.equal(line({ wicket_kind: 'run out', dismissed: 'Vikram Shah', runs_bat: 1 }), 'Vikram Shah is out, run out! 1 run from the ball.');
  for (let seq = 0; seq < 3; seq++) assert.doesNotMatch(line({ seq }), /[1-9]|undefined/);
});

test('the AI can only add colour that fits the ball', () => {
  const balls = { six: ball({ runs_bat: 6 }), four: ball({ runs_bat: 4 }), dot: ball({}), runs: ball({ runs_bat: 2 }),
    extra: ball({ extras: 1, extra_type: 'wide' }), wicket: ball({ wicket_kind: 'caught', dismissed: 'Arjun Rao' }) };
  const good = { six: 'what a mighty shot, pure power', four: 'Glorious timing, it races to the fence!', dot: 'Tight bowling, the pressure builds.',
    runs: 'Smart running and soft hands.', extra: 'A loose, untidy gift.', wicket: 'A huge breakthrough, what drama!' };
  for (const kind in balls) assert.ok(checkColour(good[kind], balls[kind]), kind);
  assert.equal(checkColour(good.six, balls.six), 'What a mighty shot, pure power.');
  // From the review of an earlier version, which let these through.
  const lies = ['Kohli applauds from the balcony.', '(Kohli style)', 'like KOHLI there', 'kohli', 'now they need just six to win', 'sixth',
    'tenth', 'trio', 'a run a ball', 'Reddy now has {batterRuns} wickets.', 'run-out', 'castled', 'it is over', 'it is given', 'Rao is out!', 'Rao survives',
    'What a fifty', 'pure class, 50 up', 'pure class ５０', 'What a shót', '<b>what a moment</b>', 'the first', 'so so '.repeat(20), 'wow', '',
    'Brilliant fielding, what a moment.'];
  for (const lie of lies) for (const kind in balls) assert.equal(checkColour(lie, balls[kind]), null, `${kind}: ${lie}`);
  // Words for one result can't describe another.
  assert.deepEqual([['gone', 'six'], ['mighty shot', 'wicket'], ['the breakthrough', 'dot'], ['the boundary', 'runs'], ['it sails', 'four'], ['so tight', 'extra']]
    .filter(([words, kind]) => checkColour(`what drama ${words}`, balls[kind])), []);
});

test('Gemini gives text, or null when it fails, and then rests', async (t) => {
  let reply, seen = [];
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers['x-goog-api-key']]);
    if (reply) res.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body ?? {}));
  }).listen(0);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const start = (options) => {
    const ask = createGemini({ apiKey: 'k', model: 'm', url: `http://127.0.0.1:${server.address().port}`, timeoutMs: 500, ...options });
    return () => ask({ system: 's', prompt: 'p', ifBlocked: 'blocked' });
  };
  const answer = (text, finishReason = 'STOP') => ({ body: { candidates: [{ finishReason, content: { parts: [{ text: 'hmm', thought: true }, { text }] } }] } });
  reply = answer(' Six! ');
  assert.equal(await start()(), 'Six!');
  assert.deepEqual(seen, [['/v1beta/models/m:generateContent', 'k']]);
  for (reply of [answer('Six and', 'MAX_TOKENS'), { body: { promptFeedback: {} } }]) assert.equal(await start()(), null);
  for (reply of [answer('', 'SAFETY'), { body: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } } }]) assert.equal(await start()(), 'blocked');
  for (reply of [{ status: 429 }, undefined]) { // out of quota, then no answer at all
    const ask = start();
    seen = [];
    assert.deepEqual([await ask(), await ask(), seen.length], [null, null, 1]);
  }
  seen = [];
  assert.equal(await start({ apiKey: '' })(), null);
  assert.equal(seen.length, 0);
});

test('AI is asked once per over while fans watch, within its limits', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  const clear = () => query(`DELETE FROM rate_limits WHERE key LIKE 'ai-commentary-%'`);
  await clear();
  t.after(clear);
  const overs = [...Map.groupBy(balls, (b) => b.over_no).values()];
  const sent = [], asked = [];
  let reply = '', watched = true;
  const make = (limits) => createCommentator({ ...limits, isWatched: () => watched, onLine: (id, m) => sent.push([id, m]),
    ask: async ({ prompt }) => { asked.push(prompt); if (reply instanceof Error) throw reply; return reply; } });
  const comment = make({ perMinute: 99, perDay: 99 });
  reply = '1: What a moment!\n2: Rao makes 99\n99: What a moment!\n 3) pure drama \nHope that helps';
  for (const b of overs.slice(0, 2).flat()) await comment(b); // the second over's first ball asks about the first
  assert.equal(asked.length, 1);
  overs[0].forEach((b, i) => assert.ok(asked[0].includes(`\n${i + 1}: ${kindOf(b)}. ${readyMadeLine(b)}`)));
  assert.ok(!asked[0].includes(`\n${overs[0].length + 1}: `));
  const [one, , three] = overs[0];
  assert.deepEqual(sent, [[one, 'What a moment!'], [three, 'Pure drama.']].map(([b, colour]) =>
    [RUN, { type: 'commentary', seq: b.seq, text: `${readyMadeLine(b)} ${colour}` }]));
  const stored = (await ballsSince(RUN, 0)).map(publicBall).filter((b, i) => b.commentary !== readyMadeLine(balls[i]));
  assert.deepEqual(stored.map((b) => [b.seq, b.commentary]), sent.map(([, m]) => [m.seq, m.text]));

  await comment(overs[1][0]); // asked again, but fans keep the line they saw
  assert.deepEqual([asked.length, sent.length], [2, 2]);
  await Promise.all([comment(overs[2][0]), comment(overs[3][0])]); // one at a time
  for (reply of [null, new Error('broken')]) await comment(overs[4][0]);
  watched = false;
  await comment(overs[4][0]);
  assert.equal(asked.length, 5);
  watched = true;
  for (const limits of [{ perMinute: 5, perDay: 99 }, { perMinute: 99, perDay: 5 }]) await make(limits)(overs[4][0]);
  await comment(overs[0][0]); // nothing was bowled before the first ball
  assert.equal(asked.length, 5);
});
