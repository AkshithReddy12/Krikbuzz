// Commentary. Every ball has a ready-made line at once, built from its own facts.
// For wickets, fours and sixes, AI may replace that line a moment later.
//
// The AI never writes a number. It writes {score} or {batterRuns}, and we fill in
// the real value. A line with a number, or a name that isn't in this ball, is dropped.
import { query } from './db.js';
import { take } from './rate-limit.js';
import { buildScorecard } from './scorecard.js';
import { TEAMS } from './simulator/engine.js';

const EXTRAS = { wide: 'Wide', noball: 'No-ball', bye: 'Byes', legbye: 'Leg byes' };
const runs = (n) => (n === 1 ? '1 run' : `${n} runs`);

export function readyMadeLine(b) {
  const total = b.runs_bat + b.extras;
  const pick = (...lines) => lines[b.seq % lines.length];
  if (b.wicket_kind) return `${b.dismissed} is out, ${b.wicket_kind}!${total ? ` ${runs(total)} from the ball.` : ''}`;
  if (b.extra_type) return `${EXTRAS[b.extra_type]}, ${b.bowler} to ${b.batter}. ${runs(total)}.`;
  if (total === 6) return pick(`Six! ${b.batter} clears the rope off ${b.bowler}.`, `${b.batter} hits ${b.bowler} for six!`);
  if (total === 4) return pick(`Four! ${b.batter} finds the boundary off ${b.bowler}.`, `${b.batter} hits ${b.bowler} for four.`);
  if (total === 0) return pick(`No run, ${b.bowler} to ${b.batter}.`, `Dot ball from ${b.bowler}.`, `${b.batter} can't score off ${b.bowler}.`);
  return pick(`${b.batter} takes ${runs(total)} off ${b.bowler}.`, `${runs(total)} to ${b.batter}.`);
}

const isBigMoment = (b) => Boolean(b.wicket_kind) || b.runs_bat === 4 || b.runs_bat === 6;

// The values the AI may refer to, as they stood right after this ball.
export function ballFacts(b, gameBalls) {
  const { current, runsNeeded } = buildScorecard(gameBalls.filter((other) => other.seq <= b.seq));
  const batter = current.batters.find((p) => p.name === (b.dismissed ?? b.batter));
  const bowler = current.bowlers.find((p) => p.name === b.bowler);
  return {
    score: `${current.runs}/${current.wickets}`, overs: current.overs,
    batterRuns: batter.runs, batterBalls: batter.balls, bowlerWickets: bowler.wickets,
    ...(runsNeeded !== undefined && { runsNeeded }),
  };
}

const NUMBERS = /\p{N}|\b(zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|(twen|thir|for|fif|six|seven|eigh|nine)ty|hundred|century|ton|first|second|third|fourth|fifth|half|double|single|couple|pair|brace|dozen|triple|thousand|once|twice|thrice|hat-?trick|duck|maiden|maximum|one[- ](run|ball|over|wicket|more))(s|es)?\b/giu;
const DISMISSALS = /\b(bowled|caught|lbw|leg before|run out|stumped)\b/gi;

// Returns the finished line, or null if it says anything we can't vouch for.
export function checkLine(text, b, facts) {
  const line = text.replace(/\s+/g, ' ').trim();
  const allowed = { 4: ['four'], 6: ['six', 'maximum'] }[b.wicket_kind ? 0 : b.runs_bat] ?? [];
  const names = [b.batter, b.non_striker, b.bowler, b.dismissed, b.batting_team].join(' ').split(' ');
  const words = line.replace(/\{\w+\}/g, '');
  const wrong = line.length > 200 || /[{}<>*_#]/.test(words)
    || words.match(NUMBERS)?.some((n) => !allowed.includes(n.toLowerCase()))
    || words.match(DISMISSALS)?.some((kind) => kind.toLowerCase() !== b.wicket_kind)
    // Any other player, or any capitalised word inside a sentence, is a made-up name.
    || Object.values(TEAMS).flat().join(' ').split(' ').some((n) => !names.includes(n) && new RegExp(`\\b${n}\\b`).test(words))
    || words.match(/(?<=[^.!?\s]\s+)[A-Z][a-z]+/g)?.some((n) => !names.includes(n))
    || line.match(/\{\w+\}/g)?.some((slot) => !Object.hasOwn(facts, slot.slice(1, -1)));
  return wrong ? null : line.replace(/\{(\w+)\}/g, (_, key) => facts[key]);
}

const SYSTEM = `You are a lively cricket commentator. Write one sentence of at most 25 words about the ball described.
Never write a number, as digits or as a word. To mention one, write its placeholder, such as {score}, exactly as listed.
Only name the players given. Don't mention fielders, where the ball went, records, or anything else you weren't told.
Reply with the sentence only.`;

const describe = (b, facts) => `${b.wicket_kind ? `WICKET: ${b.dismissed} is out, ${b.wicket_kind}` : `${b.batter} hits a ${b.runs_bat === 6 ? 'SIX' : 'FOUR'}`}
Batter: ${b.batter} (${b.batting_team}). Bowler: ${b.bowler}.
Placeholders after this ball: ${Object.entries(facts).map(([key, value]) => `{${key}} is ${value}`).join(', ')}.
batterRuns and batterBalls are ${b.dismissed ?? b.batter}'s.`;

// Gemini's free tier allows about 15 requests a minute and 500 a day, so
// commentary keeps to part of that and leaves the rest for "Ask the match".
export function createCommentator({ ask, onLine, isWatched = () => true, perMinute = 8, perDay = 250 }) {
  let busy = false;
  // Never awaited by the match, and never throws.
  return async function comment(b) {
    if (busy || !isBigMoment(b) || !isWatched(b.match_id)) return;
    busy = true;
    try {
      if ((await take([['ai-commentary-minute', perMinute]], 60)).retryAfter) return;
      if ((await take([['ai-commentary-day', perDay]], 86_400)).retryAfter) return;
      const { rows } = await query('SELECT * FROM balls WHERE match_id = $1 AND game = $2 AND seq <= $3', [b.match_id, b.game, b.seq]);
      const facts = ballFacts(b, rows);
      const reply = await ask({ system: SYSTEM, prompt: describe(b, facts) });
      const text = reply && checkLine(reply, b, facts);
      if (!text) return;
      await query(
        `INSERT INTO commentary (match_id, seq, text, source) VALUES ($1, $2, $3, 'llm') ON CONFLICT DO NOTHING`,
        [b.match_id, b.seq, text],
      );
      onLine(b.match_id, { type: 'commentary', seq: b.seq, text });
    } catch (err) {
      console.error('commentary failed:', err.message);
    } finally {
      busy = false;
    }
  };
}
