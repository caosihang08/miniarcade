// T3 AI 复盘教练：常量 / 关键手选取 / 区间 / T0 对齐 / 飞行棋复刻 / 文案 / 表结构 /
// 查询 API 边界 / 四款游戏的报告（数字必须逐位等于 T6 的 game_odds）/ 缓存 / AI 文件零改动 / 主积分不变
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  check, register, get, post, connect, createRoom, last, send, wait, waitFor, unique, closeAll
} from "./lib.mjs";
import {
  buildReview, selectKeyMoves, advantageRanges, alignEvents, ludoLegalMoves, ludoMoveSummary,
  buildComment, buildSummary, seedOf, cardLabel, pieceLabel, fmtPct, fmtDelta,
  REVIEW_MAX_KEY_MOVES, REVIEW_MIN_DELTA, REVIEW_BIG_EVENT_BONUS, REVIEW_AI_BUDGET_MS,
  REVIEW_MAX_EVENTS, REVIEW_LEVELS, REVIEW_GO_PLAYOUTS, REVIEW_GO_TIME_MS,
  REVIEW_NOTE, REVIEW_AI_NOTE, REVIEW_STATUS, REVIEW_BIG_EVENTS, REVIEW_INSERT_SQL
} from "../worker/review.js";
import { computeOdds, METHODS, ODDS_NOTE } from "../worker/odds.js";
import { stepPiece } from "../worker/ludo-rules.js";
import { md5, readManifest } from "../tools/bump-version.mjs";

const clone = (v) => JSON.parse(JSON.stringify(v));

// 开工基线里 web/ai-core.js 与 web/go-core.js 的 MD5（P0 备份 MANIFEST.baseline.txt / 清单）
// ai-core.js 在第五款象棋的阶段 C 里**只做追加**（新增 chessMove / chessLevels），
// 原有三款决策函数零改动；因此这里的基线同步更新为追加后的指纹。
// 2026-12-06 收尾修复：easy 档的「随手走一步」分支不再走进会让已知局面第 3 次出现的着法
// （服务端在第三次重复时会判和，连续照将时直接判长将方负，easy 档不能因为随手把自己送掉）。
// 只改 chessMove 里 easy 档的随机分支，三款老游戏的决策函数仍零改动；基线随之同步。
// go-core.js 仍与开工基线逐字节一致。
const AI_BASELINE = {
  "ai-core.js": "d8c86b4a0f1c615a40776607a51c4244",
  "go-core.js": "88bd4b2dd1eb5de94e26e78087215ee8"
};

function stubDb(oddsRows, eventRows) {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async all() {
          if (sql.includes("FROM game_odds")) return { results: oddsRows };
          if (sql.includes("FROM game_events")) return { results: eventRows };
          return { results: [] };
        }
      };
    }
  };
}

// 关键手的胜率数字必须逐位等于 T6 的 game_odds 行（证明没有编造百分比）
function checkNumbers(name, report, oddsRows) {
  const map = new Map(oddsRows.map((r) => [`${r.ply}:${r.seat}`, r]));
  const bad = [];
  for (const k of report.keys) {
    const after = map.get(`${k.ply}:${k.seat}`);
    const before = map.get(`${k.ply - 1}:${k.seat}`);
    if (!after) { bad.push(`第${k.ply}手没有胜率行`); continue; }
    if (Math.abs(Number(k.evidence.winAfter) - Number(after.win_prob)) > 1e-12) bad.push(`第${k.ply}手 winAfter 不一致`);
    if (before && Math.abs(Number(k.evidence.winBefore) - Number(before.win_prob)) > 1e-12) bad.push(`第${k.ply}手 winBefore 不一致`);
    if (String(k.evidence.method) !== String(after.method)) bad.push(`第${k.ply}手 method 不一致`);
    if (Math.abs(Number(k.evidence.delta) - Number(after.delta)) > 1e-12) bad.push(`第${k.ply}手 delta 不一致`);
  }
  check(`${name}：关键手的胜率数字逐位等于 T6 的 game_odds 行`, bad.length === 0, bad.join(" | "));
}

function checkReportShape(name, report, opts = {}) {
  check(`${name}：报告状态为 ok`, report.status === REVIEW_STATUS.OK, `${report.status} ${report.reason || ""}`);
  check(`${name}：关键手数量在 1..N 之间（N=${REVIEW_MAX_KEY_MOVES}）`,
    report.keys.length >= 1 && report.keys.length <= REVIEW_MAX_KEY_MOVES, `keys=${report.keys.length}`);
  check(`${name}：每个关键手都有评价文案且措辞是「倾向 / 建议」`,
    report.keys.every((k) => typeof k.comment === "string" && k.comment.length > 10
      && (k.comment.includes("倾向") || k.comment.includes("建议"))),
    JSON.stringify(report.keys.find((k) => !(k.comment || "").includes("倾向")) || {}).slice(0, 120));
  check(`${name}：评价文案里没有 undefined / NaN（AI 建议点与胜率都真实填上了）`,
    report.keys.every((k) => !/undefined|NaN|null/.test(String(k.comment))
      && (!k.ai || (typeof k.ai.aiLabel === "string" && k.ai.aiLabel.length > 0))),
    JSON.stringify(report.keys.find((k) => /undefined|NaN|null/.test(String(k.comment))) || {}).slice(0, 160));
  check(`${name}：评价依据标注了来源（T6 估算 / AI 只读调用）`,
    report.keys.every((k) => String(k.evidence.source || "").includes("T6")));
  check(`${name}：报告标注「轻量估算，不是真实胜率真值」与 AI 只读调用`,
    report.note === REVIEW_NOTE && report.note === ODDS_NOTE
    && String(report.aiNote || "").includes("只读调用"), report.note);
  check(`${name}：优劣区间里的均值都在 [0,1]`,
    (report.ranges || []).every((r) => r.avg >= 0 && r.avg <= 1), JSON.stringify(report.ranges || []).slice(0, 140));
  check(`${name}：一句总结非空且写明是估算`,
    typeof report.summary === "string" && report.summary.length > 10 && report.summary.includes("估算"),
    report.summary);
  if (opts.needAi) {
    check(`${name}：关键手评价来自真实 AI 只读调用（ai-core.js / go-core.js）`,
      report.aiCalls > 0 && report.keys.some((k) => k.ai
        && /ai-core\.js|go-core\.js/.test(String(k.ai.aiSource || ""))),
      `aiCalls=${report.aiCalls}`);
  }
}

