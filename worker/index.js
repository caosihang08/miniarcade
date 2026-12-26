// Worker 入口：静态资源 + 账号 API + 排行榜 + WebSocket 路由
import { GameRoom } from "./game-room.js";
import { UnoRoom } from "./uno-room.js";
import { LudoRoom } from "./ludo-room.js";
import { GoRoom } from "./go-room.js";
import { ChessRoom } from "./chess-room.js";
import { DrawRoom } from "./draw-room.js";
import { TetrisRoom } from "./tetris-room.js";
import { DoudizhuRoom } from "./doudizhu-room.js";
import { SnakeRoom } from "./snake-room.js";
import { Matchmaker, allocateRoomRow } from "./matchmaker.js";
import { CodenamesRoom } from "./codenames-room.js";
import { HockeyRoom } from "./hockey-room.js";
import { ReversiRoom } from "./reversi-room.js";
import { MinesRoom } from "./mines-room.js";
import { BattleshipRoom } from "./battleship-room.js";
import { YahtzeeRoom } from "./yahtzee-room.js";
import { Match3Room } from "./match3-room.js";
import { boardInfo } from "./ludo-rules.js";
import { handleAuth } from "./auth-routes.js";
import { handleSocial } from "./social-routes.js";
import { handleGameEvents } from "./game-events.js";
import { handleAchievements } from "./achievements.js";
import { handleOdds } from "./odds.js";
import { handleReview } from "./review.js";
import { handleSeasons, pruneSeasonDailyScores } from "./seasons.js";
import {
  handleChallenges, bindChallengeCtx, sweepExpiredChallenges, pruneFinishedChallenges,
  notifyChallenge, SWEEP_LIMIT
} from "./challenges.js";
import { pruneBotDailyGain } from "./rating.js";
import { handleTelemetry, prunePerfMetrics } from "./telemetry.js";
import { handleDaily } from "./daily.js";
import { handleFriends, pruneExpiredInvites } from "./friends.js";
import { getCurrentUser, ensureGuestColumn, pruneExpiredGuests, cleanExpiredSessions, clientIp, isRateLimited, bumpRate, checkEdgeRateLimit } from "./auth.js";
import { withSecurityHeaders, checkPostOrigin, checkWsOrigin, readJsonLimited } from "./security.js";
import { json, parseJsonArray, runBatch } from "./http.js";
import { roomStubFor, ALL_GAMES } from "./room-db.js";
import { judgeSocialAchievements } from "./achievements.js";

// 必须导出 Durable Object 类，Wrangler 才能找到它
export { GameRoom, UnoRoom, LudoRoom, GoRoom, ChessRoom, DrawRoom, TetrisRoom, DoudizhuRoom, SnakeRoom, Matchmaker, CodenamesRoom, HockeyRoom, ReversiRoom, MinesRoom, BattleshipRoom, YahtzeeRoom, Match3Room };

const VALID_GAMES = new Set(ALL_GAMES);

// 游戏名归一化：复用 room-db.js 单一真源 ALL_GAMES，避免新增游戏时多处漂移
function normalizeGame(param) {
  const g = String(param || "").toLowerCase();
  return VALID_GAMES.has(g) ? g : "gomoku";
}

