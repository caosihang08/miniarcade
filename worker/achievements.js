// T1 + M5 全站庄园成就系统：160 项多角度、多难度、多层次成就 + 服务端权威判定 + 查询 API。
//
// 铁律：
//  - 成就只在服务端权威路径（对局结算 / 应援 / 每日一题 / 好友与留言）判定，前端不上报、不判定，防伪造。
//  - 成就只写 user_achievements / achievement_progress 两张独立表，绝不写 game_stats，绝不影响主积分与排行榜。
//  - 解锁用 INSERT OR IGNORE + 主键 (user_id, ach_key)：重复触发不会重复解锁。
import { getCurrentUser } from "./auth.js";
import { json } from "./http.js";
import { isBotPid } from "./ai-bot.js";
import { dayKey } from "./rating.js";
import { ACHIEVEMENTS, CATEGORIES, DESIGN_TIERS, manorRankFor } from "./achievements-data.js";

export { ACHIEVEMENTS, CATEGORIES, DESIGN_TIERS, manorRankFor };

// ===== 判定阈值（全部服务端权威） =====
export const QUICK_WIN_MS = 10 * 1000;      // 读秒反杀：制胜一步用时 < 10 秒
export const COMEBACK_DEFICIT = 3;          // 逆转胜：曾落后 ≥ 3 个单位
export const CAPTURES_IN_GAME = 3;          // 一局吃子 3 次
export const BOT_STREAK_TARGET = 10;        // 人机连胜 10 局
export const TOTAL_GAMES_TARGET = 100;      // 累计 100 局
export const ACTIVE_DAYS_WINDOW = 7;        // 7 天内
export const ACTIVE_DAYS_TARGET = 5;        // 活跃 5 天
export const CHEER_TARGET = 10;             // 应援成就：送出 / 收到 10 次
const GAMES_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const GAMES_LOOKBACK_LIMIT = 500;

const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.label]));

// ===== 稀有度：按"已解锁人数 / 全站用户数"分档 =====
export const RARITY_TIERS = [
  { key: "common", label: "常见", min: 0.5 },
  { key: "uncommon", label: "少见", min: 0.2 },
  { key: "rare", label: "稀有", min: 0.05 },
  { key: "epic", label: "史诗", min: 0.01 },
  { key: "legendary", label: "传说", min: 0 }
];

export function rarityOf(unlockedCount, totalUsers) {
  const total = Number(totalUsers) || 0;
  const ratio = total > 0 ? (Number(unlockedCount) || 0) / total : 0;
  return RARITY_TIERS.find((t) => ratio >= t.min) || RARITY_TIERS[RARITY_TIERS.length - 1];
}

export const ACHIEVEMENT_MAP = new Map(ACHIEVEMENTS.map((a) => [a.key, a]));

// 首尝类 5 个经典 key：集齐后解锁「首尝全收」
export const FIRST_TASTE_KEYS = [
  "first_capture", "first_go_capture", "first_uno_call", "first_home", "first_five"
];

const WIN_PROGRESS = {
  gomoku: "win_gomoku",
  go: "win_go",
  uno: "win_uno",
  ludo: "win_ludo",
  chess: "win_chess",
  tetris: "win_tetris",
  doudizhu: "win_doudizhu"
};
const BOT_STREAK_KEY = "bot_streak";
const WIN_STREAK_KEY = "global_win_streak";
const FARMER_WIN_KEY = "doudizhu_farmer_win";
export const FARMER_WIN_TARGET = 10;

export const UNLOCK_SQL = `INSERT OR IGNORE INTO user_achievements
  (user_id, ach_key, unlocked_at, game_id) VALUES (?, ?, ?, ?)`;

