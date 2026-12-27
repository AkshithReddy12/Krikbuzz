// Lets the page open without internet. The server puts VERSION and FILES above this line, see
// src/offline.js. A changed file means a new VERSION, so the browser installs this again.
// Only the page's own files are kept here. The page itself saves the match, in main.js.
self.addEventListener('install', (event) => {
  // All the files or none, so an old one never meets a new one.
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(FILES.map((path) => new Request(path, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((name) => name !== VERSION).map((name) => caches.delete(name)))));
});

const copyOf = (path) => caches.match(path);
const usable = (res) => res && res.status < 500;
// The answer, or nothing when there is none within 3 seconds, as with a weak signal.
const soon = (answer) => Promise.race([answer, new Promise((done) => { setTimeout(done, 3000); })]).catch(() => {});

// Where each open page gets its files, so that files of two versions never meet.
const source = new Map(); // client id -> 'saved' or 'network'

// The network comes first, so nobody is left on an old page. The saved copy is for when
// there is no network, or the server is down or doesn't answer.
async function openPage({ request, resultingClientId: id }) {
  const answer = fetch(request);
  const res = await soon(answer);
  const copy = usable(res) ? null : await copyOf('/');
  // With the same version, the saved files are the right ones, and need no waiting.
  const saved = copy || res?.headers.get('x-page-version') === VERSION;
  if (id) source.set(id, saved ? 'saved' : 'network');
  return copy || res || answer;
}

async function getFile(request, path, from) {
  const early = from === 'saved' && await copyOf(path);
  if (early) return early;
  const answer = fetch(request);
  const res = await soon(answer);
  return (usable(res) ? res : await copyOf(path)) || res || answer;
}

self.addEventListener('fetch', (event) => {
  const { request, clientId } = event;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== 'GET' || origin !== location.origin || !FILES.includes(pathname)) return;
  if (request.mode === 'navigate' && pathname === '/') return event.respondWith(openPage(event));
  const from = source.get(clientId); // unknown on Safari before 16
  if (from !== 'network') event.respondWith(getFile(request, pathname, from));
});
