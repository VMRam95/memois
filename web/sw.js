// App-shell service worker. Bump VERSION on every web release: the page then offers "Update".
// Only the public, versioned shell is cached. The team API (api/) always goes to the network.
const VERSION = '2.1.1';
const CACHE = 'notes-' + VERSION;
const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'db.js', 'api.js', 'orb.js', 'player.js', 'live.js', 'pcm-worklet.js', 'changelog.json', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-64.png', 'icons/mark-128.png', 'icons/mark-512.png', 'living.js', 'i18n.js',
  'fonts/dm-sans-latin.woff2', 'fonts/ibm-plex-mono-400-latin.woff2', 'fonts/ibm-plex-mono-500-latin.woff2',
];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))));

self.addEventListener('activate', (e) =>
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('memois-') || k.startsWith('notes-')) && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  ),
);

self.addEventListener('message', (e) => {
  if (e.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith(new URL('api/', self.registration.scope).pathname)) return;
  // Shell and assets come from the same versioned cache, so HTML and JS never mix versions.
  const hit = req.mode === 'navigate' ? caches.match('index.html') : caches.match(req, { ignoreSearch: true });
  e.respondWith(hit.then((r) => r || fetch(req)));
});

// Web Push: the backend (pending, see docs/MOBILE-PWA.md) sends {title, body, url}.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data?.json() ?? {}; } catch { d = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Notes', { body: d.body, icon: 'icons/icon-192.png', badge: 'icons/mark-128.png', data: { url: d.url } }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const client = list[0];
      if (!client) return self.clients.openWindow(url);
      client.postMessage({ navigate: url });
      return client.focus();
    }),
  );
});
