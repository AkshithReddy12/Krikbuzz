import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { signUp } from '../src/auth.js';
import { pool, query } from '../src/db.js';
import { createHub } from '../src/hub.js';
import { clearExpiredLimits, take } from '../src/rate-limit.js';
import { migrate } from '../scripts/migrate.js';

const RUN = `chat-${process.pid}-${Date.now()}`;
const OTHER = `${RUN}-other`;
const userIds = [];
let dbUp, server, hub;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (!dbUp) return;
  await migrate({ log: () => {} });
  await query(`INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, 't', 'A', 'B'), ($2, 't', 'A', 'B')`, [RUN, OTHER]);
  const app = createApp();
  hub = createHub();
  app.locals.broadcast = hub.broadcast;
  server = app.listen(0);
  hub.attach(server);
});

after(async () => {
  if (dbUp) {
    hub.close();
    server.closeAllConnections();
    server.close();
    await query('DELETE FROM matches WHERE starts_with(id, $1)', [RUN]);
    await query('DELETE FROM users WHERE starts_with(email, $1)', [RUN]);
    await query('DELETE FROM rate_limits WHERE strpos(key, $1) > 0 OR key = ANY($2)', [RUN, userIds.map((id) => `chat:${id}`)]);
  }
  await pool.end();
});

const chatTest = (name, fn) => test(name, (t) => (dbUp ? fn(t) : t.skip('Postgres is not running')));

async function call(method, token, body, match = RUN) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/matches/${match}/chat`, {
    method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
  });
  return { status: res.status, wait: res.headers.get('retry-after'), ...(await res.json()) };
}

async function fan(name) {
  const { token, user } = await signUp({ email: `${RUN}-${name}@test.local`, password: 'correct horse', name });
  userIds.push(user.id);
  return { user, say: (text, match) => call('POST', token, { text }, match) };
}

async function watch(t, match) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?matchId=${match}`);
  const got = [];
  ws.on('message', (data) => got.push(JSON.parse(data)));
  t.after(() => ws.terminate());
  await once(ws, 'open');
  return got;
}

chatTest('a message reaches every fan of that match, and is there for the next one', async (t) => {
  const { user, say } = await fan('asha');
  const [one, two, elsewhere] = await Promise.all([watch(t, RUN), watch(t, RUN), watch(t, OTHER)]);
  const { status, message } = await say(' \u202e What a\n\u2066 shot! 👨‍👩‍👧 ');
  assert.equal(status, 201);
  const { id, createdAt, ...rest } = message;
  assert.ok(id && createdAt);
  assert.deepEqual(rest, { userId: user.id, name: 'asha', text: 'What a shot! 👨‍👩‍👧' });
  await sleep(100);
  assert.deepEqual([one, two, elsewhere], [[{ type: 'chat', message }], [{ type: 'chat', message }], []]);
  await say('Four more');
  assert.deepEqual((await call('GET')).messages.map((m) => m.text), ['What a shot! 👨‍👩‍👧', 'Four more']);
  assert.deepEqual((await call('GET', null, undefined, OTHER)).messages, []);
});

chatTest('only the latest 50 messages are listed', async () => {
  const { user } = await fan('old');
  await query(`INSERT INTO chat_messages (match_id, user_id, text) SELECT $1, $2, n FROM generate_series(1, 60) n`, [OTHER, user.id]);
  const { messages } = await call('GET', null, undefined, OTHER);
  assert.deepEqual(messages.map((m) => m.text), Array.from({ length: 50 }, (_, i) => String(i + 11)));
});

chatTest('bad messages are refused and do not use up the limit', async () => {
  const { say } = await fan('bad');
  assert.equal((await call('POST', 'junk', { text: 'hi' })).status, 401);
  assert.equal((await say('hi', 'nope')).status, 404);
  for (const text of [undefined, 7, ['hi'], '', ' \n ', '\u200b', '\u2800', '\u3164 \u115f', '\u202e', 'a\0b', 'x'.repeat(281)]) {
    assert.equal((await say(text)).status, 400, JSON.stringify(text));
  }
  assert.equal((await say('🏏'.repeat(280))).status, 201);
});

chatTest('a fan gets 5 messages per 10 seconds, even all at once and across matches', async (t) => {
  const [spammer, other] = [await fan('spam'), await fan('calm')];
  const seen = await watch(t, RUN);
  const sent = await Promise.all(Array.from({ length: 20 }, (_, i) => spammer.say(`spam ${i}`, i % 2 ? RUN : OTHER)));
  assert.equal(sent.filter((r) => r.status === 201).length, 5);
  const refused = sent.filter((r) => r.status === 429);
  assert.equal(refused.length, 15);
  for (const r of refused) {
    assert.equal(r.error, 'too_many_messages');
    assert.ok(r.retryAfter >= 9 && r.retryAfter <= 10 && r.wait === String(r.retryAfter));
  }
  assert.equal((await other.say('hello')).status, 201);
  await sleep(100);
  const { rows } = await query('SELECT text FROM chat_messages WHERE match_id = $1 AND user_id = $2', [RUN, spammer.user.id]);
  assert.deepEqual(seen.map((m) => m.message.text).sort(), [...rows.map((r) => r.text), 'hello'].sort());
});

chatTest('places free up one by one, and refused tries do not extend the wait', async () => {
  const key = `${RUN}-window`;
  const go = () => take([[key, 2]], 1);
  assert.ok((await go()).release);
  await sleep(500);
  assert.ok((await go()).release);
  assert.equal((await go()).retryAfter, 1);
  await sleep(600); // the first has expired, the second has not
  assert.ok((await go()).release);
  assert.ok((await go()).retryAfter);
  await clearExpiredLimits();
  assert.ok((await go()).retryAfter, 'a limit still in use must be kept');
  await sleep(1100);
  await clearExpiredLimits();
  assert.equal((await query('SELECT 1 FROM rate_limits WHERE key = $1', [key])).rowCount, 0);
});