async function maybeFirstTasteAll(db, userId, now, gameId) {
  const ph = FIRST_TASTE_KEYS.map(() => "?").join(",");
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM user_achievements WHERE user_id = ? AND ach_key IN (${ph})`
  ).bind(userId, ...FIRST_TASTE_KEYS).first();
  if (Number(row && row.n) >= FIRST_TASTE_KEYS.length) {
    await db.prepare(UNLOCK_SQL).bind(userId, "first_taste_all", now, String(gameId || "")).run();
  }
}

async function maybeAchCountMilestones(db, userId, now, gameId) {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM user_achievements WHERE user_id = ?").bind(userId).first();
  const cnt = Number(row && row.n) || 0;
  for (const a of ACHIEVEMENTS) {
    if (a.rule && a.rule.kind === "ach_count" && cnt >= a.rule.target) {
      await db.prepare(UNLOCK_SQL).bind(userId, a.key, now, String(gameId || "")).run();
    }
  }
}

let _globalRarityCache = null; // { at, totalUsers, countMap }

export async function unlockAchievements(env, userId, keys, gameId = "") {
  const db = env && env.DB;
  const uid = String(userId || "");
  if (!db || !uid || isBotPid(uid)) return [];
  const list = [...new Set((keys || [])
    .map((k) => String(k || ""))
    .filter((k) => ACHIEVEMENT_MAP.has(k)))];
  if (!list.length) return [];
  const now = Date.now();
  const gid = String(gameId || "");
  const unlocked = [];
  try {
    if (typeof db.batch === "function" && list.length > 1) {
      const results = await db.batch(list.map((key) => db.prepare(UNLOCK_SQL).bind(uid, key, now, gid)));
      for (let i = 0; i < list.length; i++) {
        const changes = Number(results[i]?.meta?.changes ?? results[i]?.changes ?? 0);
        if (changes > 0) unlocked.push(list[i]);
      }
    } else {
      for (const key of list) {
        const res = await db.prepare(UNLOCK_SQL).bind(uid, key, now, gid).run();
        const changes = Number(res?.meta?.changes ?? res?.changes ?? 0);
        if (changes > 0) unlocked.push(key);
      }
    }
    if (list.some((k) => FIRST_TASTE_KEYS.includes(k))) {
      await maybeFirstTasteAll(db, uid, now, gid);
    }
    if (unlocked.length) {
      _globalRarityCache = null;
      await maybeAchCountMilestones(db, uid, now, gid);
    }
  } catch (e) {
    console.error("[achievements] 解锁失败", uid, list.join(","), (e && e.message) || e);
  }
  return unlocked;
}

async function readProgress(db, userId, key) {
  const row = await db.prepare(
    "SELECT value FROM achievement_progress WHERE user_id = ? AND ach_key = ?"
  ).bind(userId, key).first();
  return Number(row && row.value) || 0;
}

async function setProgress(db, userId, key, value, now) {
  await db.prepare(
    `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, ach_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(userId, key, value, now).run();
}

async function bumpProgress(db, userId, key, now) {
  await db.prepare(
    `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(user_id, ach_key) DO UPDATE SET value = achievement_progress.value + 1, updated_at = excluded.updated_at`
  ).bind(userId, key, now).run();
}

function beijingHour(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.getUTCHours();
}

