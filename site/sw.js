// Service worker: app works offline for the shell and for everything already opened once.
// Data files carry ?v=<build> so a new build never mixes with old cached index files.
const SHELL = "shell-561b43c6965d93be";
const DATA = "data";
const SHELL_FILES = ["./", "manifest.webmanifest", "icons/logo.svg", "icons/icon-192.png", "icons/favicon-32.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== SHELL && k !== DATA).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// page tells us the current build: drop data cached for older builds
self.addEventListener("message", async e => {
  if (e.data?.type !== "version") return;
  const c = await caches.open(DATA);
  for (const r of await c.keys()) {
    const v = new URL(r.url).searchParams.get("v");
    if (v && v !== e.data.v) c.delete(r);
  }
});

async function trim(c, max = 1500) {
  const ks = await c.keys();
  for (let i = 0; i < ks.length - max; i++) await c.delete(ks[i]);
}

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/pdf/")) return;
  if (url.pathname.endsWith("/data/manifest.json")) {          // always try fresh
    e.respondWith(fetch(e.request, { cache: "no-store" }).then(r => {
      const copy = r.clone(); caches.open(DATA).then(c => c.put(url.pathname, copy)); return r;
    }).catch(() => caches.match(url.pathname)));
    return;
  }
  if (url.pathname.includes("/data/") && url.searchParams.has("v")) {   // immutable per build
    e.respondWith(caches.open(DATA).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) { c.put(e.request, r.clone()); trim(c); }
      return r;
    }));
    return;
  }
  // anything carrying ?v= (code and data) never changes: cache first, by exact URL
  if (url.searchParams.has("v")) {
    e.respondWith(caches.open(url.pathname.includes("/data/") ? DATA : SHELL).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r.ok) c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  // pages: network first so a new version shows at once; cached copy when offline
  if (e.request.mode === "navigate") {
    const home = url.pathname === "/" || url.pathname.endsWith("/index.html");
    e.respondWith(fetch(e.request).then(r => {
      if (home && r.ok) { const copy = r.clone(); caches.open(SHELL).then(c => c.put("./", copy)); }
      return r;
    }).catch(() => (home ? caches.match("./") : caches.match(e.request))));
    return;
  }
  // icons, manifest: cache, refreshed in the background
  e.respondWith(caches.open(SHELL).then(async c => {
    const hit = await c.match(e.request);
    const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
