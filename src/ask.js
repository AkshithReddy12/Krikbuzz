// "Ask the match". A question becomes a topic, such as "player: Arjun Rao", and our
// code answers that topic from the stored balls, so every number is real. A question
// that fits no topic is refused.
import { readyMadeLine } from './commentary.js';
import { gameBalls } from './matches.js';
import { buildScorecard, runRate, runsInOver } from './scorecard.js';
import { TEAMS } from './simulator/engine.js';

const count = (n, thing) => `${n} ${thing}${n === 1 ? '' : thing === 'six' ? 'es' : 's'}`;
const list = (items) => [items.slice(0, -1).join('; '), items.at(-1)].filter(Boolean).join(' and ');
// Everyone who shares the best value.
const best = (people, value) => people.filter((p) => value(p) === Math.max(...people.map(value)));

// One entry per topic, described by `about`. A question fits if it matches `needs`, and every
// other word in it is in `words` or COMMON.
const COMMON = 'who whos what whats which is are was were the a an in this match game of for has have had did does do how many much now so far right current currently please tell me show by at innings';
const TOPICS = {
  score: {
    about: 'the score or total of one or both teams', needs: /^(?!.*\bwho).*\b(scored?|total)\b/, words: 'score scored total runs made latest live',
    answer: ({ innings }) => innings.map((i) => `${i.battingTeam}: ${i.runs}/${i.wickets} in ${i.overs} overs.`).join(' '),
  },
  top_scorer: {
    about: 'who has the most runs', needs: /\b(top|highest|leading|best|most)\b.*\b(scorer|scored|runs|batter|batsman)\b/, words: 'top highest leading best most scorer scored runs batter batsman',
    answer({ innings, scope }) {
      const top = best(innings.flatMap((i) => i.batters), (p) => p.runs);
      if (!top[0].runs) return `Nobody has scored a run off the bat yet ${scope}.`;
      return `Most runs ${scope}: ${list(top.map((p) => `${p.name}, ${p.runs} off ${count(p.balls, 'ball')}`))}.`;
    },
  },
  top_bowler: {
    about: 'who has the most wickets or the best bowling', needs: /\b(top|best|leading|most|highest)\b.*\b(bowler|bowling|wickets?)\b/, words: 'top best leading most highest bowler bowling wicket wickets taker taken took',
    bowling: true,
    answer({ innings, scope }) {
      const top = best(best(innings.flatMap((i) => i.bowlers), (p) => p.wickets), (p) => -p.runs);
      if (!top[0].wickets) return `No bowler has taken a wicket yet ${scope}.`;
      return `Best bowling ${scope}: ${list(top.map((p) => `${p.name}, ${count(p.wickets, 'wicket')} for ${count(p.runs, 'run')} in ${p.overs} overs`))}.`;
    },
  },
  player: {
    about: "one player's batting and bowling: runs, balls, fours, sixes, strike rate, wickets, or if they are out (set player)",
    words: 'score scored runs made hit balls faced fours sixes strike rate out batting bowling doing wickets wicket taken took figures economy conceded',
    answer({ card, player }) {
      const [bat, bowl] = ['batters', 'bowlers'].map((role) => card.innings.flatMap((i) => i[role]).find((p) => p.name === player));
      const parts = [
        bat && `${bat.runs} off ${count(bat.balls, 'ball')} (${count(bat.fours, 'four')}, ${count(bat.sixes, 'six')}, strike rate ${bat.strikeRate}), ${bat.out ? `out ${bat.dismissal}` : 'not out'}`,
        bowl && `${count(bowl.wickets, 'wicket')} for ${count(bowl.runs, 'run')} in ${bowl.overs} overs`,
      ].filter(Boolean);
      return parts.length ? `${player} in this game: ${parts.join('; ')}.` : `${player} hasn't batted or bowled yet in this game.`;
    },
  },
  chase: {
    about: 'the target, runs needed, balls left, run rate or required rate', needs: /\b(target|needs?|needed|required|chase|chasing|run rate)\b/, words: 'target need needs needed required runs run rate to win balls left chase chasing more',
    answer({ card, match }) {
      const { current } = card;
      const rate = `${current.battingTeam} are scoring at ${current.runRate} an over.`;
      if (!card.target) return `There is no target yet, because the first innings is still on. ${rate}`;
      const left = match.overs_per_innings * 6 - current.legalBalls;
      if (!card.runsNeeded || !left || current.wickets >= 10) return result(card, match);
      return `${current.battingTeam} need ${count(card.runsNeeded, 'run')} from ${count(left, 'ball')}, which is ${runRate(card.runsNeeded, left)} an over. The target is ${card.target}. ${rate}`;
    },
  },
  result: {
    about: 'who has won or is winning now (not who will win)', needs: /\b(won|winning|winner|result)\b/, words: 'won winning winner result',
    answer: ({ card, match }) => result(card, match),
  },
  wickets: {
    about: 'how many wickets have fallen, who is out and how', needs: /\b(wickets?|out)\b/, words: 'wicket wickets fallen fell lost down out got',
    answer: ({ innings }) => innings.map((i) => {
      const out = i.batters.filter((p) => p.out).map((p) => `${p.name} (${p.dismissal})`);
      return out.length ? `${i.battingTeam} have lost ${count(i.wickets, 'wicket')}: ${list(out)}.` : `${i.battingTeam} haven't lost a wicket.`;
    }).join(' '),
  },
  last_wicket: {
    about: 'the most recent wicket', needs: /\b(last|latest) (wicket|out)\b/, words: 'last latest wicket out',
    answer({ balls }) {
      const b = balls.findLast((ball) => ball.wicket_kind);
      return b ? `The last wicket was ${b.dismissed}, ${b.wicket_kind}, in over ${b.over_no + 1} of the ${b.batting_team} innings. ${b.bowler} was bowling.` : 'No wicket has fallen yet in this game.';
    },
  },
  boundaries: {
    about: 'how many fours and sixes, and who hit the most', needs: /\b(sixes|fours|boundaries)\b/, words: 'sixes fours boundaries hit most',
    answer({ innings, scope }) {
      const batters = innings.flatMap((i) => i.batters);
      return ['six', 'four'].map((kind) => {
        const key = { six: 'sixes', four: 'fours' }[kind];
        const total = batters.reduce((sum, p) => sum + p[key], 0);
        return `${count(total, kind)} ${scope}${total ? `, most by ${list(best(batters, (p) => p[key]).map((p) => p.name))} (${best(batters, (p) => p[key])[0][key]})` : ''}.`;
      }).join(' ');
    },
  },
  extras: {
    about: 'wides, no-balls, byes and leg byes', needs: /\b(extras|wides|noballs|byes)\b/, words: 'extras wides noballs byes given bowled',
    answer: ({ innings }) => innings.map(({ battingTeam, extras: e }) => `Extras in the ${battingTeam} innings: ${count(e.wide + e.noball + e.bye + e.legbye, 'run')} (wides ${e.wide}, no-balls ${e.noball}, byes ${e.bye}, leg byes ${e.legbye}).`).join(' '),
  },
  over: {
    about: 'runs and wickets in one numbered over (set over, counting from 1)', needs: /\bover\b/, words: 'over runs scored came happened from',
    answer({ innings, balls, over, match }) {
      if (over > match.overs_per_innings) return `Each innings has only ${match.overs_per_innings} overs.`;
      const own = balls.filter((b) => b.innings === innings.at(-1).innings && b.over_no === over - 1);
      const name = `ver ${over} of the ${innings.at(-1).battingTeam} innings`;
      if (!own.length) return `O${name} hasn't been bowled.`;
      return `O${name}: ${count(runsInOver(balls, own[0].innings, over - 1), 'run')} and ${count(own.filter((b) => b.wicket_kind).length, 'wicket')} from ${count(own.length, 'ball')}, bowled by ${own[0].bowler}.`;
    },
  },
  last_ball: {
    about: 'the last ball, or who is batting or bowling now', needs: /\b(last ball|happened|batting|bowling|crease|strike|facing)\b/, words: 'last ball just happened batting bowling crease on strike facing',
    answer: ({ balls }) => `The last ball: ${readyMadeLine(balls.at(-1))} ${balls.at(-1).bowler} bowled it to ${balls.at(-1).batter}, with ${balls.at(-1).non_striker} at the other end.`,
  },
};

