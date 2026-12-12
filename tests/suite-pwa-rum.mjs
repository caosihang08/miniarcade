// M2 PWA 离线壳、RoomCore 零锁 ping/pong RTT 与 RUM 匿名性能遥测验证
import fs from "node:fs";
import { check, get, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[PWA 离线与线上遥测 · M2]");

  // 1) manifest.webmanifest、icon.svg、sw.js 存在且合法
  const manifest = JSON.parse(fs.readFileSync("web/manifest.webmanifest", "utf8"));
  const swSrc = fs.readFileSync("web/sw.js", "utf8");
  check("PWA manifest.webmanifest 合法且为 standalone 模式",
    manifest.display === "standalone" && Array.isArray(manifest.icons) && manifest.icons.length > 0,
    JSON.stringify({ display: manifest.display, icons: manifest.icons?.length }));
  check("PWA icon.svg 存在", fs.existsSync("web/img/icon.svg"), "");
  check("Service Worker 预缓存三款单机棋类且放行 /api/ 与 /ws",
    swSrc.includes("/gomoku.html") && swSrc.includes("/go.html") && swSrc.includes("/chess-solo.html")
    && swSrc.includes('"/api/"') && swSrc.includes('"/ws"'), "");

  // 2) WebSocket 零锁 ping/pong 快速通道（不阻塞对局，实时返回 pong + 服务端时间戳）
  const A = await register(unique("pingA"), "延迟测手");
  const rm = await post("/api/room/new?game=snake", {}, { cookie: A.cookie });
  const ws = await connect(A.cookie, rm.data.room);
  await waitFor(() => ws.msgs.find((m) => m.type === "welcome") || null, 5000);
  const t0 = Date.now();
  send(ws, { type: "ping", t: t0 });
  const pong = await waitFor(() => ws.msgs.find((m) => m.type === "pong" && m.t === t0) || null, 3000);
  check("WS 快速 ping/pong 正常响应且携带回传时间戳与服务端时间",
    !!pong && pong.t === t0 && Number(pong.s) > 0, JSON.stringify(pong || null));
  closeAll([ws]);

  // 3) 匿名 RUM 遥测上报与参数校验
  const okTel = await post("/api/telemetry", {
    game: "snake", rttAvg: 42, rttP95: 78, fpsDrops: 1, reconnects: 0, jsErrors: 0
  });
  check("POST /api/telemetry 正常接收匿名性能摘要（200）", okTel.status === 200 && okTel.data?.ok === true, `status=${okTel.status}`);

  const badTel = await post("/api/telemetry", { game: "invalid_game", rttAvg: 10 });
  check("POST /api/telemetry 拒绝未知游戏标识（400）", badTel.status === 400, `status=${badTel.status}`);

  // 4) /api/admin/health 严格鉴权：未登录 401、普通用户 403
  const noAuth = await get("/api/admin/health");
  check("未登录访问 /api/admin/health 被拒（401）", noAuth.status === 401, `status=${noAuth.status}`);

  const normalAuth = await get("/api/admin/health", { cookie: A.cookie });
  check("普通用户访问 /api/admin/health 被拒（403）", normalAuth.status === 403, `status=${normalAuth.status}`);
}
