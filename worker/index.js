// Worker 入口：静态资源 + 账号 API + 排行榜 + WebSocket 路由
import { GameRoom } from "./game-room.js";
import { handleAuth } from "./auth-routes.js";
import { getCurrentUser } from "./auth.js";

// 必须导出 Durable Object 类，Wrangler 才能找到它
export { GameRoom };

// 房间号：6 位数字，避免 4 位太少撞车
function randomRoomId() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 健康检查
    if (pathname === "/api/ping") {
      return new Response("MiniArcade 后端已启动");
    }

    // 账号接口（注册/登录/登出/当前用户/恢复码）
    const authResponse = await handleAuth(pathname, request, env);
    if (authResponse) return authResponse;

    // 分配新房间号：写入 D1 rooms 表，主键冲突则重试
    if (pathname === "/api/room/new") {
      // 兜底：清理 24 小时内无人活跃的孤儿房间号
      // created_at 会在有人进房时被 DO 刷新为活跃时间；正常房间空置后由 alarm 回收
      await env.DB.prepare("DELETE FROM rooms WHERE created_at < ?").bind(Date.now() - 24 * 60 * 60 * 1000).run();
      for (let i = 0; i < 8; i++) {
        const roomId = randomRoomId();
        try {
          await env.DB.prepare(
            "INSERT INTO rooms (room_id, created_at) VALUES (?, ?)"
          ).bind(roomId, Date.now()).run();
          return Response.json({ room: roomId });
        } catch (e) {
          // 主键冲突：换一个号重试
        }
      }
      return Response.json({ error: "房间号分配失败，请重试" }, { status: 500 });
    }

    // 校验房间号是否存在
    if (pathname === "/api/room/check") {
      const roomId = url.searchParams.get("room") || "";
      const row = await env.DB.prepare(
        "SELECT room_id FROM rooms WHERE room_id = ?"
      ).bind(roomId).first();
      return Response.json({ exists: !!row });
    }

    // 排行榜：按胜场降序，取前 10
    if (pathname === "/api/leaderboard") {
      const { results } = await env.DB.prepare(
        "SELECT name, wins, losses, draws FROM players ORDER BY wins DESC, losses ASC, updated_at DESC LIMIT 10"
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
};
