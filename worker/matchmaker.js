// 快速匹配队列 Durable Object（单实例全局协调，纯内存队列 + 自动过期，零存储写放大）
import { DurableObject } from "cloudflare:workers";
import { randomInt } from "./rng.js";
import { json } from "./http.js";

const QUEUE_TTL_MS = 90 * 1000;        // 超过 90 秒无心跳自动移出队列
const MATCHED_TTL_MS = 5 * 60 * 1000;  // 匹配成功后票据保留 5 分钟供轮询取走

const MAX_PLAYERS = {
  gomoku: 2, go: 2, chess: 2, reversi: 2, battleship: 2, tetris: 2,
  doudizhu: 3, ludo: 4, match3: 4, drawguess: 6, yahtzee: 6, mines: 8, uno: 12, snake: 12, codenames: 12, hockey: 2
};

function minPlayersFor(game) {
  return game === "doudizhu" ? 3 : 2;
}

function randomRoomId() {
  return String(randomInt(900000) + 100000);
}

function randomTicket() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return "m_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function allocateRoomRow(db, host, game, isPublic = 1) {
  const now = Date.now();
  const maxPlayers = MAX_PLAYERS[game] || 2;
  for (let i = 0; i < 8; i++) {
    const roomId = randomRoomId();
    try {
      await db.prepare(
        `INSERT INTO rooms (room_id, game, is_public, host_user_id, host_name,
                            player_count, max_players, phase, bot_level, created_at, last_active_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'waiting', '', ?, 0, ?)`
      ).bind(roomId, game, isPublic ? 1 : 0, host.userId, host.displayName, maxPlayers, now, now).run();
      return { room: roomId, game, isPublic: !!isPublic, maxPlayers };
    } catch (e) {
      // 主键冲突：换号重试
    }
  }
  return null;
}

export class Matchmaker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.queues = new Map();      // game -> [entry, ...]
    this.tickets = new Map();     // ticketId -> entry
    this.userTicket = new Map();  // userId -> ticketId
    this._lock = Promise.resolve();
  }

  runExclusive(fn) {
    const next = this._lock.then(fn, fn);
    this._lock = next.catch(() => {});
    return next;
  }

  prune(now = Date.now()) {
    for (const [game, list] of this.queues.entries()) {
      const kept = [];
      for (const e of list) {
        if (now - e.lastSeen > QUEUE_TTL_MS) {
          this.tickets.delete(e.ticket);
          if (this.userTicket.get(e.userId) === e.ticket) this.userTicket.delete(e.userId);
        } else {
          kept.push(e);
        }
      }
      if (kept.length) this.queues.set(game, kept);
      else this.queues.delete(game);
    }
    for (const [tid, e] of this.tickets.entries()) {
      const ttl = e.status === "matched" ? MATCHED_TTL_MS : QUEUE_TTL_MS;
      const ref = e.status === "matched" ? (e.matchedAt || e.joinedAt) : (e.lastSeen || e.joinedAt);
      if (now - ref > ttl) {
        this.tickets.delete(tid);
        if (this.userTicket.get(e.userId) === tid) this.userTicket.delete(e.userId);
      }
    }
  }

  removeUser(userId) {
    const prevTid = this.userTicket.get(userId);
    if (!prevTid) return;
    const prev = this.tickets.get(prevTid);
    this.tickets.delete(prevTid);
    this.userTicket.delete(userId);
    if (prev && prev.status === "waiting") {
      const list = this.queues.get(prev.game);
      if (list) {
        const next = list.filter((x) => x.ticket !== prevTid);
        if (next.length) this.queues.set(prev.game, next);
        else this.queues.delete(prev.game);
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    // 串行化队列读写，防止跨 await allocateRoomRow 时 cancel/join 穿插产生孤儿房间或死票据
    return this.runExclusive(() => this._handleFetch(request, url));
  }

  async _handleFetch(request, url) {
    const now = Date.now();
    this.prune(now);

    if (url.pathname === "/join" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) { return json({ error: "请求体格式错误" }, 400); }
      const userId = String(body.userId || "");
      const displayName = String(body.displayName || "玩家").slice(0, 12);
      const game = String(body.game || "gomoku");
      const rating = Number(body.rating) || 1000;
      if (!userId) return json({ error: "缺少用户身份" }, 400);

      // 若同一用户已在同游戏等待中，直接复用票据并刷新心跳
      const existingTid = this.userTicket.get(userId);
      if (existingTid) {
        const existing = this.tickets.get(existingTid);
        if (existing && existing.status === "waiting" && existing.game === game) {
          existing.lastSeen = now;
          const q = this.queues.get(game) || [];
          return json({
            matched: false,
            status: "waiting",
            ticket: existing.ticket,
            game,
            queued: q.length,
            need: minPlayersFor(game),
            waitMs: Math.max(0, now - existing.joinedAt)
          });
        }
        this.removeUser(userId);
      }

      const entry = {
        ticket: randomTicket(),
        userId,
        displayName,
        game,
        rating,
        status: "waiting",
        room: "",
        joinedAt: now,
        lastSeen: now,
        matchedAt: 0
      };
      const list = this.queues.get(game) || [];
      list.push(entry);
      this.queues.set(game, list);
      this.tickets.set(entry.ticket, entry);
      this.userTicket.set(userId, entry.ticket);

      const need = minPlayersFor(game);
      if (list.length >= need) {
        const picked = list.splice(0, need);
        if (list.length) this.queues.set(game, list);
        else this.queues.delete(game);

        const host = picked[0];
        const created = await allocateRoomRow(this.env.DB, host, game, 1);
        if (!created) {
          // 建房失败时只把仍有效的成员放回队列头
          const alive = picked.filter((p) => this.tickets.has(p.ticket));
          if (alive.length) this.queues.set(game, alive.concat(this.queues.get(game) || []));
          return json({ error: "房间分配失败，请稍后重试" }, 500);
        }
        for (const p of picked) {
          p.status = "matched";
          p.room = created.room;
          p.matchedAt = Date.now();
        }
        return json({
          matched: true,
          status: "matched",
          ticket: entry.ticket,
          room: created.room,
          game,
          source: "queue"
        });
      }

      return json({
        matched: false,
        status: "waiting",
        ticket: entry.ticket,
        game,
        queued: list.length,
        need,
        waitMs: 0
      });
    }

    if (url.pathname === "/status" && request.method === "GET") {
      const ticket = url.searchParams.get("ticket") || "";
      const userId = url.searchParams.get("userId") || "";
      const entry = this.tickets.get(ticket);
      if (!entry || (userId && entry.userId !== userId)) {
        return json({ status: "expired" });
      }
      entry.lastSeen = now;
      if (entry.status === "matched") {
        return json({
          matched: true,
          status: "matched",
          ticket: entry.ticket,
          room: entry.room,
          game: entry.game
        });
      }
      const list = this.queues.get(entry.game) || [];
      return json({
        matched: false,
        status: "waiting",
        ticket: entry.ticket,
        game: entry.game,
        queued: list.length,
        need: minPlayersFor(entry.game),
        waitMs: Math.max(0, now - entry.joinedAt)
      });
    }

    if (url.pathname === "/cancel" && request.method === "POST") {
      let body = {};
      try { body = await request.json(); } catch (e) { /* 忽略 */ }
      if (body.userId) this.removeUser(String(body.userId));
      return json({ ok: true });
    }

    return json({ error: "Not Found" }, 404);
  }
}