// Topics where a team or innings in the question changes nothing.
const WHOLE_GAME = new Set(['player', 'chase', 'result', 'last_wicket', 'last_ball']);

function result(card, match) {
  const [first, second] = card.innings;
  const over = second && (!card.runsNeeded || second.wickets >= 10 || second.legalBalls >= match.overs_per_innings * 6);
  if (!over) return `There is no result yet. ${TOPICS.score.answer({ innings: card.innings })}`;
  if (!card.runsNeeded) return `${second.battingTeam} won by ${count(10 - second.wickets, 'wicket')}.`;
  return card.runsNeeded === 1 ? 'The game was a tie.' : `${first.battingTeam} won by ${count(card.runsNeeded - 1, 'run')}.`;
}

const REFUSAL = 'I can only answer from this game\'s ball-by-ball data, and it doesn\'t cover that. Try "Who is the top scorer?", "What is the score?" or "How many runs came from over 3?"';

const playersOf = (match) => [match.team_a, match.team_b].flatMap((team) => TEAMS[team] ?? []);

// Recognises plain questions, and only when it understands every word.
export function readQuestion(question, match) {
  let text = ` ${question.toLowerCase().replace(/['’]s\b/g, '').replace(/no[- ]balls/g, 'noballs').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const found = { players: new Set(), teams: new Set() };
  const cut = (phrase, onFound) => { if (text.includes(` ${phrase} `)) { text = text.replaceAll(` ${phrase} `, ' '); onFound(); } };
  for (const name of playersOf(match)) for (const part of [name, ...name.split(' ')]) cut(part.toLowerCase(), () => found.players.add(name));
  for (const team of [match.team_a, match.team_b]) for (const part of [team, team.split(' ')[0]]) cut(part.toLowerCase(), () => found.teams.add(team));
  const query = {};
  text = text.replace(/ (first|1st|second|2nd) innings /, (_, n) => { query.innings = /1|f/.test(n) ? 1 : 2; return ' '; })
    .replace(/ over (\d{1,3}) | (\d{1,3})(?:st|nd|rd|th) over /, (_, a, b) => { query.over = Number(a ?? b); return ' over '; });
  if (found.players.size > 1 || found.teams.size > 1) return null;
  [query.player] = found.players;
  [query.team] = found.teams;
  const words = text.trim().split(' ');
  const fits = ([topic, { needs, words: own }]) => (query.player ? topic === 'player' : needs?.test(text))
    && (topic === 'over') === (query.over !== undefined) && words.every((w) => `${COMMON} ${own}`.split(' ').includes(w));
  const topic = Object.entries(TOPICS).find(fits)?.[0];
  return topic ? { topic, ...query } : null;
}

export function answerTopic({ topic, player, team, innings: number, over }, match, balls) {
  if (!balls.length) return 'No ball has been bowled in this game yet.';
  const card = buildScorecard(balls);
  const { answer, bowling } = TOPICS[topic];
  // For a bowling question, a team's figures are in the other team's innings.
  const innings = WHOLE_GAME.has(topic) ? card.innings : card.innings.filter((i) => (!number || i.innings === number) && (!team || (i.battingTeam === team) !== Boolean(bowling)));
  if (!innings.length) return `${team ? `${team} haven't ${bowling ? 'bowled' : 'batted'}` : 'That innings hasn\'t started'} yet in this game.`;
  // Says which part of the game was asked about, so the best of one innings isn't called the best of the game.
  const scope = innings.length === card.innings.length ? 'in this game' : `in the ${innings[0].battingTeam} innings`;
  return answer({ card, innings, scope, balls, match, player, over });
}

export async function askMatch(match, question) {
  const query = readQuestion(question, match);
  return query ? answerTopic(query, match, await gameBalls(match)) : REFUSAL;
}
