// Offline shell. Code (HTML, JS, CSS) is network-first so a deploy takes effect on the next load:
// serving cached modules beside a fresh index.html ran old and new code together. Fonts, icons and
// shell audio rarely change and stay cache-first. Supabase (data, audio) and CDN requests are
// cross-origin and go straight to the network.
const CACHE = 'hark-daily-v128';
// On a weak link, fall back to the cached copy rather than hold the boot for a slow download.
const NETWORK_WAIT_MS = 1500;
const SHELL = [
  '/', '/404.html', '/config.js', '/css/styles.css', '/css/legal.css', '/manifest.webmanifest',
  '/audio/gap.mp3', '/audio/sting-open.mp3', '/audio/sting-section.mp3', '/audio/sting-close.mp3',
  '/fonts/plus-jakarta-sans.woff2', '/fonts/space-grotesk.woff2',
  '/icons/icon.svg', '/icons/logo-transparent.png', '/icons/icon-96.png', '/icons/icon-192.png', '/icons/icon-512.png',
  '/icons/covers/sports.svg', '/icons/covers/tech.svg', '/icons/covers/markets.svg',
  '/icons/covers/politics.svg', '/icons/covers/entertainment.svg', '/icons/covers/science.svg',
  '/icons/covers/ai.svg', '/icons/covers/default.svg',
  '/js/vendor/supabase.min.js',
  '/js/app.js', '/js/api.js', '/js/storypack.js', '/js/engagement.js', '/js/player.js', '/js/sheets.js', '/js/landing.js',
  '/js/design.js', '/js/network.js', '/js/audio-processor.js', '/js/pages/sources.js', '/js/pages/settings.js', '/js/pages/admin.js',
  '/sitemap.xml', '/robots.txt'
];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the HTTP cache, so the precache holds this deploy's files, not older copies.
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Dynamic audio streams (packs, stories) stream with range requests; bypass SW.
  // Static shell audio (/audio/separator.mp3, /audio/gap.mp3) is served from cache.
  // Serverless APIs (/api/*) are dynamic and should never be cached or intercepted by SW.
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.endsWith('.mp3') && !url.pathname.startsWith('/audio/')) return;
  if (e.request.headers.has('range')) return;

  // Cache-first for assets that rarely change, refreshed in the background.
  const isAsset = url.pathname.startsWith('/fonts/') ||
                  url.pathname.startsWith('/icons/') ||
                  url.pathname.startsWith('/audio/') ||
                  url.pathname === '/manifest.webmanifest';

  if (isAsset) {
    e.respondWith(
      caches.match(e.request).then((cached) => {
        const fetchPromise = fetch(e.request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(e.request, copy));
          }
          return res;
        }).catch(() => null);
        return cached || fetchPromise;
      })
    );
    return;
  }

  // Stale-while-revalidate for JS/CSS code bundles so reloads are instant while updates land in background.
  const isCodeBundle = url.pathname.endsWith('.js') || url.pathname.endsWith('.css');
  if (isCodeBundle) {
    e.respondWith(staleWhileRevalidate(e.request));
    return;
  }

  // Network-first for HTML navigation requests, with the cache as the offline or slow-link fallback.
  e.respondWith(networkFirst(e.request));
});

function staleWhileRevalidate(request) {
  return caches.match(request).then((cached) => {
    const fetchPromise = fetch(request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(request, copy));
      }
      return res;
    }).catch(() => cached || new Response('Network error', { status: 503, statusText: 'Service Unavailable' }));
    return cached || fetchPromise;
  });
}

function networkFirst(request) {
  const network = fetch(request).then((res) => {
    if (res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(request, copy));
    }
    return res;
  });
  network.catch(() => {}); // a late failure after the cache already answered is not an error
  const fallback = () => caches.match(request).then((cached) => {
    if (cached) return cached;
    if (request.mode === 'navigate') return caches.match('/');
    return null;
  });
  const slow = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS)).then(fallback);
  return Promise.race([network, slow.then((cached) => cached || network)])
    .catch(() => fallback())
    .then((res) => res || new Response('Network error', { status: 503, statusText: 'Service Unavailable' }));
}

self.addEventListener('push', (e) => {
  let data = {};
  try {
    data = e.data ? e.data.json() : {};
  } catch {
    try { data = { body: e.data.text() }; } catch { /* ignore */ }
  }
  e.waitUntil(self.registration.showNotification(data.title || 'Hark Daily', {
    body: data.body || "Today's episode is ready.",
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-96.png',
    tag: 'hark-daily',
    renotify: true,
    vibrate: [200, 100, 200],
    data: { url: data.url || '/' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const rawTarget = e.notification.data?.url || '/';
  let target = '/';
  try {
    const parsed = new URL(rawTarget, self.location.origin);
    if (parsed.origin === self.location.origin) {
      target = parsed.pathname + parsed.search + parsed.hash;
    }
  } catch {
    target = '/';
  }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    for (const w of wins) {
      if ('focus' in w) {
        if ('navigate' in w && target && target !== '/') w.navigate(target);
        return w.focus();
      }
    }
    return self.clients.openWindow(target);
  }));
});

