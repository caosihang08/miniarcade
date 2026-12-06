// T6 服务端实时胜率引擎：算法 / 确定性 / 熔断 / 时序表 / 查询 API / 四款真实对局 / 实时性 / 性能
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  check, register, get, post, connect, createRoom, last, send, wait, waitFor, unique, closeAll, driveLudo
} from "./lib.mjs";
import {
  computeOdds, gomokuOdds, gomokuThreatScore, goOdds, unoOdds, unoExpectedRounds,
  ludoOdds, ludoExpectedRolls, chessOdds, chessPieceScore, hashSnapshot, clearOddsCache, getOddsStats,
  ODDS_INSERT_SQL, ODDS_NOTE, METHODS, DEGRADED_METHODS,
  CIRCUIT_MS, CIRCUIT_CONSECUTIVE_ALERT, CACHE_LIMIT, MAX_ODDS_ROWS,
  GOMOKU_WEIGHTS, GOMOKU_SCALE, GOMOKU_BIAS, GOMOKU_LIGHT_STONE,
  GO_K, UNO_BASE_PLAYS, UNO_KEY_PLAY_BONUS, UNO_HAND_EPS, UNO_TEMPERATURE,
  LUDO_TEMPERATURE, LUDO_DIE, LUDO_DIE_PROB, LUDO_DP_ITER_CAP, LUDO_ITER_CAP,
  CHESS_K, CHESS_VALUES, CHESS_TEMPO, CHESS_ITER_CAP
} from "../worker/odds.js";
import { INIT_FEN, fenToBoard } from "../worker/chess-rules.js";

const SIZE = 15;
const blank = () => Array.from({ length: SIZE }, () => new Array(SIZE).fill(0));
const KNOWN_METHODS = new Set(Object.values(METHODS));

// 独立复算 go-core.js 第 711–713 行的原式，用来证明 T6 是"只读复用"而不是另造公式
function goCoreReward(board, size, komi) {
  const Go = globalThis.MiniArcadeGo;
  const e = Go._internal.engine(size);
  const sc = Go._internal.areaScore(e, Int8Array.from(board));
  const diff = sc.black - sc.white - (Number(komi) || 0);
  return 1 / (1 + Math.exp(-diff / 12));
}

function unoPlayable(card, top, color) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === color) return true;
  if (top && card.v === top.v) return true;
  return false;
}

// 逐条校验一条曲线：连续（无空洞）、delta 可由相邻 win_prob 推出、每行都有来源
function checkSeries(name, rows, opts = {}) {
  const bySeat = new Map();
  for (const r of rows) {
    if (!bySeat.has(r.seat)) bySeat.set(r.seat, []);
    bySeat.get(r.seat).push(r);
  }
  const seats = [...bySeat.keys()].sort((a, b) => a - b);
  let contiguous = true;
  let deltaOk = true;
  let maxPly = 0;
  for (const seat of seats) {
    const list = bySeat.get(seat).slice().sort((a, b) => a.ply - b.ply);
    for (let i = 0; i < list.length; i++) {
      if (list[i].ply !== i) contiguous = false;
      if (list[i].ply > maxPly) maxPly = list[i].ply;
      if (i === 0) {
        if (list[i].ply !== 0 || Math.abs(list[i].delta) > 1e-9) deltaOk = false;
      } else {
        const expect = list[i].win_prob - list[i - 1].win_prob;
        if (Math.abs(list[i].delta - expect) > 1e-9) deltaOk = false;
      }
    }
  }
  check(`${name}：game_odds 有时序记录`, rows.length > 0, `rows=${rows.length}`);
  check(`${name}：时序连续无空洞（每步都有记录）`, contiguous, `seats=${seats.join(",")} maxPly=${maxPly}`);
  check(`${name}：每步 delta 可由相邻 win_prob 推出`, deltaOk,
    JSON.stringify(rows.slice(0, 4)).slice(0, 160));
  check(`${name}：每行都有来源（方法名 + 耗时 + 局面哈希）`,
    rows.every((r) => KNOWN_METHODS.has(r.method) && Number(r.compute_ms) >= 0
      && String(r.position_hash || "").length === 64),
    JSON.stringify(rows.find((r) => !KNOWN_METHODS.has(r.method)) || {}).slice(0, 120));
  check(`${name}：胜率都在 [0,1] 且各方之和为 1`,
    rows.every((r) => r.win_prob >= 0 && r.win_prob <= 1) && [...bySeat.keys()].every((seat) => {
      const list = bySeat.get(seat);
      const ply = list[0].ply;
      const sum = rows.filter((r) => r.ply === ply).reduce((s, r) => s + r.win_prob, 0);
      return Math.abs(sum - 1) < 1e-6;
    }), `seats=${seats.join(",")}`);
  if (opts.minPly !== undefined) {
    check(`${name}：至少算到第 ${opts.minPly} 步`, maxPly >= opts.minPly, `maxPly=${maxPly}`);
  }
  return { seats, maxPly };
}

