'use strict';
// Service worker: makes the app installable and usable offline.
//
// `make stage` fills in VERSION and PRECACHE below: the same content hash
// that stamps the asset URLs, and those stamped URLs. Unstamped (as in the
// source tree) the page doesn't register this worker at all.
//
// - Our own files: network first (so a deploy shows up on the next online
//   visit), falling back to the cache offline or on a very slow network.
//   They're precached on install, so a new version works offline as soon as
//   it's installed.
// - Everything from other origins (PyScript, the Pyodide runtime and numpy
//   from the CDNs): cache first. Those URLs are versioned and never change.
//   The page can't list them up front, so the worker caches them as they're
//   fetched, and the page also sends the list of what it loaded (see
//   `warmOfflineCache` in app.js), which covers the first visit, before the
//   worker controlled the page.

const VERSION = 'ef3e590c86';
const PRECACHE = ['./', 'app.js?v=ef3e590c86', 'lib.js?v=ef3e590c86', 'style.css?v=ef3e590c86', 'main.py?v=ef3e590c86', 'pyscript-ef3e590c86.toml', 'vendor/xlsx.full.min.js', './app_lib/bridge.py?v=ef3e590c86', './app_lib/__init__.py?v=ef3e590c86', './app_lib/rotations.py?v=ef3e590c86', './app_lib/split.py?v=ef3e590c86', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const APP_CACHE = `teams-app-${VERSION}`;
const CDN_CACHE = 'teams-cdn-v1';
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_CACHE)
      .then((cache) =>
        cache.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' }))),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('teams-app-') && k !== APP_CACHE)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === self.location.origin) {
    if (!url.pathname.startsWith(new URL(self.registration.scope).pathname))
      return;
    event.respondWith(networkFirst(req));
  } else if (url.protocol === 'https:') {
    event.respondWith(cacheFirst(req));
  }
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'warm' && Array.isArray(event.data.urls))
    event.waitUntil(warm(event.data.urls));
});

async function networkFirst(req) {
  const cache = await caches.open(APP_CACHE);
  // Pages are stored under their path alone: the query string only carries
  // players and settings, so any shared link opens offline.
  const key = req.mode === 'navigate' ? stripSearch(req.url) : req;
  const network = fetch(req).then((res) => {
    if (res.ok) cache.put(key, res.clone());
    return res;
  });
  const cached = async () =>
    (await cache.match(key)) ||
    // an asset stamped by an older version
    (await cache.match(req, { ignoreSearch: true })) ||
    // any other page in scope: the app's start page
    (req.mode === 'navigate'
      ? await cache.match(self.registration.scope)
      : undefined);
  try {
    return await withTimeout(network, NETWORK_TIMEOUT_MS, async () => {
      const hit = await cached();
      if (!hit) throw new Error('slow network, nothing cached');
      return hit;
    });
  } catch (err) {
    const hit = await cached();
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CDN_CACHE);
  const hit = await cache.match(req, { ignoreVary: true });
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
  return res;
}

async function warm(urls) {
  const cache = await caches.open(CDN_CACHE);
  await Promise.all(
    urls.map(async (u) => {
      try {
        const url = new URL(u);
        if (url.origin === self.location.origin || url.protocol !== 'https:')
          return;
        if (await cache.match(u, { ignoreVary: true })) return;
        let res = await fetch(u, { mode: 'cors', credentials: 'omit' }).catch(
          () => null,
        );
        if (!res || !res.ok) res = await fetch(u, { mode: 'no-cors' });
        if (res.ok || res.type === 'opaque') await cache.put(u, res);
      } catch (err) {
        // best effort: a missed file is fetched (and cached) on next use
      }
    }),
  );
}

function stripSearch(u) {
  const url = new URL(u);
  url.search = '';
  url.hash = '';
  return url.href;
}

// Resolves with `promise`, or with fallback() if that settles first after
// `ms`; if fallback() fails, keeps waiting for `promise`.
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      fallback().then(
        (v) => {
          if (!done) {
            done = true;
            resolve(v);
          }
        },
        () => {},
      );
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        if (!done) {
          done = true;
          resolve(v);
        }
      },
      (e) => {
        clearTimeout(timer);
        if (!done) {
          done = true;
          reject(e);
        }
      },
    );
  });
}
