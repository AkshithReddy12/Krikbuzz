import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { loadTest } from '../scripts/load-test.js';

// A stand-in for the server that bowls a ball every 20 ms, and can get one thing wrong.
async function run(t, { limitMs, deliver = (send) => send(), replay = (balls) => balls, bowl = true } = {}) {
  const balls = Array.from({ length: 5 }, (_, i) => ({ type: 'ball', seq: i + 1, at: new Date(0) }));
  let timer;
  const server = createServer((req, res) => {
    if (req.url.endsWith('/balls') && bowl) timer = setInterval(ball, 20);
    res.end(JSON.stringify({ balls }));
  }).listen(0);
  await once(server, 'listening');
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    const since = Number(new URL(req.url, 'http://x').searchParams.get('since'));
    replay(balls.filter((b) => b.seq > since), since).forEach((b) => ws.send(JSON.stringify(b)));
    ws.live = true;
  });
  function ball() {
    const next = { type: 'ball', seq: balls.length + 1, at: new Date() };
    balls.push(next);
    [...wss.clients].forEach((ws, i) => deliver(() => ws.send(JSON.stringify(next)), { ws, i, seq: next.seq }));
  }
  t.after(() => { clearInterval(timer); wss.clients.forEach((ws) => ws.terminate()); server.close(); });
  const lines = [];
  const problems = await loadTest({ url: `http://127.0.0.1:${server.address().port}`, fans: 4, watchMs: 400, awayMs: 100, catchUpMs: 500, limitMs, log: (line) => lines.push(line) });
  return { problems: problems.join('\n'), lines };
}

test('the load test passes a server that gets everything right', async (t) => {
  const { problems, lines } = await run(t);
  assert.equal(problems, '');
  assert.equal(lines.length, 4);
});

for (const [name, fault, expected] of [
  ['a ball one fan never got', { deliver: (send, { i, seq }) => (i === 2 && seq === 10) || send() }, /ball 11 came after ball 9/],
  ['a repeated ball', { deliver: (send, { i }) => { send(); if (i === 1) send(); } }, /ball (\d+) came after ball \1$/m],
  ['a fan who stops getting balls', { deliver: (send, { i, seq }) => (i === 3 && seq > 9) || send() }, /1 of 4 fans didn't get every ball/],
  ['a slow ball', { limitMs: 50, deliver: (send) => setTimeout(send, 100) }, /a ball took \d+ ms to reach a fan/],
  ['balls missed while away', { replay: (missed, since) => (since > 5 ? missed.slice(1) : missed) }, /came after ball/],
  ['a dropped connection', { deliver: (send, { ws, i, seq }) => (i === 0 && seq === 10 ? ws.close(1011) : send()) }, /the server closed a connection \(1011\)/],
  ['a match that has stopped', { bowl: false }, /no new ball arrived/],
]) {
  test(`the load test fails for ${name}`, async (t) => {
    assert.match((await run(t, fault)).problems, expected);
  });
}
