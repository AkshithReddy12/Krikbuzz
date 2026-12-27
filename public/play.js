// Next-over predictions and the leaderboard.
import { call, logIn, onAccount, user } from './account.js';
import { $, el, matchApi, table } from './page.js';
import { count, nextOver, overName } from './state.js';

const BUCKETS = { '0-5': '0 to 5', '6-10': '6 to 10', '11+': '11 or more' };
const buttons = [...document.querySelectorAll('[data-bucket]')];
let last, target; // the last ball, and the over fans can predict now
let mine = [], board, sending = false;

const same = (a, b) => a.game === b.game && a.innings === b.innings && a.over === b.over;
const picked = () => target && mine.find((p) => same(p, target));
const isPast = (p) => last && (p.game - last.game || p.innings - last.innings || p.over - last.over) < 0;

function draw() {
  if (!target) return;
  const pick = picked();
  $('predict-title').textContent = `How many runs in ${overName(target, last)}?`;
  for (const b of buttons) {
    b.setAttribute('aria-pressed', b.dataset.bucket === pick?.bucket);
    b.setAttribute('aria-disabled', Boolean(pick) || sending); // not `disabled`, which would lose the keyboard's place
  }
  $('mine').replaceChildren(...mine.slice(0, 5).map((p) => el('li', {},
    el('span', { text: `${p.innings === 2 ? 'Chase, over' : 'Over'} ${p.over + 1}: ${BUCKETS[p.bucket]}` }), ' ',
    el('span', { text: p.points !== null ? count(p.points, 'point') : isPast(p) ? 'Not bowled' : 'Waiting' }))));
  $('mine-title').hidden = !mine.length;
  const rows = (board ?? []).filter((r, i) => i < 10 || r.userId === user()?.id);
  $('leaders').replaceChildren(rows.length
    ? table('Leaderboard', ['Fan', 'Points'], rows.map((r) => [`${r.rank}. ${r.name}`, r.userId === user()?.id ? 'You' : '', r.points]))
    : el('p', { text: board ? 'No predictions yet. Make the first one.' : 'The leaderboard shows here once you\'re connected.' }));
}

async function loadMine() {
  const id = user()?.id;
  const predictions = id ? (await call(`${matchApi}/predictions`)).predictions : [];
  if (user()?.id === id) mine = predictions; // or someone else logged in meanwhile
  draw();
}

export function onBall(ball, card, overs) {
  last = ball;
  target = nextOver(last, card, overs);
  draw();
}

// Sent after each scored over.
export function onLeaderboard(rows) {
  board = rows;
  const waiting = mine.filter((p) => p.points === null).length;
  draw();
  if (!waiting) return;
  loadMine().then(() => {
    const scored = mine.filter((p) => p.points !== null)[0];
    if (scored && mine.filter((p) => p.points === null).length < waiting) $('predict-note').textContent = `Over ${scored.over + 1} brought you ${count(scored.points, 'point')}.`;
  }).catch(() => {}); // the next over tries again
}

// Run on every connect, because a leaderboard may have been missed.
export async function refresh() {
  try {
    const [{ leaderboard }] = await Promise.all([call(`${matchApi}/leaderboard`), loadMine()]);
    board = leaderboard;
    draw();
  } catch { /* the next over brings a new one */ }
}

async function predict(bucket) {
  if (picked() || sending || !target) return;
  const { game, innings, over } = target; // what the fan saw, even if play moves on
  if (!user() && !await logIn(true)) return;
  const id = user().id;
  sending = true;
  draw();
  try {
    const { prediction } = await call(`${matchApi}/predictions`, { game, innings, over, bucket });
    if (user()?.id === id) { // or someone else logged in meanwhile
      mine = [prediction, ...mine.filter((p) => !same(p, prediction))];
      $('predict-note').textContent = `Saved: ${BUCKETS[bucket]} in ${overName(prediction, last)}.`;
    }
    refresh(); // puts a first-time fan on the leaderboard
  } catch (err) {
    $('predict-note').textContent = { locked: 'That over has started. Predict the next one.', already_predicted: 'You already predicted that over.', login_required: 'Log in again to predict.' }[err.message] ?? 'That didn\'t go through. Try again.';
    if (err.message === 'already_predicted') loadMine().catch(() => {});
  }
  sending = false;
  draw();
}
for (const b of buttons) b.onclick = () => predict(b.dataset.bucket);
onAccount(() => {
  mine = [];
  $('predict-note').textContent = user() ? `Playing as ${user().name}.` : '';
  loadMine().catch(() => {});
});
