// Pure cricket ball generator. State is rebuilt by replaying stored balls
// through applyBall, so a restarted (or newly elected) simulator resumes the
// match exactly where it stopped.

export const TEAMS = {
  'Krikbuzz XI': ['Arjun Rao', 'Vikram Shah', 'Rohan Iyer', 'Kabir Das', 'Dev Malhotra', 'Neel Joshi',
    'Imran Qureshi', 'Sahil Bhat', 'Aman Gill', 'Tariq Khan', 'Yash Pillai'],
  'Simulator XI': ['Leo Grant', 'Sam Okafor', 'Ravi Menon', 'Owen Pike', 'Finn Walsh', 'Jai Kapoor',
    'Zaid Mirza', 'Hugo Lane', 'Marc Duval', 'Ben Cole', 'Ash Reddy'],
};
const WICKET_KINDS = ['bowled', 'caught', 'caught', 'lbw', 'run out', 'stumped'];

// Relative weights for one delivery's outcome.
const OUTCOMES = [
  ['dot', 33], ['1', 30], ['2', 9], ['3', 2], ['4', 11], ['6', 5],
  ['wicket', 4.5], ['wide', 3], ['noball', 1], ['bye', 1], ['legbye', 1.5],
];
const TOTAL_WEIGHT = OUTCOMES.reduce((s, [, w]) => s + w, 0);

// Small seeded PRNG so tests are deterministic.
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function startInnings(match, innings, target = null) {
  const battingTeam = innings === 1 ? match.team_a : match.team_b;
  const order = TEAMS[battingTeam];
  return {
    innings, battingTeam, fieldingTeam: innings === 1 ? match.team_b : match.team_a,
    runs: 0, wickets: 0, legalBalls: 0, ballsThisOver: 0,
    striker: order[0], nonStriker: order[1], nextBatter: 2, target,
  };
}

// 'live', 'innings' (innings 1 just finished) or 'match' (the game finished).
export function inningsStatus(state, oversPerInnings) {
  const chased = state.target !== null && state.runs >= state.target;
  const done = chased || state.wickets >= 10 || state.legalBalls >= oversPerInnings * 6;
  if (!done) return 'live';
  return state.innings === 2 ? 'match' : 'innings';
}

export function generateBall(state, rng) {
  let roll = rng() * TOTAL_WEIGHT;
  const [outcome] = OUTCOMES.find(([, w]) => (roll -= w) < 0) ?? OUTCOMES[0];
  const bowlers = TEAMS[state.fieldingTeam].slice(6);
  const ball = {
    innings: state.innings,
    over_no: Math.floor(state.legalBalls / 6),
    ball_in_over: state.ballsThisOver + 1,
    batting_team: state.battingTeam,
    batter: state.striker,
    non_striker: state.nonStriker,
    bowler: bowlers[Math.floor(state.legalBalls / 6) % bowlers.length],
    runs_bat: 0, extras: 0, extra_type: null, is_legal: true, wicket_kind: null, dismissed: null,
  };
  if (/^\d$/.test(outcome)) ball.runs_bat = Number(outcome);
  else if (outcome === 'wicket') {
    ball.wicket_kind = WICKET_KINDS[Math.floor(rng() * WICKET_KINDS.length)];
    ball.dismissed = state.striker;
  } else if (outcome === 'wide' || outcome === 'noball') {
    ball.extra_type = outcome;
    ball.extras = 1;
    ball.is_legal = false;
  } else if (outcome === 'bye' || outcome === 'legbye') {
    ball.extra_type = outcome;
    ball.extras = 1 + Math.floor(rng() * 2);
  }
  return ball;
}

// Advances state by one stored ball. Never mutates its input.
export function applyBall(state, ball) {
  const s = { ...state };
  s.runs += ball.runs_bat + ball.extras;
  s.ballsThisOver += 1;
  if (ball.is_legal) s.legalBalls += 1;
  // Runs actually run (bat or byes) swap ends when odd; the wide/no-ball penalty doesn't.
  const ran = ball.runs_bat + (ball.extra_type === 'bye' || ball.extra_type === 'legbye' ? ball.extras : 0);
  if (ran % 2 === 1) [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
  if (ball.wicket_kind) {
    s.wickets += 1;
    const incoming = TEAMS[s.battingTeam][s.nextBatter] ?? null;
    s.nextBatter += 1;
    if (ball.dismissed === s.striker) s.striker = incoming;
    else s.nonStriker = incoming;
  }
  if (ball.is_legal && s.legalBalls % 6 === 0) {
    [s.striker, s.nonStriker] = [s.nonStriker, s.striker];
    s.ballsThisOver = 0;
  }
  return s;
}

// Moves to the next innings (or a fresh match) when the current one is done.
export function advance(state, match) {
  const status = inningsStatus(state, match.overs_per_innings);
  if (status === 'innings') return { state: startInnings(match, 2, state.runs + 1), status };
  if (status === 'match') return { state: startInnings(match, 1), status };
  return { state, status };
}

// Rebuilds { state, status } from the stored balls of one game.
export function stateFromBalls(match, balls) {
  let state = startInnings(match, 1);
  for (const ball of [...balls].sort((a, b) => a.seq - b.seq)) {
    if (ball.innings !== state.innings) state = startInnings(match, ball.innings, state.runs + 1);
    state = applyBall(state, ball);
  }
  return advance(state, match);
}
