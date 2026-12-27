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

// The network comes first, so nobody is left on an old page. The saved copy is for when
// there is no network, or the server is down or still waking up.
self.addEventListener('fetch', (event) => {
  const { origin, pathname } = new URL(event.request.url);
  if (event.request.method !== 'GET' || origin !== location.origin || !FILES.includes(pathname)) return;
  const saved = () => caches.match(pathname);
  event.respondWith(fetch(event.request).then(
    async (res) => (res.status >= 500 && await saved()) || res,
    async (err) => { const copy = await saved(); if (copy) return copy; throw err; },
  ));
});
