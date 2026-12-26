// 安全与边界：响应头、跨站请求、请求体上限、未登录访问
import WebSocket from "ws";
import { check, register, get, post, unique, BASE } from "./lib.mjs";

export default async function run() {
  console.log("\n[安全与边界]");

  // 静态资源安全头
  const home = await fetch(BASE + "/");
  const h = home.headers;
  const homeCsp = h.get("content-security-policy") || "";
  check("首页有 CSP", !!homeCsp);
  check("首页 CSP connect-src 已收紧为严格 'self'（不含 ws:/wss: 通配）",
    homeCsp.includes("connect-src 'self'") && !/connect-src[^;]*\bws(s)?:/i.test(homeCsp),
    homeCsp);
  check("首页禁止被 iframe 嵌套", (h.get("x-frame-options") || "").toUpperCase().includes("DENY"));
  check("首页禁止 MIME 嗅探", (h.get("x-content-type-options") || "").includes("nosniff"));
  check("首页有 Referrer-Policy", !!h.get("referrer-policy"));

  // API 安全头
  const ping = await fetch(BASE + "/api/ping");
  const apiCsp = ping.headers.get("content-security-policy") || "";
  check("API 也有 CSP 且 connect-src 已收紧",
    apiCsp.includes("connect-src 'self'") && !/connect-src[^;]*\bws(s)?:/i.test(apiCsp),
    apiCsp);

  // CSRF：跨站 Origin / Origin: null / Sec-Fetch-Site / Referer 的写请求均被拒
  const csrf = await fetch(BASE + "/api/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ username: "csrf1", displayName: "坏", password: "Test#2026abc" })
  });
  check("跨站 Origin 的注册被拒（403）", csrf.status === 403, String(csrf.status));

  const csrfNullOrigin = await fetch(BASE + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "null" },
    body: JSON.stringify({})
  });
  check("Origin: null 的写请求被拒（403）", csrfNullOrigin.status === 403, String(csrfNullOrigin.status));

  const csrfSfs = await fetch(BASE + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
    body: JSON.stringify({})
  });
  check("无 Origin 但带 Sec-Fetch-Site: cross-site 的写请求被拒（403）", csrfSfs.status === 403, String(csrfSfs.status));

  const csrfReferer = await fetch(BASE + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Referer: "https://evil.example/attack" },
    body: JSON.stringify({})
  });
  check("无 Origin 但带跨站 Referer 的写请求被拒（403）", csrfReferer.status === 403, String(csrfReferer.status));

  // 超大请求体
  const big = await fetch(BASE + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ username: "x".repeat(20000), password: "y".repeat(20000) })
  });
  check("超大请求体被拒（400/413）", [400, 413].includes(big.status), String(big.status));

  // 未登录访问
  const ws = await fetch(BASE + "/ws?room=123456");
  check("未登录连 WebSocket 被拒（401）", ws.status === 401, String(ws.status));

  const roomCheck = await get("/api/room/check?room=123456");
  check("未登录查房间被拒（401）", roomCheck.status === 401, String(roomCheck.status));

  const roomNew = await post("/api/room/new", {});
  check("未登录分配房间号被拒（401）", roomNew.status === 401, String(roomNew.status));

  // 分配房间号会改状态，只允许 POST：GET 必须被拒（防跨站顶层导航带 Cookie 触发）
  const roomNewGet = await get("/api/room/new");
  check("GET 分配房间号被拒（405）", roomNewGet.status === 405, String(roomNewGet.status));

  const recent = await get("/api/games/recent");
  check("未登录查对局记录被拒（401）", recent.status === 401);

  // 房间号格式校验
  const A = await register(unique("sec"), "安全测试");
  const badRoom = await get("/api/room/check?room=abc", { cookie: A.cookie });
  check("非法房间号不存在", badRoom.status === 200 && badRoom.data.exists === false);

  // 不存在的棋谱
  const noGame = await get("/api/game/does-not-exist", { cookie: A.cookie });
  check("不存在的棋谱返回 404", noGame.status === 404, String(noGame.status));

  // 非法百分号编码返回 400（不抛未捕获 URIError 500）
  const badEnc = await get("/api/game/%E0%A4%A", { cookie: A.cookie });
  check("非法编码路径返回 400 而非 500", badEnc.status === 400, String(badEnc.status));

  // /ws 拒绝 POST + X-Internal-Notify 伪造内部通知（防止跨房间任意消息注入）
  const roomObj = await post("/api/room/new?game=gomoku&private=1", {}, { cookie: A.cookie });
  const spoof = await fetch(BASE + "/ws?room=" + roomObj.data.room, {
    method: "POST",
    headers: {
      Origin: BASE,
      Cookie: A.cookie,
      "Content-Type": "application/json",
      "X-Internal-Notify": "1"
    },
    body: JSON.stringify({ userId: "fake", message: { type: "roomClosed", text: "spoof" } })
  });
  check("/ws 拒绝伪造 X-Internal-Notify POST（405）", spoof.status === 405, String(spoof.status));

  // 跨站 Origin 与跨站 Sec-Fetch-Site 的 WebSocket 握手均被拒（403）
  const openWsStatus = (extraHeaders) => new Promise((resolve) => {
    const wsUrl = BASE.replace(/^http/, "ws") + "/ws?room=" + roomObj.data.room;
    const sock = new WebSocket(wsUrl, { headers: { Cookie: A.cookie, ...extraHeaders } });
    const done = (code) => { try { sock.terminate(); } catch (e) {} resolve(code); };
    sock.on("unexpected-response", (_req, res) => done(res.statusCode || 0));
    sock.on("open", () => done(101));
    sock.on("error", () => done(0));
  });
  const crossWsStatus = await openWsStatus({ Origin: "https://evil.example" });
  check("跨站 Origin 的 /ws 握手被拒（403）", crossWsStatus === 403, String(crossWsStatus));
  const crossSfsWsStatus = await openWsStatus({ "Sec-Fetch-Site": "cross-site" });
  check("Sec-Fetch-Site: cross-site 的 /ws 握手被拒（403）", crossSfsWsStatus === 403, String(crossSfsWsStatus));

  // 原生边缘速率限制：独立测试 IP 连续刷 /api/login 超过 20 次/分钟在边缘返回 429 + Retry-After
  let edge429 = false;
  let edgeRetryAfter = "";
  for (let i = 0; i < 23; i++) {
    const res = await fetch(BASE + "/api/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: BASE,
        "CF-Connecting-IP": "198.51.100.77"
      },
      body: JSON.stringify({})
    });
    if (res.status === 429) {
      edge429 = true;
      edgeRetryAfter = res.headers.get("retry-after") || "";
      break;
    }
  }
  check("原生边缘限流生效：高频刷认证接口返回 429 且带 Retry-After",
    edge429 && Number(edgeRetryAfter) > 0, `429=${edge429} retryAfter=${edgeRetryAfter}`);

  // /api/match/fallback 与 /api/room/new 共享活跃房上限（第 21 间被拒 429）
  const B = await register(unique("fbcap"), "限额测试");
  for (let i = 0; i < 20; i++) {
    await post("/api/room/new?game=gomoku&private=1", {}, { cookie: B.cookie, ip: "198.51.100.78" });
  }
  const fbBlocked = await post("/api/match/fallback", { game: "gomoku" }, { cookie: B.cookie, ip: "198.51.100.78" });
  check("/api/match/fallback 受单账号活跃房上限保护（429）", fbBlocked.status === 429, String(fbBlocked.status));

  // /api/recover 拒绝弱密码并统一错误状态（不泄露账号存在性）
  const recWeak = await post("/api/recover", { username: "nobody_xyz", recoveryCode: "AAAA-BBBB-CCCC-DDDD", newPassword: "12345678" });
  check("/api/recover 拦截弱密码（400）", recWeak.status === 400, String(recWeak.status));
  const recNoUser = await post("/api/recover", { username: "nobody_xyz_999", recoveryCode: "AAAA-BBBB-CCCC-DDDD", newPassword: "Good#Pass2026" });
  check("/api/recover 不存在账号返回 401 而非 404（防枚举）", recNoUser.status === 401, String(recNoUser.status));

  // 统计接口不泄露个人信息
  const stats = await get("/api/stats");
  const keys = Object.keys(stats.data || {}).sort().join(",");
  check("站点数据只含聚合字段", keys === "games,gamesToday,rooms,users", keys);
}
