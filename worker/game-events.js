// T0 服务端事件底座：把"发生了什么"变成服务端权威、结构化、可查询的事件流。
// 这里只做"记录"与"查询"：事件类型白名单、payload 规范化与哈希、幂等写入、按对局/按用户查询。
// 不参与任何对局判定 —— 埋点方只负责把服务端已经判定的事实交过来。
import { getCurrentUser } from "./auth.js";
import { json, parseJsonArray } from "./http.js";

// 事件类型白名单：扩展现有战报分级，供成就 / 复盘 / 胜率共用。
// 新增类型必须同时写进 innovation-log.md。
// `cheer` 是 P6/T4 新增的观战应援事件（19 → 20 个）；
// `check` / `mate` / `start` 是第五款中国象棋新增（20 → 23 个）；
// `round_start` / `guessed` / `round_end` 是第六款你画我猜新增（23 → 26 个）；
// `tetris_*` 六个是第七款俄罗斯方块新增（26 → 32 个）。
export const EVENT_TYPES = new Set([
  "move", "capture", "six", "home", "truck",
  "uno_call", "uno_catch", "penalty",
  "four", "five", "open_four",
  "go_capture", "go_ko",
  "win", "draw", "resign", "timeout", "undo", "rematch",
  "cheer",
  "check", "mate", "start",
  "round_start", "guessed", "round_end",
  "tetris_lock", "tetris_clear", "tetris_garbage", "tetris_ko", "tetris_pc", "tetris_hold",
  "doudizhu_play", "doudizhu_bid", "doudizhu_landlord", "doudizhu_bomb", "doudizhu_rocket",
  "doudizhu_spring", "doudizhu_win",
  "snake_eat", "snake_gold", "snake_dead", "snake_win"
]);

