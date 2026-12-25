import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { config } from '../src/config.js';
import { pool, query } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';
import { createSimulator } from '../src/simulator/runner.js';

const RUN = `sim-${process.pid}-${Date.now()}`;
let dbUp;
let matches = 0;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (dbUp) await migrate({ log: () => {} });
});

after(async () => {
  if (dbUp) await query('DELETE FROM matches WHERE starts_with(id, $1)', [RUN]);
  await pool.end();
});

// Gives each test its own match, with one-over innings to keep games short.
function dbTest(name, fn) {
  test(name, async (t) => {
    if (!dbUp) return t.skip('Postgres is not running');
    const matchId = `${RUN}-${++matches}`;
    await query(
      `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings)
       VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI', 1)`, [matchId],
    );
    const sim = (options) => {
      const s = createSimulator({ matchId, intervalMs: 20, dbTimeoutMs: 400, ...options });
      t.after(() => s.stop());
      return s;
    };
    await fn({ t, matchId, sim });
    const { rows } = await query('SELECT * FROM balls WHERE match_id = $1 ORDER BY seq', [matchId]);
    assert.deepEqual(rows.map((r) => r.seq), rows.map((_, i) => i + 1)); // never a gap
  });
}

async function until(check) {
  for (let i = 0; !check(); i++) {
    assert.ok(i < 500, 'timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

dbTest('a restarted simulator resumes, across games', async ({ matchId, sim }) => {
  for (let restart = 0; restart < 10; restart++) {
    const s = sim();
    for (let i = 0; i < 7; i++) await s.tick();
    s.stop();
  }
  const { rows } = await query('SELECT * FROM balls WHERE match_id = $1 ORDER BY seq', [matchId]);
  assert.equal(rows.length, 70);
  assert.ok(rows.at(-1).game >= 3, 'the match should have looped');
  for (const { game, innings } of rows) {
    const legal = rows.filter((r) => r.game === game && r.innings === innings && r.is_legal);
    assert.ok(legal.length <= 6);
  }
});

dbTest('a simulator with stale state is refused, then recovers', async ({ sim }) => {
  const [a, b] = [sim(), sim()];
  await a.tick();
  assert.equal((await b.tick()).seq, 2);
  await assert.rejects(a.tick(), /another simulator/);
  assert.equal((await a.tick()).seq, 3);
});

dbTest('only the leader bowls, and a standby takes over', async ({ sim }) => {
  const seen = { a: 0, b: 0 };
  // The long timeout proves stop() itself frees the lock.
  const a = sim({ dbTimeoutMs: 60_000, onBall: () => { seen.a += 1; } });
  await a.start();
  await sim({ onBall: () => { seen.b += 1; } }).start();
  await until(() => seen.a >= 20);
  assert.equal(seen.b, 0);
  a.stop();
  await until(() => seen.b >= 5);
});

dbTest('bowling resumes after the database connection freezes', async ({ t, sim }) => {
  // A proxy that can stop forwarding while keeping its connections open.
  const target = new URL(config.databaseUrl);
  const sockets = [];
  const proxy = net.createServer((socket) => {
    const upstream = net.connect(target.port || 5432, target.hostname);
    for (const s of [socket, upstream]) s.on('error', () => {});
    socket.pipe(upstream).pipe(socket);
    sockets.push(socket, upstream);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { sockets.forEach((s) => s.destroy()); proxy.close(); });
  const url = Object.assign(new URL(target), { hostname: '127.0.0.1', port: proxy.address().port });

  t.mock.method(console, 'error', () => {});
  let balls = 0;
  await sim({ databaseUrl: url.href, onBall: () => { balls += 1; } }).start();
  await until(() => balls >= 5);
  sockets.forEach((s) => s.unpipe().pause());
  const frozenAt = balls;
  await until(() => balls >= frozenAt + 10);
});

dbTest('losing the connection mid-ball never leaves two loops', async ({ t, matchId, sim }) => {
  const errors = t.mock.method(console, 'error', () => {});
  let balls = 0;
  const s = sim({ dbTimeoutMs: 5000, onBall: () => { balls += 1; } });
  await s.start();
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
  await new Promise((r) => setTimeout(r, 100)); // the next tick is now blocked
  await query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [`simulator:${matchId}`]);
  await blocker.query('COMMIT');
  blocker.release();
  await until(() => balls >= 40);
  assert.equal(errors.mock.callCount(), 1);
  s.stop();
  const stoppedAt = balls;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(balls, stoppedAt);
});

dbTest('a blocked query ends on the server too, so the lock is freed', async ({ t, matchId, sim }) => {
  const blocker = await pool.connect();
  t.after(() => blocker.release(true));
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
  await assert.rejects(sim().tick(), /timeout/i);
  await new Promise((r) => setTimeout(r, 300));
  const left = await query('SELECT 1 FROM pg_stat_activity WHERE application_name = $1', [`simulator:${matchId}`]);
  assert.equal(left.rowCount, 0);
});