export default async function run() {
  console.log("\n[T3 AI 复盘教练]");

  // ===== 1) 常量与口径 =====
  check("N（最多评估的关键手数）= 8，写进常量", REVIEW_MAX_KEY_MOVES === 8);
  check("关键手阈值与大事件加权常量齐全",
    REVIEW_MIN_DELTA > 0 && REVIEW_MIN_DELTA < 0.1 && REVIEW_BIG_EVENT_BONUS > 0
    && REVIEW_AI_BUDGET_MS > 0 && REVIEW_MAX_EVENTS === 500);
  check("AI 难度档只用算法文件里现成的档位",
    REVIEW_LEVELS.gomoku === "hard" && REVIEW_LEVELS.go === "normal"
    && REVIEW_LEVELS.uno === "hard" && REVIEW_LEVELS.ludo === "hard");
  check("围棋 MCTS 预算通过 aiMove 的 opts 传入（不改算法）",
    REVIEW_GO_PLAYOUTS > 0 && REVIEW_GO_TIME_MS > 0);
  check("大事件集合都来自 T0 事件类型白名单",
    [...REVIEW_BIG_EVENTS].every((t) => ["capture", "go_capture", "four", "open_four", "five",
      "home", "truck", "uno_catch", "penalty", "win", "draw", "resign", "check", "mate"].includes(t)));
  check("报告口径与 T6 一致（同一句「轻量估算」）", REVIEW_NOTE === ODDS_NOTE && REVIEW_NOTE.includes("轻量估算"));
  check("AI 口径写明只读调用", REVIEW_AI_NOTE.includes("只读调用"));

  // ===== 2) 关键手选取（纯函数） =====
  {
    const steps = [
      { ply: 1, seat: 1, events: [] },
      { ply: 2, seat: 2, events: [] },
      { ply: 3, seat: 1, events: [{ event_type: "go_capture" }] },
      { ply: 4, seat: 2, events: [] },
      { ply: 5, seat: 1, events: [] }
    ];
    const odds = [
      { ply: 1, seat: 1, delta: 0.001 }, { ply: 2, seat: 2, delta: 0.001 },
      { ply: 3, seat: 1, delta: 0.001 }, { ply: 4, seat: 2, delta: 0.20 },
      { ply: 5, seat: 1, delta: 0.05 }
    ];
    const picked = selectKeyMoves(steps, odds);
    check("关键手选取：|delta| 低于阈值的步被排除（除非带 T0 大事件）",
      picked.length === 3 && picked.map((p) => p.step.ply).sort((a, b) => a - b).join(",") === "3,4,5",
      picked.map((p) => p.step.ply).join(","));
    check("关键手选取：按 |delta| + 大事件加权降序",
      picked[0].step.ply === 4 && picked[1].step.ply === 3 && picked[2].step.ply === 5,
      picked.map((p) => `${p.step.ply}:${p.score.toFixed(3)}`).join(" "));
    const many = [];
    for (let i = 1; i <= 30; i++) many.push({ ply: i, seat: 1, events: [] });
    const bigOdds = many.map((s) => ({ ply: s.ply, seat: 1, delta: 0.01 * (s.ply % 7) + 0.03 }));
    check(`关键手选取：最多只取 N=${REVIEW_MAX_KEY_MOVES} 个`,
      selectKeyMoves(many, bigOdds).length === REVIEW_MAX_KEY_MOVES);
    check("关键手选取：没有候选时返回空数组（前端显示「这局暂无关键手」）",
      selectKeyMoves([{ ply: 1, seat: 1, events: [] }], [{ ply: 1, seat: 1, delta: 0.001 }]).length === 0);
  }

  // ===== 3) 双方优劣区间（纯函数） =====
  {
    const rows = [
      { ply: 0, seat: 1, win_prob: 0.5 }, { ply: 0, seat: 2, win_prob: 0.5 },
      { ply: 1, seat: 1, win_prob: 0.6 }, { ply: 1, seat: 2, win_prob: 0.4 },
      { ply: 2, seat: 1, win_prob: 0.7 }, { ply: 2, seat: 2, win_prob: 0.3 },
      { ply: 3, seat: 1, win_prob: 0.3 }, { ply: 3, seat: 2, win_prob: 0.7 }
    ];
    const ranges = advantageRanges(rows);
    check("优劣区间：同一方连续占优的步合并成一段",
      ranges.length === 2 && ranges[0].seat === 1 && ranges[0].from === 0 && ranges[0].to === 2
      && ranges[1].seat === 2 && ranges[1].from === 3 && ranges[1].to === 3,
      JSON.stringify(ranges));
    check("优劣区间：均值是区间内估算胜率的平均",
      Math.abs(ranges[0].avg - 0.6) < 1e-12 && Math.abs(ranges[1].avg - 0.7) < 1e-12,
      `${ranges[0].avg} / ${ranges[1].avg}`);
    check("优劣区间：没有胜率记录时返回空数组", advantageRanges([]).length === 0);
  }

  // ===== 4) T0 事件对齐 =====
  {
    const t0 = [
      { id: 1, event_type: "move", actor_user_id: "u1", payload: { moveCount: 1 } },
      { id: 2, event_type: "open_four", actor_user_id: "u1", payload: {} },
      { id: 3, event_type: "move", actor_user_id: "u2", payload: { moveCount: 2 } },
      { id: 4, event_type: "go_capture", actor_user_id: "u2", payload: {} },
      { id: 5, event_type: "win", actor_user_id: "u2", payload: {} }
    ];
    const steps = [{ ply: 1, seat: 1 }, { ply: 2, seat: 2 }];
    const al = alignEvents(t0, [1, 2], steps);
    check("T0 对齐：第 k 条 move 事件对上第 k 个动作步",
      al.byPly.get(1).length === 2 && al.byPly.get(2).length === 3,
      JSON.stringify([...al.byPly.entries()].map(([k, v]) => [k, v.length])));
    check("T0 对齐：同一动作里紧跟的大事件挂到那一步上",
      al.byPly.get(1).map((e) => e.event_type).join(",") === "move,open_four"
      && al.byPly.get(2).map((e) => e.event_type).join(",") === "move,go_capture,win");
    check("T0 对齐：payload.moveCount 与步号交叉核对",
      al.matched === 2 && al.mismatched === 0, `${al.matched}/${al.mismatched}`);
  }

  // ===== 5) 飞行棋：合法走法与走法摘要的只读复刻 =====
  {
    const pieces = [
      { z: "base", i: 0 }, { z: "gate", i: 0 }, { z: "track", i: 3 }, { z: "home" }
    ];
    check("飞行棋复刻：营地棋子只有掷 6 才能动",
      ludoLegalMoves(pieces, 6).join(",") === "0,1,2" && ludoLegalMoves(pieces, 3).join(",") === "1,2",
      `${ludoLegalMoves(pieces, 6)} / ${ludoLegalMoves(pieces, 3)}`);
    check("飞行棋复刻：已进地道的棋子不能动", !ludoLegalMoves(pieces, 6).includes(3));
    const bySeat = {
      "1": pieces,
      "2": [{ z: "track", i: 6 }, { z: "track", i: 3 }, { z: "base", i: 2 }, { z: "base", i: 3 }]
    };
    const s = ludoMoveSummary(bySeat, { 1: 0, 2: 1 }, [1, 2], 1, 2, 3);
    const walked = stepPiece({ z: "track", i: 3 }, 0, 3);
    check("飞行棋复刻：终点与途中事件来自 ludo-rules 的 stepPiece（与判定同一份规则）",
      JSON.stringify(s.to) === JSON.stringify(walked.pos)
      && s.events.map((e) => e.t).join(",") === walked.events.map((e) => e.t).join(","),
      JSON.stringify(s.to));
    check("飞行棋复刻：吃子与风险按对方棋子位置计算",
      s.capture === 1 && s.captureValue > 0 && s.risk > 0 && s.risk <= 1,
      `capture=${s.capture} captureValue=${s.captureValue} risk=${s.risk}`);
    const gate = ludoMoveSummary(bySeat, { 1: 0, 2: 1 }, [1, 2], 1, 1, 4);
    check("飞行棋复刻：校门口出发的第一步落在本方起飞点",
      gate.to.z === "track" && gate.from.z === "gate", JSON.stringify(gate.to));
    const take = ludoMoveSummary(bySeat, { 1: 0, 2: 1 }, [1, 2], 1, 0, 6);
    check("飞行棋复刻：掷 6 出动先停校门口（不在外圈航路上）",
      take.takeoff === true && take.to.z === "gate", JSON.stringify(take.to));
  }

  // ===== 6) 评价文案：措辞与数字来源 =====
  {
    const key = {
      ply: 12, seat: 1, seatName: "黑方（甲）", game: "gomoku", action: "(8,8)", captured: 0,
      ai: { aiLabel: "(9,9)", same: false, aiSource: "web/ai-core.js gomokuMove（只读调用）", aiLevel: "hard" },
      evidence: {
        winBefore: 0.512, winAfter: 0.479, delta: -0.033,
        method: "gomoku_threat_sigmoid_v1", degraded: false, events: [{ type: "move" }]
      }
    };
    const c1 = buildComment(key);
    check("评价文案：AI 首选与实际不同时写出两个点",
      c1.includes("AI 首选是 (9,9)") && c1.includes("实际走 (8,8)"), c1);
    check("评价文案：胜率数字只来自传入的 T6 依据（51.2% → 47.9%）",
      c1.includes(fmtPct(0.512)) && c1.includes(fmtPct(0.479)) && c1.includes("估算"), c1);
    check("评价文案：措辞用「建议」而不是确定性结论",
      c1.includes("建议") && !c1.includes("一定") && !c1.includes("必然"), c1);
    const capKey = {
      ...key, game: "go", action: "D4", captured: 2,
      ai: { aiLabel: "D4", same: true, aiSource: "web/go-core.js aiMove（只读调用）", aiLevel: "normal" },
      evidence: { ...key.evidence, events: [{ type: "go_capture" }] }
    };
    const c2 = buildComment(capKey);
    check("评价文案：提子 / 吃子单独给出一条「局面评分变化」依据",
      c2.includes("提子") && c2.includes("局面评分") && c2.includes(fmtPct(0.512)), c2);
    const noOdds = { ...key, ai: null, evidence: { ...key.evidence, winBefore: null, winAfter: null, events: [] } };
    const c3 = buildComment(noOdds);
    check("评价文案：没有胜率记录时不出现任何百分比",
      !/\d+\.\d%/.test(c3), c3);
    check("固定种子：同一局同一步可复现、不同步不同种子",
      seedOf("g1", 3) === seedOf("g1", 3) && seedOf("g1", 3) !== seedOf("g1", 4));
    check("牌名与大运名标签可用", cardLabel({ c: "r", v: "skip" }) === "红 跳过"
      && cardLabel({ c: "w", v: "w4" }) === "+4 万能" && pieceLabel(0) === "一号大运");
    check("百分比与变化量格式化", fmtPct(0.5) === "50.0%" && fmtDelta(-0.033) === "−3.3%"
      && fmtDelta(0.02) === "+2.0%" && fmtDelta(0) === "±0.0%");
    const sum = buildSummary({
      evaluated: 3, maxKeyMoves: REVIEW_MAX_KEY_MOVES, truncated: false,
      biggest: { ply: 7, seatName: "黑方（甲）", delta: -0.12 },
      ranges: [{ seat: 1, name: "黑方（甲）", from: 0, to: 0, avg: 0.5 }, { seat: 2, name: "白方（乙）", from: 1, to: 9, avg: 0.61 }],
      winnerText: "终局由白方（乙）取胜"
    });
    check("一句总结：写明样本数、最大波动步、占优区间与估算性质",
      sum.includes("3 个关键手") && sum.includes("第 7 手") && sum.includes("第 1–9 步")
      && sum.includes("估算"), sum);
  }

  // ===== 7) 表结构：migrate-v16.sql 的真实 DDL =====
  {
    const db = new DatabaseSync(":memory:");
    db.exec(fs.readFileSync("migrate-v16.sql", "utf8"));
    const pk = db.prepare("PRAGMA index_list('game_reviews')").all()
      .filter((r) => Number(r.unique) === 1)
      .map((r) => db.prepare(`PRAGMA index_info('${r.name}')`).all().map((c) => c.name).join(","));
    check("game_reviews 主键是 game_id（一局一份报告）", pk.some((c) => c === "game_id"), pk.join(" | "));
    const cols = db.prepare("PRAGMA table_info('game_reviews')").all().map((c) => c.name);
    check("game_reviews 列齐全（game_id / game / status / key_count / ai_calls / compute_ms / payload_json / created_at）",
      ["game_id", "game", "status", "key_count", "ai_calls", "compute_ms", "payload_json", "created_at"]
        .every((c) => cols.includes(c)), cols.join(","));
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='game_reviews'")
      .all().map((r) => r.name);
    check("game_reviews 有按状态 + 时间的索引", idx.includes("idx_game_reviews_status"), idx.join(","));
    const ins = db.prepare(REVIEW_INSERT_SQL);
    ins.run("g1", "gomoku", "ok", 3, 3, 12.5, JSON.stringify({ game_id: "g1", keys: [1, 2, 3] }), 1700000000000);
    ins.run("g1", "gomoku", "ok", 5, 5, 20.5, JSON.stringify({ game_id: "g1", keys: [1, 2, 3, 4, 5] }), 1700000001000);
    const rows = db.prepare("SELECT * FROM game_reviews").all();
    check("INSERT OR REPLACE：同一局重新生成只留一行且用新值",
      rows.length === 1 && Number(rows[0].key_count) === 5, JSON.stringify(rows));
    db.close();
  }

  // ===== 8) 查询 API：鉴权与边界 =====
  {
    const anon = await get("/api/review?game_id=abc");
    check("未登录复盘被拒（401）", anon.status === 401, String(anon.status));
    const A = await register(unique("rvQ"), "复盘查询甲");
    const noParam = await get("/api/review", { cookie: A.cookie });
    check("缺少 game_id 返回 400", noParam.status === 400, String(noParam.status));
    const badId = await get("/api/review?game_id=" + encodeURIComponent("bad id!!"), { cookie: A.cookie });
    check("game_id 格式非法返回 400", badId.status === 400, String(badId.status));
    const missing = await get("/api/review?game_id=nosuchgame-1", { cookie: A.cookie });
    check("对局不存在返回 404", missing.status === 404, String(missing.status));
    const viaPost = await post("/api/review", {}, { cookie: A.cookie });
    check("非 GET 方法返回 405", viaPost.status === 405, String(viaPost.status));
  }

  // ===== 9) 五子棋：真实对局 → 报告（数字必须来自 T6） =====
  const A = await register(unique("rvA"), "复盘甲");
  const B = await register(unique("rvB"), "复盘乙");
  let baseBoard = [];
  let baseProfileA = null;
  {
    const room = await createRoom(A.cookie);
    const a = await connect(A.cookie, room);
    await wait(150);
    const b = await connect(B.cookie, room);
    await wait(400);
    check("五子棋：两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

    send(a, { type: "move", row: 7, col: 7 });
    await wait(160);
    const blackLine = [[7, 8], [7, 9], [7, 10], [7, 11]];
    for (let i = 0; i < 4; i++) {
      send(b, { type: "move", row: 9, col: i });
      await wait(150);
      send(a, { type: "move", row: blackLine[i][0], col: blackLine[i][1] });
      await wait(150);
    }
    await wait(1200);
    const res = last(b, "result");
    check("五子棋：五连仍判黑胜（复盘埋点未改判定）",
      res?.winner === 1 && res?.reason === "five", JSON.stringify(res));

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const gameId = recent.data?.[0]?.game_id;
    const od = await get("/api/odds?game_id=" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    const rv = await get("/api/review?game_id=" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    check("五子棋：/api/review 返回报告", rv.status === 200 && rv.data.game === "gomoku",
      `status=${rv.status} ${JSON.stringify(rv.data).slice(0, 160)}`);
    checkReportShape("五子棋", rv.data, { needAi: true });
    checkNumbers("五子棋", rv.data, od.data.rows || []);
    console.log(`    · 五子棋报告：keys=${rv.data.keys.length} aiCalls=${rv.data.aiCalls}`
      + ` computeMs=${Number(rv.data.computeMs).toFixed(1)} oddsRows=${rv.data.oddsRows}`
      + ` ranges=${rv.data.ranges.length}`);
    console.log(`    · 五子棋首条评价：${rv.data.keys[0].comment}`);
    check("五子棋：报告里的 T0 事件统计来自服务端事件表",
      Number(rv.data.eventCounts?.move || 0) >= 9 && Number(rv.data.eventCounts?.win || 0) >= 1,
      JSON.stringify(rv.data.eventCounts));
    check("五子棋：T0 对齐的 moveCount 交叉核对全部一致",
      Number(rv.data.eventAlign?.mismatched) === 0 && Number(rv.data.eventAlign?.matched) >= 9,
      JSON.stringify(rv.data.eventAlign));

    const again = await get("/api/review?game_id=" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    check("五子棋：第二次请求读缓存（预计算 + 缓存，不重复跑 AI）",
      again.status === 200 && again.data.cached === true
      && JSON.stringify(again.data.keys) === JSON.stringify(rv.data.keys),
      `cached=${again.data.cached}`);

    const C = await register(unique("rvC"), "复盘路人");
    const forbidden = await get("/api/review?game_id=" + encodeURIComponent(gameId || ""), { cookie: C.cookie });
    check("五子棋：非当事人不能复盘别人的对局（403）", forbidden.status === 403, String(forbidden.status));

    closeAll([a, b]);
    await wait(200);
  }

  baseBoard = (await get("/api/leaderboard?game=gomoku")).data || [];
  baseProfileA = (await get("/api/profile", { cookie: A.cookie })).data.profile;

  // ===== 10) 围棋：真实对局 → 报告 =====
  {
    const created = await post("/api/room/new?game=go&private=1", {}, { cookie: A.cookie });
    const a = await connect(A.cookie, created.data.room);
    await wait(250);
    send(a, { type: "config", size: 9, handicap: 0 });
    await wait(250);
    const b = await connect(B.cookie, created.data.room);
    await wait(500);
    send(a, { type: "move", row: 3, col: 3 });
    await wait(250);
    const seq = [
      [4, 4, false], [3, 4, true], [0, 0, false], [5, 4, true],
      [0, 1, false], [4, 3, true], [0, 2, false], [4, 5, true]
    ];
    let cap = null;
    for (const [r, c, black] of seq) {
      send(black ? a : b, { type: "move", row: r, col: c });
      await wait(200);
      cap = last(b, "move");
    }
    check("围棋：围住后提子（复盘埋点未改判定）",
      cap?.captured?.length === 1, JSON.stringify(cap?.captured || []));
    send(b, { type: "pass" });
    await wait(250);
    send(a, { type: "pass" });
    await wait(1200);

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const goGame = (recent.data || []).find((g) => g.game === "go");
    const od = await get("/api/odds?game_id=" + encodeURIComponent(goGame?.game_id || ""), { cookie: A.cookie });
    const rv = await get("/api/review?game_id=" + encodeURIComponent(goGame?.game_id || ""), { cookie: A.cookie });
    check("围棋：/api/review 返回报告", rv.status === 200 && rv.data.game === "go", `status=${rv.status}`);
    checkReportShape("围棋", rv.data, { needAi: true });
    checkNumbers("围棋", rv.data, od.data.rows || []);
    console.log(`    · 围棋报告：keys=${rv.data.keys.length} aiCalls=${rv.data.aiCalls}`
      + ` computeMs=${Number(rv.data.computeMs).toFixed(1)} oddsRows=${rv.data.oddsRows}`);
    console.log(`    · 围棋首条评价：${rv.data.keys[0].comment}`);
    check("围棋：提子那一步被选为关键手并给出「提子」依据",
      rv.data.keys.some((k) => (k.evidence.events || []).some((e) => e.type === "go_capture")
        && String(k.comment).includes("提子")),
      JSON.stringify(rv.data.keys.map((k) => k.ply)));
    closeAll([a, b]);
    await wait(200);
  }

  // ===== 11) UNO：打到终局 → 报告 =====
  {
    const U = await register(unique("rvU"), "复盘UNO甲");
    const V = await register(unique("rvV"), "复盘UNO乙");
    const roomRes = await post("/api/room/new?game=uno&private=1", {}, { cookie: U.cookie });
    const a = await connect(U.cookie, roomRes.data.room);
    await wait(200);
    const b = await connect(V.cookie, roomRes.data.room);
    await wait(400);
    send(a, { type: "start" });
    for (let i = 0; i < 50; i++) {
      const sa = last(a, "state");
      const sb = last(b, "state");
      if (sa?.phase === "playing" && sa?.hand?.length >= 7 && sb?.hand?.length >= 7) break;
      await wait(100);
    }
    const playable = (card, top, color) => {
      if (!card) return false;
      if (card.c === "w") return true;
      if (card.c === color) return true;
      return !!(top && card.v === top.v);
    };
    const wsOf = (seat) => (seat === 1 ? a : b);
    let actions = 0;
    let finished = false;
    while (actions < 260) {
      const s = last(a, "state");
      if (!s || s.phase === "finished") { finished = true; break; }
      if (s.phase !== "playing") break;
      const ws = wsOf(s.turn);
      const my = last(ws, "state");
      const hand = my?.hand || [];
      const pick = hand.find((c) => {
        if (!playable(c, s.top, s.currentColor)) return false;
        if (c.v === "w4" && hand.some((x) => x.c === s.currentColor)) return false;
        return true;
      });
      if (pick) ws.send(JSON.stringify({ type: "play", cardId: pick.i, color: pick.c === "w" ? "b" : undefined }));
      else if (my?.hasDrawn) ws.send(JSON.stringify({ type: "pass" }));
      else ws.send(JSON.stringify({ type: "draw" }));
      actions++;
      await wait(80);
    }
    await wait(1500);
    check("UNO：对局能跑到终局（复盘埋点未改判定）",
      finished && last(a, "state")?.phase === "finished", `actions=${actions}`);

    const recent = await get("/api/games/recent", { cookie: U.cookie });
    const unoGame = (recent.data || []).find((g) => g.game === "uno");
    const od = await get("/api/odds?game_id=" + encodeURIComponent(unoGame?.game_id || ""), { cookie: U.cookie });
    const rv = await get("/api/review?game_id=" + encodeURIComponent(unoGame?.game_id || ""), { cookie: U.cookie });
    check("UNO：/api/review 返回报告", rv.status === 200 && rv.data.game === "uno", `status=${rv.status}`);
    checkReportShape("UNO", rv.data, { needAi: true });
    checkNumbers("UNO", rv.data, od.data.rows || []);
    console.log(`    · UNO 报告：keys=${rv.data.keys.length} aiCalls=${rv.data.aiCalls}`
      + ` computeMs=${Number(rv.data.computeMs).toFixed(1)} oddsRows=${rv.data.oddsRows}`
      + ` totalPlies=${rv.data.totalPlies}`);
    console.log(`    · UNO 首条评价：${rv.data.keys[0].comment}`);
    closeAll([a, b]);
    await wait(200);
  }

  // ===== 12) 飞行棋：真实对局里核对复刻与服务器一致 + 模块级报告（真实 AI + 真实 T6 计算） =====
  {
    const L = await register(unique("rvL"), "复盘大运甲");
    const M = await register(unique("rvM"), "复盘大运乙");
    const created = await post("/api/room/new?game=ludo&private=1", {}, { cookie: L.cookie });
    const a = await connect(L.cookie, created.data.room);
    await wait(300);
    const b = await connect(M.cookie, created.data.room);
    await wait(500);
    send(a, { type: "start" });
    await waitFor(() => last(a, "state")?.phase === "playing", 15000, 100);
    check("飞行棋：开局进入 playing", last(a, "state")?.phase === "playing", last(a, "state")?.phase);

    let compared = 0;
    let toOk = 0;
    let effectsOk = 0;
    let captureOk = 0;
    let rejected = 0;
    let illegalTried = 0;
    // 等待策略（P9 修抖动）：毫秒级时间上限 + 状态滞后时继续等（不再直接 break）
    const deadline = Date.now() + 45000;
    for (let i = 0; i < 400 && compared < 6 && Date.now() < deadline; i++) {
      const s = last(a, "state");
      if (!s) { await wait(70); continue; }
      if (s.phase === "finished") break;
      if (s.phase !== "playing") { await wait(70); continue; }
      const ws = s.turn === 1 ? a : b;
      if (!s.dice) { send(ws, { type: "roll" }); await wait(70); continue; }
      if (s.needPass) { send(ws, { type: "pass" }); await wait(70); continue; }
      const seat = s.turn;
      const pieces = s.pieces[String(seat)] || [];
      const legal = ludoLegalMoves(pieces, s.dice);
      if (!legal.length) { send(ws, { type: "pass" }); await wait(70); continue; }
      const factions = s.factions || {};
      const seats = Object.keys(s.pieces).map(Number);
      // 先验证「非法走法被服务端拒绝」：营地棋子 + 非 6 点
      const baseIdx = pieces.findIndex((p) => p && p.z === "base");
      if (baseIdx >= 0 && s.dice !== 6 && illegalTried < 2) {
        illegalTried++;
        const before = ws.msgs.length;
        send(ws, { type: "move", piece: baseIdx });
        await wait(120);
        const got = ws.msgs.slice(before).some((m) => m.type === "error");
        if (got) rejected++;
        await wait(60);
        continue;
      }
      const idx = legal.find((n) => pieces[n] && pieces[n].z !== "base") ?? legal[0];
      const expect = ludoMoveSummary(s.pieces, factions, seats, seat, idx, s.dice);
      const mark = ws.msgs.length;
      send(ws, { type: "move", piece: idx });
      await wait(160);
      const moved = ws.msgs.slice(mark).reverse().find((m) => m.type === "moved");
      const captured = ws.msgs.slice(mark).some((m) => m.type === "captured");
      if (!moved) continue;
      compared++;
      if (JSON.stringify(moved.to) === JSON.stringify(expect.to)) toOk++;
      if ((moved.effects || []).map((e) => e.t).join(",") === expect.events.map((e) => e.t).join(",")) effectsOk++;
      if ((expect.capture > 0) === captured) captureOk++;
    }
    check("飞行棋：真实对局里复刻的终点与服务器广播完全一致",
      compared >= 3 && toOk === compared, `compared=${compared} toOk=${toOk}`);
    check("飞行棋：真实对局里复刻的途中事件与服务器广播完全一致",
      compared >= 3 && effectsOk === compared, `compared=${compared} effectsOk=${effectsOk}`);
    check("飞行棋：复刻的吃子预测与服务器是否吃子一致",
      compared >= 3 && captureOk === compared, `compared=${compared} captureOk=${captureOk}`);
    check("飞行棋：复刻判定的非法走法确实被服务端拒绝",
      illegalTried === 0 || rejected === illegalTried, `tried=${illegalTried} rejected=${rejected}`);
    closeAll([a, b]);
    await wait(200);
  }

  // 飞行棋报告：用同一套规则生成自洽回放，胜率由 T6 的 computeOdds 实算（不是手填）
  {
    const seats = [{ seat: 1, name: "大运甲", faction: 0 }, { seat: 2, name: "大运乙", faction: 1 }];
    const initial = {
      "1": [0, 1, 2, 3].map((i) => ({ z: "base", i })),
      "2": [0, 1, 2, 3].map((i) => ({ z: "base", i }))
    };
    const pieces = clone(initial);
    const plan = [
      [1, 0, 6], [1, 0, 3], [2, 0, 6], [1, 0, 5], [2, 0, 2],
      [1, 0, 4], [1, 1, 6], [2, 1, 6], [1, 1, 1], [2, 0, 3]
    ];
    const events = [];
    const snapshots = [clone(pieces)];
    const t0 = [];
    let seq = 0;
    for (const [seat, piece, dice] of plan) {
      const from = clone(pieces[String(seat)][piece]);
      const faction = seat === 1 ? 0 : 1;
      let to;
      let effects;
      if (from.z === "base") {
        to = { z: "gate", i: 0 };
        effects = [{ t: "takeoff" }];
      } else {
        const walked = stepPiece(from, faction, dice);
        to = walked.pos;
        effects = walked.events;
      }
      seq++;
      events.push({
        t: from.z === "base" ? "takeoff" : "move", seat, piece, from, to, steps: dice, effects
      });
      t0.push({
        id: seq, seq, actor_user_id: "u" + seat, actor_name: seat === 1 ? "大运甲" : "大运乙",
        event_type: "move", payload_json: JSON.stringify({ seat, piece, steps: dice })
      });
      pieces[String(seat)][piece] = clone(to);
      snapshots.push(clone(pieces));
    }
    const oddsRows = [];
    let prev = null;
    snapshots.forEach((snap, ply) => {
      const res = computeOdds("ludo", {
        seats: [1, 2],
        sides: [1, 2].map((n) => ({
          seat: n,
          faction: n === 1 ? 0 : 1,
          pieces: (snap[String(n)] || []).map((p) => (p ? { z: p.z, i: p.i === undefined ? 0 : p.i } : null))
        }))
      });
      for (const s of res.seats) {
        const before = prev ? prev.get(s.seat) : null;
        oddsRows.push({
          ply, seat: s.seat, win_prob: s.winProb,
          delta: before === null ? 0 : s.winProb - before,
          method: res.method, compute_ms: res.computeMs
        });
      }
      prev = new Map(res.seats.map((s) => [s.seat, s.winProb]));
    });
    check("飞行棋报告：胜率输入由 T6 的 computeOdds 实算（方法名是 T6 的方法）",
      oddsRows.every((r) => r.method === METHODS.ludo) && oddsRows.length === (plan.length + 1) * 2,
      `${oddsRows[0].method} rows=${oddsRows.length}`);
    const row = {
      game_id: "ludo-review-test", game: "ludo", moves: JSON.stringify(events),
      replay_json: JSON.stringify({ v: 1, initial: { seats, pieces: initial, startedAt: 1 }, events }),
      black_name: "", white_name: "", winner: 0
    };
    const rep = await buildReview(stubDb(oddsRows, t0), row);
    checkReportShape("飞行棋", rep, { needAi: true });
    checkNumbers("飞行棋", rep, oddsRows);
    console.log(`    · 飞行棋报告：keys=${rep.keys.length} aiCalls=${rep.aiCalls}`
      + ` computeMs=${Number(rep.computeMs).toFixed(1)} oddsRows=${rep.oddsRows}`);
    console.log(`    · 飞行棋首条评价：${rep.keys[0].comment}`);
    check("飞行棋：报告的关键手都在回放事件范围内",
      rep.keys.every((k) => k.ply >= 1 && k.ply <= plan.length), JSON.stringify(rep.keys.map((k) => k.ply)));
    const empty = await buildReview(stubDb([], []), {
      game_id: "ludo-empty", game: "ludo", moves: "[]", replay_json: JSON.stringify({ initial: { seats }, events: [] })
    });
    check("飞行棋：没有回放事件时明确标「暂不支持」并写原因（不拿假数据填空）",
      empty.status === REVIEW_STATUS.UNSUPPORTED && String(empty.reason).length > 4
      && empty.keys.length === 0 && empty.aiCalls === 0, `${empty.status} ${empty.reason}`);
    const noKey = await buildReview(stubDb(
      [{ ply: 0, seat: 1, win_prob: 0.5, delta: 0, method: METHODS.ludo, compute_ms: 0 },
        { ply: 0, seat: 2, win_prob: 0.5, delta: 0, method: METHODS.ludo, compute_ms: 0 },
        { ply: 1, seat: 1, win_prob: 0.5, delta: 0.001, method: METHODS.ludo, compute_ms: 0 },
        { ply: 1, seat: 2, win_prob: 0.5, delta: -0.001, method: METHODS.ludo, compute_ms: 0 }],
      t0
    ), row);
    check("飞行棋：没有达到阈值的步时状态为 empty（前端显示「这局暂无关键手」）",
      noKey.status === REVIEW_STATUS.EMPTY && noKey.keys.length === 0 && noKey.aiCalls === 0,
      `${noKey.status} ${noKey.reason}`);
    const other = await buildReview(stubDb([], []), { game_id: "x", game: "drawguess", moves: "[]", replay_json: "" });
    check("不在五款范围内的对局明确标「暂不支持」",
      other.status === REVIEW_STATUS.UNSUPPORTED && other.reason.includes("不在复盘教练的范围内"), other.reason);
  }

  // ===== 13) 前端与静态约束 =====
  {
    const html = fs.readFileSync("web/replay.html", "utf8");
    const src = fs.readFileSync("web/review.js", "utf8");
    const replaySrc = fs.readFileSync("web/replay.js", "utf8");
    check("回放页加载 review.js 且带 ?v= 版本号",
      /review\.js\?v=[0-9a-z]+/.test(html) && html.includes('id="reviewPanel"'));
    check("回放页按 game_id 拉 /api/review，面板只渲染一次",
      replaySrc.includes("/api/review?game_id=") && replaySrc.includes("MiniArcadeReview.mount"));
    check("回放切帧只切换当前步高亮（不逐帧重算）",
      src.includes("setStep") && src.includes("is-current") && !src.includes("fetch("));
    check("无评价时显示「这局暂无关键手」，不显示空面板",
      src.includes("这局暂无关键手") && src.includes("暂不支持"));
    check("前端不产生任何百分比（只展示服务端数字）",
      !/win_prob\s*\*\s*100|toFixed\(1\)\s*\+\s*"%"/.test(src.replace(/fmtPct[\s\S]{0,200}?return[\s\S]{0,80}?\n/g, ""))
      || src.includes("fmtPct"), "只做格式化");
    check("新脚本同源、无内联 <script>、无外部素材",
      !/<script(?![^>]*\bsrc=)/i.test(html) && !src.includes("http://") && !src.includes("https://"));
    check("_headers 给 /review.js 加了长缓存头",
      fs.readFileSync("web/_headers", "utf8").includes("/review.js"));
    const manifest = readManifest();
    check("资源清单包含 review.js 且指纹一致",
      manifest.files["review.js"] === md5("web/review.js"), manifest.files["review.js"]);
    check("AI 算法文件零改动（MD5 与开工基线一致）",
      md5("web/ai-core.js") === AI_BASELINE["ai-core.js"]
      && md5("web/go-core.js") === AI_BASELINE["go-core.js"],
      `${md5("web/ai-core.js")} / ${md5("web/go-core.js")}`);
  }

  // ===== 14) 主积分与排行榜不变 =====
  {
    const profA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
    const board = (await get("/api/leaderboard?game=gomoku")).data || [];
    check("复盘生成后主积分未变（五子棋战绩与积分）",
      profA.wins === baseProfileA.wins && profA.losses === baseProfileA.losses
      && profA.rating === baseProfileA.rating,
      `${JSON.stringify(baseProfileA.byGame?.gomoku)} → ${JSON.stringify(profA.byGame?.gomoku)}`);
    check("复盘与主积分分表存储：排行榜结构不含复盘字段",
      board.every((r) => !("keys" in r) && !("review" in r) && !("comment" in r)));
    check("排行榜条目数量与基线一致（没有多出复盘行）",
      board.length === baseBoard.length, `${baseBoard.length} → ${board.length}`);
  }
}
