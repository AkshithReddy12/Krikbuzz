// A headline and 3 highlights for each finished innings. Our code writes every
// highlight from the stored balls, so each one is true. AI picks the 3 that tell the
// story best and adds a few words of colour. Without AI, the first 3 are used.
import { result } from './ask.js';
import { checkWords } from './commentary.js';
import { query } from './db.js';
import { take } from './rate-limit.js';
import { ballTotal, buildScorecard } from './scorecard.js';

const s = (n, thing) => `${n} ${thing}${n === 1 ? '' : 's'}`;
const sum = (balls) => balls.reduce((total, b) => total + ballTotal(b), 0);
const wicketsIn = (balls) => balls.filter((b) => b.wicket_kind).length;
const byMost = (items, value) => [...items].sort((a, b) => value(b) - value(a));
// Adds "the most in the innings" only when nobody else has as many.
const most = (sorted, value) => (sorted[1] && value(sorted[1]) === value(sorted[0]) ? '' : ', the most in the innings');

// Runs added between one wicket and the next.
function partnerships(balls) {
  const all = [{ runs: 0 }];
  for (const b of balls) {
    const now = all.at(-1);
    now.pair ??= `${b.batter} and ${b.non_striker}`;
    now.runs += ballTotal(b);
    if (b.wicket_kind) all.push({ runs: 0 });
  }
  return all.filter((p) => p.pair);
}

// Everything worth saying about one innings, best first. `balls` are that innings' only.
export function highlightsOf(card, balls, oversPerInnings) {
  const team = card.battingTeam;
  const batters = byMost(card.batters, (p) => p.runs);
  const bowlers = byMost(card.bowlers, (p) => p.wickets * 1000 - p.runs);
  const overs = byMost([...Map.groupBy(balls, (b) => b.over_no).values()], sum);
  const pairs = byMost(partnerships(balls), (p) => p.runs);
  const [top] = batters, [best] = bowlers;
  const quick = byMost(card.batters.filter((p) => p !== top && p.balls >= 8 && p.strikeRate >= 150), (p) => p.strikeRate)[0];
  const tight = card.bowlers.filter((p) => p !== best && p.legalBalls >= 12 && p.economy <= 6).sort((a, b) => a.economy - b.economy)[0];
  const [fours, sixes] = ['fours', 'sixes'].map((key) => card.batters.reduce((n, p) => n + p[key], 0));
  const early = balls.filter((b) => b.over_no < 6), late = balls.filter((b) => b.over_no >= oversPerInnings - 5);
  const extras = Object.values(card.extras).reduce((a, b) => a + b);
  return [
    top.runs && `${top.name} made ${s(top.runs, 'run')} off ${s(top.balls, 'ball')}${most(batters, (p) => p.runs)}.`,
    best.wickets && `${best.name} took ${s(best.wickets, 'wicket')} for ${s(best.runs, 'run')} in ${best.overs} overs.`,
    `Over ${overs[0][0].over_no + 1}, bowled by ${overs[0][0].bowler}, went for ${s(sum(overs[0]), 'run')}${most(overs, sum)}.`,
    pairs[0].runs && `${pairs[0].pair} put on ${s(pairs[0].runs, 'run')} together${most(pairs, (p) => p.runs)}.`,
    quick && `${quick.name} hit ${s(quick.runs, 'run')} off only ${quick.balls} balls.`,
    tight && `${tight.name} gave away only ${s(tight.runs, 'run')} in ${tight.overs} overs.`,
    fours + sixes && `${team} hit ${s(fours, 'four')} and ${sixes === 1 ? '1 six' : `${sixes} sixes`}, worth ${fours * 4 + sixes * 6} runs.`,
    card.legalBalls > 36 && `${team} were ${sum(early)}/${wicketsIn(early)} after 6 overs.`,
    oversPerInnings > 10 && card.legalBalls === oversPerInnings * 6 && `The last 5 overs brought ${s(sum(late), 'run')} and ${s(wicketsIn(late), 'wicket')}.`,
    `${s(extras, 'run')} came from extras.`,
    `${team} lost ${s(card.wickets, 'wicket')}.`,
  ].filter(Boolean);
}

