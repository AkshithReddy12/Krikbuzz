import * as play from './play.js';
import { $, el, matchApi, matchId, table } from './page.js';
import { buildScorecard } from './scorecard.js';
import { addBall, count, feedOrder, gameState, insertNewest, mark, toRow } from './state.js';
import * as talk from './talk.js';

const balls = []; // the current game
let match, socket, lastHeard, retryMs, drawing, refreshing, connected, loading;
const savedKey = `match-v1-${matchId}`; // raise the number when a ball's fields change, so old copies are ignored

function setPlates(id, value) {
  const old = $(id).textContent.padStart(value.length);
  $(id).replaceChildren(...[...value].map((c, i) => el('b', { text: c, className: c === '.' ? 'point' : old.trim() && old[i] !== c ? 'new' : '' })));
}

const markOf = (ball) => { const m = mark(ball); return el('span', { className: `mark ${m.kind}`, text: m.text }); };

function drawBoard() {
  drawing = undefined;
  if (!balls.length) return;
  const card = buildScorecard(balls.map(toRow));
  const { current: now, innings } = card;
  const last = balls.at(-1);
  const state = gameState(card, match.oversPerInnings);
  $('team').textContent = `${now.battingTeam} batting`;
  for (const id of ['runs', 'wickets', 'overs']) setPlates(id, String(now[id]));
  $('state').textContent = innings.length > 1 ? `${state}. ${innings[0].battingTeam} made ${innings[0].runs}/${innings[0].wickets}.` : state;
  $('score-text').textContent = `${now.battingTeam} ${now.runs} for ${now.wickets} after ${now.overs} overs. ${state}.`;
  const bowler = now.bowlers.find((p) => p.name === last.bowler);
  const line = (name, figures) => el('li', {}, el('span', { text: name }), ' ', el('span', { text: figures }));
  $('players').replaceChildren(
    ...now.batters.filter((p) => !p.out && [last.batter, last.nonStriker].includes(p.name)).map((p) => line(p.name, `${p.runs} off ${p.balls}`)),
    line(`${bowler.name}, bowling`, `${bowler.wickets} for ${bowler.runs} in ${bowler.overs}`),
  );
  $('this-over').replaceChildren(...balls.filter((b) => b.innings === last.innings && b.over === last.over).map((b) => el('li', {}, markOf(b))));
  document.title = `${now.runs}/${now.wickets} (${now.overs}) ${now.battingTeam} | Krikbuzz Live`;
  drawCard(card);
  play.onBall(last, card, match.oversPerInnings);
  if ($('saved').hidden) save();
}

// Keeps the game on this device, so its scorecard opens without internet.
function save() {
  try { localStorage.setItem(savedKey, JSON.stringify({ match, balls, at: Date.now() })); } catch { /* storage is full or blocked */ }
}

// Shows the saved game until the live one arrives. Returns false when there is none.
function showSaved() {
  if (balls.length) return true;
  try {
    const saved = JSON.parse(localStorage.getItem(savedKey));
    if (!saved) return false;
    const at = new Date(saved.at).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    $('saved').textContent = `Saved score from ${at}. The live one shows when you're connected.`;
    $('saved').hidden = false;
    match = saved.match;
    addAll(saved.balls);
    setConnection('Not connected', false);
    document.querySelector('main').setAttribute('aria-busy', 'false');
    return true;
  } catch { balls.length = 0; return false; } // storage is blocked, or the copy can't be read
}

function addAll(list) {
  list.forEach(onBall);
  $('announce').textContent = ''; // old news
  drawBoard();
}

// The innings being played comes first.
function drawCard({ innings }) {
  $('card').replaceChildren(...[...innings].reverse().flatMap((i) => [
    el('h2', {}, el('span', { text: i.battingTeam }), ' ', el('span', { text: `${i.runs}/${i.wickets} (${i.overs})` })),
    table(`${i.battingTeam} batting`, ['Batter', 'Runs', 'Balls', '4s', '6s'], i.batters.map((p) => [p.name, p.out ? p.dismissal : 'not out', p.runs, p.balls, p.fours, p.sixes])),
    table(`Bowling to ${i.battingTeam}`, ['Bowler', 'Wickets', 'Runs', 'Overs', 'Economy'], i.bowlers.map((p) => [p.name, '', p.wickets, p.runs, p.overs, p.economy])),
  ]));
}

