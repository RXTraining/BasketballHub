/* RX.TRAINING service worker — Web Push + app icon badge + offline pages.
   Deploy at the site root so its scope covers the whole app.

   Offline: the app pages (RX.TRAINING at /, Team Master at /team, Game Master at /game), their icons and the
   libraries they load are kept in a cache. Pages are network-first — a fresh copy whenever the
   network answers within a few seconds, the cached copy when it doesn't (no signal in a gym, or a
   signal too weak to use). Data never goes through here: database calls go straight to Supabase
   and each app keeps its own unsent changes on the device. */
const OFFLINE_CACHE = 'rx-offline-v1';
const PAGES = { '/': '/', '/index.html': '/', '/team': '/team', '/team.html': '/team', '/game': '/game', '/game.html': '/game' };
const ASSETS = ['/favicon-64.png', '/icon-192.png', '/icon-512.png', '/manifest.json'];
const LIBS = [/^https:\/\/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/, /^https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/xlsx\//];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(OFFLINE_CACHE).then(c => c.addAll(['/team', '/game', ...ASSETS]).catch(() => {})));
});
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('rx-offline-') && k !== OFFLINE_CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('slow')), ms))]);
async function networkFirst(req, key, ms) {
  const cache = await caches.open(OFFLINE_CACHE);
  try {
    const res = await withTimeout(fetch(req), ms);
    // The host sends /page.html on to /page. A page answered by a redirect can't be handed back for a
    // navigation (Safari refuses it), so send the browser to the final address instead, uncached.
    if (res && res.redirected) return req.mode === 'navigate' ? Response.redirect(res.url, 302) : res;
    if (res && (res.ok || res.type === 'opaque')) cache.put(key, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(key);
    if (hit) return hit;
    throw err;
  }
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin === self.location.origin) {
    if (PAGES[u.pathname] && (req.mode === 'navigate' || req.destination === 'document')) {
      e.respondWith(networkFirst(req, PAGES[u.pathname], 4000)); return;
    }
    if (ASSETS.includes(u.pathname)) { e.respondWith(networkFirst(req, u.pathname, 3000)); return; }
    // Team Master guides: kept once read, so they open in a gym with no signal too
    if (u.pathname.startsWith('/guides/')) { e.respondWith(networkFirst(req, u.pathname, 4000)); return; }
    return;                                   // everything else (api/media, uploads…) untouched
  }
  if (LIBS.some(r => r.test(req.url)) || /^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(req.url)) e.respondWith(networkFirst(req, req.url, 4000));
});

self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {}
  const title = data.title || 'RX.TRAINING';
  const body  = data.body  || 'You have a new message';
  const tag   = data.tag || 'rx-message';

  event.waitUntil((async () => {
    await self.registration.showNotification(title, {
      body, tag, renotify: true,
      icon: '/icon-192.png', badge: '/icon-192.png',
      data: { url: data.url || '/' }
    });
    // Paint the count on the home-screen / app icon.
    // The number means "things waiting for you": unread chat PLUS activity the owner hasn't
    // opened yet. The server sends the combined total on both kinds of push, and it clears
    // when the Activity tab / message thread is viewed.
    // The undefined check matters: an older payload (or any push without a count) must leave
    // the badge alone rather than be read as 0, which would wipe a real count.
    try {
      if (data.badge !== undefined && data.badge !== null &&
          self.navigator && 'setAppBadge' in self.navigator) {
        const badge = Number(data.badge) || 0;
        if (badge > 0) await self.navigator.setAppBadge(badge);
        else await self.navigator.clearAppBadge();
      }
    } catch (e) {}
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) return c.focus(); }
    if (self.clients.openWindow) return self.clients.openWindow(url);
  })());
});
