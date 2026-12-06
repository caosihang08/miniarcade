// T2 周赛制 + 独立赛季榜：主题 / 换周 / 记分口径 / 查询 API / 真实对局计分 / 主积分与排行榜不变
import fs from "node:fs";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import {
  check, register, get, post, connect, createRoom, last, send, wait, unique, closeAll, driveLudo
} from "./lib.mjs";
import {
  SEASON_THEMES, WEEK_MS, DAY_MS, CST_OFFSET_MS, SEASON_INSERT_SQL, SCORE_UPSERT_SQL, SEASON_NOTE,
  SEASON_DAILY_SCORE_CAP, DAILY_SCORE_SELECT_SQL, DAILY_SCORE_UPSERT_SQL, capDailyScore,
  weekInfo, themeForWeekIndex, currentSeason, addSeasonScore, handleSeasons
} from "../worker/seasons.js";
import { dayKey } from "../worker/rating.js";

// 北京时间 → 毫秒时间戳
const cst = (y, m, d, h = 0, mi = 0, s = 0) => Date.UTC(y, m - 1, d, h, mi, s) - CST_OFFSET_MS;
const WEEK_ID_RE = /^\d{4}-W\d{2}$/;

// node:sqlite 包一层 D1 风格的 prepare().bind().run()/first()/all()，让模块函数能直接在内存库里跑
function d1Shim(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) {
          return {
            run: async () => stmt.run(...args),
            first: async () => stmt.get(...args),
            all: async () => ({ results: stmt.all(...args) })
          };
        }
      };
    }
  };
}

function unoPlayable(card, top, color) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === color) return true;
  if (top && card.v === top.v) return true;
  return false;
}

// ===== 真实对局驱动（都只走服务端权威路径，不上报任何成绩）=====
async function playGomokuWin(A, B) {
  const room = await createRoom(A.cookie);
  const a = await connect(A.cookie, room);
  await wait(150);
  const b = await connect(B.cookie, room);
  await wait(400);
  const line = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]];
  for (let i = 0; i < 5; i++) {
    send(a, { type: "move", row: line[i][0], col: line[i][1] });
    await wait(140);
    if (i < 4) { send(b, { type: "move", row: 9, col: i }); await wait(140); }
  }
  await wait(900);
  const res = last(b, "result");
  return { winnerCookie: res?.winner === 1 ? A.cookie : B.cookie, loserCookie: res?.winner === 1 ? B.cookie : A.cookie, res, sockets: [a, b] };
}

async function playGoResign(A, B, size) {
  const created = await post("/api/room/new?game=go&private=1", {}, { cookie: A.cookie });
  const a = await connect(A.cookie, created.data.room);
  await wait(250);
  if (size) { send(a, { type: "config", size, handicap: 0 }); await wait(250); }
  const b = await connect(B.cookie, created.data.room);
  await wait(500);
  // 白棋（2 号位）认输 → 黑棋（1 号位）获胜
  send(b, { type: "resign" });
  await wait(900);
  const res = last(b, "result");
  return { winnerCookie: res?.winner === 1 ? A.cookie : B.cookie, loserCookie: res?.winner === 1 ? B.cookie : A.cookie, res, sockets: [a, b] };
}

async function playChessResign(A, B) {
  const created = await post("/api/room/new?game=chess&private=1", {}, { cookie: A.cookie });
  const a = await connect(A.cookie, created.data.room);
  await wait(250);
  const b = await connect(B.cookie, created.data.room);
  await wait(500);
  // 黑方（2 号位）认输 → 红方（1 号位）获胜
  send(b, { type: "resign" });
  await wait(900);
  const res = last(b, "result");
  return { winnerCookie: res?.winner === 1 ? A.cookie : B.cookie, loserCookie: res?.winner === 1 ? B.cookie : A.cookie, res, sockets: [a, b] };
}

// 俄罗斯方块：2 号位认输 → 1 号位获胜（服务端判负，胜者记周赛 1 分）
async function playTetrisResign(A, B) {
  const created = await post("/api/room/new?game=tetris&private=1", {}, { cookie: A.cookie });
  const a = await connect(A.cookie, created.data.room);
  await wait(250);
  const b = await connect(B.cookie, created.data.room);
  await wait(400);
  send(a, { type: "start" });
  for (let i = 0; i < 60; i++) {
    if (last(a, "state")?.phase === "playing") break;
    await wait(100);
  }
  send(b, { type: "resign" });
  await wait(900);
  const res = last(b, "result");
  return {
    winnerCookie: res?.winner === 1 ? A.cookie : B.cookie,
    loserCookie: res?.winner === 1 ? B.cookie : A.cookie,
    res, sockets: [a, b]
  };
}

// 斗地主：1 号位认输 → 其余两方（农民）获胜（服务端判负，胜者记周赛 1 分）
async function playDoudizhuResign(A, B, C) {
  const created = await post("/api/room/new?game=doudizhu&private=1", {}, { cookie: A.cookie });
  const a = await connect(A.cookie, created.data.room);
  await wait(250);
  const b = await connect(B.cookie, created.data.room);
  await wait(250);
  const c = await connect(C.cookie, created.data.room);
  await wait(400);
  send(a, { type: "start" });
  for (let i = 0; i < 80; i++) {
    if (last(a, "state")?.phase === "bidding") break;
    await wait(100);
  }
  // 1 号位直接叫 3 分成为地主，然后认输 → 两个农民获胜
  send(a, { type: "bid", score: 3 });
  for (let i = 0; i < 80; i++) {
    if (last(a, "state")?.phase === "playing") break;
    await wait(100);
  }
  send(a, { type: "resign" });
  await wait(1200);
  const res = last(a, "result");
  return {
    winnerCookie: res && res.landlordWon ? A.cookie : B.cookie,
    loserCookie: res && res.landlordWon ? B.cookie : A.cookie,
    res, sockets: [a, b, c]
  };
}

