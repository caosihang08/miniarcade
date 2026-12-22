// 社交相关接口：公开主页、留言板、快捷发言选项
import { getCurrentUser } from "./auth.js";
import { judgeSocialAchievements } from "./achievements.js";
import { readJsonLimited } from "./security.js";
import { screenMessage } from "./moderation.js";
import { chatOptions } from "./chat.js";
import { json } from "./http.js";
import { liveRoomOf, ALL_GAMES } from "./room-db.js";

const BOARD_DAILY_LIMIT = 10;      // 对同一个人的留言板，每天最多 10 条
const BOARD_GLOBAL_LIMIT = 30;      // 同一个人每天在所有留言板合计最多 30 条（防止逐个留言板刷屏）
const BOARD_WINDOW_MS = 24 * 60 * 60 * 1000; // 按滚动 24 小时计算
const BOARD_PAGE = 50;
const LIVE_TTL_MS = 2 * 60 * 60 * 1000;

function uidFromPath(pathname, prefix) {
  let raw = "";
  try { raw = decodeURIComponent(pathname.slice(prefix.length)); } catch (e) { return ""; }
  return /^\d{6,12}$/.test(raw) ? raw : "";
}

async function findOwner(env, uid) {
  return await env.DB.prepare("SELECT user_id, uid FROM users WHERE uid = ?").bind(uid).first();
}

export async function handleSocial(pathname, request, env) {
  // 快捷发言与表情白名单（前端据此渲染面板，保持与服务端同源）
  if (pathname === "/api/chat/options") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    return json(chatOptions());
  }

  // ===== 公开资料：按 UID 查看任何人的主页（不暴露登录账号与私密房号）=====
  if (pathname.startsWith("/api/user/")) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const uid = uidFromPath(pathname, "/api/user/");
    if (!uid) return json({ error: "UID 格式不正确" }, 400);

    const row = await env.DB.prepare(
      "SELECT user_id, uid, display_name, motto, created_at, silent FROM users WHERE uid = ?"
    ).bind(uid).first();
    if (!row) return json({ error: "用户不存在" }, 404);

    const [perGameRes, viewer] = await Promise.all([
      env.DB.prepare(
        "SELECT game, wins, losses, draws, rating FROM game_stats WHERE user_id = ?"
      ).bind(row.user_id).all(),
      getCurrentUser(request, env)
    ]);
    const perGame = perGameRes?.results || [];
    const byGame = {};
    for (const g of ALL_GAMES) {
      const st = perGame.find((r) => r.game === g);
      byGame[g] = {
        wins: st?.wins || 0,
        losses: st?.losses || 0,
        draws: st?.draws || 0,
        rating: st?.rating ?? 1000
      };
    }

    const isSelf = !!viewer && viewer.userId === row.user_id;
    // 他人查看仅暴露公开房（防泄露私密房号），本人主页仍可看到自己所在私密房
    const live = await liveRoomOf(env, row.user_id, LIVE_TTL_MS, { publicOnly: !isSelf });
    const g0 = byGame.gomoku;

    return json({
      profile: {
        uid: row.uid,
        displayName: row.display_name,
        motto: row.motto || "",
        createdAt: row.created_at || 0,
        wins: g0.wins,
        losses: g0.losses,
        draws: g0.draws,
        rating: g0.rating,
        byGame,
        isSelf,
        silent: isSelf ? !!row.silent : false, // 静默只有本人能看到自己的设置
        inGame: !!live,
        activeRoom: live ? live.room : "",
        activeGame: live ? live.game : ""
      }
    });
  }

  // ===== 留言板：公开可读 =====
  if (pathname.startsWith("/api/board/") && request.method === "GET") {
    const uid = uidFromPath(pathname, "/api/board/");
    if (!uid) return json({ error: "UID 格式不正确" }, 400);
    const owner = await findOwner(env, uid);
    if (!owner) return json({ error: "用户不存在" }, 404);

    const { results } = await env.DB.prepare(
      `SELECT id, from_name, content, created_at
         FROM messages WHERE board_user_id = ?
        ORDER BY created_at DESC LIMIT ?`
    ).bind(owner.user_id, BOARD_PAGE).all();

    const viewer = await getCurrentUser(request, env);
    let todayLeft = BOARD_DAILY_LIMIT;
    if (viewer) {
      const used = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM messages
          WHERE from_user_id = ? AND board_user_id = ? AND created_at >= ?`
      ).bind(viewer.userId, owner.user_id, Date.now() - BOARD_WINDOW_MS).first();
      todayLeft = Math.max(0, BOARD_DAILY_LIMIT - (used?.n || 0));
    }

    return json({
      messages: results || [],
      limits: { dailyMax: BOARD_DAILY_LIMIT, remaining: viewer ? todayLeft : null },
      canPost: !!viewer && !viewer.isGuest
    });
  }

  // ===== 留言板：登录后可留言 =====
  if (pathname.startsWith("/api/board/") && request.method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录后再留言" }, 401);
    if (user.isGuest) return json({ error: "游客账号暂不能留言，升级为正式账号后即可使用" }, 403);

    const uid = uidFromPath(pathname, "/api/board/");
    if (!uid) return json({ error: "UID 格式不正确" }, 400);
    const owner = await findOwner(env, uid);
    if (!owner) return json({ error: "用户不存在" }, 404);

    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);

    const result = screenMessage(parsed.data.content);
    if (!result.ok) return json({ error: result.reason }, 400);

    const used = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages
        WHERE from_user_id = ? AND board_user_id = ? AND created_at >= ?`
    ).bind(user.userId, owner.user_id, Date.now() - BOARD_WINDOW_MS).first();
    if ((used?.n || 0) >= BOARD_DAILY_LIMIT) {
      return json({
        error: `同一个人的留言板每天最多 ${BOARD_DAILY_LIMIT} 条，明天再来吧`
      }, 429);
    }
    // 全站合计上限：否则一个账号可以在每个人的留言板上各刷 10 条
    const usedAll = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM messages WHERE from_user_id = ? AND created_at >= ?`
    ).bind(user.userId, Date.now() - BOARD_WINDOW_MS).first();
    if ((usedAll?.n || 0) >= BOARD_GLOBAL_LIMIT) {
      return json({
        error: `今天留言已达上限（${BOARD_GLOBAL_LIMIT} 条），明天再来吧`
      }, 429);
    }

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO messages (board_user_id, from_user_id, from_name, content, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(owner.user_id, user.userId, user.displayName, result.text, now).run();
    await judgeSocialAchievements(env, user.userId, "board_posts");

    return json({
      ok: true,
      masked: result.masked,
      message: { from_name: user.displayName, content: result.text, created_at: now }
    });
  }

  return null;
}
