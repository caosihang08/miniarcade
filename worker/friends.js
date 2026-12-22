// M3.3 好友系统 + 在线在局状态 + 房内拉人邀请
// 写独立表 friendships / room_invites，零侵入对局核心；游客禁止加好友/发邀请（403）。
import { getCurrentUser, ensureGuestColumn } from "./auth.js";
import { json, runBatch } from "./http.js";
import { readJsonLimited } from "./security.js";
import { isBotPid } from "./ai-bot.js";
import { judgeSocialAchievements } from "./achievements.js";

const INVITE_TTL_MS = 5 * 60 * 1000;
const MAX_FRIENDS = 100;
const MAX_PENDING_REQ = 50;
const MAX_ACTIVE_INVITES = 10;
let _friendsTablesReady = false;

export async function ensureFriendsTables(env) {
  if (_friendsTablesReady || !env || !env.DB) return;
  try {
    await runBatch(env.DB, [
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS friendships (
           user_a TEXT NOT NULL,
           user_b TEXT NOT NULL,
           requester_id TEXT NOT NULL,
           status TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL,
           PRIMARY KEY (user_a, user_b)
         )`
      ),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_friendships_a ON friendships(user_a, status)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_friendships_b ON friendships(user_b, status)"),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS room_invites (
           id TEXT PRIMARY KEY,
           from_user_id TEXT NOT NULL,
           to_user_id TEXT NOT NULL,
           room_id TEXT NOT NULL,
           game TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           expires_at INTEGER NOT NULL
         )`
      ),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_invites_to ON room_invites(to_user_id, expires_at)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_invites_expires ON room_invites(expires_at)")
    ]);
    _friendsTablesReady = true;
  } catch (e) {
    console.error("[friends] 建表失败", (e && e.message) || e);
  }
}

export async function pruneExpiredInvites(env, now = Date.now()) {
  if (!env || !env.DB) return 0;
  try {
    await ensureFriendsTables(env);
    const res = await env.DB.prepare(
      "DELETE FROM room_invites WHERE rowid IN (SELECT rowid FROM room_invites WHERE expires_at < ? LIMIT 200)"
    ).bind(now).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  } catch (e) {
    return 0;
  }
}

function pairKey(a, b) {
  return a < b ? [a, b] : [b, a];
}