// 结算点统一判定（覆盖全站 11 款游戏与多阶里程碑）
export async function judgeSettle(env, info) {
  const db = env && env.DB;
  if (!db || !info || !Array.isArray(info.players)) return;
  const game = String(info.game || "");
  const gameId = String(info.gameId || "");
  const now = Date.now();
  const bjHour = beijingHour(now);

  for (const p of info.players) {
    const userId = String((p && p.userId) || "");
    if (!userId || isBotPid(userId)) continue;
    const keys = [];
    try {
      const won = !!p.won;
      const quickMs = Number(p.quickMs);
      const deficit = Number(p.deficit) || 0;

      for (const k of (Array.isArray(p.extra) ? p.extra : [])) {
        if (k !== FARMER_WIN_KEY) keys.push(k);
      }
      if (won && Number.isFinite(quickMs) && quickMs >= 0 && quickMs < QUICK_WIN_MS) keys.push("quick_win");
      if (won && deficit >= COMEBACK_DEFICIT) keys.push("comeback_win");

      // 批量读取本玩家全部进度、分游戏战绩与近 30 天对局（1 次 batch 取代 ~12 次串行 D1 往返）
      const progUpdates = [];
      const winKey = WIN_PROGRESS[game];
      if (winKey && won) {
        progUpdates.push(
          db.prepare(
            `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
             ON CONFLICT(user_id, ach_key) DO UPDATE SET value = 1, updated_at = excluded.updated_at`
          ).bind(userId, winKey, now)
        );
      }
      if (game === "doudizhu" && won && (p.extra || []).includes(FARMER_WIN_KEY)) {
        progUpdates.push(
          db.prepare(
            `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
             ON CONFLICT(user_id, ach_key) DO UPDATE SET value = achievement_progress.value + 1, updated_at = excluded.updated_at`
          ).bind(userId, FARMER_WIN_KEY, now)
        );
      }
      if (won) {
        progUpdates.push(
          db.prepare(
            `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
             ON CONFLICT(user_id, ach_key) DO UPDATE SET value = achievement_progress.value + 1, updated_at = excluded.updated_at`
          ).bind(userId, WIN_STREAK_KEY, now)
        );
      } else {
        progUpdates.push(
          db.prepare(
            `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 0, ?)
             ON CONFLICT(user_id, ach_key) DO UPDATE SET value = 0, updated_at = excluded.updated_at`
          ).bind(userId, WIN_STREAK_KEY, now)
        );
      }
      if (info.hasBot) {
        if (won) {
          progUpdates.push(
            db.prepare(
              `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
               ON CONFLICT(user_id, ach_key) DO UPDATE SET value = achievement_progress.value + 1, updated_at = excluded.updated_at`
            ).bind(userId, BOT_STREAK_KEY, now)
          );
        } else {
          progUpdates.push(
            db.prepare(
              `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 0, ?)
               ON CONFLICT(user_id, ach_key) DO UPDATE SET value = 0, updated_at = excluded.updated_at`
            ).bind(userId, BOT_STREAK_KEY, now)
          );
        }
      }
      const readBatch = [
        ...progUpdates,
        db.prepare("SELECT ach_key, value FROM achievement_progress WHERE user_id = ?").bind(userId),
        db.prepare("SELECT game, wins, losses, draws, rating FROM game_stats WHERE user_id = ?").bind(userId),
        db.prepare(
          `SELECT game, played_at FROM games
            WHERE played_at >= ?
              AND (black_user_id = ? OR white_user_id = ? OR instr(players_json, '"' || ? || '"') > 0)
            ORDER BY played_at DESC LIMIT ?`
        ).bind(now - GAMES_LOOKBACK_MS, userId, userId, userId, GAMES_LOOKBACK_LIMIT)
      ];
      const batchRes = await db.batch(readBatch);
      const baseIdx = progUpdates.length;
      const progMap = new Map((batchRes[baseIdx]?.results || []).map((r) => [r.ach_key, Number(r.value) || 0]));
      const gsRows = batchRes[baseIdx + 1]?.results || [];
      const results = batchRes[baseIdx + 2]?.results || [];

      if (winKey && Object.values(WIN_PROGRESS).every((k) => (progMap.get(k) || 0) >= 1)) {
        keys.push("win_all_four");
      }
      if (game === "doudizhu" && won && (progMap.get(FARMER_WIN_KEY) || 0) >= FARMER_WIN_TARGET) {
        keys.push(FARMER_WIN_KEY);
      }
      const curWinStreak = won ? (progMap.get(WIN_STREAK_KEY) || 0) : 0;
      const curBotStreak = info.hasBot && won ? (progMap.get(BOT_STREAK_KEY) || 0) : 0;
      if (curBotStreak >= BOT_STREAK_TARGET) keys.push("bot_streak_10");

      let totalGames = 0;
      let totalWins = 0;
      let maxRating = 1000;
      const byGameWins = {};
      const playedDistinct = new Set();
      const wonDistinct = new Set();
      for (const r of gsRows) {
        const w = Number(r.wins) || 0;
        const l = Number(r.losses) || 0;
        const d = Number(r.draws) || 0;
        const rt = Number(r.rating) || 1000;
        const g = String(r.game || "");
        totalGames += w + l + d;
        totalWins += w;
        if (rt > maxRating) maxRating = rt;
        byGameWins[g] = (byGameWins[g] || 0) + w;
        if (w + l + d > 0) playedDistinct.add(g);
        if (w > 0) wonDistinct.add(g);
      }
      // 本局可能刚结束尚未写完 game_stats，确保至少计入本局
      if (game) {
        playedDistinct.add(game);
        if (won) {
          wonDistinct.add(game);
          byGameWins[game] = Math.max(byGameWins[game] || 0, 1);
        }
      }
      totalGames = Math.max(totalGames, 1);
      if (won) totalWins = Math.max(totalWins, 1);
      const winRatePct = totalGames > 0 ? (totalWins / totalGames) * 100 : 0;

      // 7 天内活跃 5 天 / 单日多款 / 单日场次
      const days = new Map();
      const dayCounts = new Map();
      for (const r of results || []) {
        const d = dayKey(Number(r.played_at) || 0);
        if (!days.has(d)) days.set(d, new Set());
        days.get(d).add(String(r.game || ""));
        dayCounts.set(d, (dayCounts.get(d) || 0) + 1);
      }
      const todayKey = dayKey(now);
      const todayGames = Math.max(dayCounts.get(todayKey) || 0, 1);
      const since = dayKey(now - (ACTIVE_DAYS_WINDOW - 1) * 24 * 60 * 60 * 1000);
      let activeDays = 0;
      for (const d of days.keys()) if (d >= since) activeDays++;
      if (activeDays >= ACTIVE_DAYS_TARGET) keys.push("active_5_of_7");
      for (const set of days.values()) {
        if (set.size >= 4) { keys.push("four_in_day"); break; }
      }

      // 统一评估全部规则型成就
      for (const a of ACHIEVEMENTS) {
        const rl = a.rule;
        if (!rl) continue;
        if (rl.kind === "total_games" && totalGames >= rl.target) keys.push(a.key);
        else if (rl.kind === "total_wins" && totalWins >= rl.target) keys.push(a.key);
        else if (rl.kind === "game_wins" && (byGameWins[rl.game] || 0) >= rl.target) keys.push(a.key);
        else if (rl.kind === "games_played_distinct" && playedDistinct.size >= rl.target) keys.push(a.key);
        else if (rl.kind === "games_won_distinct" && wonDistinct.size >= rl.target) keys.push(a.key);
        else if (rl.kind === "win_set" && rl.games.every((g) => wonDistinct.has(g))) keys.push(a.key);
        else if (rl.kind === "max_rating" && maxRating >= rl.target) keys.push(a.key);
        else if (rl.kind === "win_streak" && curWinStreak >= rl.target) keys.push(a.key);
        else if (rl.kind === "bot_streak" && curBotStreak >= rl.target) keys.push(a.key);
        else if (rl.kind === "hour_range" && bjHour >= rl.min && bjHour < rl.max) keys.push(a.key);
        else if (rl.kind === "games_in_day" && todayGames >= rl.target) keys.push(a.key);
        else if (rl.kind === "winrate" && totalGames >= rl.minGames && winRatePct >= rl.minRate) keys.push(a.key);
      }

      await maybeFirstTasteAll(db, userId, now, gameId);
    } catch (e) {
      console.error("[achievements] 结算判定失败", userId, (e && e.message) || e);
    }
    await unlockAchievements(env, userId, keys, gameId);
  }
}

