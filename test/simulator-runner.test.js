import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, query } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';
import { createSimulator } from '../src/simulator/runner.js';
import { seededRandom } from '../src/simulator/engine.js';

const MATCH = `sim-${process.pid}-${Date.now()}`;
const LEADER_MATCH = `${MATCH}-leader`;
let dbUp = true;

before(async () => {
  try {
    await query('SELECT 1');
  } catch {
    dbUp = false;
    return;
  }
  await migrate({ log: () => {} });
  // One-over innings keep whole games short.
  await query(
    `INSERT INTO matches (id, title, team_a, team_b, overs_per_innings)
     SELECT id, 't', 'Krikbuzz XI', 'Simulator XI', 1 FROM unnest($1::text[]) AS id`, [[MATCH, LEADER_MATCH]],
  );
});

after(async () => {
  if (dbUp) await query('DELETE FROM matches WHERE id = ANY($1)', [[MATCH, LEADER_MATCH]]);
  await pool.end();
});

test('seq has no gaps across games and a restarted simulator resumes', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  const rng = seededRandom(3);
  const seen = [];
  const onBall = (ball) => seen.push(ball.seq);
  // A new simulator every 7 balls stands in for crashes and leader changes.
  for (let restart = 0; restart < 10; restart++) {
    const sim = createSimulator({ matchId: MATCH, rng, onBall });
    for (let i = 0; i < 7; i++) await sim.tick();
  }
  const { rows } = await query('SELECT seq, game, innings, is_legal FROM balls WHERE match_id = $1 ORDER BY seq', [MATCH]);
  const expected = Array.from({ length: 70 }, (_, i) => i + 1);
  assert.deepEqual(rows.map((r) => r.seq), expected);
  assert.deepEqual(seen, expected);

  const m = await query('SELECT last_seq, game FROM matches WHERE id = $1', [MATCH]);
  assert.equal(m.rows[0].last_seq, 70);
  assert.ok(m.rows[0].game >= 3, 'the match should have looped');

  const legal = new Map();
  for (const r of rows.filter((x) => x.is_legal)) {
    const key = `${r.game}/${r.innings}`;
    legal.set(key, (legal.get(key) ?? 0) + 1);
  }
  for (const count of legal.values()) assert.ok(count <= 6);
});

test('a simulator with stale state is refused, then recovers', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  const [a, b] = [createSimulator({ matchId: MATCH }), createSimulator({ matchId: MATCH })];
  const first = await a.tick();
  assert.equal((await b.tick()).seq, first.seq + 1);
  await assert.rejects(a.tick(), /another simulator/);
  assert.equal((await a.tick()).seq, first.seq + 2);
});

test('only the leader bowls, and the standby takes over when it stops', async (t) => {
  if (!dbUp) return t.skip('Postgres is not running');
  const bowled = { a: [], b: [] };
  const sim = (name) => createSimulator({
    matchId: LEADER_MATCH, intervalMs: 20, onBall: (ball) => bowled[name].push(ball.seq),
  });
  const until = async (check) => {
    for (let i = 0; !check(); i++) {
      assert.ok(i < 500, 'timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const [a, b] = [sim('a'), sim('b')];
  t.after(() => [a, b].forEach((s) => s.stop()));
  await a.start();
  await b.start();
  await until(() => bowled.a.length >= 20);
  assert.equal(bowled.b.length, 0);
  a.stop();
  await until(() => bowled.b.length >= 5);
  const all = [...bowled.a, ...bowled.b];
  assert.deepEqual(all, all.map((_, i) => i + 1));
});
