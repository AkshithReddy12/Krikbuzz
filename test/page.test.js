import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addBall, feedOrder, gameState, insertNewest, mark, nextOver, overName, toRow } from '../public/state.js';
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

test('the over to predict is always the next one to start', () => {
  const key = (o) => [o.game, o.innings, o.over];
  for (let seed = 1; seed < 200; seed++) {
    const rows = play(seed), balls = rows.map(publicBall);
    balls.forEach((ball, i) => {
      const target = nextOver(ball, buildScorecard(rows.slice(0, i + 1)), 2);
      const next = balls.slice(i).find((b) => key(b).join() !== key(ball).join()) ?? { game: 2, innings: 1, over: 0 };
      assert.ok(target.over < 2, 'an over the match doesn\'t have');
      // An innings can still end inside this over, and then the over offered is never bowled.
      const endsEarly = target.over > 0 && next.over === 0;
      if (!endsEarly) assert.deepEqual(key(target), key(next));
      if (balls[i + 1]?.innings !== ball.innings) assert.deepEqual(key(target), key(next), 'after the last ball of an innings');
    });
  }
  const last = { game: 1, innings: 1, over: 3 };
  assert.deepEqual(nextOver(last, { current: { wickets: 10, legalBalls: 20 }, runsNeeded: null }, 20), { game: 1, innings: 2, over: 0 }, 'all out');
  assert.deepEqual([{ ...last, over: 4 }, { ...last, innings: 2, over: 0 }, { game: 2, innings: 1, over: 0 }].map((o) => overName(o, last)), ['over 5', 'over 1 of the chase', 'over 1 of the next game']);
});

test('late messages and summaries still go in the right place', () => {
  const items = { children: [], insertBefore(node, next) { this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node); } };
  const add = (name, order) => insertNewest(items, { name, dataset: { order: String(order) } });
  const names = () => items.children.splice(0).map((n) => n.name);
  add('9', 9); add('100', 100); add('10', 10);
  assert.deepEqual(names(), ['100', '10', '9']);

  add('over 1', feedOrder({ game: 1, innings: 1, over: 0 }));
  add('over 20', feedOrder({ game: 1, innings: 1, over: 19 }));
  add('chase over 1', feedOrder({ game: 1, innings: 2, over: 0 }));
  add('first innings summary', feedOrder({ game: 1, innings: 1 })); // AI can take longer than a ball
  add('game summary', feedOrder({ game: 1, innings: 2 }));
  add('next game', feedOrder({ game: 2, innings: 1, over: 0 }));
  assert.deepEqual(names(), ['next game', 'game summary', 'chase over 1', 'first innings summary', 'over 20', 'over 1']);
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
  const html = await page.text();
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, [...new Set(ids)], 'an id used twice');
  for (const [, path] of `${html} src="/fonts/archivo.woff2"`.matchAll(/(?:href|src)="(\/[^"]+)"/g)) assert.equal((await get(path)).status, 200, path);
  for (const path of ['/scorecard.js', '/state.js', '/main.js', '/page.js', '/account.js', '/play.js', '/talk.js', '/sw.js']) {
    const script = await get(path);
    assert.match(script.headers.get('content-type'), /javascript/);
    // Older iPhones don't have these, and one missing method breaks the whole page.
    assert.doesNotMatch(await script.text(), /\.(toReversed|toSorted|toSpliced|with|findLast|findLastIndex)\(|\.aria[A-Z]/, path);
  }
  assert.equal((await get('/package.json')).status, 404);
});
