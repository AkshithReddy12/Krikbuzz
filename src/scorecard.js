// Pure functions that turn stored ball rows (snake_case, as in the `balls`
// table) into a scorecard. No I/O, so every rule is unit-tested and the same
// code backs the API, the WebSocket snapshot and "Ask the match".
//
// Ball conventions:
// - runs_bat: runs off the bat. extras: every other run, including the one
//   penalty run of a wide or no-ball.
// - Wides and no-balls are illegal: they never count towards the over.
// - A no-ball is faced by the batter; a wide is not.
// - Byes and leg-byes are not charged to the bowler; wides and no-balls are.
// - Run outs are not credited to the bowler.

const NOT_BOWLER_WICKETS = new Set(['run out', 'retired hurt', 'obstructing the field']);

export const ballTotal = (b) => b.runs_bat + b.extras;

export function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

// Runs per over, rounded to 2 decimals. 0 before the first legal ball.
export function runRate(runs, legalBalls) {
  if (legalBalls === 0) return 0;
  return Math.round((runs / legalBalls) * 6 * 100) / 100;
}

function batterEntry(map, name, order) {
  if (!map.has(name)) {
    map.set(name, { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: null, order });
  }
  return map.get(name);
}

function bowlerEntry(map, name) {
  if (!map.has(name)) map.set(name, { name, legalBalls: 0, runs: 0, wickets: 0 });
  return map.get(name);
}

export function summarizeInnings(balls, innings) {
  const own = balls.filter((b) => b.innings === innings).sort((a, b) => a.seq - b.seq);
  const batters = new Map();
  const bowlers = new Map();
  const extras = { wide: 0, noball: 0, bye: 0, legbye: 0 };
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;

  for (const b of own) {
    runs += ballTotal(b);
    if (b.extra_type) extras[b.extra_type] += b.extras;
    if (b.is_legal) legalBalls += 1;

    batterEntry(batters, b.non_striker, batters.size);
    const bat = batterEntry(batters, b.batter, batters.size);
    bat.runs += b.runs_bat;
    if (b.extra_type !== 'wide') bat.balls += 1;
    if (b.runs_bat === 4) bat.fours += 1;
    if (b.runs_bat === 6) bat.sixes += 1;

    const bowl = bowlerEntry(bowlers, b.bowler);
    if (b.is_legal) bowl.legalBalls += 1;
    if (b.extra_type !== 'bye' && b.extra_type !== 'legbye') bowl.runs += ballTotal(b);

    if (b.wicket_kind) {
      wickets += 1;
      const out = batterEntry(batters, b.dismissed, batters.size);
      out.out = true;
      out.dismissal = b.wicket_kind;
      if (!NOT_BOWLER_WICKETS.has(b.wicket_kind)) bowl.wickets += 1;
    }
  }

  const last = own.at(-1);
  return {
    innings,
    battingTeam: last?.batting_team ?? null,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: runRate(runs, legalBalls),
    extras,
    batters: [...batters.values()]
      .sort((a, b) => a.order - b.order)
      .map(({ order, ...bat }) => ({
        ...bat,
        strikeRate: bat.balls ? Math.round((bat.runs / bat.balls) * 10000) / 100 : 0,
      })),
    bowlers: [...bowlers.values()].map((bowl) => ({
      ...bowl,
      overs: formatOvers(bowl.legalBalls),
      economy: runRate(bowl.runs, bowl.legalBalls),
    })),
    lastSeq: last?.seq ?? 0,
  };
}

// Total runs scored in one over (all deliveries, legal or not).
export function runsInOver(balls, innings, overNo) {
  return balls
    .filter((b) => b.innings === innings && b.over_no === overNo)
    .reduce((sum, b) => sum + ballTotal(b), 0);
}

// Full match view: one summary per innings that has started, plus the chase.
export function buildScorecard(balls) {
  const started = [...new Set(balls.map((b) => b.innings))].sort();
  const innings = started.map((i) => summarizeInnings(balls, i));
  const card = {
    innings,
    current: innings.at(-1) ?? null,
    lastSeq: balls.reduce((max, b) => Math.max(max, b.seq), 0),
    target: null,
  };
  if (innings.length === 2) {
    const chase = innings[1];
    card.target = innings[0].runs + 1;
    card.runsNeeded = Math.max(card.target - chase.runs, 0);
  }
  return card;
}