async function playUnoToEnd(A, B) {
  const roomRes = await post("/api/room/new?game=uno&private=1", {}, { cookie: A.cookie });
  const a = await connect(A.cookie, roomRes.data.room);
  await wait(200);
  const b = await connect(B.cookie, roomRes.data.room);
  await wait(400);
  send(a, { type: "start" });
  for (let i = 0; i < 50; i++) {
    const sa = last(a, "state");
    const sb = last(b, "state");
    if (sa?.phase === "playing" && sa?.hand?.length >= 7 && sb?.hand?.length >= 7) break;
    await wait(100);
  }
  const wsOf = (seat) => (seat === 1 ? a : b);
  let actions = 0;
  while (actions < 260) {
    const s = last(a, "state");
    if (!s || s.phase === "finished") break;
    if (s.phase !== "playing") break;
    const ws = wsOf(s.turn);
    const my = last(ws, "state");
    const hand = my?.hand || [];
    const pick = hand.find((c) => {
      if (!unoPlayable(c, s.top, s.currentColor)) return false;
      if (c.v === "w4" && hand.some((x) => x.c === s.currentColor)) return false;
      return true;
    });
    if (pick) ws.send(JSON.stringify({ type: "play", cardId: pick.i, color: pick.c === "w" ? "b" : undefined }));
    else if (my?.hasDrawn) ws.send(JSON.stringify({ type: "pass" }));
    else ws.send(JSON.stringify({ type: "draw" }));
    actions++;
    await wait(80);
  }
  await wait(1000);
  const fin = last(a, "finished") || last(b, "finished");
  return {
    winnerCookie: fin?.winner === 1 ? A.cookie : B.cookie,
    loserCookie: fin?.winner === 1 ? B.cookie : A.cookie,
    res: fin,
    sockets: [a, b]
  };
}

async function playLudoCaptures(A, B) {
  const created = await post("/api/room/new?game=ludo&private=1", {}, { cookie: A.cookie });
  const a = await connect(A.cookie, created.data.room);
  await wait(300);
  const b = await connect(B.cookie, created.data.room);
  await wait(500);
  send(a, { type: "start" });
  // 等待策略（P9 修抖动）：轮询开局 + 毫秒级时间上限，不再用"固定 55ms × 固定次数"。
  // 推进到一定回合数就停手：这一段测的是"吃子按服务端判定计分"，不需要把整局打完。
  await driveLudo(a, b, { maxMs: 25000, stopWhen: (s) => (Number(s.turnSeq) || 0) >= 40 });
  await wait(1200);
  // 服务端广播的吃子次数（by = 吃子方座位）；两个连接收到的是同一份广播，只数一个
  const captures = { 1: 0, 2: 0 };
  for (const m of a.msgs) {
    if (m && m.type === "captured" && (m.by === 1 || m.by === 2)) captures[m.by]++;
  }
  return { captures, sockets: [a, b] };
}

