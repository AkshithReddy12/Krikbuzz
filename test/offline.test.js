import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { createApp } from '../src/app.js';
import { serviceWorker } from '../src/offline.js';

const get = async (t, path) => {
  const server = createApp().listen(0);
  t.after(() => server.close());
  return (p = path) => fetch(`http://127.0.0.1:${server.address().port}${p}`);
};

// Runs the script the way a browser does, with a made-up network and storage.
function install(script, network) {
  const on = {}, stores = new Map([['old', new Map()]]);
  const context = {
    self: { addEventListener: (type, fn) => { on[type] = fn; }, skipWaiting() {} },
    location: { origin: 'https://app.test' }, URL, Request: class { constructor(path) { this.path = path; } }, fetch: network,
    caches: {
      open: async (name) => ({ addAll: async (list) => stores.set(name, new Map(list.map(({ path }) => [path, `saved ${path}`]))) }),
      keys: async () => [...stores.keys()],
      delete: async (name) => stores.delete(name),
      match: async (path) => [...stores.values()].map((s) => s.get(path)).find(Boolean),
    },
  };
  vm.runInNewContext(script, context);
  const send = async (type, event = {}) => { let result; await on[type]({ ...event, waitUntil: (p) => { result = p; }, respondWith: (p) => { result = p; } }); return result; };
  return { stores, send, ask: (url, method = 'GET') => send('fetch', { request: { url: new URL(url, 'https://app.test').href, method } }) };
}

test('every file the page needs is kept for offline, and is really served', async (t) => {
  const fetchPath = await get(t);
  const res = await fetchPath('/sw.js');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  const files = JSON.parse(/const FILES = (\[.*\]);/.exec(await res.text())[1]);
  const html = await (await fetchPath('/')).text();
  const needed = ['/', '/scorecard.js', '/fonts/archivo.woff2', '/state.js', '/page.js', '/account.js', '/play.js', '/talk.js',
    ...[...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1])];
  for (const path of needed) assert.ok(files.includes(path), path);
  for (const path of files) assert.equal((await fetchPath(path)).status, 200, path); // one missing file would stop the install
  assert.ok(!files.includes('/sw.js'));
  const { icons } = await (await fetchPath('/manifest.webmanifest')).json();
  for (const { src } of icons) assert.ok(files.includes(src), src);
});

test('the network comes first, and the saved page is used when it fails', async (t) => {
  let network = async () => ({ status: 200 });
  const worker = install(await (await (await get(t))('/sw.js')).text(), () => network());
  await worker.send('install');
  await worker.send('activate');
  assert.equal(worker.stores.size, 1, 'the old files are gone');
  assert.deepEqual(await worker.ask('/?match=demo'), { status: 200 });
  assert.equal(await worker.ask('/api/matches/demo'), undefined, 'the API is left alone');
  assert.equal(await worker.ask('/', 'POST'), undefined);
  assert.equal(await worker.ask('https://other.test/main.js'), undefined);
  network = async () => ({ status: 404 });
  assert.deepEqual(await worker.ask('/main.js'), { status: 404 });
  network = async () => ({ status: 503 }); // the server is down or waking up
  assert.equal(await worker.ask('/main.js'), 'saved /main.js');
  network = async () => { throw new TypeError('offline'); };
  assert.equal(await worker.ask('/?match=demo'), 'saved /');
  assert.equal(await worker.ask('/scorecard.js'), 'saved /scorecard.js');
});

test('any changed file makes a new version', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-'));
  t.after(() => rmSync(dir, { recursive: true }));
  cpSync('public', dir, { recursive: true });
  const version = () => /VERSION = '(\w+)'/.exec(serviceWorker(dir, { '/scorecard.js': join(dir, 'state.js') }))[1];
  const before = version();
  assert.equal(version(), before);
  writeFileSync(join(dir, 'talk.js'), '// changed');
  assert.notEqual(version(), before);
});
