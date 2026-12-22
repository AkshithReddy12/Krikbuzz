import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance, applyBall, generateBall, inningsStatus, seededRandom, startInnings, stateFromBalls,
} from '../src/simulator/engine.js';
import { buildScorecard } from '../src/scorecard.js';

const match = { team_a: 'Krikbuzz XI', team_b: 'Simulator XI', overs_per_innings: 20 };

// Plays one full game and returns its balls plus the state after each ball.
function playGame(seed) {
  const rng = seededRandom(seed);
  const balls = [];
  const states = [];
  let current = { state: startInnings(match, 1), status: 'live' };
  while (current.status !== 'match') {
    const ball = { seq: balls.length + 1, ...generateBall(current.state, rng) };
    current = advance(applyBall(current.state, ball), match);
    balls.push(ball);
    states.push(current.state);
  }
  return { balls, states };
}

test('200 random games all obey the rules of an innings', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const { innings, target } = buildScorecard(playGame(seed).balls);
    assert.equal(innings.length, 2);
    const [first, second] = innings;
    for (const inn of innings) assert.ok(inn.legalBalls <= 120 && inn.wickets <= 10);
    assert.ok(first.legalBalls === 120 || first.wickets === 10);
    assert.ok(second.runs >= target || second.legalBalls === 120 || second.wickets === 10);
  }
});

test('every completed over has exactly six legal balls from one bowler', () => {
  const overs = new Map();
  for (const b of playGame(7).balls.filter((x) => x.innings === 1)) {
    overs.set(b.over_no, [...(overs.get(b.over_no) ?? []), b]);
  }
  const lastOver = Math.max(...overs.keys());
  for (const [overNo, balls] of overs) {
    assert.deepEqual(balls.map((b) => b.ball_in_over), balls.map((_, i) => i + 1));
    assert.equal(new Set(balls.map((b) => b.bowler)).size, 1);
    if (overNo < lastOver) assert.equal(balls.filter((b) => b.is_legal).length, 6);
  }
});

test('only wides and no-balls are illegal, and over_no is 0-based in each innings', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const legalBalls = { 1: 0, 2: 0 };
    for (const b of playGame(seed).balls) {
      assert.equal(b.is_legal, !['wide', 'noball'].includes(b.extra_type));
      assert.equal(b.over_no, Math.floor(legalBalls[b.innings] / 6));
      if (b.is_legal) legalBalls[b.innings] += 1;
    }
  }
});

test('no bowler bowls consecutive overs or more than four in an innings', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const { balls } = playGame(seed);
    for (const innings of [1, 2]) {
      const bowlers = []; // index is over_no
      for (const b of balls.filter((x) => x.innings === innings)) bowlers[b.over_no] = b.bowler;
      bowlers.forEach((name, over) => assert.notEqual(name, bowlers[over - 1]));
      for (const name of bowlers) assert.ok(bowlers.filter((x) => x === name).length <= 4);
    }
  }
});

test('a dismissed batter never bats again', () => {
  for (let seed = 1; seed <= 50; seed++) {
    const out = new Set();
    for (const b of playGame(seed).balls) {
      const key = (name) => `${b.innings}:${name}`;
      assert.ok(b.batter && b.non_striker && b.batter !== b.non_striker);
      assert.ok(!out.has(key(b.batter)) && !out.has(key(b.non_striker)));
      if (b.dismissed) out.add(key(b.dismissed));
    }
  }
});

test('replaying stored balls gives the live state at every point', () => {
  const { balls, states } = playGame(42);
  for (let n = 1; n <= balls.length; n++) {
    assert.deepEqual(stateFromBalls(match, balls.slice(0, n)).state, states[n - 1]);
  }
});

test('strike changes on odd runs and at the end of an over, not on a wide', () => {
  const start = startInnings(match, 1);
  const ball = { runs_bat: 0, extras: 0, extra_type: null, is_legal: true, wicket_kind: null };
  assert.equal(applyBall(start, { ...ball, runs_bat: 1 }).striker, start.nonStriker);
  assert.equal(applyBall(start, { ...ball, runs_bat: 2 }).striker, start.striker);
  for (const extra_type of ['bye', 'legbye']) {
    assert.equal(applyBall(start, { ...ball, extras: 1, extra_type }).striker, start.nonStriker);
  }
  assert.equal(applyBall(start, { ...ball, extras: 1, extra_type: 'wide', is_legal: false }).striker, start.striker);
  assert.equal(applyBall({ ...start, legalBalls: 5 }, ball).striker, start.nonStriker);
});

test('a chase ends the moment the target is reached', () => {
  const chase = { ...startInnings(match, 2, 50), runs: 49 };
  assert.equal(inningsStatus(chase, 20), 'live');
  assert.equal(inningsStatus({ ...chase, runs: 50 }, 20), 'match');
});