// 每日一题与全勤成就判定（由 worker/daily.js 在服务端通关后调用）
export async function judgeDailyAchievements(env, userId, info = {}) {
  const db = env && env.DB;
  if (!db || !userId || isBotPid(userId)) return;
  const keys = [];
  try {
    const pType = String(info.puzzleType || "");
    if (pType === "chess") keys.push("daily_chess_1");
    else if (pType === "go") keys.push("daily_go_1");
    else if (pType === "tetris") keys.push("daily_tetris_1");

    const elapsed = Number(info.elapsedMs) || 0;
    if (elapsed > 0 && elapsed <= 15000) keys.push("daily_fast_15");
    if (elapsed > 0 && elapsed <= 5000) keys.push("daily_fast_5");

    const solveRow = await db.prepare("SELECT COUNT(*) AS n FROM daily_puzzle_solves WHERE user_id = ?").bind(userId).first();
    const solves = Number(solveRow && solveRow.n) || 0;
    const streak = Number(info.streak) || 0;

    for (const a of ACHIEVEMENTS) {
      const rl = a.rule;
      if (!rl) continue;
      if (rl.kind === "daily_solves" && solves >= rl.target) keys.push(a.key);
      else if (rl.kind === "daily_streak" && streak >= rl.target) keys.push(a.key);
    }
  } catch (e) { /* 忽略 */ }
  await unlockAchievements(env, userId, keys, String(info.puzzleId || "daily"));
}