function genInviteId() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleFriends(pathname, request, env) {
  const isFriendApi = pathname === "/api/friends"
    || pathname === "/api/friends/request"
    || pathname === "/api/friends/respond"
    || pathname === "/api/friends/invite"
    || pathname === "/api/invites/poll"
    || pathname === "/api/invites/dismiss";
  if (!isFriendApi) return null;

  await ensureFriendsTables(env);
  await ensureGuestColumn(env);
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "请先登录" }, 401);
  const now = Date.now();

  // ===== GET /api/friends =====
  if (pathname === "/api/friends") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    if (user.isGuest) {
      return json({ friends: [], incoming: [], outgoing: [], isGuest: true });
    }
    const cutoff = now - 2 * 60 * 60 * 1000;
    // 拆分 accepted / pending 查询，且在局状态直接 JOIN friendships（恒定 4 参数，彻底杜绝 D1 100 参数上限崩溃），并只暴露公开房
    const [accRes, pendRes, liveRes] = await runBatch(env.DB, [
      env.DB.prepare(
        `SELECT f.created_at, u.user_id AS peer_id, u.uid AS peer_uid, u.display_name AS peer_name
           FROM friendships f
           JOIN users u ON u.user_id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
          WHERE (f.user_a = ? OR f.user_b = ?) AND f.status = 'accepted'
          ORDER BY f.updated_at DESC
          LIMIT 120`
      ).bind(user.userId, user.userId, user.userId),
      env.DB.prepare(
        `SELECT f.requester_id, f.created_at, u.user_id AS peer_id, u.uid AS peer_uid, u.display_name AS peer_name
           FROM friendships f
           JOIN users u ON u.user_id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
          WHERE (f.user_a = ? OR f.user_b = ?) AND f.status = 'pending'
          ORDER BY f.updated_at DESC
          LIMIT 120`
      ).bind(user.userId, user.userId, user.userId),
      env.DB.prepare(
        `SELECT gs.user_id, gs.active_room, gs.game, gs.active_at
           FROM friendships f
           JOIN game_stats gs ON gs.user_id = CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END
           JOIN rooms r ON r.room_id = gs.active_room AND r.is_public = 1
          WHERE (f.user_a = ? OR f.user_b = ?) AND f.status = 'accepted' AND gs.active_at > ?
          ORDER BY gs.active_at DESC`
      ).bind(user.userId, user.userId, user.userId, cutoff)
    ]);

    const activeMap = new Map();
    for (const lr of (liveRes?.results || [])) {
      if (!activeMap.has(lr.user_id)) {
        activeMap.set(lr.user_id, { activeRoom: lr.active_room, activeGame: lr.game || "gomoku" });
      }
    }

    const friends = (accRes?.results || []).map((r) => {
      const live = activeMap.get(r.peer_id);
      return {
        uid: r.peer_uid || "",
        displayName: r.peer_name || "玩家",
        inGame: !!live,
        activeRoom: live ? live.activeRoom : "",
        activeGame: live ? live.activeGame : ""
      };
    });
    const incoming = [];
    const outgoing = [];
    for (const r of (pendRes?.results || [])) {
      if (r.requester_id === user.userId) {
        outgoing.push({ uid: r.peer_uid || "", displayName: r.peer_name || "玩家", createdAt: r.created_at });
      } else {
        incoming.push({ uid: r.peer_uid || "", displayName: r.peer_name || "玩家", createdAt: r.created_at });
      }
    }
    return json({ friends, incoming, outgoing, isGuest: false });
  }

  // ===== GET /api/invites/poll =====
  if (pathname === "/api/invites/poll") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    if (user.isGuest) return json({ invites: [] });
    const { results } = await env.DB.prepare(
      `SELECT ri.id, ri.room_id, ri.game, ri.created_at, ri.expires_at,
              u.uid AS from_uid, u.display_name AS from_name
         FROM room_invites ri
         JOIN users u ON u.user_id = ri.from_user_id
         JOIN rooms r ON r.room_id = ri.room_id
        WHERE ri.to_user_id = ? AND ri.expires_at > ?
        ORDER BY ri.created_at DESC
        LIMIT 10`
    ).bind(user.userId, now).all();
    return json({
      invites: (results || []).map((r) => ({
        id: r.id,
        roomId: r.room_id,
        game: r.game,
        fromUid: r.from_uid || "",
        fromName: r.from_name || "好友",
        createdAt: r.created_at,
        expiresAt: r.expires_at
      }))
    });
  }

  // 以下均为写操作，要求 POST + 正式账号
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (user.isGuest) {
    return json({ error: "游客账号不能使用好友功能，请先保存为正式账号" }, 403);
  }
  const parsed = await readJsonLimited(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status || 400);
  const body = parsed.data || {};

  // ===== POST /api/invites/dismiss =====
  if (pathname === "/api/invites/dismiss") {
    const id = String(body.id || "").trim();
    if (!id) return json({ error: "缺少邀请编号" }, 400);
    await env.DB.prepare("DELETE FROM room_invites WHERE id = ? AND to_user_id = ?").bind(id, user.userId).run();
    return json({ ok: true });
  }

  const targetUid = String(body.uid || "").trim();
  if (!targetUid) return json({ error: "请提供对方 UID" }, 400);
  const target = await env.DB.prepare(
    "SELECT user_id, uid, display_name, COALESCE(is_guest, 0) AS is_guest FROM users WHERE uid = ?"
  ).bind(targetUid).first();
  if (!target || isBotPid(target.user_id)) return json({ error: "找不到这位玩家" }, 404);
  if (target.user_id === user.userId) return json({ error: "不能添加自己为好友" }, 400);
  if (target.is_guest) return json({ error: "对方是游客账号，暂不支持加好友" }, 400);

  const [ua, ub] = pairKey(user.userId, target.user_id);

  // ===== POST /api/friends/request =====
  if (pathname === "/api/friends/request") {
    const existing = await env.DB.prepare(
      "SELECT requester_id, status FROM friendships WHERE user_a = ? AND user_b = ?"
    ).bind(ua, ub).first();
    if (existing) {
      if (existing.status === "accepted") return json({ ok: true, status: "accepted", message: "你们已经是好友了" });
      if (existing.requester_id === user.userId) {
        return json({ ok: true, status: "pending", message: "已发送好友申请，等待对方通过" });
      }
      // 对方之前已经申请加我们：双向校验好友上限后再自动互加，并补发成就判定
      const [myCnt, targetCnt] = await runBatch(env.DB, [
        env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'").bind(user.userId, user.userId),
        env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'").bind(target.user_id, target.user_id)
      ]);
      if ((Number(myCnt?.results?.[0]?.n) || 0) >= MAX_FRIENDS) {
        return json({ error: `你的好友数量已达上限（${MAX_FRIENDS} 人）` }, 400);
      }
      if ((Number(targetCnt?.results?.[0]?.n) || 0) >= MAX_FRIENDS) {
        return json({ error: `对方好友数量已达上限（${MAX_FRIENDS} 人）` }, 400);
      }
      await env.DB.prepare(
        "UPDATE friendships SET status = 'accepted', updated_at = ? WHERE user_a = ? AND user_b = ? AND status = 'pending'"
      ).bind(now, ua, ub).run();
      await Promise.all([
        judgeSocialAchievements(env, user.userId, "friends"),
        judgeSocialAchievements(env, target.user_id, "friends")
      ]);
      return json({ ok: true, status: "accepted", message: `已与 ${target.display_name} 成为好友` });
    }
    const [accCntRes, outCntRes, inCntRes] = await runBatch(env.DB, [
      env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'").bind(user.userId, user.userId),
      env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE requester_id = ? AND status = 'pending'").bind(user.userId),
      env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND requester_id <> ? AND status = 'pending'").bind(target.user_id, target.user_id, target.user_id)
    ]);
    if ((Number(accCntRes?.results?.[0]?.n) || 0) >= MAX_FRIENDS) {
      return json({ error: `好友数量已达上限（${MAX_FRIENDS} 人）` }, 400);
    }
    if ((Number(outCntRes?.results?.[0]?.n) || 0) >= MAX_PENDING_REQ) {
      return json({ error: "待对方通过的好友申请过多，请稍后再试" }, 429);
    }
    if ((Number(inCntRes?.results?.[0]?.n) || 0) >= MAX_PENDING_REQ) {
      return json({ error: "对方当前待处理的好友申请已满" }, 429);
    }
    await env.DB.prepare(
      "INSERT OR IGNORE INTO friendships (user_a, user_b, requester_id, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)"
    ).bind(ua, ub, user.userId, now, now).run();
    return json({ ok: true, status: "pending", message: `已向 ${target.display_name} 发送好友申请` });
  }

  // ===== POST /api/friends/respond =====
  if (pathname === "/api/friends/respond") {
    const action = String(body.action || "").trim();
    const existing = await env.DB.prepare(
      "SELECT requester_id, status FROM friendships WHERE user_a = ? AND user_b = ?"
    ).bind(ua, ub).first();
    if (!existing) return json({ error: "好友关系或申请不存在" }, 404);
    if (action === "accept") {
      if (existing.status === "accepted") return json({ ok: true, status: "accepted" });
      if (existing.requester_id === user.userId) return json({ error: "不能自己通过自己的申请" }, 400);
      const [myCnt, targetCnt] = await runBatch(env.DB, [
        env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'").bind(user.userId, user.userId),
        env.DB.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'").bind(target.user_id, target.user_id)
      ]);
      if ((Number(myCnt?.results?.[0]?.n) || 0) >= MAX_FRIENDS) {
        return json({ error: `你的好友数量已达上限（${MAX_FRIENDS} 人）` }, 400);
      }
      if ((Number(targetCnt?.results?.[0]?.n) || 0) >= MAX_FRIENDS) {
        return json({ error: `对方好友数量已达上限（${MAX_FRIENDS} 人）` }, 400);
      }
      await env.DB.prepare(
        "UPDATE friendships SET status = 'accepted', updated_at = ? WHERE user_a = ? AND user_b = ? AND status = 'pending'"
      ).bind(now, ua, ub).run();
      await Promise.all([
        judgeSocialAchievements(env, user.userId, "friends"),
        judgeSocialAchievements(env, target.user_id, "friends")
      ]);
      return json({ ok: true, status: "accepted" });
    }
    if (action === "decline" || action === "remove") {
      await env.DB.prepare(
        "DELETE FROM friendships WHERE user_a = ? AND user_b = ?"
      ).bind(ua, ub).run();
      return json({ ok: true, status: "removed" });
    }
    return json({ error: "未知操作" }, 400);
  }

  // ===== POST /api/friends/invite =====
  if (pathname === "/api/friends/invite") {
    const roomId = String(body.roomId || "").trim();
    if (!/^\d{6}$/.test(roomId)) return json({ error: "房间号无效" }, 400);
    const [relRes, roomRes, activeCntRes, inRoomRes] = await runBatch(env.DB, [
      env.DB.prepare("SELECT status FROM friendships WHERE user_a = ? AND user_b = ?").bind(ua, ub),
      env.DB.prepare("SELECT room_id, game, is_public, host_user_id FROM rooms WHERE room_id = ?").bind(roomId),
      env.DB.prepare("SELECT COUNT(*) AS n FROM room_invites WHERE from_user_id = ? AND expires_at > ?").bind(user.userId, now),
      env.DB.prepare("SELECT 1 AS ok FROM game_stats WHERE user_id = ? AND active_room = ? AND active_at > ? LIMIT 1").bind(user.userId, roomId, now - 2 * 60 * 60 * 1000)
    ]);
    const rel = relRes?.results?.[0];
    if (!rel || rel.status !== "accepted") {
      return json({ error: "只能邀请已互加的好友" }, 403);
    }
    const room = roomRes?.results?.[0];
    if (!room) return json({ error: "房间不存在或已解散" }, 404);
    // 私密房只允许房主或正在该房对局的成员发出邀请，防止猜号盗邀
    if (Number(room.is_public) === 0 && room.host_user_id !== user.userId && !(inRoomRes?.results?.length)) {
      return json({ error: "仅房主或房内成员可邀请好友进入私密房" }, 403);
    }
    if ((Number(activeCntRes?.results?.[0]?.n) || 0) >= MAX_ACTIVE_INVITES) {
      return json({ error: "发出邀请过于频繁，请稍后再试" }, 429);
    }
    const id = genInviteId();
    await runBatch(env.DB, [
      env.DB.prepare("DELETE FROM room_invites WHERE from_user_id = ? AND to_user_id = ? AND room_id = ?").bind(user.userId, target.user_id, roomId),
      env.DB.prepare(
        `INSERT INTO room_invites (id, from_user_id, to_user_id, room_id, game, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(id, user.userId, target.user_id, roomId, room.game || "gomoku", now, now + INVITE_TTL_MS)
    ]);
    return json({ ok: true, id, roomId, game: room.game || "gomoku", toName: target.display_name });
  }

  return null;
}
