// Commentary. Every ball has a ready-made line at once, built from its own facts.
// After each over, AI adds a few words of colour to each ball's line.
//
// The AI can't state a fact, true or false: our code writes every name, number and
// result, and the AI's words must all be on a list that has none of those.
import { query } from './db.js';
import { take } from './rate-limit.js';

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

// Words the AI may use for any ball, and for each kind of ball. When adding one,
// check that no mix of words can state a number, a name, a record or another result.
const ANY = `a an and the this that what how is it so such just pure real here oh wow yes goodness watch look
  love loves crowd fans noise energy drama tension theatre cricket moment brilliant superb wonderful exciting entertaining`;
const BATTING = `shot stroke timing power class clean crisp sweet sweetly timed struck glorious stunning bold fearless
  confident elegant authority cheers roar boundary with from bat off`;
const COLOUR = {
  six: `${BATTING} huge massive mighty monster enormous sails soars flies launched`,
  four: `${BATTING} races speeds rope fence to`,
  wicket: 'breakthrough huge key crucial vital big celebrations celebrate delight delighted joy gone for',
  extra: 'untidy loose gift extra bonus wasteful messy careless frustrating costly',
  dot: 'tight accurate disciplined bowling bowler pressure builds building control quiet nothing precise',
  runs: 'sensible smart neat tidy placement busy running soft hands touch calm composed good batting with from',
};
const wordsOf = (text) => text.toLowerCase().match(/[a-z']+/g) ?? [];
// Only opinion, so it can't be wrong about who played well.
export const SUMMARY_WORDS = new Set(wordsOf(`${ANY} innings contest spectacle entertainment action skill gripping absorbing lively of with full`));
const ALLOWED = Object.fromEntries(Object.entries(COLOUR).map(([kind, words]) => [kind, new Set(wordsOf(`${ANY} ${words}`))]));

export const kindOf = (b) => (b.wicket_kind && 'wicket') || (b.extra_type && 'extra')
  || { 0: 'dot', 4: 'four', 6: 'six' }[b.runs_bat] || 'runs';

// Returns the AI's words, or null if any of them isn't on the list.
export function checkWords(text, allowed) {
  const colour = text.trim();
  const words = wordsOf(colour);
  const ok = /^[a-z' ,.!-]{1,90}$/i.test(colour) && words.length > 1 && words.every((word) => allowed.has(word));
  return ok ? colour[0].toUpperCase() + colour.slice(1).replace(/[^.!]$/, '$&.') : null;
}

export const checkColour = (text, b) => checkWords(text, ALLOWED[kindOf(b)]);

const SYSTEM = `You add colour to cricket commentary. For each numbered ball, write one lively phrase of 3 to 10 words.
Use only words from the list for that kind of ball or the list for any ball. A phrase with any other word is thrown away.
Never repeat a phrase. Reply with one line per ball, such as "1: What a glorious shot, pure timing!"`;

function describe(balls) {
  const kinds = [...new Set(balls.map(kindOf))];
  return [`Any ball: ${wordsOf(ANY).join(' ')}`, ...kinds.map((kind) => `${kind}: ${wordsOf(COLOUR[kind]).join(' ')}`),
    'The balls:', ...balls.map((b, i) => `${i + 1}: ${kindOf(b)}. ${readyMadeLine(b)}`)].join('\n');
}

// One request covers an over. Gemini's free tier is reported to allow about 500
// requests a day, shared with chat and "Ask the match". An over takes about 15 seconds.
export function createCommentator({ ask, onLine, isWatched = () => true, perMinute = 4, perDay = 130 }) {
  let busy = false;
  // Called for every ball. Never awaited by the match, and never throws.
  return async function comment(b) {
    if (busy || b.ball_in_over !== 1 || !isWatched(b.match_id)) return;
    busy = true;
    try {
      // The over before this ball, even if the innings ended partway through it.
      const { rows } = await query(
        `SELECT b.* FROM balls b JOIN balls last ON last.match_id = $1 AND last.seq = $2::int - 1
         WHERE b.match_id = $1 AND (b.game, b.innings, b.over_no) = (last.game, last.innings, last.over_no) ORDER BY b.seq`,
        [b.match_id, b.seq],
      );
      if (!rows.length) return;
      if ((await take([['ai-commentary-minute', perMinute]], 60)).retryAfter) return;
      if ((await take([['ai-commentary-day', perDay]], 86_400)).retryAfter) return;
      const reply = await ask({ system: SYSTEM, prompt: describe(rows) });
      for (const [, number, words] of (reply ?? '').matchAll(/^\s*(\d+)[:.)]\s*(.+)$/gm)) {
        const ball = rows[number - 1];
        const colour = ball && checkColour(words, ball);
        if (!colour) continue;
        const { rows: [stored] } = await query(
          `INSERT INTO commentary (match_id, seq, text, source) VALUES ($1, $2, $3, 'llm') ON CONFLICT DO NOTHING RETURNING seq, text`,
          [ball.match_id, ball.seq, `${readyMadeLine(ball)} ${colour}`],
        );
        if (stored) onLine(ball.match_id, { type: 'commentary', ...stored });
      }
    } catch (err) {
      console.error('commentary failed:', err.message);
    } finally {
      busy = false;
    }
  };
}