function readyMade(match, balls, innings) {
  const card = buildScorecard(balls.filter((b) => b.innings <= innings));
  const own = card.current;
  const score = `${own.battingTeam} made ${own.runs}/${own.wickets} in ${own.overs} overs.`;
  return {
    game: balls[0].game, innings, battingTeam: own.battingTeam,
    headline: innings === 2 ? `${result(card, match)} ${score}` : score,
    facts: highlightsOf(own, balls.filter((b) => b.innings === innings), match.overs_per_innings),
  };
}

const publicSummary = ({ facts, ...summary }) => ({ ...summary, highlights: summary.highlights ?? facts.slice(0, 3) });
const ballsOf = async (match, game) => (await query('SELECT * FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq', [match.id, game])).rows;

// This game's finished innings and the last game's, newest first.
export async function summaries(match) {
  const { rows: stored } = await query('SELECT * FROM innings_summaries WHERE match_id = $1 AND game >= $2::int - 1', [match.id, match.game]);
  const found = [];
  for (const game of [match.game, match.game - 1]) {
    const balls = await ballsOf(match, game);
    for (const innings of [2, 1]) {
      const card = balls.some((b) => b.innings === innings) && buildScorecard(balls.filter((b) => b.innings <= innings));
      if (!card) continue;
      const { wickets, legalBalls } = card.current;
      const done = game < match.game || balls.at(-1).innings > innings || wickets >= 10 || legalBalls >= match.overs_per_innings * 6 || card.runsNeeded === 0;
      const ai = stored.find((row) => row.game === game && row.innings === innings);
      if (done) found.push(publicSummary({ ...readyMade(match, balls, innings), ...(ai && { headline: ai.headline, highlights: ai.highlights }) }));
    }
  }
  return found;
}

const SYSTEM = `You write the summary of a cricket innings. From the numbered facts, pick the 3 that together tell the story best, most important first.
Avoid two facts that say nearly the same. Then write one lively phrase of 4 to 10 words, using only words from the list. A phrase with any other word is thrown away.
Reply with JSON only, such as {"highlights":[4,1,7],"phrase":"What a gripping contest!"}`;

export function readPick(reply, facts, words) {
  let pick;
  try { pick = JSON.parse(reply.match(/\{[^{}]*\}/)[0]); } catch { return null; }
  const { highlights: h, phrase } = pick;
  if (!Array.isArray(h) || h.length !== 3 || new Set(h).size !== 3 || !h.every((n) => Number.isInteger(n) && facts[n - 1])) return null;
  return { highlights: h.map((n) => facts[n - 1]), colour: typeof phrase === 'string' ? checkWords(phrase, words) : null };
}

// Gemini's free tier is reported to allow about 15 requests a minute, shared with the other AI features.
export function createSummarizer({ ask, onSummary, isWatched = () => true, words, perMinute = 1, perDay = 40 }) {
  // Called for the last ball of an innings. Never awaited by the match, and never throws.
  return async function summarize(ball) {
    try {
      const { rows: [match] } = await query('SELECT * FROM matches WHERE id = $1', [ball.match_id]);
      const summary = readyMade(match, await ballsOf(match, ball.game), ball.innings);
      const allowed = isWatched(match.id) && !(await take([['ai-summary-minute', perMinute]], 60)).retryAfter
        && !(await take([['ai-summary-day', perDay]], 86_400)).retryAfter;
      const prompt = [`Result: ${summary.headline}`, `Words: ${[...words].join(' ')}`, 'Facts:', ...summary.facts.map((fact, i) => `${i + 1}: ${fact}`)].join('\n');
      const pick = allowed && readPick(await ask({ system: SYSTEM, prompt }) ?? '', summary.facts, words);
      if (pick) {
        summary.highlights = pick.highlights;
        if (pick.colour) summary.headline += ` ${pick.colour}`;
        await query('INSERT INTO innings_summaries (match_id, game, innings, headline, highlights) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING',
          [match.id, summary.game, summary.innings, summary.headline, summary.highlights]);
      }
      onSummary(match.id, { type: 'summary', summary: publicSummary(summary) });
    } catch (err) {
      console.error('summary failed:', err.message);
    }
  };
}
