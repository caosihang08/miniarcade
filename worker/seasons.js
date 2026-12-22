// T2 周赛制 + 独立赛季榜：每周一个主题，按本周在该主题下的表现排一张独立周榜。
//
// 铁律：
//  - 周榜与主积分、主排行榜、历史战绩完全独立：只写 seasons / season_scores 两张表，
//    绝不写 game_stats，绝不影响 rating，绝不改 games 表，绝不参与任何对局判定。
//  - 分数只来自服务端权威结算点 / T0 事件点（调用方是 room-core 的 noteSeasonScore，
//    由四个房间的 settleResult 与飞行棋吃子点触发），前端不上报、不判定。
//  - 时间一律用服务端时间：周 ID 与主题由服务端按"北京时间周一 00:00"换周计算，不依赖客户端。
//  - 只复用项目里真实存在的开关：围棋的 size（房主在房间里设 9 / 13 / 19）。
//    其余三款没有"限时 / 指定阵营 / 随机开局"开关，所以它们的主题是"指定游戏 + 指定目标"，
//    不新增任何开关、不改任何判定逻辑。
//  - 防刷：每人每个北京时间自然日最多计 SEASON_DAILY_SCORE_CAP 分，超出的部分不再计分
//    （只影响周榜，不影响主积分 / 主排行榜 / 任何对局判定）。
import { getCurrentUser } from "./auth.js";
import { json, runBatch } from "./http.js";
import { isBotPid } from "./ai-bot.js";
import { dayKey } from "./rating.js";

// ===== 时间口径：北京时间（UTC+8）周一 00:00 换周，与 rating.js 的 dayKey 同一时区 =====
export const DAY_MS = 24 * 60 * 60 * 1000;
export const WEEK_MS = 7 * DAY_MS;
export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
// 轮换纪元：2024-01-01（周一）00:00 北京时间。weekIndex = 距这个周一的整周数。
export const ROTATION_EPOCH_MS = Date.UTC(2024, 0, 1) - CST_OFFSET_MS;

// ===== 5 个可轮换周主题：每个对应一款游戏，全部用现有能力实现 =====
// variant 为空串表示"没有规则变体，只有指定游戏 + 指定目标"。
export const SEASON_THEMES = [
  {
    key: "gomoku_wins",
    game: "gomoku",
    variant: "",
    metric: "wins",
    title: "五子棋 · 本周胜场",
    desc: "本周在联机五子棋里赢下的每一局记 1 分",
    rule: "任意对手都算（含电脑）；平局不计分",
    unit: "胜",
    page: "multiplayer.html"
  },
  {
    key: "go_9x9_wins",
    game: "go",
    variant: "size=9",
    metric: "wins",
    title: "围棋 · 9 路快棋胜场",
    desc: "本周在 9 路围棋里赢下的每一局记 1 分",
    rule: "房主把路数设为 9 路（现有设置）；13 / 19 路不计分",
    unit: "胜",
    page: "go-online.html"
  },
  {
    key: "uno_wins",
    game: "uno",
    variant: "",
    metric: "wins",
    title: "UNO · 本周胜场",
    desc: "本周在联机 UNO 里第一个出完手牌记 1 分",
    rule: "2–12 人局都算；名次靠后不计分",
    unit: "胜",
    page: "uno.html"
  },
  {
    key: "ludo_captures",
    game: "ludo",
    variant: "",
    metric: "captures",
    title: "老北京飞行棋 · 本周吃子数",
    desc: "本周每逮住对手一枚大运记 1 分",
    rule: "按服务端判定的吃子次数计分；进地道、掷 6 不计分",
    unit: "次",
    page: "ludo.html"
  },
  {
    key: "chess_wins",
    game: "chess",
    variant: "",
    metric: "wins",
    title: "中国象棋 · 本周胜场",
    desc: "本周在联机中国象棋里赢下的每一局记 1 分",
    rule: "任意对手都算（含电脑）；和棋不计分",
    unit: "胜",
    page: "chess.html"
  },
  {
    key: "tetris_wins",
    game: "tetris",
    variant: "",
    metric: "wins",
    title: "俄罗斯方块 · 本周胜场",
    desc: "本周在俄罗斯方块对战中赢下的每一局记 1 分",
    rule: "任意对手都算（含电脑）；顶出对手或对手认输都算赢，平局不计分",
    unit: "胜",
    page: "tetris.html"
  },
  {
    key: "doudizhu_wins",
    game: "doudizhu",
    variant: "",
    metric: "wins",
    title: "斗地主 · 本周胜场",
    desc: "本周在斗地主里赢下的每一局记 1 分（地主或农民都算）",
    rule: "任意对手都算（含电脑）；三人到齐才能开局，作废局不计分",
    unit: "胜",
    page: "doudizhu.html"
  },
  {
    key: "snake_maxlen",
    game: "snake",
    variant: "",
    metric: "maxLen",
    title: "贪吃蛇 · 本周最长长度",
    desc: "本周每局结束时的最长长度累加计分",
    rule: "2 人以上（含电脑）才计分；1 人练习局不计分",
    unit: "节",
    page: "snake.html"
  }
];

