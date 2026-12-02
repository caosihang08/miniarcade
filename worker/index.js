// Worker 入口：静态资源 + 账号 API + 排行榜 + WebSocket 路由
import { GameRoom } from "./game-room.js";
import { handleAuth } from "./auth-routes.js";
import { getCurrentUser } from "./auth.js";
import { withSecurityHeaders, checkPostOrigin } from "./security.js";

// 必须导出 Durable Object 类，Wrangler 才能找到它
export { GameRoom };

// 房间号：6 位数字，避免 4 位太少撞车
function randomRoomId() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

export default {
  async fetch(request, env) {
    // CSRF 纵深防御：跨站来源的状态变更请求直接拒绝
    if (!checkPostOrigin(request)) {
      return new Response("请求来源不被允许", { status: 403 });
    }
    const response = await handleRequest(request, env);
    return withSecurityHeaders(response, request);
  }
};

async function handleRequest(request, env) {
  const url = new URL(request.url);
  const pathname = url.pathname;

  // 健康检查
  if (pathname === "/api/ping") {
    return new Response("MiniArcade 后端已启动");
  }

  // 账号接口（注册/登录/登出/当前用户/恢复码/资料）
  const authResponse = await handleAuth(pathname, request, env);
  if (authResponse) return authResponse;

  // 分配新房间号：写入 D1 rooms 表，主键冲突则重试
  if (pathname === "/api/room/new") {
    if (!(await getCurrentUser(request, env))) {
      return new Response("请先登录", { status: 401 });
    }
    // 兜底：清理 24 小时无活跃的孤儿房间号
    const now = Date.now();
    const cutoff = now - 24 * 60 * 60 * 1000;
    await env.DB.prepare(
      `DELETE FROM rooms WHERE
         (last_active_at > 0 AND last_active_at < ?)
         OR (last_active_at = 0 AND created_at < ?)`
    ).bind(cutoff, cutoff).run();
    for (let i = 0; i < 8; i++) {
      const roomId = randomRoomId();
      try {
        await env.DB.prepare(
          "INSERT INTO rooms (room_id, created_at, last_active_at) VALUES (?, ?, 0)"
        ).bind(roomId, now).run();
        return Response.json({ room: roomId });
      } catch (e) {
        // 主键冲突：换一个号重试
      }
    }
    return Response.json({ error: "房间号分配失败，请重试" }, { status: 500 });
  }

  // 校验房间号是否存在（需登录，避免被当房间目录枚举）
  if (pathname === "/api/room/check") {
    const user = await getCurrentUser(request, env);
    if (!user) return new Response("请先登录", { status: 401 });
    const roomId = url.searchParams.get("room") || "";
    const row = await env.DB.prepare(
      "SELECT room_id FROM rooms WHERE room_id = ?"
    ).bind(roomId).first();
    return Response.json({ exists: !!row });
  }

  // 排行榜：按胜场降序，取前 10
  // 带上 uid，前端显示成「昵称#UID」以便区分重名玩家
  if (pathname === "/api/leaderboard") {
    const { results } = await env.DB.prepare(
      `SELECT p.name, p.wins, p.losses, p.draws, u.uid
       FROM players p LEFT JOIN users u ON u.user_id = p.user_id
       ORDER BY p.wins DESC, p.losses ASC, p.updated_at DESC LIMIT 10`
    ).all();
    return new Response(JSON.stringify(results), {
      headers: { "Content-Type": "application/json" }
    });
  }

  // WebSocket 入口：必须已登录，身份从会话 Cookie 取，不信任前端参数
  if (pathname === "/ws") {
    const user = await getCurrentUser(request, env);
    if (!user) {
      return new Response("请先登录", { status: 401 });
    }
    const roomId = (url.searchParams.get("room") || "").trim();
    if (!/^\d{6}$/.test(roomId)) {
      return new Response("房间号格式无效", { status: 400 });
    }
    const exists = await env.DB.prepare(
      "SELECT room_id FROM rooms WHERE room_id = ?"
    ).bind(roomId).first();
    if (!exists) {
      return new Response("房间不存在，请检查房间号", { status: 404 });
    }

    // 把服务端确认的身份与房间号注入请求，GameRoom 从这里读取
    const headers = new Headers(request.headers);
    headers.set("X-User-Id", user.userId);
    headers.set("X-Display-Name", encodeURIComponent(user.displayName));
    headers.set("X-Room-Id", roomId);
    const stub = env.GAME_ROOM.getByName(roomId);
    return stub.fetch(new Request(request, { headers }));
  }

  // 其余交给静态资源（首页、游戏页等）
  return env.ASSETS.fetch(request);
}