export default async function run() {
  console.log("\n[T6 服务端实时胜率引擎]");

  // ===== 1) 参数常量（与日志一致） =====
  check("熔断阈值：单次 50ms / 连续 3 次降级报警",
    CIRCUIT_MS === 50 && CIRCUIT_CONSECUTIVE_ALERT === 3);
  check("缓存与查询上限：内存 512 条 / 单局最多 4000 行",
    CACHE_LIMIT === 512 && MAX_ODDS_ROWS === 4000);
  check("五子棋权重常量齐全（活四 > 冲四 > 活三 > 活二）",
    GOMOKU_WEIGHTS.openFour > GOMOKU_WEIGHTS.four
    && GOMOKU_WEIGHTS.four > GOMOKU_WEIGHTS.openThree
    && GOMOKU_WEIGHTS.openThree > GOMOKU_WEIGHTS.openTwo
    && GOMOKU_WEIGHTS.five > GOMOKU_WEIGHTS.openFour
    && GOMOKU_SCALE > 0 && GOMOKU_BIAS === 0 && GOMOKU_LIGHT_STONE > 0,
    JSON.stringify(GOMOKU_WEIGHTS));
  check("围棋沿用 go-core 的 k=12", GO_K === 12);
  check("UNO / 飞行棋参数齐全",
    UNO_BASE_PLAYS > 0 && UNO_KEY_PLAY_BONUS > 0 && UNO_HAND_EPS > 0 && UNO_TEMPERATURE > 0
    && LUDO_TEMPERATURE > 0 && LUDO_DIE.length === 6 && Math.abs(LUDO_DIE_PROB - 1 / 6) < 1e-12
    && LUDO_DP_ITER_CAP > 0 && LUDO_ITER_CAP > 0);
  check("报告口径写明「轻量估算，不是真实胜率真值」",
    ODDS_NOTE.includes("轻量估算") && ODDS_NOTE.includes("不是真实胜率真值"), ODDS_NOTE);
  check("象棋参数齐全（子力价值 + sigmoid 斜率 + 先手补偿 + 迭代上限）",
    CHESS_VALUES.K === 10000 && CHESS_VALUES.R === 1000 && CHESS_VALUES.N === 450
    && CHESS_VALUES.C === 500 && CHESS_VALUES.A === 200 && CHESS_VALUES.B === 200
    && CHESS_VALUES.P === 100 && CHESS_K > 0 && CHESS_TEMPO > 0 && CHESS_ITER_CAP > 0,
    JSON.stringify(CHESS_VALUES));
  check("象棋方法名已登记（正算 + 降级）",
    METHODS.chess === "chess_material_sigmoid_v1" && METHODS.chessLight === "chess_material_light_v1"
    && DEGRADED_METHODS.has(METHODS.chessLight) && !DEGRADED_METHODS.has(METHODS.chess));

  // ===== 2) 五子棋：连子威胁 → sigmoid，相对正确性 =====
  {
    const b4 = blank();
    for (const c of [5, 6, 7, 8]) b4[7][c] = 1;      // 活四：两端都空
    const b3 = blank();
    for (const c of [5, 6, 7]) b3[7][c] = 1;         // 活三：两端都空
    const bFour = blank();
    for (const c of [0, 1, 2, 3]) bFour[7][c] = 1;   // 冲四：一端贴边
    const p4 = gomokuOdds(b4, SIZE);
    const p3 = gomokuOdds(b3, SIZE);
    const pHalf = gomokuOdds(bFour, SIZE);
    check("五子棋：活四胜率显著高于活三（高出 0.15 以上）",
      p4[1] - p3[1] >= 0.15, `活四=${p4[1].toFixed(4)} 活三=${p3[1].toFixed(4)} 差=${(p4[1] - p3[1]).toFixed(4)}`);
    check("五子棋：活四 > 冲四 > 活三（同一评分函数的单调性）",
      p4[1] > pHalf[1] && pHalf[1] > p3[1],
      `${p4[1].toFixed(4)} / ${pHalf[1].toFixed(4)} / ${p3[1].toFixed(4)}`);
    check("五子棋：空盘双方各 0.5", Math.abs(gomokuOdds(blank(), SIZE)[1] - 0.5) < 1e-12);
    check("五子棋：双方胜率之和为 1", Math.abs(p4[1] + p4[2] - 1) < 1e-12);
    check("五子棋：威胁评分对同一方重复计算一致",
      gomokuThreatScore(b4, SIZE, 1) === gomokuThreatScore(b4, SIZE, 1));
  }

  // ===== 3) 围棋：只读复用 go-core 的目差映射 =====
  {
    const N = 9;
    const big = new Array(N * N).fill(0);
    for (let i = 0; i < 40; i++) big[i] = 1;
    const pBig = goOdds(big, N, 7.5);
    check("围棋：大目差领先显著大于 0.5", pBig[1] > 0.5 + 0.4, `黑=${pBig[1].toFixed(4)}`);
    const even = new Array(N * N).fill(0);
    check("围棋：空盘黑贴 7.5 目 → 黑方略低于 0.5",
      goOdds(even, N, 7.5)[1] < 0.5 && goOdds(even, N, 7.5)[1] > 0.2,
      goOdds(even, N, 7.5)[1].toFixed(4));
    check("围棋：公式与 go-core 一致（同一份 areaScore + 1/(1+exp(-diff/12))）",
      Math.abs(pBig[1] - goCoreReward(big, N, 7.5)) < 1e-12,
      `${pBig[1].toFixed(6)} / ${goCoreReward(big, N, 7.5).toFixed(6)}`);
    check("围棋：双方胜率之和为 1", Math.abs(pBig[1] + pBig[2] - 1) < 1e-12);
  }

  // ===== 4) UNO：手牌 + 关键牌 → 期望轮次 → softmax =====
  {
    const hands = [{ seat: 1, count: 1, key: 1 }, { seat: 2, count: 7, key: 0 }];
    const p = unoOdds(hands);
    check("UNO：手牌少的一方胜率更高", p[1] > p[2] && p[1] > 0.7, `${p[1].toFixed(4)} / ${p[2].toFixed(4)}`);
    check("UNO：各方胜率之和为 1", Math.abs(p[1] + p[2] - 1) < 1e-12);
    const same = unoOdds([{ seat: 1, count: 7, key: 2 }, { seat: 2, count: 7, key: 2 }]);
    check("UNO：开局完全对称时双方各 0.5", Math.abs(same[1] - 0.5) < 1e-12);
    const keyMore = unoOdds([{ seat: 1, count: 5, key: 3 }, { seat: 2, count: 5, key: 0 }]);
    check("UNO：手牌相同但关键牌多的一方胜率更高", keyMore[1] > keyMore[2], `${keyMore[1].toFixed(4)}`);
    const rounds = unoExpectedRounds([{ seat: 1, count: 4, key: 0 }]);
    check("UNO：期望轮次 = (手牌 + 0.5) / 每轮出牌数",
      Math.abs(rounds[0] - (4 + UNO_HAND_EPS) / UNO_BASE_PLAYS) < 1e-12, String(rounds[0]));
    const three = unoOdds([
      { seat: 1, count: 2, key: 1 }, { seat: 2, count: 5, key: 0 }, { seat: 3, count: 7, key: 0 }
    ]);
    check("UNO：多人局三方胜率之和为 1",
      Math.abs(three[1] + three[2] + three[3] - 1) < 1e-12 && three[1] > three[2] && three[2] > three[3]);
  }

  // ===== 5) 飞行棋：马尔可夫 DP 期望剩余掷骰数 → 领先度 =====
  {
    const base = [{ z: "base", i: 0 }, { z: "base", i: 1 }, { z: "base", i: 2 }, { z: "base", i: 3 }];
    const p0 = ludoOdds([
      { seat: 1, faction: 0, pieces: base },
      { seat: 2, faction: 1, pieces: base }
    ]);
    check("飞行棋：开局双方各 0.5", Math.abs(p0[1] - 0.5) < 1e-12);
    const lead = ludoOdds([
      { seat: 1, faction: 0, pieces: [{ z: "home" }, { z: "home" }, { z: "lane", i: 2 }, { z: "track", i: 20 }] },
      { seat: 2, faction: 1, pieces: base }
    ]);
    check("飞行棋：领先一方的胜率显著更高", lead[1] > 0.9 && lead[1] > lead[2], lead[1].toFixed(4));
    check("飞行棋：各方胜率之和为 1", Math.abs(lead[1] + lead[2] - 1) < 1e-12);
    const rolls = ludoExpectedRolls([
      { seat: 1, faction: 0, pieces: [{ z: "home" }] },
      { seat: 2, faction: 0, pieces: [{ z: "base", i: 0 }] }
    ]);
    check("飞行棋：已进地道的棋子期望剩余掷骰数为 0",
      rolls[0] === 0 && rolls[1] > 0, `${rolls[0]} / ${rolls[1].toFixed(3)}`);
    check("飞行棋：营地棋子的期望掷骰数 = 6（掷 6 才能出动）+ 校门口期望",
      rolls[1] > 6 && rolls[1] < 60, rolls[1].toFixed(3));
    const four = ludoOdds([
      { seat: 1, faction: 0, pieces: [{ z: "track", i: 10 }, { z: "base", i: 1 }, { z: "base", i: 2 }, { z: "base", i: 3 }] },
      { seat: 2, faction: 1, pieces: [{ z: "track", i: 20 }, { z: "base", i: 1 }, { z: "base", i: 2 }, { z: "base", i: 3 }] },
      { seat: 3, faction: 2, pieces: [{ z: "lane", i: 3 }, { z: "base", i: 1 }, { z: "base", i: 2 }, { z: "base", i: 3 }] },
      { seat: 4, faction: 3, pieces: base }
    ]);
    check("飞行棋：四人局胜率之和为 1",
      Math.abs(four[1] + four[2] + four[3] + four[4] - 1) < 1e-9, JSON.stringify(four));
  }

  // ===== 5b) 中国象棋：子力差 + 位置分 → sigmoid =====
  {
    const init = fenToBoard(INIT_FEN);
    const p0 = chessOdds(init, "r");
    check("象棋：初始局面双方接近均势（先手略占优）",
      p0[1] > 0.5 && p0[1] < 0.56 && Math.abs(p0[1] + p0[2] - 1) < 1e-12,
      `红=${p0[1].toFixed(4)} 黑=${p0[2].toFixed(4)}`);
    // 少一个车：黑方少一车 → 红方胜率显著升高
    const noRook = init.map((row) => row.slice());
    noRook[0][0] = null;                       // 去掉黑方 (0,0) 的车
    const pRook = chessOdds(noRook, "r");
    check("象棋：多一个车的一方胜率显著更高（≥ 0.8）",
      pRook[1] > 0.8 && pRook[1] > p0[1], `红=${pRook[1].toFixed(4)}`);
    // 少一个兵：差距明显小于少一个车
    const noPawn = init.map((row) => row.slice());
    noPawn[3][0] = null;                       // 去掉黑方 (3,0) 的卒
    const pPawn = chessOdds(noPawn, "r");
    check("象棋：一兵的差距明显小于一车",
      pPawn[1] > p0[1] && pPawn[1] - p0[1] < pRook[1] - p0[1],
      `兵=${pPawn[1].toFixed(4)} 车=${pRook[1].toFixed(4)}`);
    check("象棋：位置分只影响非降级方法（light 只算子力）",
      chessPieceScore({ type: "P", side: "r" }, 3, 4, false) > chessPieceScore({ type: "P", side: "r" }, 6, 4, false)
      && chessPieceScore({ type: "P", side: "r" }, 3, 4, true) === chessPieceScore({ type: "P", side: "r" }, 6, 4, true));
    check("象棋：轮到谁走谁占一点先手",
      chessOdds(init, "r")[1] > chessOdds(init, "b")[1]);
    check("象棋：双方胜率之和为 1", Math.abs(pRook[1] + pRook[2] - 1) < 1e-12);
  }
  {
    clearOddsCache();
    const gomokuSnap = { board: blank(), size: SIZE, seats: [1, 2] };
    for (let i = 0; i < 8; i++) { gomokuSnap.board[7][i] = 1; gomokuSnap.board[8][i] = 2; }
    const goSnap = { board: new Array(81).fill(0), size: 9, komi: 7.5, seats: [1, 2] };
    for (let i = 0; i < 30; i++) goSnap.board[i] = 1;
    for (let i = 40; i < 55; i++) goSnap.board[i] = 2;
    const unoSnap = {
      seats: [1, 2, 3],
      hands: [{ seat: 1, count: 3, key: 2 }, { seat: 2, count: 5, key: 0 }, { seat: 3, count: 6, key: 1 }]
    };
    const ludoSnap = {
      seats: [1, 2],
      sides: [
        { seat: 1, faction: 0, pieces: [{ z: "track", i: 12 }, { z: "lane", i: 1 }, { z: "base", i: 2 }, { z: "gate", i: 0 }] },
        { seat: 2, faction: 1, pieces: [{ z: "track", i: 30 }, { z: "base", i: 1 }, { z: "base", i: 2 }, { z: "base", i: 3 }] }
      ]
    };
    const chessSnap = { board: fenToBoard(INIT_FEN), turn: "r", seats: [1, 2] };
    const snaps = [["gomoku", gomokuSnap], ["go", goSnap], ["uno", unoSnap], ["ludo", ludoSnap], ["chess", chessSnap]];
    let allSame = true;
    for (const [game, snap] of snaps) {
      const a = computeOdds(game, snap);
      const b = computeOdds(game, snap);
      const same = !!a && !!b && a.method === b.method
        && a.seats.length === b.seats.length
        && a.seats.every((s, i) => s.seat === b.seats[i].seat && s.winProb === b.seats[i].winProb);
      if (!same) allSame = false;
      check(`同一局面两次计算结果一致（${game}）`, same,
        a ? `${a.method} ${JSON.stringify(a.seats)}` : "null");
    }
    check("五款游戏的确定性断言全部通过", allSame);

    // 局面哈希：同一局面同哈希，不同局面不同哈希
    const h1 = await hashSnapshot("gomoku", gomokuSnap);
    const h2 = await hashSnapshot("gomoku", gomokuSnap);
    const h3 = await hashSnapshot("gomoku", { ...gomokuSnap, size: 13 });
    check("局面哈希稳定且对内容敏感", h1 === h2 && h1 !== h3 && h1.length === 64, `${h1.slice(0, 12)}`);
  }

  // ===== 7) 熔断：迭代上限 / 超时 → 降级方法 + 降级计数 + 连续降级报警 =====
  {
    clearOddsCache();
    const before = getOddsStats();
    const snap = { board: blank(), size: SIZE, seats: [1, 2] };
    for (const c of [5, 6, 7, 8]) snap.board[7][c] = 1;
    const capped = computeOdds("gomoku", snap, { iterCap: 5 });
    check("触发迭代上限 → 降级为更轻量的方法并标注 method",
      capped.degraded === true && capped.method === METHODS.gomokuLight
      && DEGRADED_METHODS.has(capped.method),
      `${capped.method} / ${capped.reason}`);
    check("降级后仍然给出可追溯的胜率（不是空值）",
      capped.seats.length === 2 && capped.seats.every((s) => s.winProb >= 0 && s.winProb <= 1));
    const timed = computeOdds("gomoku", snap, { budgetMs: -1 });
    check("单次计算超过预算 → 降级并记录原因",
      timed.degraded === true && timed.method === METHODS.gomokuLight
      && String(timed.reason).startsWith("timeout"), `${timed.method} / ${timed.reason}`);
    const after = getOddsStats();
    check("降级次数被记录", after.degraded === before.degraded + 2,
      `${before.degraded} → ${after.degraded}`);
    // 再连续降级一次：累计 3 次 → 触发报警
    computeOdds("gomoku", snap, { iterCap: 5 });
    const alerted = getOddsStats();
    check("连续降级达到阈值时报警计数增加",
      alerted.consecutive >= CIRCUIT_CONSECUTIVE_ALERT && alerted.alerts > before.alerts,
      `consecutive=${alerted.consecutive} alerts=${before.alerts}→${alerted.alerts}`);
    // 恢复：一次正常计算把连续降级清零
    const ok = computeOdds("gomoku", snap);
    check("正常计算后连续降级计数清零",
      ok.degraded === false && ok.method === METHODS.gomoku && getOddsStats().consecutive === 0);
    // 象棋：迭代上限同样触发降级方法
    const chessSnap = { board: fenToBoard(INIT_FEN), turn: "r", seats: [1, 2] };
    const chessCapped = computeOdds("chess", chessSnap, { iterCap: 5 });
    check("象棋：触发迭代上限 → 降级为 chess_material_light_v1",
      chessCapped.degraded === true && chessCapped.method === METHODS.chessLight
      && DEGRADED_METHODS.has(chessCapped.method) && chessCapped.seats.length === 2,
      `${chessCapped.method} / ${chessCapped.reason}`);
    computeOdds("chess", chessSnap);
  }

  // ===== 8) 时序表：用 migrate-v15.sql 的真实 DDL + 模块的真实 SQL =====
  {
    const db = new DatabaseSync(":memory:");
    db.exec(fs.readFileSync("migrate-v15.sql", "utf8"));
    const pk = db.prepare("PRAGMA index_list('game_odds')").all()
      .filter((r) => Number(r.unique) === 1)
      .map((r) => db.prepare(`PRAGMA index_info('${r.name}')`).all().map((c) => c.name).join(","));
    check("game_odds 主键是 (game_id, ply, seat)", pk.some((c) => c === "game_id,ply,seat"), pk.join(" | "));
    const cols = db.prepare("PRAGMA table_info('game_odds')").all().map((c) => c.name);
    check("game_odds 列齐全（8 个必需列 + position_hash）",
      ["game_id", "ply", "seat", "win_prob", "delta", "method", "compute_ms", "computed_at"]
        .every((c) => cols.includes(c)) && cols.includes("position_hash"), cols.join(","));
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='game_odds'")
      .all().map((r) => r.name);
    check("两个索引都在（按对局拉曲线 / 按局面哈希命中缓存）",
      idx.includes("idx_game_odds_game") && idx.includes("idx_game_odds_hash"), idx.join(","));

    const ins = db.prepare(ODDS_INSERT_SQL);
    ins.run("g1", 0, 1, 0.5, 0, METHODS.gomoku, 0.12, "h0", 1700000000000);
    ins.run("g1", 0, 2, 0.5, 0, METHODS.gomoku, 0.12, "h0", 1700000000000);
    const first = db.prepare("SELECT COUNT(*) AS n FROM game_odds").get().n;
    // 悔棋后步号回退：同 (game_id, ply, seat) 用 REPLACE 覆盖，不留旧值
    ins.run("g1", 0, 1, 0.75, 0, METHODS.gomokuLight, 0.2, "h1", 1700000001000);
    const rows = db.prepare("SELECT seat, win_prob, method FROM game_odds WHERE game_id='g1' AND ply=0 ORDER BY seat").all();
    check("INSERT OR REPLACE：同一步同一座位只留一行且用新值",
      Number(first) === 2 && rows.length === 2 && Number(rows[0].win_prob) === 0.75
      && rows[0].method === METHODS.gomokuLight, JSON.stringify(rows));
    db.close();
  }

  // ===== 9) 查询 API：鉴权与边界 =====
  {
    const anon = await get("/api/odds?game_id=abc");
    check("未登录查询胜率被拒（401）", anon.status === 401, String(anon.status));
    const A = await register(unique("odQ"), "胜率查询甲");
    const noParam = await get("/api/odds", { cookie: A.cookie });
    check("缺少 game_id 返回 400", noParam.status === 400, String(noParam.status));
    const badId = await get("/api/odds?game_id=" + encodeURIComponent("bad id!!"), { cookie: A.cookie });
    check("game_id 格式非法返回 400", badId.status === 400, String(badId.status));
    const missing = await get("/api/odds?game_id=nosuchgame-1", { cookie: A.cookie });
    check("对局不存在且本人不在其中返回 404", missing.status === 404, String(missing.status));
    const viaPost = await post("/api/odds", {}, { cookie: A.cookie });
    check("非 GET 方法返回 405", viaPost.status === 405, String(viaPost.status));
  }

  // ===== 10) 五子棋：整局 + 实时性 + 时序 =====
  const A = await register(unique("odA"), "胜率甲");
  const B = await register(unique("odB"), "胜率乙");
  let baseBoard = [];
  let baseProfileA = null;

  {
    const room = await createRoom(A.cookie);
    const a = await connect(A.cookie, room);
    await wait(150);
    const b = await connect(B.cookie, room);
    await wait(400);
    check("五子棋：两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

    // 实时性：落第一手之后、不刷新页面的情况下就能收到这一步的胜率消息
    send(a, { type: "move", row: 0, col: 0 });
    await wait(700);
    const first = last(a, "odds");
    check("五子棋实时性：落子后立刻收到本步胜率消息（无需刷新）",
      !!first && first.ply === 1 && Array.isArray(first.seats) && first.seats.length === 2
      && first.method === METHODS.gomoku,
      JSON.stringify(first || {}).slice(0, 200));
    check("五子棋实时性：对手连接也收到同一条胜率消息",
      !!last(b, "odds") && last(b, "odds").ply === 1, JSON.stringify(last(b, "odds") || {}).slice(0, 120));

    const blackLine = [[0, 1], [0, 2], [0, 3], [0, 4]];
    for (let i = 0; i < 4; i++) {
      send(b, { type: "move", row: 9, col: i });
      await wait(140);
      send(a, { type: "move", row: blackLine[i][0], col: blackLine[i][1] });
      await wait(140);
    }
    await wait(1200);
    const res = last(b, "result");
    check("五子棋：五连仍判黑胜（胜率埋点未改判定）",
      res?.winner === 1 && res?.reason === "five", JSON.stringify(res));

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const gameId = recent.data?.[0]?.game_id;
    const od = await get("/api/odds?game_id=" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    check("五子棋：/api/odds 返回该局曲线",
      od.status === 200 && Array.isArray(od.data.rows) && od.data.rows.length > 0,
      `status=${od.status} rows=${(od.data.rows || []).length}`);
    checkSeries("五子棋", od.data.rows || [], { minPly: 9 });
    check("五子棋：报告口径随响应返回", od.data.note === ODDS_NOTE, od.data.note);
    check("五子棋：真实对局没有触发降级", Number(od.data.degradedRows) === 0,
      `degradedRows=${od.data.degradedRows}`);

    const detail = await get("/api/game/" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    check("五子棋：棋谱仍是 9 手（胜率埋点未改棋谱）",
      detail.status === 200 && detail.data.moves?.length === 9, String(detail.data?.moves?.length));

    const C = await register(unique("odC"), "胜率路人");
    const forbidden = await get("/api/odds?game_id=" + encodeURIComponent(gameId || ""), { cookie: C.cookie });
    check("五子棋：非当事人查不到别人的胜率（403）", forbidden.status === 403, String(forbidden.status));

    closeAll([a, b]);
    await wait(200);
  }

  // 主积分基线：五子棋这一局结束后记录（之后的三款对局与胜率写入都不应该改动五子棋积分）
  baseBoard = (await get("/api/leaderboard?game=gomoku")).data || [];
  baseProfileA = (await get("/api/profile", { cookie: A.cookie })).data.profile;

  // ===== 11) 围棋：整局 + 时序 =====
  {
    const created = await post("/api/room/new?game=go&private=1", {}, { cookie: A.cookie });
    const a = await connect(A.cookie, created.data.room);
    await wait(250);
    send(a, { type: "config", size: 9, handicap: 0 });
    await wait(250);
    const b = await connect(B.cookie, created.data.room);
    await wait(500);
    check("围棋：两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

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
    check("围棋：围住后提子（判定未被胜率埋点改变）",
      cap?.captured?.length === 1, JSON.stringify(cap?.captured || []));
    send(b, { type: "pass" });
    await wait(250);
    send(a, { type: "pass" });
    await wait(1200);
    const res = last(b, "result");
    check("围棋：双方连续虚手即终局数子", res?.reason === "count" && !!res?.score,
      JSON.stringify(res || {}).slice(0, 160));

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const goGame = (recent.data || []).find((g) => g.game === "go");
    const od = await get("/api/odds?game_id=" + encodeURIComponent(goGame?.game_id || ""), { cookie: A.cookie });
    check("围棋：/api/odds 返回该局曲线",
      od.status === 200 && (od.data.rows || []).length > 0, `status=${od.status}`);
    checkSeries("围棋", od.data.rows || [], { minPly: 10 });
    check("围棋：真实对局没有触发降级", Number(od.data.degradedRows) === 0,
      `degradedRows=${od.data.degradedRows}`);
    closeAll([a, b]);
    await wait(200);
  }

  // ===== 12) UNO：打到终局 + 时序 =====
  {
    const U = await register(unique("odU"), "胜率UNO甲");
    const V = await register(unique("odV"), "胜率UNO乙");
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
    await wait(1500);
    check("UNO：对局能跑到终局（胜率埋点未改判定）",
      finished && last(a, "state")?.phase === "finished", `actions=${actions}`);
    check("UNO：出牌过程中收到过实时胜率消息",
      !!last(a, "odds") && Array.isArray(last(a, "odds").seats) && last(a, "odds").seats.length === 2,
      JSON.stringify(last(a, "odds") || {}).slice(0, 160));

    const recent = await get("/api/games/recent", { cookie: U.cookie });
    const unoGame = (recent.data || []).find((g) => g.game === "uno");
    const od = await get("/api/odds?game_id=" + encodeURIComponent(unoGame?.game_id || ""), { cookie: U.cookie });
    check("UNO：/api/odds 返回该局曲线",
      od.status === 200 && (od.data.rows || []).length > 0, `status=${od.status}`);
    checkSeries("UNO", od.data.rows || [], { minPly: 5 });
    check("UNO：真实对局没有触发降级", Number(od.data.degradedRows) === 0,
      `degradedRows=${od.data.degradedRows}`);
    closeAll([a, b]);
    await wait(200);
  }

  // ===== 13) 飞行棋：进行中也能查（用 T0 事件表确认当事人）+ 时序 =====
  {
    const L = await register(unique("odL"), "胜率大运甲");
    const M = await register(unique("odM"), "胜率大运乙");
    const created = await post("/api/room/new?game=ludo&private=1", {}, { cookie: L.cookie });
    const a = await connect(L.cookie, created.data.room);
    await wait(300);
    const b = await connect(M.cookie, created.data.room);
    await wait(500);
    send(a, { type: "start" });
    await waitFor(() => last(a, "state")?.phase === "playing", 15000, 100);
    check("飞行棋：开局进入 playing", last(a, "state")?.phase === "playing", last(a, "state")?.phase);

    // 等待策略（P9 修抖动）：轮询服务端状态 + 毫秒级时间上限，不再用"固定 60ms × 固定次数"。
    // 这段测的是"进行中的对局"，所以推进到一定回合数就停手，不把整局打完。
    // 但必须等到甲（1 号位）真的出校门：/api/odds 用 game_events.actor_user_id 判当事人，
    // 甲要是整局一次都没掷出 6（只跑 30 个回合约 6.5% 概率，实测 16 次里 2 次），
    // 就一条 T0 事件都没有，接口直接 404，后面的曲线断言全线失败。
    const drive = await driveLudo(a, b, {
      maxMs: 60000,
      stopWhen: (s, r) => (Number(s.turnSeq) || 0) >= 30 && !!r.seatTookOff[String(r.seatA)]
    });
    await wait(2500);
    check("飞行棋：至少有一枚大运离开营地（胜率埋点未改判定）", drive.moved);

    const oddsMsg = last(a, "odds");
    check("飞行棋：走棋过程中收到过实时胜率消息",
      !!oddsMsg && Array.isArray(oddsMsg.seats) && oddsMsg.seats.length === 2
      && oddsMsg.method === METHODS.ludo,
      JSON.stringify(oddsMsg || {}).slice(0, 200));
    const gameId = oddsMsg ? oddsMsg.gameId : "";
    const od = await get("/api/odds?game_id=" + encodeURIComponent(gameId), { cookie: L.cookie });
    check("飞行棋：进行中的对局也能按 game_id 拉到曲线",
      od.status === 200 && (od.data.rows || []).length > 0, `status=${od.status} gameId=${gameId}`);
    checkSeries("飞行棋", od.data.rows || [], { minPly: 5 });
    check("飞行棋：真实对局没有触发降级", Number(od.data.degradedRows) === 0,
      `degradedRows=${od.data.degradedRows}`);
    const other = await get("/api/odds?game_id=" + encodeURIComponent(gameId), { cookie: A.cookie });
    check("飞行棋：无关账号查不到别人的胜率（404）", other.status === 404, String(other.status));
    closeAll([a, b]);
    await wait(200);
  }

  // ===== 14) 性能：单步计算 P95 < 50ms（四款各 200 个局面） =====
  {
    clearOddsCache();
    const N = 19;
    const goBoard = new Array(N * N).fill(0);
    for (let i = 0; i < 120; i++) goBoard[i] = 1;
    for (let i = 200; i < 300; i++) goBoard[i] = 2;
    const gomokuBoard = blank();
    for (let i = 0; i < 8; i++) { gomokuBoard[7][i] = 1; gomokuBoard[8][i] = 2; }
    const hands = [
      { seat: 1, count: 5, key: 2 }, { seat: 2, count: 3, key: 1 },
      { seat: 3, count: 7, key: 0 }, { seat: 4, count: 2, key: 3 }
    ];
    const sides = [
      { seat: 1, faction: 0, pieces: [{ z: "track", i: 10 }, { z: "lane", i: 2 }, { z: "base", i: 2 }, { z: "home" }] },
      { seat: 2, faction: 1, pieces: [{ z: "track", i: 20 }, { z: "gate", i: 0 }, { z: "base", i: 2 }, { z: "base", i: 3 }] },
      { seat: 3, faction: 2, pieces: [{ z: "track", i: 30 }, { z: "track", i: 31 }, { z: "base", i: 2 }, { z: "base", i: 3 }] },
      { seat: 4, faction: 3, pieces: [{ z: "base", i: 0 }, { z: "base", i: 1 }, { z: "base", i: 2 }, { z: "base", i: 3 }] }
    ];
    const cases = [
      ["gomoku", { board: gomokuBoard, size: SIZE, seats: [1, 2] }],
      ["go", { board: goBoard, size: N, komi: 7.5, seats: [1, 2] }],
      ["uno", { hands, seats: [1, 2, 3, 4] }],
      ["ludo", { sides, seats: [1, 2, 3, 4] }],
      ["chess", { board: fenToBoard(INIT_FEN), turn: "r", seats: [1, 2] }]
    ];
    const all = [];
    let degraded = 0;
    for (const [game, snap] of cases) {
      const times = [];
      for (let i = 0; i < 200; i++) {
        const r = computeOdds(game, snap);
        times.push(r.computeMs);
        if (r.degraded) degraded++;
        all.push(r.computeMs);
      }
      times.sort((x, y) => x - y);
      const p95 = times[Math.floor(times.length * 0.95) - 1];
      check(`${game}：单步计算 P95 < 50ms`, p95 < CIRCUIT_MS,
        `p50=${times[100].toFixed(3)}ms p95=${p95.toFixed(3)}ms max=${times[199].toFixed(3)}ms`);
    }
    all.sort((x, y) => x - y);
    const p95All = all[Math.floor(all.length * 0.95) - 1];
    check("五款合计：单步计算 P95 < 50ms 且没有触发降级",
      p95All < CIRCUIT_MS && degraded === 0,
      `p95=${p95All.toFixed(3)}ms 降级=${degraded}`);
  }

  // ===== 15) 主积分与排行榜不因胜率写入而变化 =====
  {
    const profA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
    const board = (await get("/api/leaderboard?game=gomoku")).data || [];
    check("胜率写入后主积分未变（五子棋战绩与积分）",
      profA.wins === baseProfileA.wins && profA.losses === baseProfileA.losses
      && profA.rating === baseProfileA.rating,
      `${JSON.stringify(baseProfileA.byGame?.gomoku)} → ${JSON.stringify(profA.byGame?.gomoku)}`);
    check("胜率与主积分分表存储：排行榜结构不含胜率字段",
      board.every((r) => !("win_prob" in r) && !("odds" in r) && !("method" in r)));
    check("排行榜条目数量与基线一致（没有多出胜率行）",
      board.length === baseBoard.length, `${baseBoard.length} → ${board.length}`);
  }
}
