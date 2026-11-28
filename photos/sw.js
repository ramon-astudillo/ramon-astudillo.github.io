// App-shell cache so the page opens offline. Dropbox calls pass straight
// through (other origin); the photo list and thumbnails live in IndexedDB.
const CACHE_NAME = "photos-shell-v16";
const SHELL_FILES = ["./", "./index.html", "./config.js", "./dropbox.js", "./app.js",
  "./manifest.json", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (event) => {
  // From the network, not the browser's HTTP cache: a new worker must get the new files.
  event.waitUntil(caches.open(CACHE_NAME).then((cache) =>
    cache.addAll(SHELL_FILES.map((f) => new Request(f, { cache: "reload" })))));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))));
  self.clients.claim();
});

// The app files come from this cache, so the installed version keeps running
// until "Update" in Settings (the gear shows a dot when a newer one is
// deployed, as in SharedTODO). Anything else (the update check, test data)
// goes to the network.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== "GET") return;
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request).catch(() =>
    new Response("Offline and not saved yet.", { status: 503, headers: { "Content-Type": "text/plain" } }))));
});
