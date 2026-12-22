// MiniArcade Service Worker：版本化静态缓存 + 单机三款棋类离线可玩
// 缓存键随全站 ?v= 版本号同步（tools/bump-version.mjs 自动更新下方资源串）
const VERSION_REF = "style.css?v=20261222a";
const CACHE_NAME = "miniarcade-" + (VERSION_REF.split("?v=")[1] || "v1");

// 预缓存首页与单机三款（五子棋 / 围棋 / 中国象棋）完整壳，断网照常秒开
const OFFLINE_SHELL = [
  "/",
  "/gomoku",
  "/gomoku.html",
  "/go",
  "/go.html",
  "/chess-solo",
  "/chess-solo.html",
  "/style.css?v=20261222a",
  "/a11y.js?v=20261222a",
  "/prefs.js?v=20261222a",
  "/settings.js?v=20261222a",
  "/boot-check.js?v=20261222a",
  "/board-touch.js?v=20261222a",
  "/guide-data.js?v=20261222a",
  "/guide.js?v=20261222a",
  "/nav.js?v=20261222a",
  "/sound-synth.js?v=20261222a",
  "/sound-files.js?v=20261222a",
  "/sound.js?v=20261222a",
  "/feed.js?v=20261222a",
  "/seasons.js?v=20261222a",
  "/home.js?v=20261222a",
  "/ai-core.js?v=20261222a",
  "/game.js?v=20261222a",
  "/go-core.js?v=20261222a",
  "/go-board.js?v=20261222a",
  "/go.js?v=20261222a",
  "/chess-core.js?v=20261222a",
  "/chess-board.js?v=20261222a",
  "/chess-solo.js?v=20261222a",
  "/img/icon.svg?v=20261222a",
  "/img/icon-192.png?v=20261222a",
  "/go-core.js",
  "/go-worker.js",
  "/chess-worker.js"
];

async function cleanResponse(res) {
  if (!res || !res.redirected) return res;
  const buf = await res.arrayBuffer();
  return new Response(buf, { status: res.status, statusText: res.statusText, headers: res.headers });
}

function offlineFallback(req) {
  if (req.mode === "navigate") {
    return new Response(
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>离线模式 · MiniArcade</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121110;color:#ece7dc;font-family:system-ui,sans-serif;text-align:center;padding:24px}a{color:#e06d3b;margin:0 8px}</style></head><body><div><h1>当前处于离线状态</h1><p>联机页面需要网络，可先游玩已缓存的单机棋类：</p><p><a href="/">首页</a><a href="/gomoku">五子棋</a><a href="/go">围棋</a><a href="/chess-solo">中国象棋</a></p></div></body></html>',
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
  return new Response("Offline", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.allSettled(
        OFFLINE_SHELL.map(async (u) => {
          const res = await fetch(u, { cache: "reload" });
          if (res && res.ok) await cache.put(u, await cleanResponse(res));
        })
      ))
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
        }).catch(() => offlineFallback(req));
      })
    );
    return;
  }

  // 页面导航与无版本号 worker 脚本：Network-First，断网回退缓存
  event.respondWith(
    fetch(req)
      .then(async (res) => {
        if (res && res.ok && (req.mode === "navigate" || /\.(html|js)$/.test(url.pathname))) {
          const toCache = await cleanResponse(res.clone());
          caches.open(CACHE_NAME).then((c) => c.put(req, toCache)).catch(() => {});
        }
        return res;
      })
      .catch(async () => (await caches.match(req)) || offlineFallback(req))
  );
});
