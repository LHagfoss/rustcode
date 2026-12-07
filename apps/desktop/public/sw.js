const CACHE_NAME = "rustcode-pwa-v2";
const SHELL_KEY = "/index.html";
const STATIC_PREFIXES = ["/assets/"];
const STATIC_PATHS = new Set([
  SHELL_KEY,
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon.png",
]);

const PRECACHE_PATHS = ["/", SHELL_KEY, "/manifest.webmanifest"];

const SERVER_OWNED = [
  "/.well-known/",
  "/app/",
  "/authorize",
  "/authorize/wait",
  "/hooks/",
  "/login",
  "/logo.png",
  "/logout",
  "/mcp",
  "/owner/",
  "/register",
  "/token",
  "/ws",
];

function isStatic(url) {
  if (STATIC_PATHS.has(url.pathname)) return true;
  return STATIC_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

function isServerOwned(url) {
  return SERVER_OWNED.some((path) =>
    path.endsWith("/") ? url.pathname.startsWith(path) : url.pathname === path,
  );
}

function isHtml(response) {
  const type = response.headers.get("content-type") ?? "";
  return type.toLowerCase().includes("text/html");
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => precache(cache))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

async function precache(cache) {
  for (const path of PRECACHE_PATHS) {
    const response = await fetch(path, { redirect: "error" }).catch(() => undefined);
    if (response?.ok) await cache.put(path, response);
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) void cache.put(request, response.clone());
  return response;
}

async function networkFirstShell(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response.type === "opaqueredirect") return response;
    if (response.ok) {
      if (isHtml(response)) void cache.put(SHELL_KEY, response.clone());
      return response;
    }
    if (response.status < 500) return response;
    throw new Error(`the server answered ${response.status}`);
  } catch (error) {
    const cached = await cache.match(SHELL_KEY);
    if (cached) return cached;
    throw error;
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isServerOwned(url)) return;
  if (request.mode !== "navigate" && !isStatic(url)) return;
  event.respondWith(
    request.mode === "navigate" ? networkFirstShell(request) : cacheFirst(request),
  );
});

self.addEventListener("push", (event) => {
  if (!event.data) return;
  let payload = { title: "RustCode", body: "", url: "/" };
  try {
    const parsed = event.data.json();
    if (parsed && typeof parsed === "object") {
      payload = {
        title: typeof parsed.title === "string" && parsed.title ? parsed.title : "RustCode",
        body: typeof parsed.body === "string" ? parsed.body : "",
        url: typeof parsed.url === "string" && parsed.url.startsWith("/") ? parsed.url : "/",
      };
    }
  } catch {
    payload.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: payload.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target =
    event.notification.data && typeof event.notification.data.url === "string"
      ? event.notification.data.url
      : "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(target);
      }
      return undefined;
    }),
  );
});
