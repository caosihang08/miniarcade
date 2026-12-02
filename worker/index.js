// Worker 入口：静态资源 + 账号 API + 排行榜 + WebSocket 路由
import { GameRoom } from "./game-room.js";
import { UnoRoom } from "./uno-room.js";
import { handleAuth } from "./auth-routes.js";
import { handleSocial } from "./social-routes.js";
import { getCurrentUser } from "./auth.js";
import { withSecurityHeaders, checkPostOrigin } from "./security.js";

// 必须导出 Durable Object 类，Wrangler 才能找到它
export { GameRoom, UnoRoom };

// 统一的 JSON 响应：API 一律不缓存，避免读到旧数据
function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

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

  // 社交接口（公开资料 / 留言板 / 快捷发言选项）
  const socialResponse = await handleSocial(pathname, request, env);
  if (socialResponse) return socialResponse;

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
    const gameParam = (url.searchParams.get("game") || "gomoku").toLowerCase();
    const game = gameParam === "uno" ? "uno" : "gomoku";
    // private=1 表示私密房间：不在首页列表出现，只能凭房间号或邀请链接进入
    const isPublic = url.searchParams.get("private") === "1" ? 0 : 1;
    const maxPlayers = game === "uno" ? 12 : 2;
    const host = await getCurrentUser(request, env);
    for (let i = 0; i < 8; i++) {
      const roomId = randomRoomId();
      try {
        await env.DB.prepare(
          `INSERT INTO rooms (room_id, game, is_public, host_user_id, host_name,
                              player_count, max_players, phase, created_at, last_active_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, 'waiting', ?, 0, ?)`
        ).bind(roomId, game, isPublic, host.userId, host.displayName, maxPlayers, now, now).run();
        return json({ room: roomId, game, isPublic: !!isPublic, maxPlayers });
      } catch (e) {
        // 主键冲突：换一个号重试
      }
    }
    return json({ error: "房间号分配失败，请重试" }, 500);
  }

  // 公开房间列表：首页展示，只返回公开且近 3 小时活跃过的房间
  if (pathname === "/api/rooms") {
    const cutoff = Date.now() - 3 * 60 * 60 * 1000;
    const { results } = await env.DB.prepare(
      `SELECT room_id, game, host_name, player_count, max_players, phase, created_at, updated_at
         FROM rooms
        WHERE is_public = 1 AND updated_at > ?
        ORDER BY updated_at DESC
        LIMIT 30`
    ).bind(cutoff).all();
    return json(results || []);
  }

  // 校验房间号是否存在（需登录，避免被当房间目录枚举）
  if (pathname === "/api/room/check") {
    const user = await getCurrentUser(request, env);
    if (!user) return new Response("请先登录", { status: 401 });
    const roomId = url.searchParams.get("room") || "";
    const row = await env.DB.prepare(
      "SELECT room_id, game FROM rooms WHERE room_id = ?"
    ).bind(roomId).first();
    return json({ exists: !!row, game: row ? (row.game || "gomoku") : "" });
  }

  // 排行榜：按积分降序（同分再看胜场），取前 10
  // 带上 uid，前端显示成「昵称#UID」以便区分重名玩家
  if (pathname === "/api/leaderboard") {
    const gameParam = (url.searchParams.get("game") || "gomoku").toLowerCase();
    const game = gameParam === "uno" ? "uno" : "gomoku";
    const { results } = await env.DB.prepare(
      `SELECT gs.name, gs.wins, gs.losses, gs.draws, gs.rating, u.uid,
              CASE WHEN gs.active_at > ? THEN gs.active_room ELSE '' END AS active_room
       FROM game_stats gs LEFT JOIN users u ON u.user_id = gs.user_id
       WHERE gs.game = ?
       ORDER BY gs.rating DESC, gs.wins DESC, gs.updated_at DESC LIMIT 10`
    ).bind(Date.now() - 2 * 60 * 60 * 1000, game).all();
    return json(results || []);
  }

  // 我的最近对局（不含棋谱，列表用）
  if (pathname === "/api/games/recent") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const raw = parseInt(url.searchParams.get("limit") || "10", 10);
    const limit = Math.min(20, Math.max(1, Number.isNaN(raw) ? 10 : raw));
    const { results } = await env.DB.prepare(
      `SELECT game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
              winner, reason, move_count, duration_ms, players_json, score_json, played_at
       FROM games
       WHERE black_user_id = ? OR white_user_id = ? OR instr(players_json, ?) > 0
       ORDER BY played_at DESC LIMIT ?`
    ).bind(user.userId, user.userId, user.userId, limit).all();
    return json(results || []);
  }

  // 单局棋谱详情：只有当事人能看
  if (pathname.startsWith("/api/game/")) {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const gameId = decodeURIComponent(pathname.slice("/api/game/".length));
    const row = await env.DB.prepare("SELECT * FROM games WHERE game_id = ?").bind(gameId).first();
    if (!row) return json({ error: "对局不存在" }, 404);
    // UNO 是多人局，3 号位以后不在 black/white 两列里，用 players_json 判定当事人
    let participants = [];
    try { participants = JSON.parse(row.players_json || "[]"); } catch (e) { participants = []; }
    const isParticipant = row.black_user_id === user.userId
      || row.white_user_id === user.userId
      || (Array.isArray(participants) && participants.includes(user.userId));
    if (!isParticipant) {
      return json({ error: "只能查看自己的对局" }, 403);
    }
    let moves = [];
    let scoreboard = [];
    try { moves = JSON.parse(row.moves || "[]"); } catch (e) { moves = []; }
    try { scoreboard = JSON.parse(row.score_json || "[]"); } catch (e) { scoreboard = []; }
    return json({ ...row, moves, scoreboard });
  }

  // 站点聚合数据：只暴露总量，不含任何个人信息
  if (pathname === "/api/stats") {
    const now = new Date();
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const results = await env.DB.batch([
      env.DB.prepare("SELECT COUNT(*) AS n FROM users"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM games"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM games WHERE played_at >= ?").bind(dayStart),
      env.DB.prepare("SELECT COUNT(*) AS n FROM rooms")
    ]);
    const pick = i => results[i]?.results?.[0]?.n || 0;
    return json({ users: pick(0), games: pick(1), gamesToday: pick(2), rooms: pick(3) });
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
      "SELECT room_id, game FROM rooms WHERE room_id = ?"
    ).bind(roomId).first();
    if (!exists) {
      return new Response("房间不存在，请检查房间号", { status: 404 });
    }
    const roomGame = exists.game === "uno" ? "uno" : "gomoku";

    // 把服务端确认的身份与房间号注入请求，GameRoom 从这里读取
    const uidRow = await env.DB.prepare("SELECT uid, silent FROM users WHERE user_id = ?")
      .bind(user.userId).first();
    const headers = new Headers(request.headers);
    headers.set("X-User-Id", user.userId);
    headers.set("X-User-Uid", (uidRow && uidRow.uid) || "");
    headers.set("X-Silent", uidRow && uidRow.silent ? "1" : "0");
    headers.set("X-Display-Name", encodeURIComponent(user.displayName));
    headers.set("X-Room-Id", roomId);
    headers.set("X-Game", roomGame);
    const stub = roomGame === "uno"
      ? env.UNO_ROOM.getByName(roomId)
      : env.GAME_ROOM.getByName(roomId);
    return stub.fetch(new Request(request, { headers }));
  }

  // 其余交给静态资源（首页、游戏页等）
  return env.ASSETS.fetch(request);
}
