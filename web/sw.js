// MiniArcade Service Worker：版本化静态缓存 + 单机三款棋类离线可玩
// 缓存键随全站 ?v= 版本号同步（tools/bump-version.mjs 自动更新下方资源串）
const VERSION_REF = "style.css?v=20261212j";
const CACHE_NAME = "miniarcade-" + (VERSION_REF.split("?v=")[1] || "v1");

// 预缓存单机三款（五子棋 / 围棋 / 中国象棋）核心壳，断网照常秒开
const OFFLINE_SHELL = [
  "/",
  "/gomoku.html",
  "/go.html",
  "/chess-solo.html",
  "/style.css?v=20261212j",
  "/a11y.js?v=20261212j",
  "/prefs.js?v=20261212j",
  "/settings.js?v=20261212j",
  "/guide-data.js?v=20261212j",
  "/guide.js?v=20261212j",
  "/nav.js?v=20261212j",
  "/sound-synth.js?v=20261212j",
  "/sound-files.js?v=20261212j",
  "/sound.js?v=20261212j",
  "/ai-core.js?v=20261212j",
  "/game.js?v=20261212j",
  "/go-board.js?v=20261212j",
  "/go.js?v=20261212j",
  "/chess-board.js?v=20261212j",
  "/chess-core.js?v=20261212j",
  "/chess-solo.js?v=20261212j",
  "/img/icon.svg?v=20261212j",
  "/go-core.js",
  "/go-worker.js",
  "/chess-worker.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(OFFLINE_SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith("miniarcade-") && k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws") return;

  // 带 ?v= 的不可变静态资源：Cache-First，零延迟秒回
  if (url.searchParams.has("v")) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  // 页面导航与无版本号 worker 脚本：Network-First，断网回退缓存
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && (req.mode === "navigate" || /\.(html|js)$/.test(url.pathname))) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
