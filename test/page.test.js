import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addBall, gameState, mark, toRow } from '../public/state.js';
import { createApp } from '../src/app.js';
import { publicBall } from '../src/matches.js';
import { buildScorecard } from '../src/scorecard.js';
import { advance, applyBall, generateBall, seededRandom, startInnings } from '../src/simulator/engine.js';

const match = { team_a: 'Krikbuzz XI', team_b: 'Simulator XI', overs_per_innings: 2 };
function play(seed) {
  const rng = seededRandom(seed), rows = [];
  let next = { state: startInnings(match, 1) };
  while (next.status !== 'match') {
    const ball = { seq: rows.length + 1, game: 1, ...generateBall(next.state, rng) };
    rows.push(ball);
    next = advance(applyBall(next.state, ball), match);
  }
  return rows;
}

test('the page shows the same scorecard as the server, and the right result', () => {
  for (let seed = 1; seed < 400; seed++) {
    const rows = play(seed);
    const card = buildScorecard(rows);
    assert.deepEqual(buildScorecard(rows.map(publicBall).map(toRow)), card);
    const [one, two] = card.innings.map((i) => i.runs);
    assert.match(gameState(card, 2), one === two ? /tie$/ : one > two ? new RegExp(`^Krikbuzz XI won by ${one - two} runs?$`) : /^Simulator XI won by \d+ wickets?$/);
  }
  const rows = play(1), first = rows.filter((b) => b.innings === 1);
  const after = (n) => gameState(buildScorecard(rows.slice(0, n)), 2);
  assert.match(after(first.length), /^Krikbuzz XI finished on \d+\. The chase is next\.$/);
  assert.match(after(1), /^Scoring at/);
  assert.match(after(first.length + 1), /^Need \d+ runs from 1[12] balls to win$/);
});

test('repeated balls are ignored, and a new game clears the old one', () => {
  const balls = [];
  const add = (seq, game = 1) => addBall(balls, { seq, game });
  assert.deepEqual([add(1), add(2), add(2), add(1), balls.length], [true, true, false, false, 2]);
  assert.deepEqual([add(3, 2), balls], ['game', [{ seq: 3, game: 2 }]]);
});

test('marks read like a scorer\'s book', () => {
  const of = (ball) => mark({ runs: 0, runsBat: 0, ...ball }).text;
  assert.deepEqual([of({}), of({ runs: 4, runsBat: 4 }), of({ wicketKind: 'bowled', runs: 1 }), of({ extraType: 'wide', runs: 1 }), of({ extraType: 'legbye', runs: 2 })], ['•', '4', 'W', 'wd', '2lb']);
  assert.equal(mark({ runs: 4, runsBat: 0, extraType: 'bye' }).kind, 'extra');
});

test('the page and its files are served, with a policy against outside scripts', async (t) => {
  const server = createApp().listen(0);
  t.after(() => server.close());
  const get = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`);
  const page = await get('/');
  const host = `127.0.0.1:${server.address().port}`;
  assert.equal(page.headers.get('content-security-policy'), `default-src 'self'; connect-src 'self' ws://${host} wss://${host}; frame-ancestors 'none'`);
  for (const [, path] of `${await page.text()} src="/fonts/archivo.woff2"`.matchAll(/(?:href|src)="(\/[^"]+)"/g)) assert.equal((await get(path)).status, 200, path);
  for (const path of ['/scorecard.js', '/state.js', '/main.js']) {
    const script = await get(path);
    assert.match(script.headers.get('content-type'), /javascript/);
    // Older iPhones don't have these, and one missing method breaks the whole page.
    assert.doesNotMatch(await script.text(), /\.(toReversed|toSorted|toSpliced|with|findLast|findLastIndex)\(|\.aria[A-Z]/, path);
  }
  assert.equal((await get('/package.json')).status, 404);
});
