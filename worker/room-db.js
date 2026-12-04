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