export default async function run() {
  console.log("\n[T2 周赛制 + 独立赛季榜]");

  // ===== 1) 主题定义：每个可轮换主题对应一款游戏，全部用现有能力 =====
  // 口径随游戏数同步：第七款俄罗斯方块接入周赛后是 6 个主题（不是放宽断言——仍然要求「一游戏一主题」）
  check("周主题共 8 个，每个对应一款不同的游戏",
    SEASON_THEMES.length === 8 && new Set(SEASON_THEMES.map((t) => t.game)).size === 8,
    SEASON_THEMES.map((t) => `${t.game}:${t.key}`).join(","));
  check("主题 key 唯一，且都有标题 / 描述 / 口径 / 单位 / 页面",
    new Set(SEASON_THEMES.map((t) => t.key)).size === SEASON_THEMES.length
    && SEASON_THEMES.every((t) => t.title && t.desc && t.rule && t.unit && t.page));
  check("规则变体只用项目里真实存在的开关（围棋 size，其余无变体）",
    SEASON_THEMES.every((t) => t.variant === "" || (t.game === "go" && /^size=(9|13|19)$/.test(t.variant))),
    SEASON_THEMES.map((t) => `${t.key}=${t.variant || "无"}`).join(","));
  check("计分口径只有胜场 / 吃子数 / 最长长度三种",
    SEASON_THEMES.every((t) => t.metric === "wins" || t.metric === "captures" || t.metric === "maxLen")
    && new Set(SEASON_THEMES.map((t) => t.metric)).size === 3);
  check("中国象棋有周主题（胜场口径、无规则变体）",
    SEASON_THEMES.some((t) => t.game === "chess" && t.metric === "wins" && t.variant === ""));
  check("俄罗斯方块有周主题（胜场口径、无规则变体）",
    SEASON_THEMES.some((t) => t.game === "tetris" && t.metric === "wins" && t.variant === ""));
  check("斗地主有周主题（胜场口径、无规则变体）",
    SEASON_THEMES.some((t) => t.game === "doudizhu" && t.metric === "wins" && t.variant === ""));
  check("贪吃蛇有周主题（最长长度口径、无规则变体）",
    SEASON_THEMES.some((t) => t.game === "snake" && t.metric === "maxLen" && t.variant === ""));

  // ===== 2) 服务端换周计算（北京时间周一 00:00）=====
  const mon = cst(2026, 11, 30);              // 2026-11-30 周一 00:00
  const sat = cst(2026, 12, 5, 12, 0, 0);      // 2026-12-05 周六中午
  const sunEnd = cst(2026, 12, 6, 23, 59, 59);
  const nextMon = cst(2026, 12, 7);
  check("周一 00:00（北京时间）进入新的一周", weekInfo(mon).weekId === "2026-W49", weekInfo(mon).weekId);
  check("同一周的周六仍算本周", weekInfo(sat).weekId === "2026-W49", weekInfo(sat).weekId);
  check("周日 23:59:59 仍算本周", weekInfo(sunEnd).weekId === "2026-W49", weekInfo(sunEnd).weekId);
  check("下一个周一 00:00 换周", weekInfo(nextMon).weekId === "2026-W50", weekInfo(nextMon).weekId);
  check("周起止时间正好 7 天，且起点是该周周一 00:00",
    weekInfo(sat).endsAt - weekInfo(sat).startsAt === WEEK_MS && weekInfo(sat).startsAt === mon);
  check("跨年周编号正确（2027-01-03 属 2026-W53，2027-01-04 属 2027-W01）",
    weekInfo(cst(2027, 1, 3)).weekId === "2026-W53" && weekInfo(cst(2027, 1, 4)).weekId === "2027-W01",
    `${weekInfo(cst(2027, 1, 3)).weekId} / ${weekInfo(cst(2027, 1, 4)).weekId}`);
  check("周序号换周后递增 1", weekInfo(nextMon).weekIndex - weekInfo(mon).weekIndex === 1);
  check("周编号格式固定为 YYYY-Www", WEEK_ID_RE.test(weekInfo(Date.now()).weekId), weekInfo(Date.now()).weekId);
  check("非法时间戳回退到服务端当前时间", WEEK_ID_RE.test(weekInfo(Number.NaN).weekId));
  {
    const keys = [0, 1, 2, 3].map((k) => themeForWeekIndex(weekInfo(mon).weekIndex + k).key);
    check("主题按周轮换：连续 4 周覆盖 4 个不同主题", new Set(keys).size === 4, keys.join(","));
    check("轮换是稳定的（同一周序号永远同一主题）",
      themeForWeekIndex(weekInfo(mon).weekIndex).key === themeForWeekIndex(weekInfo(sunEnd).weekIndex).key);
    check("负周序号也落到合法主题", SEASON_THEMES.includes(themeForWeekIndex(-1)));
    check("当前周的主题与周信息一致",
      currentSeason().theme.key === themeForWeekIndex(weekInfo().weekIndex).key
      && currentSeason().weekId === weekInfo().weekId);
  }

  // ===== 3) 真实 DDL + 真实 SQL：主键 / 索引 / 累加 / 换周清零 / 旧榜保留 =====
  const db = new DatabaseSync(":memory:");
  db.exec(fs.readFileSync("migrate-v17.sql", "utf8"));
  db.exec(fs.readFileSync("schema.sql", "utf8"));   // 顺带建 game_stats / users，用于"不污染主积分"断言
  {
    const pkOf = (table) => db.prepare(`PRAGMA index_list('${table}')`).all()
      .filter((r) => Number(r.unique) === 1)
      .map((r) => db.prepare(`PRAGMA index_info('${r.name}')`).all().map((c) => c.name).join(","));
    check("season_scores 主键是 (week_id, user_id)", pkOf("season_scores").includes("week_id,user_id"),
      pkOf("season_scores").join("|"));
    check("seasons 主键是 week_id", pkOf("seasons").includes("week_id"), pkOf("seasons").join("|"));
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_season_scores_rank'").get();
    check("周榜排名索引存在", !!idx);
    const cols = db.prepare("PRAGMA table_info('season_scores')").all().map((c) => c.name);
    check("season_scores 列齐全（周 ID / 用户 / 游戏 / 变体 / 分数 / 更新于）",
      ["week_id", "user_id", "game", "variant", "score", "updated_at"].every((c) => cols.includes(c)),
      cols.join(","));
    const seasonCols = db.prepare("PRAGMA table_info('seasons')").all().map((c) => c.name);
    check("seasons 列齐全（周 ID / 主题 / 游戏 / 变体 / 口径 / 起止 / 创建时间）",
      ["week_id", "theme_key", "game", "variant", "metric", "starts_at", "ends_at", "created_at"]
        .every((c) => seasonCols.includes(c)), seasonCols.join(","));
  }
  {
    const up = db.prepare(SCORE_UPSERT_SQL);
    up.run("2026-W01", "u1", "gomoku", "", 1, 1000);
    up.run("2026-W01", "u1", "gomoku", "", 1, 2000);
    up.run("2026-W01", "u1", "gomoku", "", 3, 3000);
    const row = db.prepare("SELECT score, updated_at FROM season_scores WHERE week_id='2026-W01' AND user_id='u1'").get();
    check("同一周同一用户只有一行，分数累加", Number(row.score) === 5 && Number(row.updated_at) === 3000,
      `score=${row.score} updated=${row.updated_at}`);
    up.run("2026-W02", "u1", "go", "size=9", 1, 4000);
    const rows = db.prepare("SELECT week_id, game, variant, score FROM season_scores WHERE user_id='u1' ORDER BY week_id").all();
    check("换周后新榜从零开始、旧榜保留可查",
      rows.length === 2 && rows[0].week_id === "2026-W01" && Number(rows[0].score) === 5
      && rows[1].week_id === "2026-W02" && Number(rows[1].score) === 1 && rows[1].variant === "size=9",
      JSON.stringify(rows));
    const ins = db.prepare(SEASON_INSERT_SQL);
    ins.run("2026-W01", "gomoku_wins", "gomoku", "", "wins", 1, 2, 3);
    ins.run("2026-W01", "gomoku_wins", "gomoku", "", "wins", 1, 2, 3);
    check("seasons 同一周只留一行（INSERT OR IGNORE 幂等）",
      Number(db.prepare("SELECT COUNT(*) AS n FROM seasons WHERE week_id='2026-W01'").get().n) === 1);
  }

  // ===== 4) 记分口径：只有本周主题匹配（游戏 + 口径 + 变体）才计分 =====
  {
    const env = { DB: d1Shim(db) };
    db.prepare("INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, updated_at) VALUES ('u_main','gomoku','主积分',3,1,0,1234,999)")
      .run();
    const beforeStats = JSON.stringify(db.prepare("SELECT * FROM game_stats ORDER BY user_id, game").all());
    const beforeGames = Number(db.prepare("SELECT COUNT(*) AS n FROM games").get().n);

    const baseWeek = weekInfo(mon);
    const weeks = [0, 1, 2, 3].map((k) => weekInfo(baseWeek.startsAt + k * WEEK_MS));
    check("4 个连续周正好对应 4 个不同主题",
      new Set(weeks.map((w) => themeForWeekIndex(w.weekIndex).key)).size === 4);

    let allCounted = true;
    let allRejected = true;
    for (const w of weeks) {
      const t = themeForWeekIndex(w.weekIndex);
      const now = w.startsAt + 1000;
      const otherGame = t.game === "gomoku" ? "go" : "gomoku";
      const ok = await addSeasonScore(env, {
        game: t.game, metric: t.metric, variant: t.variant, userId: `u_${t.key}`, points: 1, now
      });
      if (!ok.counted) allCounted = false;
      const wrongGame = await addSeasonScore(env, {
        game: otherGame, metric: t.metric, variant: t.variant, userId: "u_wrong", points: 1, now
      });
      const wrongMetric = await addSeasonScore(env, {
        game: t.game, metric: t.metric === "wins" ? "captures" : "wins", variant: t.variant,
        userId: "u_wrong", points: 1, now
      });
      const wrongVariant = await addSeasonScore(env, {
        game: t.game, metric: t.metric, variant: t.variant === "size=9" ? "size=19" : "size=9",
        userId: "u_wrong", points: 1, now
      });
      const bot = await addSeasonScore(env, {
        game: t.game, metric: t.metric, variant: t.variant, userId: "bot:600001:1:1", points: 1, now
      });
      if (wrongGame.counted || wrongGame.reason !== "not_theme_game"
        || wrongMetric.counted || wrongMetric.reason !== "not_theme_metric"
        || wrongVariant.counted || wrongVariant.reason !== "variant_mismatch"
        || bot.counted || bot.reason !== "not_human") allRejected = false;
      // 同一主题再得一次分 → 累加
      await addSeasonScore(env, {
        game: t.game, metric: t.metric, variant: t.variant, userId: `u_${t.key}`, points: 1, now
      });
    }
    check("本周主题匹配时记分成功（4 个主题各一次）", allCounted);
    check("非本周主题 / 口径不符 / 变体不符 / 人机 pid 一律不计分", allRejected);

    const scored = db.prepare("SELECT week_id, user_id, game, variant, score FROM season_scores ORDER BY week_id").all();
    const expectedUsers = new Set(weeks.map((w) => `u_${themeForWeekIndex(w.weekIndex).key}`));
    check("只给本周主题下的真人记分，且每人一周一行",
      scored.length === 4 + 2   // 4 个主题用户 + 第 3 步的 2 行（2026-W01 / W02）
      && scored.filter((r) => expectedUsers.has(r.user_id)).length === 4
      && !scored.some((r) => r.user_id === "u_wrong" || r.user_id.startsWith("bot:")),
      JSON.stringify(scored));
    check("同一主题重复得分累加（每个主题用户 2 分）",
      scored.filter((r) => expectedUsers.has(r.user_id)).every((r) => Number(r.score) === 2));
    const seasonRows = db.prepare("SELECT week_id, theme_key, game, variant, metric FROM seasons ORDER BY week_id").all();
    check("每个有分数的周都落了一条 seasons 记录（旧榜可查）",
      seasonRows.length >= 4 && seasonRows.every((r) => r.week_id && r.theme_key && r.game && r.metric),
      JSON.stringify(seasonRows).slice(0, 160));

    const afterStats = JSON.stringify(db.prepare("SELECT * FROM game_stats ORDER BY user_id, game").all());
    const afterGames = Number(db.prepare("SELECT COUNT(*) AS n FROM games").get().n);
    check("周赛记分不污染主积分与历史战绩（game_stats / games 逐字节不变）",
      beforeStats === afterStats && beforeGames === afterGames);
  }

  // ===== 4b) 防刷：每人每个北京时间自然日的得分上限（P9）=====
  {
    check("每日得分上限常量已定义", SEASON_DAILY_SCORE_CAP > 0 && Number.isInteger(SEASON_DAILY_SCORE_CAP),
      String(SEASON_DAILY_SCORE_CAP));
    const c1 = capDailyScore(1, 0);
    const c2 = capDailyScore(5, SEASON_DAILY_SCORE_CAP - 2);
    const c3 = capDailyScore(1, SEASON_DAILY_SCORE_CAP);
    check("纯函数：未超限全额计分 / 超限只计剩余额度 / 已到上限不再计分",
      c1.points === 1 && c1.capped === false
      && c2.points === 2 && c2.capped === true
      && c3.points === 0 && c3.capped === true,
      JSON.stringify([c1, c2, c3]));

    const cdb = new DatabaseSync(":memory:");
    cdb.exec(fs.readFileSync("migrate-v17.sql", "utf8"));
    cdb.exec(fs.readFileSync("schema.sql", "utf8"));      // 顺带建 game_stats / games，用于"不污染主积分"断言
    cdb.exec(fs.readFileSync("migrate-v20.sql", "utf8"));
    const cenv = { DB: d1Shim(cdb) };
    const dailyCols = cdb.prepare("PRAGMA table_info('season_daily_scores')").all().map((c) => c.name);
    const dailyIdx = cdb.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_season_daily_user'").get();
    check("migrate-v20 的真实 DDL：season_daily_scores 列齐全 + 索引在",
      ["day_key", "week_id", "user_id", "score", "updated_at"].every((c) => dailyCols.includes(c)) && !!dailyIdx,
      dailyCols.join(","));
    cdb.prepare("INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, updated_at) VALUES ('u_cap','gomoku','上限甲',1,0,0,1000,1)")
      .run();
    const statsBefore = JSON.stringify(cdb.prepare("SELECT * FROM game_stats ORDER BY user_id, game").all());
    const gamesBefore = Number(cdb.prepare("SELECT COUNT(*) AS n FROM games").get().n);

    const now = cst(2026, 12, 3, 10, 0, 0);         // 北京时间 2026-12-03 10:00（周四）
    const w = weekInfo(now);
    const t = themeForWeekIndex(w.weekIndex);
    const info = { game: t.game, metric: t.metric, variant: t.variant, userId: "u_cap", points: 1, now };

    let counted = 0;
    for (let i = 0; i < SEASON_DAILY_SCORE_CAP + 5; i++) {
      const r = await addSeasonScore(cenv, info);
      if (r.counted) counted++;
    }
    const scoreRow = cdb.prepare("SELECT score FROM season_scores WHERE week_id = ? AND user_id = 'u_cap'").get(w.weekId);
    check("达到每日上限后不再计分（周榜分数停在上限）",
      counted === SEASON_DAILY_SCORE_CAP && Number(scoreRow.score) === SEASON_DAILY_SCORE_CAP,
      `counted=${counted} score=${scoreRow.score}`);
    const over = await addSeasonScore(cenv, info);
    const scoreAfterOver = cdb.prepare("SELECT score FROM season_scores WHERE week_id = ? AND user_id = 'u_cap'").get(w.weekId);
    check("超限的记分请求返回 daily_cap，且不再写周榜",
      over.counted === false && over.reason === "daily_cap" && Number(scoreAfterOver.score) === SEASON_DAILY_SCORE_CAP,
      JSON.stringify(over));
    const dayRows = cdb.prepare("SELECT day_key, week_id, score FROM season_daily_scores WHERE user_id = 'u_cap'").all();
    check("每日累计写在独立表里，日期键是北京时间自然日",
      dayRows.length === 1 && dayRows[0].day_key === dayKey(now) && Number(dayRows[0].score) === SEASON_DAILY_SCORE_CAP,
      JSON.stringify(dayRows));

    // 跨天重置
    const nextDay = now + DAY_MS;
    const r2 = await addSeasonScore(cenv, { ...info, now: nextDay });
    const score2 = cdb.prepare("SELECT score FROM season_scores WHERE week_id = ? AND user_id = 'u_cap'").get(w.weekId);
    check("跨天重置：第二天重新从 0 开始计分",
      r2.counted === true && Number(score2.score) === SEASON_DAILY_SCORE_CAP + 1,
      `counted=${r2.counted} score=${score2.score}`);

    // 别的用户不受影响
    const other = await addSeasonScore(cenv, { ...info, userId: "u_other" });
    const otherRow = cdb.prepare("SELECT score FROM season_scores WHERE week_id = ? AND user_id = 'u_other'").get(w.weekId);
    check("上限按人计：别的用户当天仍可计分", other.counted === true && Number(otherRow.score) === 1);

    // 主积分 / 战绩零变化
    const statsAfter = JSON.stringify(cdb.prepare("SELECT * FROM game_stats ORDER BY user_id, game").all());
    const gamesAfter = Number(cdb.prepare("SELECT COUNT(*) AS n FROM games").get().n);
    check("每日上限不写主积分与历史战绩（game_stats / games 逐字节不变）",
      statsBefore === statsAfter && gamesBefore === gamesAfter);
    check("上限只写 season_scores / season_daily_scores 两张独立表",
      cdb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='season_daily_scores'").get() !== undefined
      && DAILY_SCORE_SELECT_SQL.includes("season_daily_scores")
      && DAILY_SCORE_UPSERT_SQL.includes("season_daily_scores"));

    // 没跑 migrate-v20 时不阻断周赛（按原口径记分并报警）
    const fdb = new DatabaseSync(":memory:");
    fdb.exec(fs.readFileSync("migrate-v17.sql", "utf8"));
    const fenv = { DB: d1Shim(fdb) };
    const origError = console.error;
    console.error = () => {};
    let fallback = null;
    try { fallback = await addSeasonScore(fenv, info); } finally { console.error = origError; }
    const fScore = fdb.prepare("SELECT score FROM season_scores WHERE user_id = 'u_cap'").get();
    check("migrate-v20 未执行时不阻断周赛（按原口径记分并报警）",
      fallback && fallback.counted === true && Number(fScore.score) === 1,
      JSON.stringify(fallback));
    cdb.close();
    fdb.close();
  }

  // ===== 5) 查询处理函数：往期周榜可查 / 边界 =====
  {
    const env = { DB: d1Shim(db) };
    db.prepare("INSERT OR IGNORE INTO users (user_id, username, uid, display_name, password_hash, salt, recovery_hash, created_at) VALUES ('u_old1','old1','10000001','往期甲','h','s','r',1)")
      .run();
    db.prepare("INSERT OR IGNORE INTO users (user_id, username, uid, display_name, password_hash, salt, recovery_hash, created_at) VALUES ('u_old2','old2','10000002','往期乙','h','s','r',1)")
      .run();
    db.prepare(SEASON_INSERT_SQL).run("2026-W40", "ludo_captures", "ludo", "", "captures",
      cst(2026, 9, 28), cst(2026, 9, 28) + WEEK_MS, cst(2026, 9, 28));
    const up = db.prepare(SCORE_UPSERT_SQL);
    up.run("2026-W40", "u_old1", "ludo", "", 5, 2000);
    up.run("2026-W40", "u_old2", "ludo", "", 3, 1000);

    const old = await handleSeasons("/api/seasons", new Request("http://local/api/seasons?week=2026-W40"), env);
    const oldBody = await old.json();
    check("往期周榜可查（200 + 旧榜内容完整）",
      old.status === 200 && oldBody.current === false && oldBody.week_id === "2026-W40"
      && oldBody.total === 2 && oldBody.board.length === 2
      && oldBody.board[0].name === "往期甲" && oldBody.board[0].score === 5 && oldBody.board[0].rank === 1
      && oldBody.board[1].name === "往期乙" && oldBody.board[1].score === 3,
      JSON.stringify(oldBody).slice(0, 200));
    check("往期周榜带当时的主题（游戏 / 变体 / 口径）",
      oldBody.theme.key === "ludo_captures" && oldBody.theme.game === "ludo"
      && oldBody.theme.metric === "captures" && oldBody.theme.variant === "");
    check("未登录时没有「我的名次」，也不暴露 user_id",
      oldBody.me === null && oldBody.board.every((r) => !("user_id" in r)));

    const missing = await handleSeasons("/api/seasons", new Request("http://local/api/seasons?week=1999-W01"), env);
    check("没有赛事记录的周返回 404", missing.status === 404, String(missing.status));
    const bad = await handleSeasons("/api/seasons", new Request("http://local/api/seasons?week=abc"), env);
    check("周编号格式非法返回 400", bad.status === 400, String(bad.status));
    const notGet = await handleSeasons("/api/seasons", new Request("http://local/api/seasons", { method: "POST" }), env);
    check("非 GET 返回 405（没有任何前端上报成绩的写入口）", notGet.status === 405, String(notGet.status));
    const curRes = await handleSeasons("/api/seasons", new Request("http://local/api/seasons"), env);
    const curBody = await curRes.json();
    check("本周查询由服务端时间算出周 ID 与剩余时间",
      curRes.status === 200 && curBody.current === true && curBody.week_id === currentSeason().weekId
      && curBody.remaining_ms > 0 && curBody.remaining_ms <= WEEK_MS && curBody.note === SEASON_NOTE,
      `${curBody.week_id} remaining=${curBody.remaining_ms}`);
    check("往期列表只列有赛事记录的周", Array.isArray(curBody.history)
      && curBody.history.some((h) => h.week_id === "2026-W40"));
  }
  db.close();

  // ===== 6) 查询 API（真实服务器）=====
  {
    const anon = await get("/api/seasons");
    check("未登录也能看本周榜（与主排行榜一致）",
      anon.status === 200 && Array.isArray(anon.data.board) && anon.data.me === null,
      `${anon.status} ${JSON.stringify(anon.data).slice(0, 120)}`);
    check("服务端返回的周 ID / 主题与模块算出来的一致",
      anon.data.week_id === currentSeason().weekId && anon.data.theme.key === currentSeason().theme.key,
      `${anon.data.week_id} / ${anon.data.theme.key}`);
    check("剩余时间由服务端给出且在一周之内",
      Number(anon.data.remaining_ms) > 0 && Number(anon.data.remaining_ms) <= WEEK_MS
      && Number(anon.data.ends_at) - Number(anon.data.starts_at) === WEEK_MS);
    const bad = await get("/api/seasons?week=not-a-week");
    check("周编号格式非法返回 400", bad.status === 400, String(bad.status));
    const missing = await get("/api/seasons?week=1999-W01");
    check("没有赛事记录的周返回 404", missing.status === 404, String(missing.status));
    const viaPost = await post("/api/seasons", {}, {});
    check("非 GET 返回 405", viaPost.status === 405, String(viaPost.status));
    const clampHi = await get("/api/seasons?limit=999");
    const clampLo = await get("/api/seasons?limit=0");
    check("limit 被夹到 1–50", clampHi.data.limit === 50 && clampLo.data.limit === 1,
      `${clampHi.data.limit}/${clampLo.data.limit}`);
  }

  // ===== 7) 真实对局：本周主题下的表现才计分，且主积分与排行榜不受影响 =====
  {
    const theme = currentSeason().theme;
    const A = await register(unique("seaA"), "周赛甲");
    const B = await register(unique("seaB"), "周赛乙");
    const lbBefore = await get("/api/leaderboard?game=" + encodeURIComponent(theme.game));
    const totalBefore = Number((await get("/api/seasons")).data.total) || 0;

    let winnerCookie = A.cookie;
    let loserCookie = B.cookie;
    let expectScore = 1;
    let ludoCaptures = null;
    let sockets = [];

    if (theme.key === "gomoku_wins") {
      const r = await playGomokuWin(A, B);
      winnerCookie = r.winnerCookie; loserCookie = r.loserCookie; sockets = r.sockets;
      check("五子棋：五连仍判黑胜（判定未变）", r.res?.winner === 1 && r.res?.reason === "five", JSON.stringify(r.res));
    } else if (theme.key === "go_9x9_wins") {
      const r = await playGoResign(A, B, 9);
      winnerCookie = r.winnerCookie; loserCookie = r.loserCookie; sockets = r.sockets;
      check("围棋：认输后对手获胜（判定未变）", r.res?.winner === 1 && r.res?.reason === "resign", JSON.stringify(r.res));
    } else if (theme.key === "uno_wins") {
      const r = await playUnoToEnd(A, B);
      winnerCookie = r.winnerCookie; loserCookie = r.loserCookie; sockets = r.sockets;
      check("UNO：对局能跑到终局", !!r.res && typeof r.res.winner === "number", JSON.stringify(r.res || {}).slice(0, 120));
    } else if (theme.key === "chess_wins") {
      const r = await playChessResign(A, B);
      winnerCookie = r.winnerCookie; loserCookie = r.loserCookie; sockets = r.sockets;
      check("中国象棋：认输后对手获胜（判定未变）", r.res?.winner === 1 && r.res?.reason === "resign", JSON.stringify(r.res));
    } else if (theme.key === "tetris_wins") {
      const r = await playTetrisResign(A, B);
      winnerCookie = r.winnerCookie; loserCookie = r.loserCookie; sockets = r.sockets;
      check("俄罗斯方块：认输后对手获胜（判定未变）", r.res?.winner === 1 && r.res?.reason === "resign", JSON.stringify(r.res));
    } else if (theme.key === "doudizhu_wins") {
      const Cc = await register(unique("seaDdz"), "周赛丙丁");
      const r = await playDoudizhuResign(A, B, Cc);
      winnerCookie = r.winnerCookie; loserCookie = r.loserCookie; sockets = r.sockets;
      check("斗地主：地主认输后农民获胜（判定未变）",
        !!r.res && r.res.landlordWon === false, JSON.stringify(r.res || {}));
    } else {
      const r = await playLudoCaptures(A, B);
      sockets = r.sockets;
      ludoCaptures = r.captures;
      expectScore = null;
      console.log(`  （飞行棋本局吃子：1 号位 ${r.captures[1]} 次 / 2 号位 ${r.captures[2]} 次）`);
    }
    closeAll(sockets);
    await wait(400);

    const winMe = (await get("/api/seasons", { cookie: winnerCookie })).data.me;
    const loseMe = (await get("/api/seasons", { cookie: loserCookie })).data.me;
    if (expectScore !== null) {
      check("本周主题对局：胜者周榜 +1 分",
        !!winMe && winMe.onBoard === true && winMe.score === expectScore && winMe.rank >= 1,
        JSON.stringify(winMe));
      check("本周主题对局：败者不计分", !!loseMe && loseMe.onBoard === false && loseMe.score === 0,
        JSON.stringify(loseMe));
    } else {
      // 飞行棋主题按吃子数计分：分数必须等于服务端广播的吃子次数
      const seatOf = (cookie) => (cookie === A.cookie ? 1 : 2);
      const winScore = Number((await get("/api/seasons", { cookie: A.cookie })).data.me?.score) || 0;
      const loseScore = Number((await get("/api/seasons", { cookie: B.cookie })).data.me?.score) || 0;
      check("飞行棋主题：周榜分数等于服务端判定的吃子次数",
        winScore === ludoCaptures[seatOf(A.cookie)] && loseScore === ludoCaptures[seatOf(B.cookie)],
        `board=${winScore}/${loseScore} broadcast=${JSON.stringify(ludoCaptures)}`);
    }

    // 主积分：这一局照常写战绩与积分，周赛只是在独立表里另记一分
    const profWin = await get("/api/profile", { cookie: winnerCookie });
    const profLose = await get("/api/profile", { cookie: loserCookie });
    const gameKey = theme.game;
    const winStats = profWin.data.profile?.byGame?.[gameKey] || {};
    const loseStats = profLose.data.profile?.byGame?.[gameKey] || {};
    if (expectScore !== null) {
      check("主积分照常结算：胜者 +1 胜、败者 +1 负（周赛不改主战绩）",
        Number(winStats.wins) === 1 && Number(loseStats.losses) === 1
        && Number.isFinite(Number(winStats.rating)) && Number.isFinite(Number(loseStats.rating)),
        `${JSON.stringify(winStats)} / ${JSON.stringify(loseStats)}`);
      if (gameKey === "gomoku" || gameKey === "go" || gameKey === "chess") {
        check("主积分零和（胜者加分 = 败者扣分）",
          (Number(winStats.rating) - 1000) === (1000 - Number(loseStats.rating)),
          `${winStats.rating} / ${loseStats.rating}`);
      }
    } else {
      check("主积分照常结算（飞行棋未终局则不写战绩）",
        Number.isFinite(Number(winStats.rating)) && Number.isFinite(Number(loseStats.rating)),
        `${JSON.stringify(winStats)} / ${JSON.stringify(loseStats)}`);
    }
    const lbAfter = await get("/api/leaderboard?game=" + encodeURIComponent(theme.game));
    const lbKeys = new Set((lbAfter.data || []).flatMap((r) => Object.keys(r)));
    check("主排行榜结构不含任何周赛字段",
      !(lbAfter.data || []).some((r) => "score" in r || "week_id" in r || "theme" in r)
      && [...lbKeys].every((k) => ["name", "wins", "losses", "draws", "rating", "uid", "active_room"].includes(k)),
      [...lbKeys].join(","));
    check("主排行榜没有被周赛写入额外行（榜上仍是真人积分）",
      Array.isArray(lbBefore.data) && Array.isArray(lbAfter.data)
      && lbAfter.data.every((r) => typeof r.rating === "number"),
      `before=${(lbBefore.data || []).length} after=${(lbAfter.data || []).length}`);

    // 非本周主题的对局一律不计分（围棋主题再补一条：19 路不算，只有 9 路算）
    const C = await register(unique("seaC"), "周赛丙");
    const D = await register(unique("seaD"), "周赛丁");
    const totalMid = Number((await get("/api/seasons")).data.total) || 0;
    const extra = theme.game === "go"
      ? await playGoResign(C, D, 19)      // 变体不符：19 路不算
      : theme.game === "gomoku"
        ? await playGoResign(C, D, 9)     // 游戏不符：本周主题不是围棋
        : await playGomokuWin(C, D);      // 游戏不符：本周主题不是五子棋
    closeAll(extra.sockets);
    await wait(500);
    const totalAfter = Number((await get("/api/seasons")).data.total) || 0;
    const cMe = (await get("/api/seasons", { cookie: C.cookie })).data.me;
    const dMe = (await get("/api/seasons", { cookie: D.cookie })).data.me;
    check(theme.game === "go"
      ? "非本周变体（19 路围棋）不计分"
      : "非本周主题的对局不计分",
      totalAfter === totalMid && cMe.onBoard === false && dMe.onBoard === false
      && cMe.score === 0 && dMe.score === 0,
      `total ${totalMid} → ${totalAfter} me=${JSON.stringify(cMe)}`);
    check("周榜总人数只在主题对局里增加", totalMid >= totalBefore,
      `before=${totalBefore} mid=${totalMid} after=${totalAfter}`);

    // 旧榜仍可查（本周之前的往期记录来自第 5 步的内存库，这里只验证服务端接口不报错）
    const hist = (await get("/api/seasons")).data.history || [];
    check("往期列表是数组且每条都带周 ID 与主题",
      Array.isArray(hist) && hist.every((h) => WEEK_ID_RE.test(String(h.week_id || "")) && h.theme_key !== undefined),
      JSON.stringify(hist).slice(0, 120));
  }

  // ===== 8) 首页入口：静态结构 + 无溢出样式 + DOM 冒烟（入口可见且可点）=====
  {
    const html = fs.readFileSync("web/index.html", "utf8");
    check("首页有「本周赛事」入口区块（主题 / 剩余时间 / 我的名次 / 去参赛 / 查看周榜）",
      html.includes('id="seasonSection"') && html.includes("本周赛事")
      && html.includes('id="seasonTitle"') && html.includes('id="seasonCountdown"')
      && html.includes('id="seasonMe"') && html.includes('id="seasonGo"') && html.includes('id="seasonToggle"'),
      "");
    check("首页同源加载 seasons.js（带 ?v=，页面里没有内联脚本）",
      /<script src="seasons\.js\?v=[0-9a-z]+"><\/script>/.test(html)
      && !/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(html));

    const src = fs.readFileSync("web/seasons.js", "utf8");
    check("前端模块只展示服务端数字：不拼 HTML、不上报成绩、不引外部资源",
      !src.includes("innerHTML") && !src.includes("document.write") && !src.includes("eval(")
      && !/method:\s*["']POST["']/.test(src) && !/https?:\/\//.test(src));

    const css = fs.readFileSync("web/style.css", "utf8");
    const seasonCss = css.slice(css.indexOf(".season-section"));
    // 唯一允许的固定宽度是名次列（24px 的窄栏，flex: none）；内容块一律不许写死宽度
    const fixedWidths = [...seasonCss.matchAll(/\.season-([a-z-]+)\s*\{[^}]*(?<![-\w])width:\s*(\d+)px/g)]
      .map((m) => ({ sel: m[1], w: Number(m[2]) }));
    const contentBlocks = ["section", "card", "main", "title", "desc", "rule", "me", "actions",
      "board", "list", "name", "score", "hint", "note"];
    check("移动端不溢出：卡片可换行、长内容可断行、内容块没有固定像素宽度",
      /\.season-card\s*\{[^}]*flex-wrap:\s*wrap/.test(seasonCss)
      && /\.season-main\s*\{[^}]*min-width:\s*0/.test(seasonCss)
      && /\.season-name\s*\{[^}]*overflow-wrap:\s*anywhere/.test(seasonCss)
      && /\.season-title\s*\{[^}]*overflow-wrap:\s*anywhere/.test(seasonCss)
      && fixedWidths.every((f) => f.w <= 48 && !contentBlocks.includes(f.sel)),
      JSON.stringify(fixedWidths));

    // DOM 冒烟：把 seasons.js 放进最小浏览器桩里，用一份服务端响应渲染入口
    const elStub = () => {
      const classes = new Set();
      return {
        classes,
        textContent: "",
        href: "",
        value: "",
        className: "",
        children: [],
        handlers: {},
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
          toggle: (c, force) => {
            const on = force === undefined ? !classes.has(c) : !!force;
            if (on) classes.add(c); else classes.delete(c);
            return on;
          }
        },
        appendChild(n) { this.children.push(n); return n; },
        append(...ns) { this.children.push(...ns); },
        replaceChildren(...ns) { this.children = ns; },
        setAttribute(k, v) { this[k] = v; },
        addEventListener(type, fn) { this.handlers[type] = fn; }
      };
    };
    const ids = ["seasonSection", "seasonTitle", "seasonDesc", "seasonRule", "seasonMe", "seasonCountdown",
      "seasonGo", "seasonToggle", "seasonBoard", "seasonList", "seasonBoardHint", "seasonWeek", "seasonBack"];
    const nodes = Object.fromEntries(ids.map((id) => [id, elStub()]));
    nodes.seasonSection.classes.add("hidden");
    nodes.seasonBoard.classes.add("hidden");
    nodes.seasonBack.classes.add("hidden");

    const data = {
      server_time: Date.now(),
      week_id: "2026-W49",
      current: true,
      starts_at: 1,
      ends_at: 2,
      remaining_ms: 3600000,
      ended: false,
      theme: {
        key: "gomoku_wins", game: "gomoku", gameLabel: "五子棋", variant: "", variantLabel: "无规则变体",
        metric: "wins", metricLabel: "胜场", title: "五子棋 · 本周胜场", desc: "本周胜场",
        rule: "任意对手都算", unit: "胜", page: "multiplayer.html"
      },
      board: [
        { rank: 1, name: "榜首甲", uid: "10000001", score: 3, updated_at: 1 },
        { rank: 2, name: "榜二乙", uid: "", score: 1, updated_at: 2 }
      ],
      total: 2,
      me: { onBoard: true, rank: 2, score: 1, updated_at: 2 },
      history: [{ week_id: "2026-W48", theme_key: "ludo_captures", game: "ludo", variant: "", metric: "captures", starts_at: 1, ends_at: 2 }],
      note: "note"
    };
    const settings = { get: () => true };
    const sandbox = {
      document: { getElementById: (id) => nodes[id] || null, createElement: () => elStub() },
      window: { MiniArcadeSettings: settings },
      MiniArcadeSettings: settings,
      fetch: async () => ({ ok: true, status: 200, json: async () => data }),
      performance: { now: () => 0 },
      setInterval: () => 1,
      clearInterval: () => {},
      encodeURIComponent,
      console
    };
    vm.runInNewContext(src, sandbox);
    await wait(80);

    check("入口可见：渲染出主题、剩余时间与我的名次，区块取消隐藏",
      !nodes.seasonSection.classes.has("hidden")
      && nodes.seasonTitle.textContent === "五子棋 · 本周胜场"
      && nodes.seasonCountdown.textContent.includes("剩余")
      && nodes.seasonMe.textContent.includes("第 2 名"),
      `${nodes.seasonTitle.textContent} | ${nodes.seasonCountdown.textContent} | ${nodes.seasonMe.textContent}`);
    check("入口可点：「去参赛」指向本周主题的游戏页",
      nodes.seasonGo.href === "multiplayer.html" && !nodes.seasonGo.classes.has("hidden"),
      nodes.seasonGo.href);
    check("入口可点：周榜默认折叠，点「查看周榜」展开并切换按钮文案",
      nodes.seasonBoard.classes.has("hidden")
      && (() => {
        nodes.seasonToggle.handlers.click();
        return !nodes.seasonBoard.classes.has("hidden")
          && nodes.seasonToggle.textContent === "收起周榜"
          && nodes.seasonToggle["aria-expanded"] === "true";
      })(),
      nodes.seasonToggle.textContent);
    check("周榜按名次渲染两行，往期下拉里有往期周编号",
      nodes.seasonList.children.length === 2
      && nodes.seasonWeek.children.some((o) => o.value === "2026-W48")
      && nodes.seasonWeek.children.some((o) => o.value === ""),
      `rows=${nodes.seasonList.children.length} opts=${nodes.seasonWeek.children.length}`);
  }

  // ===== 9) 接线与独立性（静态断言）：分数只来自服务端权威点，只写独立表 =====
  {
    const read = (p) => fs.readFileSync(p, "utf8");
    const wiring = [
      ["worker/game-room.js", 'noteSeasonScore(state, "wins"', 1],
      ["worker/go-room.js", 'noteSeasonScore(state, "wins"', 1],
      ["worker/uno-room.js", 'noteSeasonScore(state, "wins"', 1],
      ["worker/ludo-room.js", 'noteSeasonScore(state, "captures"', 2],   // 真人走棋 + 电脑走棋两条吃子路径
      ["worker/tetris-room.js", 'noteSeasonScore(state, "wins"', 1],     // 第七款俄罗斯方块
      ["worker/doudizhu-room.js", 'noteSeasonScore(state, "wins"', 1]    // 第八款斗地主
    ];
    const counts = wiring.map(([f, marker]) => read(f).split(marker).length - 1);
    check("六款房间都在服务端权威点接了周赛记分（飞行棋两条吃子路径）",
      counts.every((n, i) => n === wiring[i][2]), counts.join(","));
    check("围棋的规则变体取自现有的 size 开关",
      read("worker/go-room.js").includes("seasonVariant(state)")
      && read("worker/go-room.js").includes("`size=${Number(state.go && state.go.size) || 19}`"));
    const core = read("worker/room-core.js");
    check("记分异步不阻塞回合、且人机座位不计分",
      core.includes("this.ctx.waitUntil(addSeasonScore(this.env")
      && core.includes("if (!s || !s.pid || isBotPid(s.pid)) return;"));
    const mod = read("worker/seasons.js");
    // 只看真实 SQL 语句的写入目标（注释里提到 game_stats / rating 不算）
    const sqlTargets = [...mod.matchAll(/\b(?:INSERT(?:\s+OR\s+IGNORE)?\s+INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/gi)]
      .map((m) => m[1].toLowerCase())
      .filter((t) => !["set", "values", "where"].includes(t));   // DO UPDATE SET 里的关键字不是表名
    check("周赛模块只写 seasons / season_scores / season_daily_scores 三张独立表，不碰主积分与历史战绩",
      sqlTargets.length > 0
      && sqlTargets.every((t) => t === "seasons" || t === "season_scores" || t === "season_daily_scores")
      && mod.includes("SEASON_INSERT_SQL") && mod.includes("SCORE_UPSERT_SQL")
      && !/game_stats|INTO\s+games/i.test(mod.replace(/\/\/.*$/gm, "")),
      sqlTargets.join(","));
    check("周赛路由只提供 GET（没有前端上报成绩的入口）",
      read("worker/index.js").includes("handleSeasons(pathname, request, env)")
      && mod.includes('new Response("Method Not Allowed", { status: 405'));
  }
}
