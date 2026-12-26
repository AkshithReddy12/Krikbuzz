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
let match, retryMs, drawing;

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
  $('this-over').replaceChildren(...balls.filter((b) => b.innings === last.innings && b.over === last.over).map((b) => el('li', {}, markOf(b))));
  document.title = `${now.runs}/${now.wickets} (${now.overs}) ${now.battingTeam} | Krikbuzz Live`;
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
  const added = addBall(balls, ball);
  if (!added) return;
  if (added === 'game') $('feed').replaceChildren();
  drawBall(ball);
  drawing ??= setTimeout(drawBoard, 20); // so a long replay draws the score once, not for every ball
  // Every ball would be too much to hear, so only the big moments are read out.
  if (['wicket', 'four', 'six'].includes(mark(ball).kind)) $('announce').textContent = ball.commentary;
}

const setConnection = (text, live) => { $('connection').textContent = text; $('connection').classList.toggle('live', live); };

// Asks for everything after the last ball seen, so a dropped connection leaves no gap.
function connect() {
  const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws?matchId=${encodeURIComponent(matchId)}&since=${balls.at(-1)?.seq ?? 0}`);
  ws.onopen = () => { retryMs = 500; setConnection('Live', true); };
  ws.onmessage = ({ data }) => {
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
  $('feed').hidden = false;
  try {
    const [detail, first] = await Promise.all([get(''), get('/balls')]);
    match = detail.match;
    first.balls.forEach((ball) => { if (addBall(balls, ball)) drawBall(ball); });
    if (!balls.length) $('feed').replaceChildren(el('p', { className: 'empty', text: 'No ball has been bowled yet. Commentary starts here with the first one.' }));
    drawBoard();
    retryMs = 500;
    connect();
  } catch (err) {
    setConnection('Not connected', false);
    $('problem').querySelector('p').textContent = err.status === 404 ? 'There is no match at this address.' : 'The match could not be loaded. Check your connection, then try again.';
    $('problem').hidden = false;
    $('feed').hidden = !balls.length;
  }
  document.querySelector('main').ariaBusy = 'false';
}

$('problem').querySelector('button').onclick = load;
load();
