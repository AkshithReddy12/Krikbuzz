import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClient } from '@redis/client';
import { createBus } from '../src/bus.js';

const url = process.env.REDIS_URL || 'redis://localhost:6380';
const probe = createClient({ url, socket: { reconnectStrategy: false } }).on('error', () => {});
const redisUp = await probe.connect().then(() => true, () => false);
if (redisUp) probe.destroy();

async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; !check(); await sleep(5)) assert.ok(Date.now() < end, 'timed out');
}

// Stands in for the network to Redis, so a test can cut or freeze it.
async function proxy(t) {
  const { hostname, port } = new URL(url);
  const pairs = new Set();
  let refuse = false;
  const server = net.createServer((near) => {
    if (refuse) return near.destroy();
    const far = net.connect(port || 6379, hostname);
    for (const [a, b] of [[near, far], [far, near]]) a.on('data', (d) => b.write(d)).on('error', () => {}).on('close', () => b.destroy());
    pairs.add([near, far]);
  }).listen(0);
  await once(server, 'listening');
  const each = (fn) => pairs.forEach((pair) => pair.forEach(fn));
  t.after(() => { each((s) => s.destroy()); server.close(); });
  return {
    url: `redis://127.0.0.1:${server.address().port}`,
    cut() { refuse = true; each((s) => s.destroy()); },
    freeze() { each((s) => s.pause()); },
    restore() { refuse = false; },
  };
}

function busTest(name, fn) {
  test(name, async (t) => {
    if (!redisUp) return t.skip('Redis is not running');
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});
    const channel = `test-${process.pid}-${name}`;
    // A copy of the server, with a stand-in hub that writes down what its fans get.
    const copy = async (watched = ['m'], via = url) => {
      const sent = [], woken = [];
      const hub = { sent, woken, wake: (id) => woken.push(id), broadcast: (id, m) => sent.push([id, m]), isWatched: (id) => watched.includes(id), watched: () => watched };
      const bus = createBus({ url: via, hub, channel, beatMs: 100 });
      t.after(() => bus.close());
      return { bus, sent, woken };
    };
    // Sends until the other copy hears it, because both need a moment to connect.
    const link = async (a, b) => {
      for (const [from, to] of [[a, b], [b, a]]) await until(() => to.woken.includes('hello') || void from.bus.wake('hello'));
      await sleep(50);
      [a, b].forEach((c) => { c.sent.length = 0; c.woken.length = 0; });
    };
    await fn({ copy, link, channel, t });
  });
}

const chat = (n) => ({ type: 'chat', message: { id: n } });

busTest('a message or ball on one copy reaches fans on both, once and in order', async ({ copy, link }) => {
  const a = await copy(), b = await copy();
  await link(a, b);
  for (let i = 0; i < 20; i++) a.bus.broadcast('m', chat(i));
  a.bus.wake('m');
  await until(() => b.woken.length);
  await sleep(50); // long enough for a repeat to show up
  for (const { sent, woken } of [a, b]) {
    assert.deepEqual(sent, Array.from({ length: 20 }, (_, i) => ['m', chat(i)]));
    assert.deepEqual(woken, ['m']);
  }
});

busTest('a match counts as watched while any copy has fans there', async ({ copy }) => {
  const a = await copy([]), b = await copy(['m']);
  await until(() => a.bus.isWatched('m'));
  assert.equal(a.bus.isWatched('other'), false);
  b.bus.close();
  await until(() => !a.bus.isWatched('m'));
});

busTest('while Redis is down each copy serves its own fans, then everyone catches up', async ({ copy, link, t }) => {
  const net = await proxy(t);
  const a = await copy(['m'], net.url), b = await copy();
  await link(a, b);
  net.cut();
  await sleep(150);
  a.bus.broadcast('m', chat(1));
  assert.deepEqual(a.sent, [['m', chat(1)]]);
  net.restore();
  const refreshed = ['m', { type: 'refresh' }];
  await until(() => a.sent.length > 1 && b.sent.length);
  assert.deepEqual([a.sent[1], b.sent], [refreshed, [refreshed]], 'old news is not sent late');
  a.bus.broadcast('m', chat(2));
  await until(() => b.sent.length === 2);
});

busTest('a connection that goes silent is replaced', async ({ copy, link, t }) => {
  const net = await proxy(t);
  const a = await copy(['m'], net.url), b = await copy();
  await link(a, b);
  net.freeze();
  await until(() => a.sent.length && b.sent.length);
  assert.deepEqual([a.sent[0], b.sent[0]], Array(2).fill(['m', { type: 'refresh' }]));
  b.bus.broadcast('m', chat(1));
  await until(() => a.sent.some(([, m]) => m.type === 'chat'));
});

busTest('a broken message is ignored', async ({ copy, link, channel, t }) => {
  const a = await copy(), b = await copy();
  await link(a, b);
  const client = await createClient({ url }).connect();
  t.after(() => client.destroy());
  await client.publish(channel, 'not json');
  a.bus.broadcast('m', chat(1));
  await sleep(250); // a few beats
  assert.deepEqual(b.sent, [['m', chat(1)]], 'and is not taken for an outage');
});

test('without Redis there is one copy, and the hub is used directly', () => {
  const hub = { wake() {}, broadcast() {}, isWatched() {} };
  const { close, ...bus } = createBus({ url: '', hub });
  assert.deepEqual(bus, hub);
  close();
});