const THEME_BY_KEY = new Map(SEASON_THEMES.map((t) => [t.key, t]));
const GAME_LABEL = {
  gomoku: "五子棋", go: "围棋", uno: "UNO", ludo: "老北京飞行棋", chess: "中国象棋",
  tetris: "俄罗斯方块", doudizhu: "斗地主", snake: "贪吃蛇"
};
const METRIC_LABEL = { wins: "胜场", captures: "吃子数", maxLen: "最长长度" };

const MAX_BOARD_ROWS = 50;      // 周榜最多返回多少行
const DEFAULT_BOARD_ROWS = 20;
const HISTORY_LIMIT = 12;       // 往期周榜最多列出多少周
const WEEK_ID_RE = /^\d{4}-W\d{2}$/;

// ===== 防刷：每人每个北京时间自然日的周赛得分上限 =====
// 超出上限的部分不再计入周榜（只影响 season_scores，不影响主积分 / 排行榜 / 对局判定）。
// 按北京时间切日，与 rating.js 的 dayKey() 同一时区口径；跨天自动重置。
export const SEASON_DAILY_SCORE_CAP = 30;

export const DAILY_SCORE_SELECT_SQL =
  "SELECT score FROM season_daily_scores WHERE day_key = ? AND user_id = ?";

export const DAILY_SCORE_UPSERT_SQL = `INSERT INTO season_daily_scores
  (day_key, week_id, user_id, score, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(day_key, user_id) DO UPDATE SET
    week_id = excluded.week_id,
    score = season_daily_scores.score + excluded.score,
    updated_at = excluded.updated_at`;

// 纯函数：今天还能计多少分（与 rating.js 的 capBotGain 同一思路，只截断超出部分）
export function capDailyScore(points, already, cap = SEASON_DAILY_SCORE_CAP) {
  const want = Math.max(0, Math.trunc(Number(points) || 0));
  const used = Math.max(0, Math.trunc(Number(already) || 0));
  const room = Math.max(0, Math.trunc(Number(cap) || 0) - used);
  const out = Math.min(want, room);
  return { points: out, capped: out < want, used: used + out, room };
}