// Puts an over or an innings summary in the feed, newest first.
function addToFeed(node, item) {
  $('timeline').querySelector('.empty')?.remove();
  node.dataset.order = feedOrder(item);
  insertNewest($('timeline'), node);
}

function drawSummary(summary) {
  const { game, innings, headline, highlights } = summary;
  const id = `summary-${game}-${innings}`;
  $(id)?.remove(); // the AI's version may have replaced it
  addToFeed(el('section', { id, className: 'summary' }, el('p', { text: innings === 2 ? 'End of the game' : 'End of the first innings' }),
    el('h2', { text: headline }), el('ul', {}, ...highlights.map((text) => el('li', { text })))), summary);
}

// Adds one ball to the top of its over, so a reader's place isn't lost.
function drawBall(ball) {
  const id = `over-${ball.innings}-${ball.over}`;
  const own = balls.filter((b) => b.innings === ball.innings && b.over === ball.over && b.seq <= ball.seq);
  if (!$(id)) {
    addToFeed(el('section', { id, className: `over ${ball.over % 2 ? 'odd' : ''}` }, el('h2', {}, el('span', { text: `${ball.battingTeam}, over ${ball.over + 1}` }), ' ', el('span')), el('ol')), ball);
  }
  $(id).querySelector('h2 span:last-child').textContent = `${count(own.reduce((n, b) => n + b.runs, 0), 'run')}, ${ball.bowler}`;
  const legalBefore = own.slice(0, -1).filter((b) => b.isLegal).length;
  $(id).querySelector('ol').prepend(el('li', {}, el('span', { text: `${ball.over}.${legalBefore + 1}` }), markOf(ball), el('p', { id: `ball-${ball.seq}`, text: ball.commentary })));
}

function onBall(ball) {
  const before = [...balls];
  const added = addBall(balls, ball);
  if (!added) return;
  if (added === 'game') {
    // The last game's summaries stay, under the new game's overs.
    for (const node of [...$('timeline').children]) if (node.matches('.over') || node.dataset.order < feedOrder({ game: ball.game - 1, innings: 0, over: 0 })) node.remove();
    $('last-game').textContent = `Last game: ${gameState(buildScorecard(before.map(toRow)), match.oversPerInnings)}.`;
    $('last-game').hidden = ball.game !== before[0].game + 1; // after a long time away, its end wasn't seen
  }
  drawBall(ball);
  drawing ??= setTimeout(drawBoard, 20); // so a long replay draws the score once, not for every ball
  // Every ball would be too much to hear, so only the big moments are read out.
  if (['wicket', 'four', 'six'].includes(mark(ball).kind)) $('announce').textContent = ball.commentary;
}

const setConnection = (text, live) => { $('connection').textContent = text; $('connection').classList.toggle('live', live); };

// An AI line is the ready-made line with words added, so the longer one is newer.
function setLine({ seq, text }) {
  const line = $(`ball-${seq}`);
  if (!line || text.length <= line.textContent.length) return;
  line.textContent = text;
  balls.find((b) => b.seq === seq).commentary = text; // for the saved copy
}

// Balls missed are sent again on connect. The rest is asked for here.
function refresh() {
  if (connected) get('/balls').then(({ balls: all }) => all.forEach((b) => setLine({ seq: b.seq, text: b.commentary }))).catch(() => {});
  connected = true; // the first time, load() has just asked for them
  play.refresh();
  talk.refresh();
  get('/summaries').then(({ summaries }) => summaries.forEach(drawSummary)).catch(() => {}); // the next connect tries again
}