// 北京时间（UTC+8）当日零点毫秒时间戳
function beijingDayStartMs(now = Date.now()) {
  const shifted = new Date(now + 8 * 3600 * 1000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 8 * 3600 * 1000;
}

const STATS_CACHE_TTL_MS = 20 * 1000;
let _statsCache = null; // { at, data }
const MAX_USER_ACTIVE_ROOMS = 20;
const ROOM_CREATE_MAX_PER_HR = 60;
const ROOM_CHECK_MAX_PER_HR = 180;
const HOUR_MS = 60 * 60 * 1000;

// 统一建房配额校验（边缘突发限流 + 小时级 IP 限流 + 单账号活跃房上限），供 /api/room/new 与 /api/match/fallback 共用
async function checkRoomCreateQuota(request, env, userId) {
  const ip = clientIp(request);
  if (ip && !(await checkEdgeRateLimit(env && env.RL_WRITE, `room:${ip}`))) {
    return json({ error: "建房过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
  }
  if (ip) {
    const blocked = await isRateLimited(env, `rnew:${ip}`, ROOM_CREATE_MAX_PER_HR, HOUR_MS);
    if (blocked) return json({ error: "建房过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    await bumpRate(env, `rnew:${ip}`, HOUR_MS);
  }
  const activeHosted = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM rooms WHERE host_user_id = ? AND updated_at > ?"
  ).bind(userId, Date.now() - 3 * HOUR_MS).first();
  if ((Number(activeHosted?.n) || 0) >= MAX_USER_ACTIVE_ROOMS) {
    return json({ error: "你创建的活跃房间过多，请先关闭旧房间" }, 429);
  }
  return null;
}

// 你画我猜词库（worker/draw-words.js）只被服务端 bundle import，绝不能被下载：
// 拿到全部词条等于猜词作弊。它已经不在静态资源目录 web/ 里，这里是纵深防御——
// 万一词库被误放回 web/，wrangler.jsonc 的 assets.run_worker_first 会把这些路径先交给本函数统一返回 404。
function isWordListPath(pathname) {
  let p = String(pathname || "");
  // 反复解码（最多 3 次），拦掉 %64raw-words.js、%2564raw-words.js、draw-words%2Ejs 这类编码绕过
  for (let i = 0; i < 3; i++) {
    let next = p;
    try { next = decodeURIComponent(p); } catch (e) { break; }
    if (next === p) break;
    p = next;
  }
  // 归一化：合并重复斜杠、去掉 "." 段，拦掉 //draw-words.js 与 /./draw-words.js 这类绕过写法
  p = p.replace(/\/{2,}/g, "/").replace(/(^|\/)\.(?=\/|$)/g, "$1");
  // 结尾允许 / ? #（%3F 之类编码进来的查询串也一并拦掉）
  return /(^|\/)(draw-words|codenames-words)\.js([\/?#]|$)/i.test(p);
}

export default {
  async fetch(request, env, ctx) {
    // CSRF 纵深防御：跨站来源的状态变更请求直接拒绝
    if (!checkPostOrigin(request)) {
      return withSecurityHeaders(json({ error: "请求来源不被允许" }, 403), request);
    }
    try {
      const response = await handleRequest(request, env, ctx);
      return withSecurityHeaders(response, request);
    } catch (e) {
      console.error("[worker] 未捕获异常", (e && e.stack) || e);
      return withSecurityHeaders(json({ error: "服务暂时不可用，请稍后重试" }, 500), request);
    }
  },

  // T5 兜底：cron 定时扫描已过期的挑战书并判负（wrangler.jsonc 的 triggers.crons，每 15 分钟一次）。
  // 判定完全复用 challenges.js 的 sweepExpiredChallenges（有界扫描 + 同一套超时判负），
  // 请求驱动的惰性判负保持不变；这里只是"全站没人访问时"的兜底，不影响 fetch 路由。
  async scheduled(event, env, ctx) {
    const job = sweepExpiredForCron(env);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(job);
    else await job;
  }
};

async function runCronStep(label, fn) {
  try { return await fn(); } catch (e) {
    console.error(`[maintenance] ${label} 失败`, (e && e.message) || e);
    return 0;
  }
}

async function sweepExpiredForCron(env) {
  const db = env && env.DB;
  if (!db) return;
  const now = Date.now();
  await runCronStep("挑战书超时扫描", async () => {
    const settled = await sweepExpiredChallenges(db, now, SWEEP_LIMIT);
    if (settled.length) {
      // 并行推送在线通知与补发超时获胜成就（单批上限 50，切块执行）
      for (let i = 0; i < settled.length; i += 10) {
        const batch = settled.slice(i, i + 10);
        await Promise.all(batch.map(async (row) => {
          await notifyChallenge(env, [row.challenger_user_id, row.opponent_user_id], {
            challengeId: String(row.id),
            kind: "timeout",
            text: "挑战书超时判负：这一步已经超过时限",
            at: now
          });
          if (row.winner === 1 || row.winner === 2) {
            const winnerUid = row.winner === 1 ? row.challenger_user_id : row.opponent_user_id;
            await judgeSocialAchievements(env, winnerUid, "challenge_wins");
          }
        }));
      }
      console.log(`[challenges] cron 兜底：结算 ${settled.length} 局已过期的挑战书`);
    }
    if (settled.length >= SWEEP_LIMIT) {
      console.warn(`[challenges] cron 单批结算已达上限 ${SWEEP_LIMIT}，可能有积压`);
    }
  });

  // 每项清理独立容错，避免任一失败中断其余维护任务
  const prunedChallenges = await runCronStep("挑战书清理", () => pruneFinishedChallenges(db, now));
  const prunedGains = await runCronStep("人机加分清理", () => pruneBotDailyGain(db, now));
  const prunedSeasonDaily = await runCronStep("周赛日限清理", () => pruneSeasonDailyScores(db, now));
  const prunedLoginFails = await runCronStep("登录限流清理", async () => {
    const res = await db.prepare(
      `DELETE FROM login_fails WHERE rowid IN (
         SELECT rowid FROM login_fails WHERE window_start < ? LIMIT 200
       )`
    ).bind(now - 24 * 60 * 60 * 1000).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  });
  const prunedSessions = await runCronStep("过期会话清理", () => cleanExpiredSessions(env, 300));
  const prunedRooms = await runCronStep("孤儿房间清理", async () => {
    const cutoff = now - 24 * 60 * 60 * 1000;
    const res = await db.prepare(
      `DELETE FROM rooms WHERE rowid IN (
         SELECT rowid FROM rooms
          WHERE (last_active_at > 0 AND last_active_at < ?)
             OR (last_active_at = 0 AND created_at < ?)
          LIMIT 200
       )`
    ).bind(cutoff, cutoff).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  });
  const prunedGuests = await runCronStep("过期游客清理", () => pruneExpiredGuests(env, now));
  const prunedPerf = await runCronStep("遥测清理", () => prunePerfMetrics(env, now));
  const prunedInvites = await runCronStep("过期邀请清理", () => pruneExpiredInvites(env, now));
  if (prunedChallenges || prunedGains || prunedSeasonDaily || prunedLoginFails || prunedSessions || prunedRooms || prunedGuests || prunedPerf || prunedInvites) {
    console.log(`[maintenance] 清理挑战书 ${prunedChallenges} 行、人机加分 ${prunedGains} 行、周赛日限 ${prunedSeasonDaily} 行、登录限流 ${prunedLoginFails} 行、过期会话 ${prunedSessions} 行、孤儿房间 ${prunedRooms} 行、过期游客 ${prunedGuests} 行、遥测 ${prunedPerf} 行、过期邀请 ${prunedInvites} 行`);
  }
}

async function handleRequest(request, env, ctx) {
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

  // T0 对局事件流查询（按对局 / 按本人最近 N 条，带鉴权与上限）
  const eventsResponse = await handleGameEvents(pathname, request, env);
  if (eventsResponse) return eventsResponse;

  // T1 成就查询（本人 / 按 UID 看公开主页；未登录也返回定义列表，不报错）
  const achievementsResponse = await handleAchievements(pathname, request, env);
  if (achievementsResponse) return achievementsResponse;

  // T6 胜率曲线查询（按对局拉整条时序，带鉴权与上限）
  const oddsResponse = await handleOdds(pathname, request, env);
  if (oddsResponse) return oddsResponse;

  // T3 AI 复盘教练（按对局生成一页复盘报告；预计算 + 缓存，带鉴权）
  const reviewResponse = await handleReview(pathname, request, env);
  if (reviewResponse) return reviewResponse;

  // T2 周赛制 + 独立赛季榜（本周主题 / 周榜 / 我的名次 / 往期周榜）
  const seasonsResponse = await handleSeasons(pathname, request, env);
  if (seasonsResponse) return seasonsResponse;

  // T5 异步对弈 / 挑战书（发起 / 查看进度 / 走一步 / 认输；对局状态存 D1，WS 只做在线通知）
  bindChallengeCtx(request, ctx);
  const challengesResponse = await handleChallenges(pathname, request, env);
  if (challengesResponse) return challengesResponse;

  // M2.3 匿名性能遥测与站长健康看板
  const telemetryResponse = await handleTelemetry(pathname, request, env);
  if (telemetryResponse) return telemetryResponse;

  // M3.1 每日任务与每日一题
  const dailyResponse = await handleDaily(pathname, request, env);
  if (dailyResponse) return dailyResponse;

  // M3.3 好友系统与房内邀请
  const friendsResponse = await handleFriends(pathname, request, env);
  if (friendsResponse) return friendsResponse;

  // ===== 快速匹配队列（M1.3）：优先秒进公开等座房，否则进入 Matchmaker DO 凑桌 =====
  if (pathname === "/api/match/join") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const matchIp = clientIp(request);
    if (matchIp && !(await checkEdgeRateLimit(env && env.RL_WRITE, `match:${matchIp}`))) {
      return json({ error: "匹配请求过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    let body = {};
    try {
      const parsed = await readJsonLimited(request);
      if (!parsed.error && parsed.data && typeof parsed.data === "object") body = parsed.data;
    } catch (e) { /* 允许用 query 参数 */ }
    const game = normalizeGame(body.game || url.searchParams.get("game"));
    const now = Date.now();
    // 1) 若已有公开、等待中、有人的空位房间，直接秒进（零等待）
    const open = await env.DB.prepare(
      `SELECT room_id, player_count, max_players
         FROM rooms
        WHERE game = ? AND is_public = 1 AND phase = 'waiting'
          AND player_count > 0 AND player_count < max_players
          AND host_user_id != ?
          AND updated_at > ?
        ORDER BY player_count DESC, updated_at DESC
        LIMIT 1`
    ).bind(game, user.userId, now - 10 * 60 * 1000).first();
    if (open && open.room_id) {
      // 秒进公开房时顺手撤销原队列票据，防止幽灵票据留在 Matchmaker 里
      const cancelJob = env.MATCHMAKER.getByName("global").fetch("https://matchmaker/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.userId })
      }).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(cancelJob);
      return json({ matched: true, status: "matched", room: open.room_id, game, source: "open_room" });
    }
    // 2) 进入 Matchmaker DO 队列等待凑桌
    const mm = env.MATCHMAKER.getByName("global");
    return mm.fetch("https://matchmaker/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        userId: user.userId,
        displayName: user.displayName,
        game
      })
    });
  }

  if (pathname === "/api/match/status") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const ticket = (url.searchParams.get("ticket") || "").trim();
    if (!ticket) return json({ status: "expired" });
    const mm = env.MATCHMAKER.getByName("global");
    return mm.fetch(`https://matchmaker/status?ticket=${encodeURIComponent(ticket)}&userId=${encodeURIComponent(user.userId)}`);
  }

  if (pathname === "/api/match/cancel") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const mm = env.MATCHMAKER.getByName("global");
    return mm.fetch("https://matchmaker/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: user.userId })
    });
  }

  if (pathname === "/api/match/fallback") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const quotaErr = await checkRoomCreateQuota(request, env, user.userId);
    if (quotaErr) return quotaErr;
    let body = {};
    try {
      const parsed = await readJsonLimited(request);
      if (!parsed.error && parsed.data && typeof parsed.data === "object") body = parsed.data;
    } catch (e) { /* 忽略 */ }
    const game = normalizeGame(body.game || url.searchParams.get("game"));
    const mm = env.MATCHMAKER.getByName("global");
    await mm.fetch("https://matchmaker/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: user.userId })
    });
    const created = await allocateRoomRow(env.DB, user, game, 1);
    if (!created) return json({ error: "房间号分配失败，请重试" }, 500);
    return json({ ok: true, ...created });
  }

  // 分配新房间号：写入 D1 rooms 表，主键冲突则重试
  // 只接受 POST：GET 会改状态，而 SameSite=Lax 允许跨站顶层 GET 导航带 Cookie（CSRF）
  if (pathname === "/api/room/new") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const host = await getCurrentUser(request, env);
    if (!host) return json({ error: "请先登录" }, 401);
    // 限流 + 单账号活跃房上限，防止恶意刷房挤占公开列表（孤儿房间清理交由 cron 定期执行）
    const quotaErr = await checkRoomCreateQuota(request, env, host.userId);
    if (quotaErr) return quotaErr;
    const game = normalizeGame(url.searchParams.get("game"));
    // private=1 表示私密房间：不在首页列表出现，只能凭房间号或邀请链接进入
    const isPublic = url.searchParams.get("private") === "1" ? 0 : 1;
    // 人机不再在建房时指定：进房后由房主在座位面板给空位「＋电脑」。
    // 旧链接里的 ?bot= 参数会被忽略（不报错），rooms.bot_level 列保留但只写空串以兼容老库。
    const created = await allocateRoomRow(env.DB, host, game, isPublic);
    if (created) return json(created);
    return json({ error: "房间号分配失败，请重试" }, 500);
  }

  // 公开房间列表：首页展示，只返回公开且近 3 小时活跃过的房间
  if (pathname === "/api/rooms") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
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

  // 校验房间号是否存在（需登录 + 限流，避免被当私密房目录枚举）
  if (pathname === "/api/room/check") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const ip = clientIp(request);
    if (ip && !(await checkEdgeRateLimit(env && env.RL_WRITE, `rchk:${ip}`))) {
      return json({ error: "查询过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    if (ip) {
      const blocked = await isRateLimited(env, `rchk:${ip}`, ROOM_CHECK_MAX_PER_HR, HOUR_MS);
      if (blocked) return json({ error: "查询过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
      await bumpRate(env, `rchk:${ip}`, HOUR_MS);
    }
    const roomId = url.searchParams.get("room") || "";
    const row = await env.DB.prepare(
      "SELECT room_id, game FROM rooms WHERE room_id = ?"
    ).bind(roomId).first();
    return json({ exists: !!row, game: row ? (row.game || "gomoku") : "" });
  }

  // 老北京飞行棋棋盘几何：前端与服务端共用同一份坐标/阵营数据
  if (pathname === "/api/ludo/rules") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    return json(boardInfo());
  }

  // 排行榜：按积分降序（同分再看胜场），每个项目只取前 20 名正式注册真人
  // INNER JOIN users 防止过期被清游客复活为幽灵行；active_room 严格限制 r.is_public = 1 防私密房号公网泄露
  if (pathname === "/api/leaderboard") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    await ensureGuestColumn(env);
    const game = normalizeGame(url.searchParams.get("game"));
    const { results } = await env.DB.prepare(
      `SELECT gs.name, gs.wins, gs.losses, gs.draws, gs.rating, u.uid,
              CASE WHEN gs.active_at > ?
                        AND EXISTS (SELECT 1 FROM rooms r WHERE r.room_id = gs.active_room AND r.is_public = 1)
                   THEN gs.active_room ELSE '' END AS active_room
       FROM game_stats gs INNER JOIN users u ON u.user_id = gs.user_id
       WHERE gs.game = ? AND gs.user_id NOT LIKE 'bot:%' AND COALESCE(u.is_guest, 0) = 0
       ORDER BY gs.rating DESC, gs.wins DESC, gs.updated_at DESC LIMIT 20`
    ).bind(Date.now() - 2 * 60 * 60 * 1000, game).all();
    return json(results || []);
  }

  // 我的最近对局（不含棋谱，列表用）
  if (pathname === "/api/games/recent") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const raw = parseInt(url.searchParams.get("limit") || "10", 10);
    const limit = Math.min(20, Math.max(1, Number.isNaN(raw) ? 10 : raw));
    // 拆分为三路可命中索引的 UNION（black_user_id / white_user_id / 多人局局部索引），避免全表扫大字段
    const { results } = await env.DB.prepare(
      `SELECT * FROM (
         SELECT game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
                winner, reason, move_count, duration_ms, players_json, score_json, played_at
           FROM games WHERE black_user_id = ?
         UNION
         SELECT game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
                winner, reason, move_count, duration_ms, players_json, score_json, played_at
           FROM games WHERE white_user_id = ?
         UNION
         SELECT game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
                winner, reason, move_count, duration_ms, players_json, score_json, played_at
           FROM games WHERE players_json != '' AND instr(players_json, '"' || ? || '"') > 0
       )
       ORDER BY played_at DESC LIMIT ?`
    ).bind(user.userId, user.userId, user.userId, limit).all();
    return json(results || []);
  }

  // 单局棋谱详情：只有当事人能看
  if (pathname.startsWith("/api/game/")) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    let gameId = "";
    try {
      gameId = decodeURIComponent(pathname.slice("/api/game/".length));
    } catch (e) {
      return json({ error: "对局编号格式无效" }, 400);
    }
    const row = await env.DB.prepare("SELECT * FROM games WHERE game_id = ?").bind(gameId).first();
    if (!row) return json({ error: "对局不存在" }, 404);
    // UNO 是多人局，3 号位以后不在 black/white 两列里，用 players_json 判定当事人
    const participants = parseJsonArray(row.players_json);
    const isParticipant = row.black_user_id === user.userId
      || row.white_user_id === user.userId
      || (Array.isArray(participants) && participants.includes(user.userId));
    if (!isParticipant) {
      return json({ error: "只能查看自己的对局" }, 403);
    }
    const moves = parseJsonArray(row.moves);
    const scoreboard = parseJsonArray(row.score_json);
    let replay = null;
    try { replay = JSON.parse(row.replay_json || "null"); } catch (e) { replay = null; }
    return json({ ...row, moves, scoreboard, replay });
  }

  // 站点聚合数据：按北京时间 0 点切日 + 20 秒实例微缓存，只暴露总量，不含任何个人信息
  if (pathname === "/api/stats") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const nowMs = Date.now();
    if (_statsCache && nowMs - _statsCache.at < STATS_CACHE_TTL_MS && _statsCache.data.users > 0) {
      return json(_statsCache.data);
    }
    await ensureGuestColumn(env);
    const dayStart = beijingDayStartMs(nowMs);
    const results = await runBatch(env.DB, [
      env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE COALESCE(is_guest, 0) = 0"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM games"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM games WHERE played_at >= ?").bind(dayStart),
      env.DB.prepare("SELECT COUNT(*) AS n FROM rooms")
    ]);
    const pick = i => results[i]?.results?.[0]?.n || 0;
    const data = { users: pick(0), games: pick(1), gamesToday: pick(2), rooms: pick(3) };
    if (data.users > 0) _statsCache = { at: nowMs, data };
    return json(data);
  }

  // WebSocket 入口：必须已登录，身份从会话 Cookie 取，不信任前端参数
  if (pathname === "/ws") {
    const user = await getCurrentUser(request, env);
    if (!user) {
      return new Response("请先登录", { status: 401 });
    }
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
      return new Response("需要 WebSocket 升级请求", { status: 426, headers: { Upgrade: "websocket" } });
    }
    if (!checkWsOrigin(request)) {
      return new Response("请求来源不被允许", { status: 403 });
    }
    const roomId = (url.searchParams.get("room") || "").trim();
    if (!/^\d{6}$/.test(roomId)) {
      return new Response("房间号格式无效", { status: 400 });
    }
    const exists = await env.DB.prepare(
      "SELECT room_id, game, host_user_id, host_name FROM rooms WHERE room_id = ?"
    ).bind(roomId).first();
    if (!exists) {
      return new Response("房间不存在，请检查房间号", { status: 404 });
    }
    const roomGame = normalizeGame(exists.game);

    // 把服务端确认的身份与房间号注入请求，GameRoom 从这里读取
    // uid / silent 已随会话查询一起取出，不再额外查一次 users
    // 显式剥离内部通知头，防止外部请求伪造 DO 内部通知
    const headers = new Headers(request.headers);
    headers.delete("X-Internal-Notify");
    headers.set("X-User-Id", user.userId);
    headers.set("X-User-Uid", user.uid || "");
    headers.set("X-Silent", user.silent ? "1" : "0");
    headers.set("X-Display-Name", encodeURIComponent(user.displayName));
    headers.set("X-Room-Id", roomId);
    headers.set("X-Game", roomGame);
    headers.set("X-Host-Id", exists.host_user_id || "");
    headers.set("X-Host-Name", encodeURIComponent(exists.host_name || ""));
    const stub = roomStubFor(env, roomGame, roomId);
    if (!stub) return json({ error: "该游戏服务暂不可用" }, 503);
    return stub.fetch(new Request(request, { headers }));
  }

  // 词库文件禁止任何 HTTP 访问（查询串 / 双斜杠 / 点号段等变体一并拦掉），其余资源照常交给静态资源
  if (isWordListPath(pathname)) {
    return new Response("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  // 其余交给静态资源（首页、游戏页等）
  return env.ASSETS.fetch(request);
}