// 幂等写入：4 列唯一键（game_id, seq, event_type, payload_hash）。
// 同一回合（seq）可能出现多个同类事件，所以必须带 payload 哈希一起判重，
// 只用前三列会把"连掷三个 6""一回合吃两子"这类事件吞掉。
export const EVENT_INSERT_SQL = `INSERT OR IGNORE INTO game_events
  (game_id, room_id, game, seq, actor_user_id, actor_name, event_type, payload_json, payload_hash, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const MAX_GAME_EVENTS = 500;   // 单局事件上限，防止一次拉全表
const MAX_USER_EVENTS = 100;   // 按用户查最近 N 条的上限
const DEFAULT_USER_EVENTS = 20;
const GAME_ID_RE = /^[\w.:-]{1,64}$/;

// 稳定序列化：对象键按字典序排好，保证同一事件重复投递得到逐字节相同的 JSON，
// 从而得到相同的 payload_hash（幂等的前提）。
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

export function normalizePayload(payload) {
  try {
    return stableStringify(payload && typeof payload === "object" ? payload : {});
  } catch (e) {
    return "{}";
  }
}

// payload_json 的 SHA-256（十六进制）
export async function hashPayload(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isEventType(type) {
  return EVENT_TYPES.has(String(type || ""));
}

// 构造一行事件（不含 hash）。类型不在白名单、或缺 game_id 时返回 null（直接丢弃，不写库）。
export function buildEventRow(info) {
  const type = String((info && info.eventType) || "");
  if (!EVENT_TYPES.has(type)) return null;
  const gameId = String((info && info.gameId) || "");
  if (!gameId) return null;
  const rawSeq = Number(info && info.seq);
  const rawAt = Number(info && info.createdAt);
  return {
    game_id: gameId,
    room_id: String((info && info.roomId) || ""),
    game: String((info && info.game) || "gomoku"),
    seq: Number.isFinite(rawSeq) ? Math.max(0, Math.trunc(rawSeq)) : 0,
    actor_user_id: String((info && info.actorUserId) || ""),
    actor_name: String((info && info.actorName) || "").slice(0, 40),
    event_type: type,
    payload_json: normalizePayload(info && info.payload),
    created_at: Number.isFinite(rawAt) ? rawAt : Date.now()
  };
}

// 真正落库：失败只记日志，绝不影响对局（调用方用 ctx.waitUntil 包起来，不阻塞回合响应）
export async function writeGameEvent(env, row) {
  const db = env && env.DB;
  if (!db || !row) return false;
  try {
    const hash = await hashPayload(row.payload_json);
    await db.prepare(EVENT_INSERT_SQL).bind(
      row.game_id, row.room_id, row.game, row.seq,
      row.actor_user_id, row.actor_name, row.event_type,
      row.payload_json, hash, row.created_at
    ).run();
    return true;
  } catch (e) {
    console.error("[game-events] 写入失败", row.game_id, row.event_type, (e && e.message) || e);
    return false;
  }
}

// 五子棋连子威胁的只读分类：落子后这一手形成了活四 / 冲四 / 五连。
// 只读棋盘，不改任何判定；五连由结算点统一发 `five`，这里只用于 four / open_four。
export function gomokuThreat(board, row, col, player, size) {
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  const inside = (r, c) => r >= 0 && r < size && c >= 0 && c < size;
  let openFour = false;
  let four = false;
  for (const [dr, dc] of dirs) {
    let count = 1;
    let openEnds = 0;
    let r = row + dr;
    let c = col + dc;
    while (inside(r, c) && board[r][c] === player) { count++; r += dr; c += dc; }
    if (inside(r, c) && board[r][c] === 0) openEnds++;
    r = row - dr;
    c = col - dc;
    while (inside(r, c) && board[r][c] === player) { count++; r -= dr; c -= dc; }
    if (inside(r, c) && board[r][c] === 0) openEnds++;
    if (count >= 5) return "five";
    if (count === 4) {
      if (openEnds >= 2) openFour = true;
      else if (openEnds === 1) four = true;
    }
  }
  return openFour ? "open_four" : (four ? "four" : "");
}

function publicEvent(r) {
  let payload = {};
  try {
    const v = JSON.parse(r.payload_json || "{}");
    if (v && typeof v === "object") payload = v;
  } catch (e) { /* 坏数据回退空对象 */ }
  return {
    id: r.id,
    game_id: r.game_id,
    room_id: r.room_id,
    game: r.game,
    seq: r.seq,
    actor_user_id: r.actor_user_id,
    actor_name: r.actor_name,
    event_type: r.event_type,
    payload,
    payload_hash: r.payload_hash,
    created_at: r.created_at
  };
}

const EVENT_COLUMNS = `id, game_id, room_id, game, seq, actor_user_id, actor_name,
       event_type, payload_json, payload_hash, created_at`;

// 查询 API：/api/game-events?game_id=... 或 /api/game-events?mine=1&limit=N
// 必须登录；按对局查时必须是当事人；两个查询都带 LIMIT 与索引，不会全表扫描。
export async function handleGameEvents(pathname, request, env) {
  if (pathname !== "/api/game-events") return null;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "请先登录" }, 401);

  const url = new URL(request.url);
  const gameId = (url.searchParams.get("game_id") || "").trim();
  const mine = url.searchParams.get("mine");

  if (gameId) {
    if (!GAME_ID_RE.test(gameId)) return json({ error: "对局编号格式不正确" }, 400);
    const row = await env.DB.prepare(
      "SELECT game_id, black_user_id, white_user_id, players_json FROM games WHERE game_id = ?"
    ).bind(gameId).first();
    if (!row) return json({ error: "对局不存在" }, 404);
    // UNO / 飞行棋是多人局，3 号位以后不在 black/white 两列里，用 players_json 判定当事人
    const participants = parseJsonArray(row.players_json);
    const isParticipant = row.black_user_id === user.userId
      || row.white_user_id === user.userId
      || participants.includes(user.userId);
    if (!isParticipant) return json({ error: "只能查看自己参与的对局事件" }, 403);
    const { results } = await env.DB.prepare(
      `SELECT ${EVENT_COLUMNS} FROM game_events
        WHERE game_id = ? ORDER BY seq ASC, id ASC LIMIT ?`
    ).bind(gameId, MAX_GAME_EVENTS).all();
    return json({ game_id: gameId, events: (results || []).map(publicEvent) });
  }

  if (mine !== null && mine !== "0" && mine !== "false") {
    const raw = parseInt(url.searchParams.get("limit") || String(DEFAULT_USER_EVENTS), 10);
    const limit = Math.min(MAX_USER_EVENTS, Math.max(1, Number.isNaN(raw) ? DEFAULT_USER_EVENTS : raw));
    const { results } = await env.DB.prepare(
      `SELECT ${EVENT_COLUMNS} FROM game_events
        WHERE actor_user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`
    ).bind(user.userId, limit).all();
    return json({ events: (results || []).map(publicEvent) });
  }

  return json({ error: "需要 game_id 或 mine=1" }, 400);
}
