import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { finishAndExit } from '../src/shutdown.js';

async function start(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server;
}

test('a connection that never says anything does not hold up shutdown', async (t) => {
  const server = await start(t);
  const silent = connect(server.address().port, '127.0.0.1');
  t.after(() => silent.destroy());
  silent.on('error', () => {});
  await Promise.all([once(server, 'connection'), once(silent, 'connect')]);

  const exited = new Promise((resolve) => finishAndExit(server, { waitMs: 100, exit: () => resolve('exited') }));
  assert.equal(await Promise.race([exited, sleep(3000, 'still running')]), 'exited');
});

test('a request in progress is answered before the process exits', async (t) => {
  let answer;
  const server = await start(t, (_req, res) => { answer = () => res.end('done'); });
  const reply = fetch(`http://127.0.0.1:${server.address().port}`, { headers: { connection: 'close' } });
  await once(server, 'request');

  let exited = false;
  const exit = new Promise((resolve) => finishAndExit(server, { waitMs: 3000, exit: () => { exited = true; resolve(); } }));
  await sleep(100);
  assert.equal(exited, false);
  answer();
  assert.equal(await (await reply).text(), 'done');
  await exit;
});
