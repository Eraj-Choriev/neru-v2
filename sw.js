// NŪR — Service Worker
// Strategy:
//  - HTML / CSS / JS: network-first with cache fallback. Because these files
//    are NOT fingerprinted (plain /css/style.css, /js/app.js), a cache-first
//    strategy could serve a stale stylesheet against fresh HTML — which broke
//    the layout on returning mobile clients. Network-first keeps the shell in
//    lockstep online, and still works offline via the cache fallback.
//  - Images / fonts: cache-first (effectively immutable).
//  - Map tiles + API + analytics: never cached, always straight to network.

const CACHE = 'nur-shell-v76';
const SHELL = [
  '/',
  '/index.html',
  '/css/style.css?v=76',
  '/css/components.css?v=76',
  '/js/i18n.js?v=76',
  '/js/api.js?v=76',
  '/js/power.js?v=76',
  '/js/parking.js?v=76',
  '/js/geolocation.js?v=76',
  '/js/finder.js?v=76',
  '/js/config.js?v=76',
  '/js/vendor/number-flow.js?v=76',
  '/js/toast.js?v=76',
  '/js/drawer.js?v=76',
  '/js/map.js?v=76',
  '/js/ui.js?v=76',
  '/js/notifications.js?v=76',
  '/js/router.js?v=76',
  '/js/analytics.js?v=76',
  '/js/parking-session.js?v=76',
  '/js/palette.js?v=76',
  '/js/pwa.js?v=76',
  '/js/glass.js?v=76',
  '/js/app.js?v=76',
  '/logo.png',
  '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png',
  '/assets/icons/apple-touch-icon.png',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Notifications shown via registration.showNotification() (the only path that
// works in an installed Android PWA) are dismissed by the SW, not the page —
// so the SW has to be the one that brings the app back to the front.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // A button on the parking question ("Start" / "Not now"): hand it to the
  // page, which owns the session. "Not now" does not need to bring it forward.
  const action = event.action;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      if (action) list.forEach((client) => client.postMessage({ type: 'pk-action', action }));
      if (action === 'pk-later' && list.length) return undefined;
      for (const client of list) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow('/');
    })
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Don't cache API / analytics / tiles — always network
  const networkOnly =
    url.hostname.endsWith('.2gis.com') ||
    url.hostname.endsWith('.2gis.ru') ||
    url.hostname.includes('parking.dc.tj') ||
    (url.origin === self.location.origin && url.pathname.startsWith('/api/')) || // feed relay (vercel.json)
    url.hostname.includes('router.project-osrm.org') ||
    url.hostname.includes('cloudflareinsights.com');

  if (networkOnly) return;

  const cacheable = (res) =>
    res && res.status === 200 && (res.type === 'basic' || res.type === 'cors');

  // Images / fonts / recorded phrases are effectively immutable → cache-first
  if (/\.(png|jpe?g|svg|webp|ico|gif|woff2?|mp3)$/i.test(url.pathname)) {
    event.respondWith(
      caches.match(req).then((cached) =>
        cached ||
        fetch(req).then((res) => {
          if (cacheable(res)) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
      )
    );
    return;
  }

  // HTML / CSS / JS (and font CSS): network-first, cache fallback offline.
  // Guarantees online users always get matching, current shell files.
  event.respondWith(
    fetch(req).then((res) => {
      if (cacheable(res)) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req))
  );
});
