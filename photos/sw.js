const CACHE_NAME = "photos-shell-v145";
const SHELL_FILES = ["./", "./index.html", "./config.js", "./dropbox.js", "./world.js", "./app.js",
  "./manifest.json", "./icon-192.png", "./icon-512.png"];

self.addEventListener("install", (event) => {

  event.waitUntil(caches.open(CACHE_NAME).then((cache) => Promise.all(SHELL_FILES.map((f) =>
    fetch(new Request(f + "?sw=" + CACHE_NAME, { cache: "reload" })).then((resp) => {
      if (!resp.ok) throw new Error(f + ": " + resp.status);
      return cache.put(f, resp);
    })))));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) =>

    Promise.all(keys.filter((k) => k.startsWith("photos-") && k !== CACHE_NAME).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== "GET") return;
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request).catch(() =>
    new Response("Offline and not saved yet.", { status: 503, headers: { "Content-Type": "text/plain" } }))));
});
