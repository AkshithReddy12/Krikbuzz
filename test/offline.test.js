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
    location: { origin: 'https://app.test' }, URL,
    setTimeout: (fn) => setTimeout(fn, 20), // 3 seconds in a browser
    Request: class { constructor(path) { this.path = path; } }, fetch: network,
    caches: {
      open: async (name) => ({ addAll: async (list) => stores.set(name, new Map(list.map(({ path }) => [path, `saved ${path}`]))) }),
      keys: async () => [...stores.keys()],
      delete: async (name) => stores.delete(name),
      match: async (path) => [...stores.values()].map((s) => s.get(path)).find(Boolean),
    },
  };
  vm.runInNewContext(script, context);
  const send = async (type, event = {}) => { let result; await on[type]({ ...event, waitUntil: (p) => { result = p; }, respondWith: (p) => { result = p; } }); return result; };
  return { stores, send,
    ask: (url, { method = 'GET', page, clientId } = {}) => send('fetch', {
      request: { url: new URL(url, 'https://app.test').href, method, mode: page ? 'navigate' : 'no-cors' }, resultingClientId: page, clientId }) };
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

async function worker(t) {
  const fetchPath = await get(t);
  const version = (await fetchPath('/')).headers.get('x-page-version');
  const answer = (status, v = version) => ({ status, headers: new Headers(v && { 'x-page-version': v }) });
  const net = { now: async () => answer(200) };
  const sw = install(await (await fetchPath('/sw.js')).text(), () => net.now());
  await sw.send('install');
  await sw.send('activate');
  return { ...sw, net, answer };
}
const failures = {
  'no network': async () => { throw new TypeError('offline'); },
  'the server is down': async () => ({ status: 503, headers: new Headers() }),
  'no answer': () => new Promise(() => {}),
};

test('the network comes first, and only for the page and its files', async (t) => {
  const { stores, ask, net, answer } = await worker(t);
  assert.equal(stores.size, 1, 'the old files are gone');
  assert.equal((await ask('/?match=demo', { page: 'a' })).status, 200);
  assert.equal(await ask('/api/matches/demo'), undefined, 'the API is left alone');
  assert.equal(await ask('/', { method: 'POST' }), undefined);
  assert.equal(await ask('https://other.test/main.js'), undefined);
  net.now = async () => answer(404);
  assert.equal((await ask('/main.js')).status, 404);
});

for (const [name, fail] of Object.entries(failures)) {
  test(`the saved page opens when: ${name}`, async (t) => {
    const { ask, net } = await worker(t);
    net.now = fail;
    assert.equal(await ask('/?match=demo', { page: 'a' }), 'saved /');
    assert.equal(await ask('/scorecard.js', { clientId: 'a' }), 'saved /scorecard.js');
    assert.equal(await ask('/main.js'), 'saved /main.js', 'Safari before 16 gives no id');
  });
}

test('a page never gets files of two versions', async (t) => {
  const { ask, net, answer } = await worker(t);
  net.now = async () => answer(200, 'newer');
  assert.equal((await ask('/', { page: 'new' })).status, 200);
  assert.equal(await ask('/main.js', { clientId: 'new' }), undefined, 'a newer page uses the network alone');
  net.now = failures['no network'];
  await ask('/', { page: 'old' });
  net.now = async () => answer(200, 'newer'); // back, halfway through opening the saved page
  assert.equal(await ask('/main.js', { clientId: 'old' }), 'saved /main.js');
  net.now = async () => answer(200);
  await ask('/', { page: 'same' });
  assert.equal(await ask('/main.js', { clientId: 'same' }), 'saved /main.js', 'the same version needs no waiting');
});

test('any changed file makes a new version', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'krikbuzz-'));
  t.after(() => rmSync(dir, { recursive: true }));
  cpSync('public', dir, { recursive: true });
  const version = () => serviceWorker(dir, { '/scorecard.js': join(dir, 'state.js') }).version;
  const before = version();
  assert.equal(version(), before);
  writeFileSync(join(dir, 'talk.js'), '// changed');
  assert.notEqual(version(), before);
});
