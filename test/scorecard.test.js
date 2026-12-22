import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildScorecard, formatOvers, runRate, runsInOver, summarizeInnings } from '../src/scorecard.js';

// A legal dot ball by default; override any field.
let seq = 0;
const ball = (over = {}) => ({
  seq: ++seq, innings: 1, over_no: 0, batting_team: 'A',
  batter: 'Rohan', non_striker: 'Kabir', bowler: 'Zaid',
  runs_bat: 0, extras: 0, extra_type: null, is_legal: true,
  wicket_kind: null, dismissed: null, ...over,
});
const wide = (o = {}) => ball({ extras: 1, extra_type: 'wide', is_legal: false, ...o });
const noball = (o = {}) => ball({ extras: 1, extra_type: 'noball', is_legal: false, ...o });

test('formatOvers counts only full overs and leftover balls', () => {
  assert.equal(formatOvers(0), '0.0');
  assert.equal(formatOvers(5), '0.5');
  assert.equal(formatOvers(6), '1.0');
  assert.equal(formatOvers(20), '3.2');
});

test('runRate is runs per six legal balls, 0 before any legal ball', () => {
  assert.equal(runRate(0, 0), 0);
  assert.equal(runRate(10, 6), 10);
  assert.equal(runRate(7, 4), 10.5);
  assert.equal(runRate(10, 9), 6.67);
});

test('wides and no-balls add runs but not balls to the over', () => {
  const s = summarizeInnings([ball({ runs_bat: 1 }), wide(), noball({ runs_bat: 4 }), ball()], 1);
  assert.equal(s.runs, 7);
  assert.equal(s.legalBalls, 2);
  assert.equal(s.overs, '0.2');
  assert.deepEqual(s.extras, { wide: 1, noball: 1, bye: 0, legbye: 0 });
});

test('a no-ball counts as faced by the batter, a wide does not', () => {
  const s = summarizeInnings([wide(), noball({ runs_bat: 6 }), ball({ runs_bat: 4 })], 1);
  const rohan = s.batters.find((b) => b.name === 'Rohan');
  assert.equal(rohan.balls, 2);
  assert.equal(rohan.runs, 10);
  assert.equal(rohan.fours, 1);
  assert.equal(rohan.sixes, 1);
  assert.equal(rohan.strikeRate, 500);
});

test('byes are not charged to the bowler, wides are', () => {
  const s = summarizeInnings([
    ball({ extras: 4, extra_type: 'bye' }), ball({ extras: 1, extra_type: 'legbye' }), wide({ extras: 5 }),
  ], 1);
  assert.equal(s.runs, 10);
  assert.equal(s.legalBalls, 2);
  const zaid = s.bowlers[0];
  assert.equal(zaid.runs, 5);
  assert.equal(zaid.overs, '0.2');
});

test('wickets: bowler credited except for run outs; non-striker can be run out', () => {
  const s = summarizeInnings([
    ball({ wicket_kind: 'bowled', dismissed: 'Rohan' }),
    ball({ batter: 'Dev', wicket_kind: 'run out', dismissed: 'Kabir' }),
  ], 1);
  assert.equal(s.wickets, 2);
  assert.equal(s.bowlers[0].wickets, 1);
  const kabir = s.batters.find((b) => b.name === 'Kabir');
  assert.equal(kabir.out, true);
  assert.equal(kabir.dismissal, 'run out');
  assert.deepEqual(s.batters.map((b) => b.name), ['Kabir', 'Rohan', 'Dev']);
});

test('bowler figures and economy across overs', () => {
  const balls = [];
  for (let i = 0; i < 6; i++) balls.push(ball({ runs_bat: 1 }));
  for (let i = 0; i < 6; i++) balls.push(ball({ over_no: 1, bowler: 'Imran', runs_bat: i === 0 ? 6 : 0 }));
  balls.push(ball({ over_no: 2, runs_bat: 2 }));
  const s = summarizeInnings(balls, 1);
  const zaid = s.bowlers.find((b) => b.name === 'Zaid');
  assert.equal(zaid.overs, '1.1');
  assert.equal(zaid.runs, 8);
  assert.equal(zaid.economy, 6.86);
  assert.equal(s.overs, '2.1');
  assert.equal(s.runRate, 6.46); // 14 runs off 13 balls
});

test('runsInOver includes extras and only that over of that innings', () => {
  const balls = [
    ball({ runs_bat: 4 }), wide(), ball({ over_no: 1, runs_bat: 6 }), ball({ innings: 2, runs_bat: 3 }),
  ];
  assert.equal(runsInOver(balls, 1, 0), 5);
  assert.equal(runsInOver(balls, 1, 1), 6);
  assert.equal(runsInOver(balls, 2, 0), 3);
  assert.equal(runsInOver(balls, 1, 5), 0);
});

test('buildScorecard splits innings and sets the chase target', () => {
  const balls = [
    ball({ runs_bat: 4 }), ball({ runs_bat: 2 }),
    ball({ innings: 2, batting_team: 'B', runs_bat: 1 }),
  ];
  const card = buildScorecard(balls.reverse()); // input order must not matter
  assert.equal(card.innings.length, 2);
  assert.equal(card.innings[0].runs, 6);
  assert.equal(card.current.battingTeam, 'B');
  assert.equal(card.target, 7);
  assert.equal(card.runsNeeded, 6);
  assert.equal(card.lastSeq, Math.max(...balls.map((b) => b.seq)));
});

test('empty match gives an empty scorecard, not an error', () => {
  const card = buildScorecard([]);
  assert.deepEqual(card, { innings: [], current: null, lastSeq: 0, target: null });
});