// 好友 / 留言板 / 挑战书社交成就判定（由对应路由在写入后调用）
export async function judgeSocialAchievements(env, userId, kind) {
  const db = env && env.DB;
  if (!db || !userId || isBotPid(userId)) return;
  const keys = [];
  try {
    if (kind === "friends") {
      const r = await db.prepare(
        "SELECT COUNT(*) AS n FROM friendships WHERE (user_a = ? OR user_b = ?) AND status = 'accepted'"
      ).bind(userId, userId).first();
      const cnt = Number(r && r.n) || 0;
      for (const a of ACHIEVEMENTS) {
        if (a.rule && a.rule.kind === "friends" && cnt >= a.rule.target) keys.push(a.key);
      }
    } else if (kind === "board_posts") {
      const r = await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE from_user_id = ?").bind(userId).first();
      const cnt = Number(r && r.n) || 0;
      for (const a of ACHIEVEMENTS) {
        if (a.rule && a.rule.kind === "board_posts" && cnt >= a.rule.target) keys.push(a.key);
      }
    } else if (kind === "challenge_wins") {
      const r = await db.prepare(
        `SELECT COUNT(*) AS n FROM challenges
          WHERE status = 'finished'
            AND ((challenger_user_id = ? AND winner = 1) OR (opponent_user_id = ? AND winner = 2))`
      ).bind(userId, userId).first();
      const cnt = Number(r && r.n) || 0;
      for (const a of ACHIEVEMENTS) {
        if (a.rule && a.rule.kind === "challenge_wins" && cnt >= a.rule.target) keys.push(a.key);
      }
    }
  } catch (e) { /* 忽略 */ }
  await unlockAchievements(env, userId, keys, kind);
}

const UID_RE = /^\d{6,12}$/;

// ===== T4 应援成就（含 10 / 30 / 100 多阶）=====
export const CHEER_SENT_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND actor_user_id = ?";
export const CHEER_RECEIVED_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND json_extract(payload_json, '$.toUserId') = ?";
export const CHEER_DAILY_CAP = 20;
export const CHEER_SENT_TODAY_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND actor_user_id = ? AND created_at >= ?";
export const CHEER_RECEIVED_TODAY_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND json_extract(payload_json, '$.toUserId') = ? AND created_at >= ?";

export function dayStartMs(ts = Date.now()) {
  const [y, m, d] = dayKey(ts).split("-").map(Number);
  return Date.UTC(y, m - 1, d) - 8 * 3600 * 1000;
}

export async function cheerDailyAllowed(env, info) {
  const db = env && env.DB;
  const cap = CHEER_DAILY_CAP;
  if (!db || !info) return { allowed: true, reason: "", sentToday: 0, receivedToday: 0, cap };
  const from = String(info.fromUserId || "");
  const to = String(info.toUserId || "");
  const start = dayStartMs(Number.isFinite(Number(info.now)) ? Number(info.now) : Date.now());
  try {
    let sentToday = 0;
    let receivedToday = 0;
    if (from) {
      const row = await db.prepare(CHEER_SENT_TODAY_SQL).bind(from, start).first();
      sentToday = Number(row && row.n) || 0;
    }
    if (to) {
      const row = await db.prepare(CHEER_RECEIVED_TODAY_SQL).bind(to, start).first();
      receivedToday = Number(row && row.n) || 0;
    }
    if (sentToday >= cap) return { allowed: false, reason: "sent_cap", sentToday, receivedToday, cap };
    if (receivedToday >= cap) return { allowed: false, reason: "received_cap", sentToday, receivedToday, cap };
    return { allowed: true, reason: "", sentToday, receivedToday, cap };
  } catch (e) {
    console.error("[achievements] 应援每日上限查询失败", (e && e.message) || e);
    return { allowed: true, reason: "", sentToday: 0, receivedToday: 0, cap };
  }
}

export async function judgeCheer(env, info) {
  const db = env && env.DB;
  if (!db || !info) return;
  const gameId = String(info.gameId || "");
  const from = String(info.fromUserId || "");
  const to = String(info.toUserId || "");
  try {
    if (from && !isBotPid(from)) {
      const row = await db.prepare(CHEER_SENT_COUNT_SQL).bind(from).first();
      const n = Number(row && row.n) || 0;
      const toUnlock = [];
      if (n >= CHEER_TARGET) toUnlock.push("cheer_sent_10");
      if (n >= 30) toUnlock.push("cheer_sent_30");
      if (n >= 100) toUnlock.push("cheer_sent_100");
      if (toUnlock.length) await unlockAchievements(env, from, toUnlock, gameId);
    }
    if (to && !isBotPid(to)) {
      const row = await db.prepare(CHEER_RECEIVED_COUNT_SQL).bind(to).first();
      const n = Number(row && row.n) || 0;
      const toUnlock = [];
      if (n >= CHEER_TARGET) toUnlock.push("cheer_received_10");
      if (n >= 30) toUnlock.push("cheer_received_30");
      if (n >= 100) toUnlock.push("cheer_received_100");
      if (toUnlock.length) await unlockAchievements(env, to, toUnlock, gameId);
    }
  } catch (e) {
    console.error("[achievements] 应援判定失败", (e && e.message) || e);
  }
}

