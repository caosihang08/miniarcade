// 房间在 D1 里的投影：在局标记、清除标记、同步房间列表行
// 五子棋与 UNO 的这部分逻辑完全一致，只是 game 名、人数上限不同；
// 之前两个 Durable Object 各写了一份，容易改一处漏一处。
import { isBotPid } from "./ai-bot.js";
import { runBatch } from "./http.js";

export const ALL_GAMES = [
  "gomoku", "go", "chess", "reversi", "battleship",
  "uno", "ludo", "drawguess", "doudizhu", "codenames", "yahtzee",
  "tetris", "snake", "hockey", "mines", "match3"
];

// 开局时把座位标记为"在局"，排行榜据此给出观战入口；电脑一律不写库
export async function markLive(env, game, roomId, players) {
  const db = env.DB;
  const humans = (players || []).filter((p) => p && p.pid && !isBotPid(p.pid));
  if (!db || !roomId || !humans.length) return;
  const now = Date.now();
  const stmts = humans.map((p) => db.prepare(
    `INSERT INTO game_stats (user_id, game, name, active_room, active_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, game) DO UPDATE SET
       name = excluded.name,
       active_room = excluded.active_room,
       active_at = excluded.active_at`
  ).bind(p.pid, game, p.name, roomId, now, now));
  try { await runBatch(db, stmts); } catch (e) { /* 观战入口是便利功能，失败不影响对局 */ }
}

// 对局结束 / 房间回收时清除在局标记
export async function clearLive(env, game, ids) {
  const db = env.DB;
  if (!db || !ids.length) return;
  const ph = ids.map(() => "?").join(",");
  try {
    await db.prepare(
      `UPDATE game_stats SET active_room = '', active_at = 0 WHERE game = ? AND user_id IN (${ph})`
    ).bind(game, ...ids).run();
  } catch (e) { /* 忽略 */ }
}

// 把人数与阶段同步到 rooms 表；holder 存 15 秒节流状态（传 DO 实例即可）
export async function syncRoomRow(env, roomId, playerCount, phase, maxPlayers, holder) {
  const db = env.DB;
  if (!db || !roomId) return;
  const key = `${playerCount}|${phase}`;
  const now = Date.now();
  if (holder._syncKey === key && now - (holder._syncAt || 0) < 15000) return;
  holder._syncKey = key;
  holder._syncAt = now;
  try {
    await db.prepare(
      "UPDATE rooms SET player_count = ?, phase = ?, max_players = ?, updated_at = ? WHERE room_id = ?"
    ).bind(playerCount, phase, maxPlayers, now, roomId).run();
  } catch (e) { /* 列表展示是附加功能，失败不影响对局 */ }
}

// 某个用户"正在对局"的房间：默认仅返回公开房（防公网泄露私密房号）；
// 本人主页与内部推送可传 { publicOnly: false } 查全部在局房间。
export async function liveRoomOf(env, userId, ttlMs = 2 * 60 * 60 * 1000, opts = {}) {
  const db = env.DB;
  if (!db || !userId) return null;
  const publicOnly = opts.publicOnly !== false;
  try {
    const { results } = await db.prepare(
      `SELECT gs.game, gs.active_room, gs.active_at
         FROM game_stats gs
        WHERE gs.user_id = ? AND gs.active_room != ''
          AND EXISTS (SELECT 1 FROM rooms r WHERE r.room_id = gs.active_room${publicOnly ? " AND r.is_public = 1" : ""})`
    ).bind(userId).all();
    const now = Date.now();
    let best = null;
    for (const r of results || []) {
      if (!r.active_room || (r.active_at || 0) <= now - ttlMs) continue;
      if (!best || (r.active_at || 0) > (best.active_at || 0)) best = r;
    }
    return best ? { room: best.active_room, game: best.game || "gomoku" } : null;
  } catch (e) {
    return null;
  }
}

// T5 挑战书在线通知用：按游戏找到房间对应的 Durable Object（与 index.js 的 /ws 路由同一套 11 款映射）。
// 只用来把"对手走了一步"这条通知送到对方已经连着的房间连接上，DO 不承载任何挑战书状态。
export function roomStubFor(env, game, roomId) {
  if (!env || !roomId) return null;
  const g = String(game || "gomoku");
  if (g === "uno") return env.UNO_ROOM ? env.UNO_ROOM.getByName(roomId) : null;
  if (g === "ludo") return env.LUDO_ROOM ? env.LUDO_ROOM.getByName(roomId) : null;
  if (g === "go") return env.GO_ROOM ? env.GO_ROOM.getByName(roomId) : null;
  if (g === "chess") return env.CHESS_ROOM ? env.CHESS_ROOM.getByName(roomId) : null;
  if (g === "drawguess") return env.DRAW_ROOM ? env.DRAW_ROOM.getByName(roomId) : null;
  if (g === "tetris") return env.TETRIS_ROOM ? env.TETRIS_ROOM.getByName(roomId) : null;
  if (g === "doudizhu") return env.DOUDIZHU_ROOM ? env.DOUDIZHU_ROOM.getByName(roomId) : null;
  if (g === "snake") return env.SNAKE_ROOM ? env.SNAKE_ROOM.getByName(roomId) : null;
  if (g === "codenames") return env.CODENAMES_ROOM ? env.CODENAMES_ROOM.getByName(roomId) : null;
  if (g === "hockey") return env.HOCKEY_ROOM ? env.HOCKEY_ROOM.getByName(roomId) : null;
  if (g === "reversi") return env.REVERSI_ROOM ? env.REVERSI_ROOM.getByName(roomId) : null;
  if (g === "mines") return env.MINES_ROOM ? env.MINES_ROOM.getByName(roomId) : null;
  if (g === "battleship") return env.BATTLESHIP_ROOM ? env.BATTLESHIP_ROOM.getByName(roomId) : null;
  if (g === "yahtzee") return env.YAHTZEE_ROOM ? env.YAHTZEE_ROOM.getByName(roomId) : null;
  if (g === "match3") return env.MATCH3_ROOM ? env.MATCH3_ROOM.getByName(roomId) : null;
  return env.GAME_ROOM ? env.GAME_ROOM.getByName(roomId) : null;
}
