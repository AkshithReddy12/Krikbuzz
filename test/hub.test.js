import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { createHub } from '../src/hub.js';
import { pool, query } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';
import { createSimulator } from '../src/simulator/runner.js';

const RUN = `hub-${process.pid}-${Date.now()}`;
let dbUp, matches = 0;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (dbUp) await migrate({ log: () => {} });
});

after(async () => {
  if (dbUp) await query('DELETE FROM matches WHERE starts_with(id, $1)', [RUN]);
  await pool.end();
});

const isOpen = (fan) => fan.ws.readyState === WebSocket.OPEN;

async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; !check();) {
    assert.ok(Date.now() < end, 'timed out');
    await sleep(5);
  }
}

// Gives each test its own match, hub and simulator.
function hubTest(name, fn) {
  test(name, async (t) => {
    if (!dbUp) return t.skip('Postgres is not running');
    const matchId = `${RUN}-${++matches}`;
    await query(
      `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings)
       VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI', 1)`, [matchId],
    );
    const start = async (options) => {
      const hub = createHub({ pollMs: 50, ...options });
      const server = createServer().listen(0);
      hub.attach(server);
      t.after(() => { hub.close(); server.closeAllConnections(); server.close(); });
      const connect = (since, id = matchId, options = {}) => {
        const q = since === undefined ? '' : `&since=${since}`;
        const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=${id}${q}`, options);
        const fan = { ws, balls: [], other: [] };
        ws.on('error', () => {});
        ws.on('unexpected-response', (_req, res) => { fan.status = res.statusCode; ws.terminate(); });
        ws.on('message', (data) => {
          const m = JSON.parse(data);
          (m.type === 'ball' ? fan.balls : fan.other).push(m);
        });
        t.after(() => ws.terminate());
        return fan;
      };
      return { hub, server, connect };
    };
    const sim = createSimulator({ matchId, intervalMs: 5 });
    t.after(() => sim.stop());
    const bowl = async (n) => { while (n--) await sim.tick(); };
    await fn({ matchId, sim, bowl, start });
  });
}

const assertRun = ({ balls }, first) => assert.deepEqual(balls.map((b) => b.seq), balls.map((_, i) => first + i));

hubTest('50 fans get every ball in order, well within a second', async ({ matchId, start, bowl }) => {
  const { hub, connect } = await start({ pollMs: 60_000 }); // wake() alone must be enough
  const fans = Array.from({ length: 50 }, () => connect(0));
  await until(() => fans.every(isOpen));
  await sleep(200); // let the empty replays finish
  for (let i = 1; i <= 10; i++) {
    await bowl(1);
    hub.wake(matchId);
    await until(() => fans.every((f) => f.balls.length === i), 1000);
  }
  fans.forEach((f) => assertRun(f, 1));
});

hubTest('fans who reconnect while balls are flying miss and repeat nothing', async ({ sim, start }) => {
  const { connect } = await start({ pollMs: 5, replayBatch: 3 });
  await sim.start();
  const first = connect(0);
  for (let i = 0; i < 30; i++) {
    const seen = first.balls.length;
    const fan = connect(seen);
    await until(() => fan.balls.length >= 5);
    assertRun(fan, seen + 1);
    fan.ws.terminate();
  }
  assert.ok(first.balls.at(-1).game > 1, 'should have crossed into a new game');
  const late = connect(0); // replays everything, in many batches
  await until(() => late.balls.length > first.balls.length - 5);
  [first, late].forEach((f) => assertRun(f, 1));
});

hubTest('balls bowled during a replay arrive after it, once', async ({ start, bowl }) => {
  await bowl(4);
  const { server, connect } = await start();
  let held;
  server.prependListener('upgrade', (_req, socket) => { held = socket; socket.cork(); });
  const fan = connect(0);
  await until(() => held);
  await sleep(200); // the replay has been read, but none of it has left yet
  await bowl(3);
  await sleep(200);
  held.uncork();
  await until(() => fan.balls.length === 7);
  assertRun(fan, 1);
});

hubTest('many fans asking for everything at once share the reading, and miss nothing', async ({ matchId, start, bowl }) => {
  await bowl(8);
  const { hub, connect } = await start({ pollMs: 60_000, replayBatch: 5 });
  const early = Array.from({ length: 20 }, () => connect(0));
  await until(() => early.every((f) => f.balls.length === 8));
  await bowl(1);
  hub.wake(matchId);
  const reads = pool.query.bind(pool);
  let count = 0;
  pool.query = (...args) => { count += /b\.seq >/.test(args[0]); return reads(...args); };
  const late = Array.from({ length: 20 }, () => connect(0)); // the first batch is shared, the second has grown
  await until(() => late.every((f) => f.balls.length === 9)).finally(() => { pool.query = reads; });
  [...early, ...late].forEach((f) => assertRun(f, 1));
  assert.ok(count <= 21, `${count} reads`);

  await query("INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, 't', 'a', 'b')", [`${matchId}-empty`]);
  const other = connect(0, `${matchId}-empty`);
  await until(() => isOpen(other));
  await sleep(100);
  assert.equal(other.balls.length, 0, 'balls of another match');
});

hubTest('a replay is sent small to fans who can read that, and says the same to all', async ({ matchId, start, bowl }) => {
  await bowl(33);
  await query("INSERT INTO commentary (match_id, seq, text, source) VALUES ($1, 9, $2, 'llm')", [matchId, 'छक्का! 🏏 '.repeat(20)]);
  const { hub, connect } = await start({ replayBatch: 10 });
  const join = (perMessageDeflate, since = 0) => {
    const fan = connect(since, matchId, { perMessageDeflate });
    fan.ws.on('upgrade', (res) => { fan.socket = res.socket; });
    return fan;
  };
  // Browsers ask for the first. The last three can't point back at earlier balls, or not far.
  const fans = [true, false, { serverNoContextTakeover: true }, { serverMaxWindowBits: 9 }].map((ask) => join(ask));
  const later = join(true, 7);
  await until(() => [...fans, later].every((f) => f.balls.at(-1)?.seq === 33));
  const [small, ...plain] = fans.map((f) => f.socket.bytesRead);
  assert.ok(plain.every((bytes) => bytes > 2 * small), `${small} bytes, and plain ${plain}`);
  hub.broadcast(matchId, { type: 'chat' });
  await bowl(12);
  await until(() => [...fans, later].every((f) => f.balls.at(-1)?.seq === 45 && f.other.length === 1));
  fans.forEach((f) => { assertRun(f, 1); assert.deepEqual(f.balls, fans[1].balls); });
  assert.deepEqual(later.balls, fans[1].balls.slice(7));
});

hubTest('no since means live only, and a since from the future still gets live balls', async ({ start, bowl }) => {
  await bowl(4);
  const { connect } = await start();
  const fans = [connect(), connect(9999)];
  await until(() => fans.every(isOpen));
  await bowl(2);
  await until(() => fans.every((f) => f.balls.length === 2));
  fans.forEach((f) => assertRun(f, 5));
});

hubTest('bad requests are refused', async ({ start }) => {
  const { connect } = await start();
  const fans = [connect(0, 'nope'), connect('abc'), connect('-1')];
  await until(() => fans.every((f) => f.status));
  assert.deepEqual(fans.map((f) => f.status), [404, 400, 400]);
});

hubTest('a fan who stops reading is dropped, others are not', async ({ matchId, start }) => {
  const { hub, connect } = await start({ maxBufferedBytes: 1_000_000 });
  const [ok, slow] = [connect(0), connect(0)];
  await until(() => isOpen(ok) && isOpen(slow));
  slow.ws.pause();
  for (let i = 1; i <= 100; i++) {
    hub.broadcast(matchId, { type: 'test', text: 'x'.repeat(200_000) });
    await until(() => ok.other.length === i);
  }
  slow.ws.resume();
  await until(() => slow.ws.readyState === WebSocket.CLOSED);
  assert.ok(isOpen(ok) && slow.other.length < 100);
});

hubTest('a fan who stops answering pings is dropped, others are not', async ({ start }) => {
  const { connect } = await start({ heartbeatMs: 100 });
  const [ok, silent] = [connect(0), connect(0, undefined, { autoPong: false })];
  await until(() => silent.ws.readyState === WebSocket.CLOSED);
  await sleep(300);
  assert.ok(isOpen(ok));
});

hubTest('a fan hears from the server even when no ball is bowled', async ({ start }) => {
  const { connect } = await start({ aliveMs: 50 });
  const fan = connect(0);
  await until(() => fan.other.length === 3);
  assert.deepEqual(fan.other[0], { type: 'alive' });
  assert.equal(fan.balls.length, 0);
});

hubTest('a frozen fan does not hold up a shutdown', async ({ start }) => {
  const { hub, server, connect } = await start({ closeMs: 100 });
  const frozen = connect(0);
  await until(() => isOpen(frozen));
  frozen.ws.pause();
  let done = false;
  server.close(() => { done = true; });
  hub.close();
  await until(() => done, 2000);
});