// 查询 API：/api/achievements（本人）或 /api/achievements?uid=<uid>（公开主页）
export async function handleAchievements(pathname, request, env) {
  if (pathname !== "/api/achievements") return null;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const db = env && env.DB;
  if (!db) return json({ error: "数据库暂不可用" }, 500);

  const url = new URL(request.url);
  const uid = (url.searchParams.get("uid") || "").trim();
  let userId = "";
  if (uid) {
    if (!UID_RE.test(uid)) return json({ error: "UID 格式不正确" }, 400);
    const row = await db.prepare("SELECT user_id FROM users WHERE uid = ?").bind(uid).first();
    if (!row) return json({ error: "用户不存在" }, 404);
    userId = row.user_id;
  } else {
    const user = await getCurrentUser(request, env);
    if (user) userId = user.userId;
  }

  const now = Date.now();
  const useCache = _globalRarityCache && (now - _globalRarityCache.at < 30000) && _globalRarityCache.totalUsers > 0;
  let mine = [];
  let countMap;
  let totalUsers = 0;
  if (useCache) {
    if (userId) {
      mine = (await db.prepare(
        "SELECT ach_key, unlocked_at, game_id FROM user_achievements WHERE user_id = ? ORDER BY unlocked_at ASC"
      ).bind(userId).all()).results || [];
    }
    countMap = _globalRarityCache.countMap;
    totalUsers = _globalRarityCache.totalUsers;
  } else {
    const stmts = [
      db.prepare("SELECT ach_key, COUNT(*) AS n FROM user_achievements GROUP BY ach_key"),
      db.prepare("SELECT COUNT(*) AS n FROM users")
    ];
    if (userId) {
      stmts.push(db.prepare(
        "SELECT ach_key, unlocked_at, game_id FROM user_achievements WHERE user_id = ? ORDER BY unlocked_at ASC"
      ).bind(userId));
    }
    const batch = await db.batch(stmts);
    const counts = batch[0]?.results || [];
    const totalRow = batch[1]?.results?.[0] || null;
    mine = userId ? (batch[2]?.results || []) : [];
    countMap = new Map(counts.map((r) => [r.ach_key, Number(r.n) || 0]));
    totalUsers = Number(totalRow && totalRow.n) || 0;
    if (totalUsers > 0) _globalRarityCache = { at: now, totalUsers, countMap };
  }
  const unlockedMap = new Map(mine.map((r) => [r.ach_key, r]));

  let points = 0;
  let maxPoints = 0;
  const tierSummary = {
    common: { unlocked: 0, total: 0, label: DESIGN_TIERS.common.label },
    uncommon: { unlocked: 0, total: 0, label: DESIGN_TIERS.uncommon.label },
    rare: { unlocked: 0, total: 0, label: DESIGN_TIERS.rare.label },
    epic: { unlocked: 0, total: 0, label: DESIGN_TIERS.epic.label },
    legendary: { unlocked: 0, total: 0, label: DESIGN_TIERS.legendary.label }
  };

  const list = ACHIEVEMENTS.map((a) => {
    const row = unlockedMap.get(a.key);
    const statTier = rarityOf(countMap.get(a.key) || 0, totalUsers);
    const unlocked = !!row;
    const pts = Number(a.points) || 10;
    maxPoints += pts;
    if (unlocked) points += pts;
    const tk = a.tier || "common";
    if (tierSummary[tk]) {
      tierSummary[tk].total += 1;
      if (unlocked) tierSummary[tk].unlocked += 1;
    }
    return {
      key: a.key,
      name: a.name,
      desc: a.desc,
      hint: a.hint,
      category: a.category,
      categoryLabel: CATEGORY_LABEL[a.category] || "",
      tier: tk,
      tierLabel: a.tierLabel || "灰铅",
      points: pts,
      game: a.game || "",
      pending: !!a.pending,
      rarity: statTier.key,
      rarityLabel: statTier.label,
      unlockedCount: countMap.get(a.key) || 0,
      unlocked,
      unlockedAt: row ? Number(row.unlocked_at) || 0 : 0,
      gameId: row ? String(row.game_id || "") : "",
      svg: a.svg
    };
  });

  return json({
    viewer: !!userId,
    uid: uid || "",
    total: list.length,
    unlocked: list.filter((a) => a.unlocked).length,
    points,
    maxPoints,
    rank: manorRankFor(points),
    categories: CATEGORIES,
    tierSummary,
    totalUsers,
    achievements: list
  });
}