// Asks for everything after the last ball seen, so a dropped connection leaves no gap.
function connect() {
  const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws?matchId=${encodeURIComponent(matchId)}&since=${balls.at(-1)?.seq ?? 0}`);
  socket = ws;
  lastHeard = Date.now();
  ws.onopen = () => { retryMs = 500; setConnection('Live', true); refresh(); };
  ws.onmessage = ({ data }) => {
    lastHeard = Date.now();
    const message = JSON.parse(data);
    if (message.type === 'ball') onBall(message);
    // The server may have missed messages. Fans ask at different moments, not all at once.
    if (message.type === 'refresh') refreshing ??= setTimeout(() => { refreshing = undefined; refresh(); }, Math.random() * 3000);
    if (message.type === 'leaderboard') play.onLeaderboard(message.leaderboard);
    if (message.type === 'chat') talk.onChat(message.message);
    if (message.type === 'summary') { drawSummary(message.summary); $('announce').textContent = message.summary.headline; }
    if (message.type === 'commentary') setLine(message);
  };
  ws.onclose = () => {
    setConnection('Reconnecting', false);
    setTimeout(connect, retryMs * (0.5 + Math.random())); // spread out, so a restart isn't a stampede
    retryMs = Math.min(retryMs * 2, 10_000);
  };
}

async function get(path, signal) {
  const res = await fetch(matchApi + path, { signal });
  if (!res.ok) throw Object.assign(new Error(path), { status: res.status });
  return res.json();
}

async function load() {
  if (loading || socket) return;
  loading = true;
  const slow = setTimeout(showSaved, 2000); // a sleeping server takes a minute to answer
  // A connection that went silent may never answer, so give up on it and try a new one.
  const stop = new AbortController();
  const limit = setTimeout(() => stop.abort(), 15_000);
  $('problem').hidden = true;
  document.querySelector('main').classList.remove('failed');
  try {
    const [detail, first] = await Promise.all([get('', stop.signal), get('/balls', stop.signal)]);
    clearTimeout(slow);
    clearTimeout(limit);
    $('saved').hidden = true;
    match = detail.match;
    // Start again from what the server says. The saved game may have ended since, and nobody here saw how.
    balls.length = 0;
    $('timeline').replaceChildren();
    addAll(first.balls);
    if (!balls.length) {
      $('score-text').textContent = 'No score yet';
      $('timeline').replaceChildren(el('p', { className: 'empty', text: 'No ball has been bowled yet. Commentary starts here with the first one.' }));
      $('card').replaceChildren(el('p', { className: 'empty', text: 'The scorecard starts with the first ball.' }));
    }
    retryMs = 500;
    connect();
  } catch (err) {
    clearTimeout(slow);
    clearTimeout(limit);
    setConnection('Not connected', false);
    if (err.status !== 404 && showSaved()) {
      talk.refresh(); // says that the chat needs a connection
      setTimeout(load, 5000);
      loading = false;
      return;
    }
    $('saved').hidden = true;
    $('problem').querySelector('p').textContent = err.status === 404 ? 'There is no match at this address.' : 'The match could not be loaded. Check your connection, then try again.';
    $('problem').hidden = false;
    document.querySelector('main').classList.add('failed');
    $('score-text').textContent = 'No score to show';
  }
  document.querySelector('main').setAttribute('aria-busy', 'false');
  loading = false;
}

const tabs = [...document.querySelectorAll('[role=tab]')];
function select(tab) {
  for (const t of tabs) {
    t.setAttribute('aria-selected', t === tab);
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute('aria-controls')).classList.toggle('closed', t !== tab);
  }
}
tabs.forEach((tab, i) => {
  tab.onclick = () => select(tab);
  tab.onkeydown = ({ key }) => {
    const next = tabs.at({ ArrowRight: (i + 1) % tabs.length, ArrowLeft: i - 1, Home: 0, End: -1 }[key] ?? i);
    if (next === tab) return;
    select(next);
    next.focus();
  };
});
select(tabs[0]);

$('problem').querySelector('button').onclick = load;
// A phone that slept or changed network may hold a dead connection. The server
// sends something every 10 seconds. Closing a dead one can take minutes, so don't wait for it.
setInterval(() => {
  if (!balls.length || socket?.readyState !== WebSocket.OPEN || Date.now() - lastHeard < 20_000) return;
  socket.onclose();
  socket.onclose = null;
  socket.close();
}, 5000);
window.addEventListener('online', load); // does nothing once the match has loaded
load();
navigator.serviceWorker?.register('/sw.js').catch(() => {}); // without it, the page still works online
