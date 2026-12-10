// 房间在 D1 里的投影：在局标记、清除标记、同步房间列表行
// 五子棋与 UNO 的这部分逻辑完全一致，只是 game 名、人数上限不同；
// 之前两个 Durable Object 各写了一份，容易改一处漏一处。
import { isBotPid } from "./ai-bot.js";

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
  try { await db.batch(stmts); } catch (e) { /* 观战入口是便利功能，失败不影响对局 */ }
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

// 某个用户"正在对局"的房间：在局标记是按 game 分行写的，
// 所以要跨四款游戏找最新的一行（否则打 UNO / 飞行棋 / 围棋时别人主页上没有观战入口）
export async function liveRoomOf(env, userId, ttlMs = 2 * 60 * 60 * 1000) {
  const db = env.DB;
  if (!db || !userId) return null;
  try {
    const { results } = await db.prepare(
      `SELECT gs.game, gs.active_room, gs.active_at
         FROM game_stats gs
        WHERE gs.user_id = ? AND gs.active_room != ''
          AND EXISTS (SELECT 1 FROM rooms r WHERE r.room_id = gs.active_room)`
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

// T5 挑战书在线通知用：按游戏找到房间对应的 Durable Object（与 index.js 的 /ws 路由同一套映射）。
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
  return env.GAME_ROOM ? env.GAME_ROOM.getByName(roomId) : null;
}
