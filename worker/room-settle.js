// 房间结算公共 D1 工具：统一读取战绩/人机周累计与构造 upsert 语句，
// 减少各游戏房间拷贝粘贴导致的口径漂移。
import { clampRating, BASE_RATING, dayKey, weekStartKey } from "./rating.js";

export async function loadGameStatsMap(db, game, userIds) {
  const map = new Map();
  if (!db || !Array.isArray(userIds) || !userIds.length) return map;
  try {
    const ph = userIds.map(() => "?").join(",");
    const { results } = await db.prepare(
      `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
        WHERE game = ? AND user_id IN (${ph})`
    ).bind(game, ...userIds).all();
    for (const r of results || []) map.set(r.user_id, r);
  } catch (e) { /* 读失败按初始分算 */ }
  return map;
}

export async function loadWeeklyBotGains(db, game, userIds, now = Date.now()) {
  const map = new Map();
  if (!db || !Array.isArray(userIds) || !userIds.length) return map;
  try {
    const ph = userIds.map(() => "?").join(",");
    const { results } = await db.prepare(
      `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
        WHERE game = ? AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
    ).bind(game, weekStartKey(now), ...userIds).all();
    for (const r of results || []) map.set(r.user_id, Number(r.gain) || 0);
  } catch (e) { /* 读失败按 0 算 */ }
  return map;
}

export function upsertGameStatsStmt(db, { userId, game, name, win = 0, loss = 0, draw = 0, delta = 0, botDay = "", botGain = 0, now = Date.now() }) {
  return db.prepare(
    `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, game) DO UPDATE SET
       name = excluded.name,
       wins = wins + excluded.wins,
       losses = losses + excluded.losses,
       draws = draws + excluded.draws,
       rating = MAX(100, rating + ?),
       bot_day = CASE WHEN excluded.bot_day != '' THEN excluded.bot_day ELSE game_stats.bot_day END,
       bot_gain = CASE WHEN excluded.bot_day != '' THEN excluded.bot_gain ELSE game_stats.bot_gain END,
       updated_at = excluded.updated_at`
  ).bind(userId, game, name || "玩家", win, loss, draw, clampRating(BASE_RATING + delta), botDay || "", botGain || 0, now, delta);
}

export function upsertBotGainStmt(db, { userId, game, delta, now = Date.now() }) {
  return db.prepare(
    `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, game, day) DO UPDATE SET
       gain = gain + excluded.gain,
       updated_at = excluded.updated_at`
  ).bind(userId, game, dayKey(now), delta, now);
}
