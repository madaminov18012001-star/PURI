// PURI Kuryer: ilova qobig'ini keshlaydi (internet uzilganda ham ochiladi). API so'rovlari keshlanmaydi.
const C = "puri-kuryer-v1", SHELL = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "../app/vendor/leaflet/leaflet.js", "../app/vendor/leaflet/leaflet.css"];
self.addEventListener("install", e => { e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)).catch(() => {})); self.skipWaiting(); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.pathname.includes("/api/") || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); } return r; }).catch(() => caches.match(e.request)));
});
