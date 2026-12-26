import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { signUp } from '../src/auth.js';
import { pool, query } from '../src/db.js';
import { createHub } from '../src/hub.js';
import { createModerator, hasBlockedWord } from '../src/moderation.js';
import { clearExpiredLimits, take } from '../src/rate-limit.js';
import { migrate } from '../scripts/migrate.js';

const RUN = `chat-${process.pid}-${Date.now()}`;
const OTHER = `${RUN}-other`;
const userIds = [];
const judged = [];
let verdict = 'ok';
let dbUp, server, hub;

before(async () => {
  dbUp = await query('SELECT 1').then(() => true, () => false);
  if (!dbUp) return;
  await migrate({ log: () => {} });
  await query(`INSERT INTO matches (id, title, team_a, team_b) VALUES ($1, 't', 'A', 'B'), ($2, 't', 'A', 'B')`, [RUN, OTHER]);
  await query("DELETE FROM rate_limits WHERE key IN ('ai-chat-minute', 'ai-chat-day')");
  const app = createApp({ chatAi: async (q) => { judged.push(q); return verdict; } });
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
    await query('DELETE FROM rate_limits WHERE strpos(key, $1) > 0 OR key = ANY($2)', [RUN, ['ai-chat-minute', 'ai-chat-day', ...userIds.flatMap((id) => [`chat:${id}`, `ai-chat-fan:${id}`, `ai-chat-fan-minute:${id}`])]]);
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

chatTest('a blocked message is refused, never stored or sent, and counts toward the limit', async (t) => {
  await query("DELETE FROM rate_limits WHERE key = 'ai-chat-minute'");
  const { say } = await fan('rude');
  const seen = await watch(t, RUN);
  verdict = 'Block.';
  judged.length = 0;
  t.after(() => { verdict = 'ok'; });
  const { status, error } = await say('I know where you live, Rao "ok"');
  assert.deepEqual([status, error], [422, 'message_not_allowed']);
  assert.deepEqual([judged[0].prompt, judged[0].ifBlocked], [JSON.stringify('I know where you live, Rao "ok"'), 'block']);
  assert.equal((await say('What a shot! 🔥')).status, 201);
  assert.equal((await say('f.u.c.k off')).status, 422);
  assert.equal(judged.length, 1, 'clear cases must not use the AI limit');
  await say('you again');
  assert.equal((await say('idiot 3')).status, 422, 'over the AI limit for one fan, so the strict list decides');
  assert.equal(judged.length, 2);
  assert.equal((await say('What a shot!')).status, 429);
  await sleep(100);
  assert.deepEqual(seen.map((m) => m.message.text), ['What a shot! 🔥']);
  const { messages } = await call('GET');
  assert.ok(!messages.some((m) => /you|live/.test(m.text)));
});

chatTest('without AI or over its limits, a stricter list decides', async () => {
  let asked = 0;
  const using = (reply, limits) => createModerator({ ai: async () => { asked++; return reply; }, perMinute: 100, perDay: 1e6, perFanMinute: 100, ...limits });
  const id = `${RUN}-ai`;
  for (const reply of [null, '', 'ok', 'I would not block this', 'ok or block']) assert.equal(await using(reply)(id, 'you lot'), true, String(reply));
  assert.equal(await using('BLOCK')(id, 'you lot'), false);
  assert.equal(await using(null)(id, 'you fucker'), false);
  assert.equal(await using('ok')(id, 'what an idiot shot'), true, 'AI decides when it can');
  assert.equal(await using(null)(id, 'what an idiot shot'), false);
  assert.equal(asked, 8);
  assert.equal(await using('block', { perFan: 8 })(id, 'you lot'), true);
  assert.equal(await using('block', { perDay: 1 })(id, 'you lot'), true);
  assert.equal(await using('block', { perMinute: 1 })(id, 'you lot'), true);
  assert.equal(await using('block', { perFanMinute: 8 })(id, 'you lot'), true);
  assert.equal(asked, 8);
  // From the review: all of these were posted once the AI limit was used up.
  const noAi = using(null);
  for (const text of ['you are an idiot', 'go die', 'I will kill you', 'you bastard', 'piece of shit', 'I will find you and hurt you', 'I know where you live', "you're so stupid", 'Hope Rao dies', 'burn in hell', 'you guys are trash', 'you lot are pathetic', 'call 987-654-3210', 'go back to your country', 'go back to where you came from', 'you people should be deported', 'get cancer', 'send nudes', 'Rao should be shot', 'break his legs', 'you all are trash',
    'call 98765 43210', 'cash at www.bet.com', 'kutte', 'sh1t', 'I-D-I-O-T']) assert.equal(await noAi(id, text), false, text);
  for (const text of ['Terrible bowling from Reddy today', 'Smashed him out of the park!', 'killer over', 'He will break the record', 'Dickwella and Cockburn', 'We will beat you tomorrow', 'classic shot, passed 100',
    'Rao needs to find his form', 'that shot was a bit chancy', '176/5 in 20.0 overs', 'the crowd goes wild!!', 'diehard fan', '6 4 6 4 1 1 2 6 4 4 what an innings', 'a shot to die for', 'scores 176 180 165 190', '10 12 14 16 18 runs an over', 'their bowling was rubbish', 'go back to the pavilion']) assert.equal(await noAi(id, text), true, text);
  assert.equal(await using('block', { perFan: 53 })(id, 'you lot'), false, 'a refusal by the minute limit gives the place back');
});

test('the word filter sees through common tricks, and leaves ordinary words alone', () => {
  for (const text of ['FUCK', 'fuuuuck this', 'f u c k', 'f*ck you', 'motherfucker', 'b1tch', 'n1gg3rs', 'ｆｕｃｋ', 'fu\u200bck', 'fúck', 'kill yourself', 'madarchod', 'what a sh0t, b!tch', 'kill yourself!!', 'kys!!', 'g4ndu!!', 'kys!!you', 'b i t c h', 'bit-ch', 'bítch', 'bit\u200bch', 'gandu!!', 'fck you', 'f**k you', 'fu ck you', 'fu-ck', 'kill-yourself', 'asshole', 'chutiye', 'मादरचोद']) {
    assert.equal(hasBlockedWord(text), true, text);
  }
  for (const text of ['Pakistan won', 'Niger', 'Scunthorpe', 'killer over', 'smashed him', 'a b c d', 'retired hurt', 'six!!! 4 more', 'Fakhar Zaman', 'cocktail', '6 4 6 4', 'a bit challenging', 'who reached 50?', 'if u ckeck', 'Fukushima', 'गाड़ी', 'शानदार शॉट']) {
    assert.equal(hasBlockedWord(text), false, text);
  }
});
