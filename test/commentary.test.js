import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ballFacts, checkLine, createCommentator, readyMadeLine } from '../src/commentary.js';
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
const SIX = ball({ runs_bat: 6 });
const OUT = ball({ wicket_kind: 'caught', dismissed: 'Arjun Rao' });

test('a ready-made line says what happened', () => {
  const line = (change) => readyMadeLine(ball(change));
  assert.match(line({ runs_bat: 6 }), /six/i);
  assert.match(line({ runs_bat: 4 }), /four/i);
  assert.match(line({ runs_bat: 1 }), /Rao.* 1 run\b|1 run .*Rao/);
  assert.equal(line({ extras: 2, extra_type: 'bye' }), 'Byes, Ash Reddy to Arjun Rao. 2 runs.');
  assert.equal(line({ wicket_kind: 'run out', dismissed: 'Vikram Shah', runs_bat: 1 }), 'Vikram Shah is out, run out! 1 run from the ball.');
  for (let seq = 0; seq < 3; seq++) assert.doesNotMatch(line({ seq }), /[1-9]|undefined/);
});

test('facts are the score right after the ball', () => {
  const later = ball({ seq: 3, runs_bat: 4 });
  assert.deepEqual(ballFacts(SIX, [SIX, later]), { score: '6/0', overs: '0.1', batterRuns: 6, batterBalls: 1, bowlerWickets: 0 });
  const chase = ball({ seq: 4, innings: 2, runs_bat: 4, batter: 'Leo Grant' });
  assert.equal(ballFacts(chase, [SIX, later, chase]).runsNeeded, 7);
});

test('numbers come from us, and made-up details are dropped', () => {
  const facts = { score: '45/2', batterRuns: 31 };
  const check = (text, b = SIX) => checkLine(text, b, facts);
  assert.equal(check(' Rao launches it for six!\nHe moves to {batterRuns}, and Krikbuzz XI are {score}. '),
    'Rao launches it for six! He moves to 31, and Krikbuzz XI are 45/2.');
  assert.equal(check('Caught! Reddy gets Rao for {batterRuns}.', OUT), 'Caught! Reddy gets Rao for 31.');
  for (const text of ['Rao moves to 31.', 'Rao moves to ３１.', 'Rao brings up his fifty!', 'His third six today.', 'He hits sixes for fun.',
    'What a hit for four!', 'Rao needs {required} more.', 'Rao is on {batterRuns.', 'Kohli would be proud, and so would Dhoni.', 'Rao outdoes Kohli!',
    'Grant can only watch.', 'Rao is bowled!', '<b>Rao!</b>', `Rao ${'really '.repeat(40)}hits it.`]) assert.equal(check(text), null, text);
  for (const text of ['Bowled! Rao has to go.', 'Rao goes for six, and is caught.']) assert.equal(check(text, OUT), null, text);
});

test('Gemini gives text, or null when it fails, and then rests', async (t) => {
  let reply, seen = [];
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers['x-goog-api-key']]);
    if (reply) res.writeHead(reply.status ?? 200).end(JSON.stringify(reply.body ?? {}));
  }).listen(0);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const start = (options) => {
    const ask = createGemini({ apiKey: 'k', model: 'm', url: `http://127.0.0.1:${server.address().port}`, timeoutMs: 100, ...options });
    return () => ask({ system: 's', prompt: 'p' });
  };
  const answer = (text, finishReason = 'STOP') => ({ body: { candidates: [{ finishReason, content: { parts: [{ text: 'hmm', thought: true }, { text }] } }] } });
  reply = answer(' Six! ');
  assert.equal(await start()(), 'Six!');
  assert.deepEqual(seen, [['/v1beta/models/m:generateContent', 'k']]);
  for (reply of [answer('Six and', 'MAX_TOKENS'), { body: { promptFeedback: {} } }]) assert.equal(await start()(), null);
  for (reply of [{ status: 429 }, undefined]) { // out of quota, then no answer at all
    const ask = start();
    seen = [];
    assert.deepEqual([await ask(), await ask(), seen.length], [null, null, 1]);
  }
  seen = [];
  assert.equal(await start({ apiKey: '' })(), null);
  assert.equal(seen.length, 0);
});

test('only big moments that fans are watching go to the AI, within its limits', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  const clear = () => query(`DELETE FROM rate_limits WHERE key LIKE 'ai-commentary-%'`);
  await clear();
  t.after(clear);
  const big = balls.filter((b) => b.wicket_kind || b.runs_bat >= 4);
  assert.ok(big.length >= 6 && big.length < 30);
  const sent = [], asked = [];
  let text = 'What a moment, {score}!', watched = true;
  const make = (limits) => createCommentator({ ...limits, isWatched: () => watched, onLine: (id, m) => sent.push([id, m]),
    ask: async ({ prompt }) => { asked.push(prompt); if (text instanceof Error) throw text; return text; } });
  const comment = make({ perMinute: 99, perDay: 99 });
  for (const b of balls.filter((x) => x.seq < big[3].seq)) await comment(b);
  assert.deepEqual(sent.map(([id, m]) => [id, m.type, m.seq]), big.slice(0, 3).map((b) => [RUN, 'commentary', b.seq]));
  const stored = (await ballsSince(RUN, 0)).map(publicBall);
  assert.deepEqual(stored.filter((b) => b.commentary.startsWith('What a moment')).map((b) => [b.seq, b.commentary]), sent.map(([, m]) => [m.seq, m.text]));
  assert.equal(sent[0][1].text, `What a moment, ${ballFacts(big[0], balls).score}!`);

  await Promise.all([comment(big[3]), comment(big[4])]); // one at a time, so none is late
  assert.equal(asked.length, 4);
  for (text of ['He has 99!', null, new Error('broken')]) await comment(big[5]);
  watched = false;
  await comment(big[5]);
  assert.deepEqual([asked.length, sent.length], [7, 4]);
  watched = true;
  for (const limits of [{ perMinute: 7, perDay: 99 }, { perMinute: 99, perDay: 7 }]) await make(limits)(big[5]);
  assert.equal(asked.length, 7);
});
