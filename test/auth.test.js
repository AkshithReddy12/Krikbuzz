import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import jwt from 'jsonwebtoken';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { pool, query } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';

const RUN = `auth-${process.pid}-${Date.now()}`;
const account = (who) => ({ email: `${RUN}-${who}@test.local`, password: 'correct horse', name: 'Asha' });
let dbUp;
let server;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (!dbUp) return;
  await migrate({ log: () => {} });
  await query(
    `INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, 't', 'Krikbuzz XI', 'Simulator XI'),
     ($2, 't', 'Nobody', 'Simulator XI')`, [RUN, `${RUN}-x`],
  );
  server = createApp().listen(0);
});

after(async () => {
  if (dbUp) {
    await new Promise((resolve) => server.close(resolve));
    await query('DELETE FROM matches WHERE starts_with(id, $1)', [RUN]);
    await query('DELETE FROM users WHERE starts_with(email, $1)', [RUN]);
  }
  await pool.end();
});

const authTest = (name, fn) => test(name, (t) => (dbUp ? fn(t) : t.skip('Postgres is not running')));

async function call(method, path, body, token) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const signup = (body) => call('POST', '/auth/signup', body);
const login = (body) => call('POST', '/auth/login', body);
const me = (token) => call('GET', '/auth/me', undefined, token);

authTest('sign up, log in and use the token', async () => {
  const { email, password, name } = account('one');
  const created = await signup({ email, password, name });
  assert.equal(created.status, 201);
  const { id } = created.body.user;
  assert.deepEqual(created.body.user, { id, email, name, role: 'fan' }); // and no password hash
  const back = await login({ email: email.toUpperCase(), password });
  assert.deepEqual([back.status, back.body.user], [200, created.body.user]);
  for (const { body } of [created, back]) {
    assert.deepEqual(await me(body.token), { status: 200, body: { user: created.body.user } });
  }
  const { rows } = await query('SELECT password_hash FROM users WHERE id = $1', [id]);
  assert.match(rows[0].password_hash, /^\$argon2id\$/);
  assert.ok(!rows[0].password_hash.includes(password));
});

authTest('an email can be used once, whatever its case', async () => {
  const body = account('dup');
  const both = await Promise.all([signup(body), signup({ ...body, email: body.email.toUpperCase() })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
});

authTest('a wrong password and an unknown email get the same answer', async () => {
  const body = account('wrong');
  await signup(body);
  const expected = { status: 401, body: { error: 'wrong_email_or_password' } };
  assert.deepEqual(await login({ ...body, password: 'incorrect horse' }), expected);
  assert.deepEqual(await login(account('nobody')), expected);
});

authTest('bad input is a 400', async () => {
  const good = account('bad');
  for (const change of [{ email: 'nope' }, { email: 7 }, { email: 'a\0@b.co' }, { password: 'short' },
    { password: 'x'.repeat(129) }, { password: null }, { name: '  ' }, { name: { a: 1 } }]) {
    assert.equal((await signup({ ...good, ...change })).status, 400, JSON.stringify(change));
  }
  assert.equal((await signup()).status, 400);
  assert.equal((await login({ email: good.email })).status, 400);
});

authTest('forged, expired and deleted-user tokens are refused', async () => {
  const { body: { token, user } } = await signup(account('forged'));
  const claims = { subject: String(user.id) };
  const bad = [undefined, 'junk', `${token}x`, jwt.sign({}, 'other secret', claims),
    jwt.sign({}, null, { ...claims, algorithm: 'none' }), jwt.sign({}, config.jwtSecret, { ...claims, expiresIn: -1 })];
  for (const t of bad) assert.equal((await me(t)).status, 401);
  await query('DELETE FROM users WHERE id = $1', [user.id]);
  assert.equal((await me(token)).status, 401);
});

authTest('simulate is for admins only, and a role change applies at once', async () => {
  const { email, password, name } = account('boss');
  const { body: { token, user } } = await signup({ email, password, name, role: 'admin' });
  assert.equal(user.role, 'fan', 'a client must not choose its role');
  const simulate = (body, t = token, id = RUN) => call('POST', `/matches/${id}/simulate`, body, t);
  assert.equal((await simulate({}, null)).status, 401);
  assert.equal((await simulate({})).status, 403);

  const setRole = (...args) => spawnSync(process.execPath, ['scripts/set-role.js', ...args]).status;
  assert.equal(setRole(email, 'root'), 1);
  assert.equal(setRole(email, 'admin'), 0);
  assert.deepEqual((await simulate({ balls: 3 })).body.balls.map((b) => b.seq), [1, 2, 3]);
  assert.equal((await simulate()).body.balls[0].seq, 4);
  for (const balls of [0, 37, 1.5, '2']) assert.equal((await simulate({ balls })).status, 400);
  assert.equal((await simulate({}, token, `${RUN}-x`)).status, 422);

  // Ball 7 can't be stored, so the call stops there and reports balls 5 and 6.
  await query('UPDATE balls SET seq = 7 WHERE match_id = $1 AND seq = 1', [RUN]);
  assert.deepEqual((await simulate({ balls: 9 })).body.balls?.map((b) => b.seq), [5, 6]);
  await query('UPDATE balls SET seq = 1 WHERE match_id = $1 AND seq = 7', [RUN]);
  // Colliding calls report what they stored, or a 409.
  const calls = await Promise.all(Array.from({ length: 6 }, () => simulate({ balls: 20 })));
  assert.ok(calls.every((c) => (c.status === 200 && c.body.balls.length) || c.body.error === 'match_busy'));
  const reported = calls.flatMap((c) => c.body.balls ?? []).map((b) => b.seq).sort((a, b) => a - b);
  assert.deepEqual(reported, reported.map((_, i) => 7 + i));

  assert.equal(setRole(email, 'fan'), 0);
  assert.equal((await simulate({})).status, 403);
});
