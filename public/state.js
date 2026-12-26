// What the page works out from the balls it has received. No page access here, so it is tested with Node.

// The scorecard code is shared with the server, which uses database column names.
export const toRow = (b) => ({
  seq: b.seq, innings: b.innings, over_no: b.over, batting_team: b.battingTeam, batter: b.batter, non_striker: b.nonStriker, bowler: b.bowler,
  runs_bat: b.runsBat, extras: b.extras, extra_type: b.extraType, is_legal: b.isLegal, wicket_kind: b.wicketKind, dismissed: b.dismissed,
});

// Adds a ball in place. Returns false for a repeat, and 'game' when it starts a new game, which clears the old one.
export function addBall(balls, ball) {
  const last = balls.at(-1);
  if (last && ball.seq <= last.seq) return false;
  const newGame = Boolean(last && ball.game !== last.game);
  if (newGame) balls.length = 0;
  balls.push(ball);
  return newGame ? 'game' : true;
}

// The short mark for a ball, as in a scorer's book.
export function mark(b) {
  if (b.wicketKind) return { text: 'W', kind: 'wicket' };
  const short = { wide: 'wd', noball: 'nb', bye: 'b', legbye: 'lb' }[b.extraType];
  if (short) return { text: `${b.runs > 1 ? b.runs : ''}${short}`, kind: 'extra' };
  return { text: b.runs ? String(b.runs) : '•', kind: { 4: 'four', 6: 'six' }[b.runsBat] ?? 'plain' };
}

export const count = (n, thing) => `${n} ${thing}${n === 1 ? '' : 's'}`;

const isDone = ({ current: now, runsNeeded: need }, overs) => now.wickets >= 10 || now.legalBalls >= overs * 6 || need === 0;

// The first over that hasn't started: in this innings, else the chase, else the next game.
export function nextOver({ game, innings, over }, card, overs) {
  if (over + 1 < overs && !isDone(card, overs)) return { game, innings, over: over + 1 };
  return innings === 1 ? { game, innings: 2, over: 0 } : { game: game + 1, innings: 1, over: 0 };
}

export function overName(o, last) {
  const part = o.game > last.game ? ' of the next game' : o.innings > last.innings ? ' of the chase' : '';
  return `over ${o.over + 1}${part}`;
}

// One line on where the game stands.
export function gameState(card, oversPerInnings) {
  const { current: now, runsNeeded: need, innings } = card;
  const left = oversPerInnings * 6 - now.legalBalls;
  const done = now.wickets >= 10 || left <= 0;
  if (innings.length < 2) return done ? `${now.battingTeam} finished on ${now.runs}. The chase is next.` : `Scoring at ${now.runRate} an over`;
  if (need === 0) return `${now.battingTeam} won by ${count(10 - now.wickets, 'wicket')}`;
  if (done) return need === 1 ? 'The game was a tie' : `${innings[0].battingTeam} won by ${count(need - 1, 'run')}`;
  return `Need ${count(need, 'run')} from ${count(left, 'ball')} to win`;
}

// Where a feed item goes. An innings summary (no `over`) comes after all its overs.
export const feedOrder = ({ game, innings, over = 999 }) => (game * 10 + innings) * 1000 + over;

// Puts a node in a list that has the newest first, even when it arrives late.
export function insertNewest(list, node) {
  const older = [...list.children].find((n) => Number(n.dataset.order) <= Number(node.dataset.order));
  list.insertBefore(node, older ?? null);
}
