import { buildScorecard } from './scorecard.js';
import { addBall, count, gameState, mark, toRow } from './state.js';

const matchId = new URLSearchParams(location.search).get('match') ?? 'demo';
const api = `/api/matches/${encodeURIComponent(matchId)}`;
const $ = (id) => document.getElementById(id);
// Text is always set as text, never as HTML.
function el(tag, { text, ...props } = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (text !== undefined) node.textContent = text;
  node.append(...children);
  return node;
}

const balls = []; // the current game
let match, socket, lastHeard, retryMs, drawing;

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
}

function table(caption, heads, rows) {
  const cells = ([name, note, ...figures]) => [el('th', { scope: 'row', text: name }, el('small', { text: note })), ...figures.map((text) => el('td', { text }))];
  return el('table', {}, el('caption', { className: 'sr', text: caption }),
    el('thead', {}, el('tr', {}, ...heads.map((text) => el('th', { scope: 'col', text })))),
    el('tbody', {}, ...rows.map((row) => el('tr', {}, ...cells(row)))));
}

// The innings being played comes first.
function drawCard({ innings }) {
  $('card').replaceChildren(...[...innings].reverse().flatMap((i) => [
    el('h2', {}, el('span', { text: i.battingTeam }), ' ', el('span', { text: `${i.runs}/${i.wickets} (${i.overs})` })),
    table(`${i.battingTeam} batting`, ['Batter', 'Runs', 'Balls', '4s', '6s'], i.batters.map((p) => [p.name, p.out ? p.dismissal : 'not out', p.runs, p.balls, p.fours, p.sixes])),
    table(`Bowling to ${i.battingTeam}`, ['Bowler', 'Wickets', 'Runs', 'Overs', 'Economy'], i.bowlers.map((p) => [p.name, '', p.wickets, p.runs, p.overs, p.economy])),
  ]));
}

// Adds one ball to the top of the feed, so a reader's place isn't lost.
function drawBall(ball) {
  const id = `over-${ball.innings}-${ball.over}`;
  const own = balls.filter((b) => b.innings === ball.innings && b.over === ball.over && b.seq <= ball.seq);
  if (!$(id)) {
    if (!$('feed').querySelector('.over')) $('feed').replaceChildren();
    $('feed').prepend(el('section', { id, className: `over ${ball.over % 2 ? 'odd' : ''}` }, el('h2', {}, el('span', { text: `${ball.battingTeam}, over ${ball.over + 1}` }), ' ', el('span')), el('ol')));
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
    $('feed').replaceChildren();
    $('last-game').textContent = `Last game: ${gameState(buildScorecard(before.map(toRow)), match.oversPerInnings)}.`;
    $('last-game').hidden = false;
  }
  drawBall(ball);
  drawing ??= setTimeout(drawBoard, 20); // so a long replay draws the score once, not for every ball
  // Every ball would be too much to hear, so only the big moments are read out.
  if (['wicket', 'four', 'six'].includes(mark(ball).kind)) $('announce').textContent = ball.commentary;
}

const setConnection = (text, live) => { $('connection').textContent = text; $('connection').classList.toggle('live', live); };

// Asks for everything after the last ball seen, so a dropped connection leaves no gap.
function connect() {
  const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws?matchId=${encodeURIComponent(matchId)}&since=${balls.at(-1)?.seq ?? 0}`);
  socket = ws;
  lastHeard = Date.now();
  ws.onopen = () => { retryMs = 500; setConnection('Live', true); };
  ws.onmessage = ({ data }) => {
    lastHeard = Date.now();
    const message = JSON.parse(data);
    if (message.type === 'ball') onBall(message);
    if (message.type === 'commentary' && $(`ball-${message.seq}`)) $(`ball-${message.seq}`).textContent = message.text;
  };
  ws.onclose = () => {
    setConnection('Reconnecting', false);
    setTimeout(connect, retryMs * (0.5 + Math.random())); // spread out, so a restart isn't a stampede
    retryMs = Math.min(retryMs * 2, 10_000);
  };
}

async function get(path) {
  const res = await fetch(api + path);
  if (!res.ok) throw Object.assign(new Error(path), { status: res.status });
  return res.json();
}

async function load() {
  $('problem').hidden = true;
  document.querySelector('main').classList.remove('failed');
  try {
    const [detail, first] = await Promise.all([get(''), get('/balls')]);
    match = detail.match;
    first.balls.forEach((ball) => { if (addBall(balls, ball)) drawBall(ball); });
    if (!balls.length) {
      $('score-text').textContent = 'No score yet';
      $('feed').replaceChildren(el('p', { className: 'empty', text: 'No ball has been bowled yet. Commentary starts here with the first one.' }));
      $('card').replaceChildren(el('p', { className: 'empty', text: 'The scorecard starts with the first ball.' }));
    }
    drawBoard();
    retryMs = 500;
    connect();
  } catch (err) {
    setConnection('Not connected', false);
    $('problem').querySelector('p').textContent = err.status === 404 ? 'There is no match at this address.' : 'The match could not be loaded. Check your connection, then try again.';
    $('problem').hidden = false;
    document.querySelector('main').classList.add('failed');
    $('score-text').textContent = 'No score to show';
  }
  document.querySelector('main').setAttribute('aria-busy', 'false');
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
load();
