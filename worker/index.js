// Worker 入口：静态资源 + API + WebSocket 路由
import { GameRoom } from "./game-room.js";

// 必须导出 Durable Object 类，Wrangler 才能找到它
export { GameRoom };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 健康检查
    if (url.pathname === "/api/ping") {
      return new Response("MiniArcade 后端已启动");
    }

    // 排行榜：按胜场降序，取前 10
    if (url.pathname === "/api/leaderboard") {
      const { results } = await env.DB.prepare(
        "SELECT name, wins, losses FROM players ORDER BY wins DESC, losses ASC LIMIT 10"
      ).all();
      return new Response(JSON.stringify(results), {
        headers: { "Content-Type": "application/json" }
      });
    }

    // WebSocket 入口：/ws?room=房间号&name=昵称
    if (url.pathname === "/ws") {
      const roomId = url.searchParams.get("room") || "default";
      // getByName：同一个房间号总是拿到同一个 DO 实例
      const stub = env.GAME_ROOM.getByName(roomId);
      return stub.fetch(request);
    }

    // 其余交给静态资源（首页、游戏页等）
    return env.ASSETS.fetch(request);
  }
};