export const SEASON_INSERT_SQL = `INSERT OR IGNORE INTO seasons
  (week_id, theme_key, game, variant, metric, starts_at, ends_at, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

// 同一周同一用户只有一行：分数累加（本周多次得分只加不减），不会覆盖
export const SCORE_UPSERT_SQL = `INSERT INTO season_scores
  (week_id, user_id, game, variant, score, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(week_id, user_id) DO UPDATE SET
    game = excluded.game,
    variant = excluded.variant,
    score = season_scores.score + excluded.score,
    updated_at = excluded.updated_at`;

// ISO 周编号（YYYY-Www）：以本周四所在年份为准，周一为一周第一天
function isoWeekId(mondayStartMs) {
  const shifted = mondayStartMs + CST_OFFSET_MS;
  const thursday = shifted + 3 * DAY_MS;
  const isoYear = new Date(thursday).getUTCFullYear();
  const jan4 = Date.UTC(isoYear, 0, 4);
  const jan4Day = Math.floor(jan4 / DAY_MS);
  const jan4Weekday = (jan4Day + 4) % 7;          // 1970-01-01 是周四 → 0 = 周日
  const jan4Monday = (jan4Day - ((jan4Weekday + 6) % 7)) * DAY_MS;
  const weekNo = Math.floor((shifted - jan4Monday) / WEEK_MS) + 1;
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

// 服务端换周计算：输入任意毫秒时间戳，输出这一周的编号、轮换序号与起止时间
export function weekInfo(nowMs = Date.now()) {
  const raw = Number(nowMs);
  const ms = Number.isFinite(raw) ? raw : Date.now();
  const shifted = ms + CST_OFFSET_MS;
  const dayIndex = Math.floor(shifted / DAY_MS);
  const weekday = (dayIndex + 4) % 7;                // 0 = 周日 … 6 = 周六
  const sinceMonday = (weekday + 6) % 7;            // 周一为 0
  const mondayShifted = (dayIndex - sinceMonday) * DAY_MS;
  const startsAt = mondayShifted - CST_OFFSET_MS;
  const endsAt = startsAt + WEEK_MS;
  const weekIndex = Math.floor((startsAt - ROTATION_EPOCH_MS) / WEEK_MS);
  return { weekId: isoWeekId(startsAt), weekIndex, startsAt, endsAt };
}

// 主题轮换：按周序号取模，负序号也落到合法范围
export function themeForWeekIndex(weekIndex) {
  const n = SEASON_THEMES.length;
  const i = Number.isFinite(Number(weekIndex)) ? Math.trunc(Number(weekIndex)) : 0;
  return SEASON_THEMES[((i % n) + n) % n];
}

// 当前周：周信息 + 本周主题（全部由服务端时间算出）
export function currentSeason(nowMs = Date.now()) {
  const w = weekInfo(nowMs);
  return { ...w, theme: themeForWeekIndex(w.weekIndex) };
}

function publicTheme(theme) {
  const t = theme || {};
  const game = String(t.game || "");
  const metric = String(t.metric || "");
  const variant = String(t.variant || "");
  return {
    key: String(t.key || ""),
    game,
    gameLabel: GAME_LABEL[game] || game,
    variant,
    variantLabel: variant || "无规则变体",
    metric,
    metricLabel: METRIC_LABEL[metric] || metric,
    title: String(t.title || ""),
    desc: String(t.desc || ""),
    rule: String(t.rule || ""),
    unit: String(t.unit || ""),
    page: String(t.page || "")
  };
}

// 把这一周的主题落库（第一次有人得分时写入；之后同一周不再改）
export async function ensureSeasonRow(db, season, now = Date.now()) {
  const t = season.theme;
  await db.prepare(SEASON_INSERT_SQL).bind(
    season.weekId, t.key, t.game, t.variant, t.metric,
    season.startsAt, season.endsAt, now
  ).run();
}

// 给某个用户在本周加 points 分；只写独立表
export async function applySeasonScore(db, season, userId, points, now = Date.now()) {
  const t = season.theme;
  await db.prepare(SCORE_UPSERT_SQL).bind(
    season.weekId, String(userId), t.game, t.variant,
    Math.max(1, Math.trunc(Number(points) || 1)), now
  ).run();
}

// 服务端权威记分入口：info = { game, metric, variant, userId, points, now }
// 只有"本周主题 = 这款游戏 + 这个口径 + 这个变体"时才计分，其余一律不计（不写任何行）。
// 每日上限：同一人同一个北京时间自然日最多计 SEASON_DAILY_SCORE_CAP 分，超出的部分不计。
// 失败只记日志，绝不影响对局（调用方用 ctx.waitUntil 包起来）。
export async function addSeasonScore(env, info) {
  const db = env && env.DB;
  if (!db || !info) return { counted: false, reason: "no_db" };
  const userId = String(info.userId || "");
  if (!userId || isBotPid(userId) || userId.startsWith("guest_")) return { counted: false, reason: "not_human" };
  const now = Number.isFinite(Number(info.now)) ? Number(info.now) : Date.now();
  try {
    let season = currentSeason(now);
    // 若本周已在 seasons 表落库，则以库里记录的主题为准（防止后续新增主题导致当周取模漂移）
    const persisted = await db.prepare(
      "SELECT week_id, theme_key, game, variant, metric, starts_at, ends_at FROM seasons WHERE week_id = ?"
    ).bind(season.weekId).first().catch(() => null);
    if (persisted) {
      season = {
        ...season,
        startsAt: Number(persisted.starts_at) || season.startsAt,
        endsAt: Number(persisted.ends_at) || season.endsAt,
        theme: themeFromRow(persisted)
      };
    }
    const theme = season.theme;
    if (theme.game !== String(info.game || "")) return { counted: false, reason: "not_theme_game", weekId: season.weekId };
    if (theme.metric !== String(info.metric || "")) return { counted: false, reason: "not_theme_metric", weekId: season.weekId };
    if (theme.variant !== String(info.variant || "")) return { counted: false, reason: "variant_mismatch", weekId: season.weekId };

    const day = dayKey(now);
    const want = Math.max(1, Math.trunc(Number(info.points) || 1));
    let allowed = want;
    let capped = false;
    let dailyTableOk = true;
    try {
      const row = await db.prepare(DAILY_SCORE_SELECT_SQL).bind(day, userId).first();
      const cap = capDailyScore(want, Number(row && row.score) || 0);
      allowed = cap.points;
      capped = cap.capped;
    } catch (e) {
      // 每日上限表还没建（migrate-v20.sql 未执行）：按原口径记分并报警，不阻断周赛
      dailyTableOk = false;
      console.error("[seasons] 每日上限表不可用，本次按原口径记分（请确认已执行 migrate-v20.sql）",
        (e && e.message) || e);
    }
    if (allowed <= 0) {
      return { counted: false, reason: "daily_cap", weekId: season.weekId, themeKey: theme.key, day, capped: true };
    }

    await ensureSeasonRow(db, season, now);
    if (dailyTableOk) {
      const scoreStmt = db.prepare(SCORE_UPSERT_SQL).bind(
        season.weekId, userId, season.theme.game, season.theme.variant, allowed, now
      );
      const dailyStmt = db.prepare(DAILY_SCORE_UPSERT_SQL).bind(day, season.weekId, userId, allowed, now);
      if (typeof db.batch === "function") {
        try {
          await db.batch([scoreStmt, dailyStmt]);
        } catch (e) {
          const msg = String((e && e.message) || e || "");
          // 仅在缺失 season_daily_scores 表时回退，严防瞬时错误触发重复无上限记分
          if (/no such table/i.test(msg)) {
            await applySeasonScore(db, season, userId, allowed, now);
          } else {
            console.error("[seasons] 每日上限批次写入失败", userId, msg);
            return { counted: false, reason: "error" };
          }
        }
      } else {
        await applySeasonScore(db, season, userId, allowed, now);
        try {
          await dailyStmt.run();
        } catch (e) {
          console.error("[seasons] 每日上限累计写入失败", userId, (e && e.message) || e);
        }
      }
    } else {
      await applySeasonScore(db, season, userId, allowed, now);
    }
    return { counted: true, weekId: season.weekId, themeKey: theme.key, day, points: allowed, capped };
  } catch (e) {
    console.error("[seasons] 记分失败", info.game, info.metric, (e && e.message) || e);
    return { counted: false, reason: "error" };
  }
}

function themeFromRow(row) {
  const known = THEME_BY_KEY.get(String(row.theme_key || ""));
  const base = known ? { ...known } : { key: String(row.theme_key || "") };
  // 落库的那一行是这一周主题的权威记录：游戏 / 变体 / 口径以它为准
  base.game = String(row.game || base.game || "");
  base.variant = String(row.variant || "");
  base.metric = String(row.metric || base.metric || "");
  if (!base.title) base.title = `${GAME_LABEL[base.game] || base.game} · ${METRIC_LABEL[base.metric] || base.metric}`;
  if (!base.desc) base.desc = "按本周在该主题下的表现计分";
  if (!base.rule) base.rule = "";
  if (!base.unit) base.unit = base.metric === "captures" ? "次" : base.metric === "maxLen" ? "节" : "胜";
  if (!base.page) {
    base.page = base.game === "uno" ? "uno.html" : base.game === "ludo" ? "ludo.html"
      : base.game === "go" ? "go-online.html" : base.game === "chess" ? "chess.html"
      : base.game === "tetris" ? "tetris.html"
      : base.game === "doudizhu" ? "doudizhu.html"
      : base.game === "snake" ? "snake.html"
      : "multiplayer.html";
  }
  return base;
}

export const SEASON_NOTE = "周榜与主积分、主排行榜、历史战绩完全独立；每周一 00:00（北京时间）换周清零，旧榜保留可查；" +
  `每人每天最多计 ${SEASON_DAILY_SCORE_CAP} 分，超出的部分不再计分。`;

// 查询 API：
//   GET /api/seasons                本周主题 + 本周榜 + 我的名次 + 往期列表
//   GET /api/seasons?week=2026-W48  查某一期的旧榜（必须已有赛事记录）
// 未登录也能看榜（与 /api/leaderboard 一致），"我的名次"只有登录时才有。
export async function handleSeasons(pathname, request, env) {
  if (pathname !== "/api/seasons") return null;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const db = env && env.DB;
  if (!db) return json({ error: "数据库暂不可用" }, 500);

  const url = new URL(request.url);
  const weekParam = (url.searchParams.get("week") || "").trim();
  const rawLimit = parseInt(url.searchParams.get("limit") || String(DEFAULT_BOARD_ROWS), 10);
  const limit = Math.min(MAX_BOARD_ROWS, Math.max(1, Number.isNaN(rawLimit) ? DEFAULT_BOARD_ROWS : rawLimit));
  if (weekParam && !WEEK_ID_RE.test(weekParam)) return json({ error: "周编号格式不正确" }, 400);

  const now = Date.now();
  const cur = currentSeason(now);
  let season = cur;
  let isCurrent = true;
  try {
    if (weekParam && weekParam !== cur.weekId) {
      const row = await db.prepare(
        "SELECT week_id, theme_key, game, variant, metric, starts_at, ends_at FROM seasons WHERE week_id = ?"
      ).bind(weekParam).first();
      if (!row) return json({ error: "这一周没有赛事记录" }, 404);
      season = {
        weekId: String(row.week_id),
        weekIndex: null,
        startsAt: Number(row.starts_at) || 0,
        endsAt: Number(row.ends_at) || 0,
        theme: themeFromRow(row)
      };
      isCurrent = false;
    } else {
      // 当前周如果已落库，以落库主题为准（避免新增主题后中途切换）
      const curRow = await db.prepare(
        "SELECT week_id, theme_key, game, variant, metric, starts_at, ends_at FROM seasons WHERE week_id = ?"
      ).bind(cur.weekId).first().catch(() => null);
      if (curRow) {
        season = {
          ...cur,
          startsAt: Number(curRow.starts_at) || cur.startsAt,
          endsAt: Number(curRow.ends_at) || cur.endsAt,
          theme: themeFromRow(curRow)
        };
      }
    }

    // 合并周榜、总人数与往期列表为单次批查，并 INNER JOIN 排除游客与已清理幽灵行
    const [boardRes, totalRes, historyRes] = await runBatch(db, [
      db.prepare(
        `SELECT s.score, s.updated_at, u.display_name, u.uid
           FROM season_scores s INNER JOIN users u ON u.user_id = s.user_id
          WHERE s.week_id = ? AND COALESCE(u.is_guest, 0) = 0
          ORDER BY s.score DESC, s.updated_at ASC, s.user_id ASC
          LIMIT ?`
      ).bind(season.weekId, limit),
      db.prepare(
        `SELECT COUNT(*) AS n
           FROM season_scores s INNER JOIN users u ON u.user_id = s.user_id
          WHERE s.week_id = ? AND COALESCE(u.is_guest, 0) = 0`
      ).bind(season.weekId),
      db.prepare(
        `SELECT week_id, theme_key, game, variant, metric, starts_at, ends_at
           FROM seasons ORDER BY starts_at DESC LIMIT ?`
      ).bind(HISTORY_LIMIT)
    ]);
    const board = (boardRes?.results || []).map((r, i) => ({
      rank: i + 1,
      name: String(r.display_name || "玩家"),
      uid: String(r.uid || ""),
      score: Number(r.score) || 0,
      updated_at: Number(r.updated_at) || 0
    }));
    const totalRow = totalRes?.results?.[0] || null;
    const history = historyRes?.results || [];

    let me = null;
    const user = await getCurrentUser(request, env);
    if (user && !user.isGuest) {
      const mine = await db.prepare(
        "SELECT score, updated_at FROM season_scores WHERE week_id = ? AND user_id = ?"
      ).bind(season.weekId, user.userId).first();
      if (mine) {
        // 名次排序与 board 完全一致：score DESC, updated_at ASC, user_id ASC
        const ahead = await db.prepare(
          `SELECT COUNT(*) AS n
             FROM season_scores s INNER JOIN users u ON u.user_id = s.user_id
            WHERE s.week_id = ? AND COALESCE(u.is_guest, 0) = 0
              AND (s.score > ? OR (s.score = ? AND (s.updated_at < ? OR (s.updated_at = ? AND s.user_id < ?))))`
        ).bind(
          season.weekId,
          Number(mine.score) || 0,
          Number(mine.score) || 0,
          Number(mine.updated_at) || 0,
          Number(mine.updated_at) || 0,
          user.userId
        ).first();
        me = {
          onBoard: true,
          rank: (Number(ahead && ahead.n) || 0) + 1,
          score: Number(mine.score) || 0,
          updated_at: Number(mine.updated_at) || 0
        };
      } else {
        me = { onBoard: false, rank: 0, score: 0, updated_at: 0 };
      }
    }

    return json({
      server_time: now,
      week_id: season.weekId,
      current: isCurrent,
      starts_at: season.startsAt,
      ends_at: season.endsAt,
      remaining_ms: Math.max(0, season.endsAt - now),
      ended: now >= season.endsAt,
      theme: publicTheme(season.theme),
      board,
      total: Number(totalRow && totalRow.n) || 0,
      limit,
      me,
      history: history.map((r) => ({
        week_id: String(r.week_id),
        theme_key: String(r.theme_key || ""),
        game: String(r.game || ""),
        variant: String(r.variant || ""),
        metric: String(r.metric || ""),
        starts_at: Number(r.starts_at) || 0,
        ends_at: Number(r.ends_at) || 0
      })),
      note: SEASON_NOTE
    });
  } catch (e) {
    console.error("[seasons] 查询失败", (e && e.message) || e);
    return json({ error: "周赛数据暂不可用（可能还没执行 migrate-v17.sql）" }, 500);
  }
}

// 保留期清理：周赛每日限额流水保留 90 天，有界删除
export async function pruneSeasonDailyScores(db, now = Date.now(), days = 90, limit = 200) {
  if (!db) return 0;
  try {
    const cutoff = dayKey(now - Math.max(1, Number(days) || 90) * 24 * 60 * 60 * 1000);
    const res = await db.prepare(
      `DELETE FROM season_daily_scores WHERE rowid IN (
         SELECT rowid FROM season_daily_scores WHERE day_key < ? LIMIT ?
       )`
    ).bind(cutoff, Math.max(1, Math.trunc(Number(limit) || 200))).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  } catch (e) {
    return 0;
  }
}
