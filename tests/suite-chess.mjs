// 中国象棋：规则单测（阶段 B）+ 真实房间底座冒烟（阶段 A）+ 联机（阶段 D）+ 前端（阶段 E）
// 规则模块是纯函数，不依赖服务器；底座与联机部分需要 tests/run.mjs 起的隔离服务器。
import fs from "node:fs";
import vm from "node:vm";
import { check, register, post, get, connect, last, send, wait, closeAll, unique, waitFor } from "./lib.mjs";
import * as R from "../worker/chess-rules.js";
import "../web/ai-core.js";

const { RED, BLACK, INIT_FEN } = R;
const X = globalThis.MiniArcadeAI._internal.chess;

// 当前局面：state 广播与 chess_move 广播取手数较新的那一份
function cur(ws) {
  const mv = last(ws, "chess_move");
  const st = last(ws, "state");
  if (!mv) return st || null;
  if (!st) return mv;
  return (Number(mv.moveCount) || 0) >= (Number(st.moveCount) || 0) ? { ...st, ...mv } : st;
}

// 给 side 挑一个"对自己最不利"的走法（纯 1 层评估，确定性、不依赖搜索时间）
function worstMove(board, side) {
  const legal = R.legalMoves(board, side);
  let best = null;
  let bestScore = Infinity;
  for (const m of legal) {
    const nb = R.applyMove(board, m);
    const s = X.eval(X.toFlat(nb), side === RED ? 1 : -1);
    if (s < bestScore) { bestScore = s; best = m; }
  }
  return best;
}

// 确定性对局：黑方"配合"，第 43 手红方将死（用规则引擎离线生成并复核过）
const MATE_SEQ = [
  [7, 1, 0, 1], [2, 1, 2, 6], [7, 7, 0, 7], [2, 7, 2, 8], [0, 1, 0, 3], [0, 4, 1, 4],
  [0, 3, 0, 0], [1, 4, 2, 4], [0, 0, 0, 5], [3, 4, 4, 4], [0, 5, 8, 5], [3, 0, 4, 0],
  [0, 7, 0, 2], [2, 6, 2, 7], [0, 2, 0, 8], [2, 7, 2, 6], [0, 8, 3, 8], [2, 8, 0, 8],
  [3, 8, 3, 2], [2, 6, 2, 8], [9, 0, 7, 0], [2, 8, 3, 8], [3, 2, 3, 8], [3, 6, 4, 6],
  [7, 0, 7, 3], [2, 4, 1, 4], [9, 8, 8, 8], [1, 4, 2, 4], [7, 3, 1, 3], [2, 4, 2, 5],
  [9, 1, 7, 2], [2, 5, 2, 4], [9, 7, 7, 6], [2, 4, 2, 5], [6, 2, 5, 2], [2, 5, 2, 4],
  [6, 6, 5, 6], [2, 4, 2, 5], [5, 6, 4, 6], [2, 5, 2, 4], [8, 8, 8, 7], [2, 4, 2, 5],
  [8, 7, 2, 7]
];

// 走法集合的可比较形式："r,c r,c …"（按落点排序）
const set = (moves) => moves.map((m) => `${m.to.r},${m.to.c}`).sort().join(" ");

// 初始局面的期望摆法（独立于解析器手写，逐格校验用）：大写红、小写黑、"." 空
const EXPECT_INIT = [
  "rnbakabnr",
  ".........",
  ".c.....c.",
  "p.p.p.p.p",
  ".........",
  ".........",
  "P.P.P.P.P",
  ".C.....C.",
  ".........",
  "RNBAKABNR"
];

function expectCell(ch) {
  if (ch === ".") return null;
  return { type: ch.toUpperCase(), side: ch === ch.toUpperCase() ? RED : BLACK };
}

// 按给定走法序列推进一局，返回局面记录（重复局面判定用）
function runSequence(fen, seq) {
  let { board, turn } = R.parseFen(fen);
  const history = [R.positionEntry(board, turn)];
  for (const [fr, fc, tr, tc] of seq) {
    const m = R.findLegalMove(board, turn, { r: fr, c: fc }, { r: tr, c: tc });
    if (!m) throw new Error(`序列里出现非法走法 ${fr},${fc}->${tr},${tc} @ ${R.positionKey(board, turn)}`);
    board = R.applyMove(board, m);
    turn = R.other(turn);
    history.push(R.positionEntry(board, turn));
  }
  return history;
}

export default async function run() {
  console.log("\n[中国象棋]");

  // ===== 规则单测：初始局面逐格校验 =====
  {
    const board = R.fenToBoard(INIT_FEN);
    let diff = "";
    let cells = 0;
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 9; c++) {
        cells++;
        const want = expectCell(EXPECT_INIT[r][c]);
        const got = board[r][c];
        const same = want === null ? got === null
          : !!got && got.type === want.type && got.side === want.side;
        if (!same) diff += `(${r},${c})`;
      }
    }
    check("fenToBoard(INIT_FEN) 与初始棋盘逐格一致（90 格）", cells === 90 && diff === "", diff);
    check("初始局面 FEN 往返一致", R.boardToFen(board, RED) === INIT_FEN, R.boardToFen(board, RED));
    check("初始局面红先走", R.parseFen(INIT_FEN).turn === RED);
    check("初始局面双方都不被将军", !R.inCheck(board, RED) && !R.inCheck(board, BLACK));
    check("初始局面红方合法着数 = 44", R.legalMoves(board, RED).length === 44, String(R.legalMoves(board, RED).length));
  }

  // ===== 规则单测：各兵种合法 / 非法走法 =====
  {
    const b = R.fenToBoard(INIT_FEN);
    // 车：直线滑行，被己方兵挡住
    check("车：初始 (9,0) 只能进两格（被己方兵挡住）",
      set(R.legalMovesFrom(b, 9, 0)) === "7,0 8,0", set(R.legalMovesFrom(b, 9, 0)));
    // 马：蹩马腿（(9,2) 的相挡住 (8,3)）
    check("马：初始 (9,1) 蹩马腿后只剩 (7,0)/(7,2)",
      set(R.legalMovesFrom(b, 9, 1)) === "7,0 7,2", set(R.legalMovesFrom(b, 9, 1)));
    // 相：飞田
    check("相：初始 (9,2) 可飞 (7,0)/(7,4)",
      set(R.legalMovesFrom(b, 9, 2)) === "7,0 7,4", set(R.legalMovesFrom(b, 9, 2)));
    // 仕：斜走限九宫
    check("仕：初始 (9,3) 只能进 (8,4)",
      set(R.legalMovesFrom(b, 9, 3)) === "8,4", set(R.legalMovesFrom(b, 9, 3)));
    // 帅：直走一步限九宫
    check("帅：初始 (9,4) 只能进 (8,4)",
      set(R.legalMovesFrom(b, 9, 4)) === "8,4", set(R.legalMovesFrom(b, 9, 4)));
    // 炮：可平移、可翻山吃子
    check("炮：初始 (7,1) 可翻山吃 (0,1) 的马",
      set(R.legalMovesFrom(b, 7, 1)).includes("0,1"), set(R.legalMovesFrom(b, 7, 1)));
    // 兵：未过河只能前进
    check("兵：初始 (6,0) 只能前进一格",
      set(R.legalMovesFrom(b, 6, 0)) === "5,0", set(R.legalMovesFrom(b, 6, 0)));
  }

  // 蹩马腿（专用局面：红马 (5,4) 的上方马腿被黑卒占住）
  {
    const b = R.fenToBoard("3k5/9/9/9/4p4/4N4/9/9/9/4K4 w - - 0 1");
    const s = set(R.legalMovesFrom(b, 5, 4));
    check("蹩马腿：马不能跳到 (3,3)/(3,5)", !s.includes("3,3") && !s.includes("3,5"), s);
    check("蹩马腿：其余 6 个落点都合法", s === "4,2 4,6 6,2 6,6 7,3 7,5", s);
  }

  // 塞象眼 + 象不过河
  {
    const b = R.fenToBoard("3k5/9/9/9/9/9/9/9/3P5/2B1K4 w - - 0 1");
    check("塞象眼：象眼被占后只剩 (7,0)",
      set(R.legalMovesFrom(b, 9, 2)) === "7,0", set(R.legalMovesFrom(b, 9, 2)));
    const b2 = R.fenToBoard("3k5/9/9/9/9/4B4/9/9/9/4K4 w - - 0 1");
    check("象不过河：(5,4) 的相只能退不能过河",
      set(R.legalMovesFrom(b2, 5, 4)) === "7,2 7,6", set(R.legalMovesFrom(b2, 5, 4)));
  }

  // 士限九宫
  {
    const b = R.fenToBoard("3k5/9/9/9/9/9/9/3A5/9/4K4 w - - 0 1");
    check("士限九宫：(7,3) 的仕只能进 (8,4)",
      set(R.legalMovesFrom(b, 7, 3)) === "8,4", set(R.legalMovesFrom(b, 7, 3)));
  }

  // 白脸将：将帅同列无遮挡直接判将，且不得走出
  {
    const b = R.fenToBoard("4k4/9/9/9/9/9/9/9/9/3K5 w - - 0 1");
    check("白脸将：帅不能平到与将同列的 (9,4)",
      set(R.legalMovesFrom(b, 9, 3)) === "8,3", set(R.legalMovesFrom(b, 9, 3)));
    const facing = R.fenToBoard("4k4/9/9/9/9/9/9/9/9/4K4 w - - 0 1");
    check("白脸将：将帅照面时双方都算被将",
      R.inCheck(facing, RED) && R.inCheck(facing, BLACK));
    check("白脸将：照面局面里帅只能横向离开将所在的纵线",
      set(R.legalMovesFrom(facing, 9, 4)) === "9,3 9,5", set(R.legalMovesFrom(facing, 9, 4)));
  }

  // 炮翻山：隔恰好一子才能吃
  {
    const b = R.fenToBoard("3k5/9/4p4/9/4p4/9/4N4/9/4C4/4K4 w - - 0 1");
    const s = set(R.legalMovesFrom(b, 8, 4));
    check("炮翻山：隔一子可吃 (4,4)", s.includes("4,4"), s);
    check("炮翻山：隔两子不能吃 (2,4)", !s.includes("2,4"), s);
    check("炮翻山：不能吃己方炮架 (6,4)", !s.includes("6,4"), s);
    check("炮：不吃子时可平移 (7,4)", s.includes("7,4"), s);
    const b2 = R.fenToBoard("3k5/9/9/9/9/9/9/9/4p4/4CK3 w - - 0 1");
    check("炮：无炮架不能吃贴身的子",
      set(R.legalMovesFrom(b2, 9, 4)) === "9,0 9,1 9,2 9,3", set(R.legalMovesFrom(b2, 9, 4)));
  }

  // 过河兵
  {
    const b = R.fenToBoard("3k5/9/9/8p/2P6/6P2/p8/9/9/4K4 w - - 0 1");
    check("过河兵：红兵 (4,2) 可前进可横走",
      set(R.legalMovesFrom(b, 4, 2)) === "3,2 4,1 4,3", set(R.legalMovesFrom(b, 4, 2)));
    check("未过河：红兵 (5,6) 只能前进",
      set(R.legalMovesFrom(b, 5, 6)) === "4,6", set(R.legalMovesFrom(b, 5, 6)));
    check("未过河：黑卒 (3,8) 只能前进",
      set(R.legalMovesFrom(b, 3, 8)) === "4,8", set(R.legalMovesFrom(b, 3, 8)));
    check("过河兵：黑卒 (6,0) 可前进可横走",
      set(R.legalMovesFrom(b, 6, 0)) === "6,1 7,0", set(R.legalMovesFrom(b, 6, 0)));
  }

  // ===== 规则单测：终局 =====
  // 将死：双车封死（黑将在 (0,4) 被 (0,8) 的车将军，(0,3)/(0,5) 仍在车线上，(1,4) 被 (1,1) 的车控制）
  {
    const fen = "4k3R/1R7/9/9/9/9/9/9/9/3K5 b - - 0 1";
    const b = R.fenToBoard(fen);
    check("将死：黑方确实被将军", R.inCheck(b, BLACK));
    check("将死：黑方无合法着", R.legalMoves(b, BLACK).length === 0, set(R.legalMoves(b, BLACK)));
    check("将死：isCheckmate 成立且不是困毙",
      R.isCheckmate(b, BLACK) && !R.isStalemate(b, BLACK));
    check("将死：outcome 判红胜",
      JSON.stringify(R.outcome(b, BLACK)) === JSON.stringify({ over: true, winner: "r", reason: "checkmate" }),
      JSON.stringify(R.outcome(b, BLACK)));
  }

  // 困毙：没被将军但无子可动（象棋规则判负，不按和棋）
  {
    const fen = "5k3/8R/4R4/9/9/9/9/9/9/3K5 b - - 0 1";
    const b = R.fenToBoard(fen);
    check("困毙：黑方没有被将军", !R.inCheck(b, BLACK));
    check("困毙：黑方无合法着", R.legalMoves(b, BLACK).length === 0, set(R.legalMoves(b, BLACK)));
    check("困毙：isStalemate 成立且不是将死",
      R.isStalemate(b, BLACK) && !R.isCheckmate(b, BLACK));
    check("困毙：outcome 判红胜（不是和棋）",
      JSON.stringify(R.outcome(b, BLACK)) === JSON.stringify({ over: true, winner: "r", reason: "stalemate" }),
      JSON.stringify(R.outcome(b, BLACK)));
  }

  // 三次重复局面：双方各一车来回走，8 步后初始局面第三次出现
  {
    const seq = [
      [9, 0, 9, 1], [0, 8, 0, 7], [9, 1, 9, 0], [0, 7, 0, 8],
      [9, 0, 9, 1], [0, 8, 0, 7], [9, 1, 9, 0], [0, 7, 0, 8]
    ];
    const history = runSequence("3k4r/9/9/9/9/9/9/9/9/R4K3 w - - 0 1", seq);
    const twice = R.repetitionVerdict(history.slice(0, 5));
    check("重复局面：只出现两次不判", !twice.repeated && twice.verdict === "" && twice.count === 2,
      JSON.stringify(twice));
    const v = R.repetitionVerdict(history);
    check("三次重复：判和",
      v.repeated && v.count === 3 && v.verdict === "draw" && v.loser === null && v.reason === "repetition",
      JSON.stringify(v));
  }

  // 长将判负：红车每一步都照将，黑将在 (0,3)/(0,4) 之间来回，8 步后第三次重复
  {
    const seq = [
      [0, 4, 0, 3], [2, 4, 2, 3], [0, 3, 0, 4], [2, 3, 2, 4],
      [0, 4, 0, 3], [2, 4, 2, 3], [0, 3, 0, 4], [2, 3, 2, 4]
    ];
    const history = runSequence("4k4/9/4R4/9/9/9/9/9/9/5K3 b - - 0 1", seq);
    const v = R.repetitionVerdict(history);
    check("长将：单方每步照将判负（红方长将判负）",
      v.repeated && v.verdict === "loss" && v.loser === RED && v.reason === "perpetual_check",
      JSON.stringify(v));
    // 同一局面若双方都没照将（把车的走法换成不照将的），应判和而不是判负
    const quiet = runSequence("3k4r/9/9/9/9/9/9/9/9/R4K3 w - - 0 1", [
      [9, 0, 9, 1], [0, 8, 0, 7], [9, 1, 9, 0], [0, 7, 0, 8],
      [9, 0, 9, 1], [0, 8, 0, 7], [9, 1, 9, 0], [0, 7, 0, 8]
    ]);
    check("长将：双方都没照将时判和", R.repetitionVerdict(quiet).verdict === "draw");
  }

  // ===== 规则单测：中文记谱 =====
  {
    const b = R.fenToBoard(INIT_FEN);
    const n = (fr, fc, tr, tc) => R.notation(b, R.findLegalMove(b, RED, { r: fr, c: fc }, { r: tr, c: tc }));
    check("记谱：炮二平五", n(7, 7, 7, 4) === "炮二平五", n(7, 7, 7, 4));
    check("记谱：傌八进七", n(9, 1, 7, 2) === "傌八进七", n(9, 1, 7, 2));
    check("记谱：傌二进三", n(9, 7, 7, 6) === "傌二进三", n(9, 7, 7, 6));
    check("记谱：俥九进一", n(9, 0, 8, 0) === "俥九进一", n(9, 0, 8, 0));
    check("记谱：相七进五", n(9, 2, 7, 4) === "相七进五", n(9, 2, 7, 4));
    const nb = (fr, fc, tr, tc) => R.notation(b, R.findLegalMove(b, BLACK, { r: fr, c: fc }, { r: tr, c: tc }));
    check("记谱（黑）：砲8平5", nb(2, 7, 2, 4) === "砲8平5", nb(2, 7, 2, 4));
    check("记谱（黑）：馬8进7", nb(0, 7, 2, 6) === "馬8进7", nb(0, 7, 2, 6));
    // 同纵线两辆车：前 / 后顶替纵线序号
    const b2 = R.fenToBoard("3k5/9/9/9/9/R8/9/9/9/R3K4 w - - 0 1");
    const front = R.notation(b2, R.findLegalMove(b2, RED, { r: 5, c: 0 }, { r: 5, c: 1 }));
    const back = R.notation(b2, R.findLegalMove(b2, RED, { r: 9, c: 0 }, { r: 8, c: 0 }));
    check("记谱：同纵线两车用前 / 后区分", front === "前俥平八" && back === "后俥进一", `${front} / ${back}`);
  }

  // ===== 规则单测：模糊测试（随机合法走子 200 步 × 2 个种子）=====
  {
    const init = R.fenToBoard(INIT_FEN);
    const initCount = {};
    for (const t of ["K", "A", "B", "N", "R", "C", "P"]) {
      initCount[t] = init.flat().filter((p) => p && p.type === t).length;
    }
    const count = (b, side, type) => b.flat().filter((p) => p && p.side === side && p.type === type).length;
    const kingOf = (b, side) => {
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 9; c++) {
          const p = b[r][c];
          if (p && p.type === "K" && p.side === side) return { r, c };
        }
      }
      return null;
    };
    const facing = (b) => {
      const a = kingOf(b, RED);
      const k = kingOf(b, BLACK);
      if (!a || !k || a.c !== k.c) return false;
      for (let r = Math.min(a.r, k.r) + 1; r < Math.max(a.r, k.r); r++) if (b[r][a.c]) return false;
      return true;
    };

    let bad = "";
    let totalSteps = 0;
    let totalGames = 0;
    for (const seed0 of [20261206, 987654321]) {
      let seed = seed0;
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
      let board = R.fenToBoard(INIT_FEN);
      let turn = RED;
      let steps = 0;
      totalGames++;
      while (steps < 200 && !bad) {
        const moves = R.legalMoves(board, turn);
        if (!moves.length) {
          if (R.isCheckmate(board, turn) === R.isStalemate(board, turn)) bad = "终局判定不一致";
          board = R.fenToBoard(INIT_FEN);
          turn = RED;
          totalGames++;
          continue;
        }
        const m = moves[Math.floor(rnd() * moves.length)];
        if (!R.legalMoves(board, turn, m.from).some((x) => x.to.r === m.to.r && x.to.c === m.to.c)) bad = "生成了非法走法";
        const piece = board[m.from.r][m.from.c];
        if (!piece || piece.side !== turn) bad = "起点不是自己的子";
        const next = R.applyMove(board, m);
        if (R.inCheck(next, turn)) bad = "走完后自己被将军";
        if (next.length !== 10 || next.some((row) => row.length !== 9)) bad = "棋盘尺寸异常";
        if (next.flat().some((c) => c && (typeof c.type !== "string" || (c.side !== RED && c.side !== BLACK)))) bad = "出现非法棋子";
        if (count(next, RED, "K") !== 1 || count(next, BLACK, "K") !== 1) bad = "将的数量异常";
        for (const t of ["K", "A", "B", "N", "R", "C", "P"]) {
          if (count(next, RED, t) > initCount[t] || count(next, BLACK, t) > initCount[t]) bad = "子数超过初始";
        }
        const rk = kingOf(next, RED);
        const bk = kingOf(next, BLACK);
        if (!rk || !bk || rk.c < 3 || rk.c > 5 || rk.r < 7 || bk.c < 3 || bk.c > 5 || bk.r > 2) bad = "将出九宫";
        if (R.boardToFen(R.fenToBoard(R.boardToFen(next, turn)), turn) !== R.boardToFen(next, turn)) bad = "FEN 往返不一致";
        // inCheck 的快速扫描实现必须与"敌方走法能否吃到将"完全一致
        for (const s of [RED, BLACK]) {
          const k = kingOf(next, s);
          const byMoves = R.pseudoMoves(next, R.other(s)).some((x) => x.to.r === k.r && x.to.c === k.c);
          if (R.inCheck(next, s) !== (facing(next) || byMoves)) {
            bad = `inCheck 与走法生成不一致 side=${s} fen=${R.boardToFen(next, turn)}`;
          }
        }
        board = next;
        turn = R.other(turn);
        steps++;
      }
      totalSteps += steps;
    }
    check("模糊测试：随机合法走子 400 步（2 个种子 × 200 步）无崩溃、无越界、无非法局面",
      totalSteps === 400 && !bad, `steps=${totalSteps} games=${totalGames} bad=${bad}`);
    console.log(`  （模糊测试：${totalSteps} 步 / ${totalGames} 局）`);
  }

  // ===== 阶段 A 底座：真实服务器上建房 / 校验 / 两个 WS 进房 =====
  {
    const a = await register(unique("chessa"), "红方");
    const b = await register(unique("chessb"), "黑方");
    const created = await post("/api/room/new?game=chess", {}, { cookie: a.cookie });
    check("建房：/api/room/new?game=chess 返回 game=chess、2 人",
      created.status === 200 && created.data.game === "chess" && created.data.maxPlayers === 2,
      JSON.stringify(created.data));
    const room = created.data.room;
    const chk = await get(`/api/room/check?room=${room}`, { cookie: b.cookie });
    check("校验：/api/room/check 返回 exists=true、game=chess",
      chk.status === 200 && chk.data.exists === true && chk.data.game === "chess", JSON.stringify(chk.data));

    const wa = await connect(a.cookie, room);
    const wb = await connect(b.cookie, room);
    const st = await waitFor(() => {
      const s = last(wa, "state");
      return s && s.players && s.players.filter((p) => p.player > 0).length === 2 ? s : null;
    }, 10000);
    check("进房：两个 WS 客户端都拿到座位并收到状态广播", !!st,
      st ? "" : JSON.stringify(wa.msgs.slice(-3)));
    if (st) {
      check("状态：game=chess、棋盘 10×9、红先",
        st.game === "chess" && st.board.length === 10 && st.board[0].length === 9 && st.turn === "r"
        && st.fen === INIT_FEN && st.moves.length === 0 && st.phase === "playing",
        JSON.stringify({ game: st.game, turn: st.turn, phase: st.phase, fen: st.fen }));
      const seats = st.players.filter((p) => p.player > 0).map((p) => p.player).sort().join(",");
      check("座位：1 号位与 2 号位各一人", seats === "1,2", seats);
      const welcomed = await waitFor(() => (last(wa, "welcome") && last(wb, "welcome")) || null, 8000);
      check("双方都收到 welcome 快照", !!welcomed);
      // 阶段 D：合法走法生效并广播 chess_move（带中文记谱）
      wa.send(JSON.stringify({ type: "chess_move", from: { r: 7, c: 7 }, to: { r: 7, c: 4 } }));
      const after = await waitFor(() => {
        const m = last(wa, "chess_move");
        return m && m.moveCount === 1 ? m : null;
      }, 5000);
      check("阶段 D：合法走法生效（炮二平五）并广播 chess_move",
        !!after && after.notation === "炮二平五" && after.turn === "b", JSON.stringify(after || {}));
    }
    closeAll([wa, wb]);

    // 老游戏建房回归：normalizeGame 改动不能影响四款老游戏
    const g = await post("/api/room/new?game=gomoku", {}, { cookie: a.cookie });
    const u = await post("/api/room/new?game=uno", {}, { cookie: a.cookie });
    const l = await post("/api/room/new?game=ludo", {}, { cookie: a.cookie });
    const o = await post("/api/room/new?game=go", {}, { cookie: a.cookie });
    check("回归：四款老游戏建房 game 与人数不变",
      g.data.game === "gomoku" && g.data.maxPlayers === 2
      && u.data.game === "uno" && u.data.maxPlayers === 12
      && l.data.game === "ludo" && l.data.maxPlayers === 4
      && o.data.game === "go" && o.data.maxPlayers === 2,
      JSON.stringify([g.data, u.data, l.data, o.data]));
    const unknown = await post("/api/room/new?game=whatever", {}, { cookie: a.cookie });
    check("回归：未知 game 仍归一化为 gomoku", unknown.data.game === "gomoku", JSON.stringify(unknown.data));
  }

  // ===== 阶段 C：AI 走法生成与规则引擎交叉校验（同一份规则，AI 不能另写一套）=====
  {
    const flatSet = (b, side) => X.legal(b, side).map((mv) => {
      const from = (mv / 90) | 0;
      const to = mv % 90;
      return `${(from / 9) | 0},${from % 9}>${(to / 9) | 0},${to % 9}`;
    }).sort().join(" ");
    const ruleSet = (moves) => moves.map((m) => `${m.from.r},${m.from.c}>${m.to.r},${m.to.c}`).sort().join(" ");
    let bad = "";
    let checked = 0;
    for (const seed0 of [7, 20261206]) {
      let seed = seed0;
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
      let board = R.fenToBoard(INIT_FEN);
      let turn = RED;
      for (let step = 0; step < 40 && !bad; step++) {
        const legal = R.legalMoves(board, turn);
        const b = X.toFlat(board);
        const side = turn === RED ? 1 : -1;
        checked++;
        if (ruleSet(legal) !== flatSet(b, side)) {
          bad = `走法不一致 @${R.boardToFen(board, turn)}`;
          break;
        }
        if (X.inCheck(b, side) !== R.inCheck(board, turn)) { bad = `inCheck 不一致 @${R.boardToFen(board, turn)}`; break; }
        if (!legal.length) { board = R.fenToBoard(INIT_FEN); turn = RED; continue; }
        board = R.applyMove(board, legal[Math.floor(rnd() * legal.length)]);
        turn = R.other(turn);
      }
    }
    check("阶段 C：AI 走法生成与规则引擎逐局面一致（80 个局面）", checked >= 80 && !bad, bad);

    const b = X.toFlat(R.fenToBoard(INIT_FEN));
    check("阶段 C：AI 的局面键与规则引擎 positionKey 同格式",
      X.key(b, 1) === R.positionKey(R.fenToBoard(INIT_FEN), RED), X.key(b, 1));

    // 一步杀：AI 必须能看到
    const mateIn1 = R.fenToBoard("3k5/9/9/9/9/9/9/9/4R4/4K4 w - - 0 1");
    const pick = globalThis.MiniArcadeAI.chessMove(mateIn1, "r", "hard", { seed: 1 });
    const legalMate = pick && R.findLegalMove(mateIn1, RED, pick.from, pick.to);
    check("阶段 C：AI 能算出一步将死",
      !!legalMate && R.outcome(R.applyMove(mateIn1, legalMate), BLACK).reason === "checkmate",
      JSON.stringify(pick));

    // 无子可动：返回 null
    const stuck = R.fenToBoard("4k3R/1R7/9/9/9/9/9/9/9/3K5 b - - 0 1");
    check("阶段 C：无合法着时返回 null（不编造走法）",
      globalThis.MiniArcadeAI.chessMove(stuck, "b", "hard", { seed: 1 }) === null);
  }

  // ===== 阶段 D：联机（真实 WS 两方 / 非法走法 / 观战应援 / 落库）=====
  {
    const A = await register(unique("chessDa"), "红方甲");
    const B = await register(unique("chessDb"), "黑方乙");
    const C = await register(unique("chessDc"), "观战丙");

    // ---- 1) 非法走法与送将被服务端拒绝 ----
    const r1 = await post("/api/room/new?game=chess&private=1", {}, { cookie: A.cookie });
    const wa = await connect(A.cookie, r1.data.room);
    await wait(200);
    const wb = await connect(B.cookie, r1.data.room);
    const started = await waitFor(() => {
      const s = last(wb, "state");
      return s && s.phase === "playing" ? s : null;
    }, 10000);
    check("D：两人到齐自动开局（红先）", !!started && started.turn === "r" && started.currentPlayer === 1);

    const findErr = (ws, re) => [...ws.msgs].reverse().find((m) => m.type === "error" && re.test(String(m.text)));
    send(wa, { type: "chess_move", from: { r: 9, c: 1 }, to: { r: 8, c: 3 } });   // 蹩马腿
    check("D：蹩马腿的走法被服务端拒绝",
      !!(await waitFor(() => findErr(wa, /不合规则/), 3000)));
    send(wa, { type: "chess_move", from: { r: 9, c: 1 }, to: { r: 12, c: 3 } });  // 越界
    check("D：越界坐标被服务端拒绝",
      !!(await waitFor(() => findErr(wa, /坐标无效/), 3000)));
    send(wb, { type: "chess_move", from: { r: 0, c: 0 }, to: { r: 1, c: 0 } });   // 不是自己的回合
    check("D：不是自己的回合被服务端拒绝",
      !!(await waitFor(() => findErr(wb, /还没轮到你/), 3000)));
    send(wa, { type: "chess_move", from: { r: 7, c: 1 }, to: { r: 0, c: 0 } });   // 炮不能斜走
    check("D：炮斜走被拒绝",
      !!(await waitFor(() => findErr(wa, /不合规则/), 3000)));
    check("D：被拒的走法都没有改变局面", !last(wa, "chess_move"));

    // 白脸将（送将）：先把中兵推过河，再试图横走让将帅照面
    const push = [
      [6, 4, 5, 4], [0, 0, 1, 0], [5, 4, 4, 4], [1, 0, 0, 0], [4, 4, 3, 4], [0, 0, 1, 0]
    ];
    let pushed = true;
    for (let i = 0; i < push.length; i++) {
      const [fr, fc, tr, tc] = push[i];
      const ws = i % 2 === 0 ? wa : wb;
      const want = i + 1;
      send(ws, { type: "chess_move", from: { r: fr, c: fc }, to: { r: tr, c: tc }, seq: i });
      const got = await waitFor(() => {
        const m = last(wa, "chess_move");
        return m && m.moveCount === want ? m : null;
      }, 5000);
      if (!got) { pushed = false; break; }
    }
    check("D：中兵连进三步吃掉黑卒（合法走法全部生效）", pushed);
    send(wa, { type: "chess_move", from: { r: 3, c: 4 }, to: { r: 3, c: 3 }, seq: 6 });   // 横走 → 将帅照面
    check("D：送将（白脸将）被服务端拒绝",
      !!(await waitFor(() => findErr(wa, /不合规则/), 3000)));
    send(wa, { type: "chess_move", from: { r: 3, c: 4 }, to: { r: 2, c: 4 }, seq: 6 });   // 仍挡在纵线上：合法
    const okMove = await waitFor(() => {
      const m = last(wa, "chess_move");
      return m && m.moveCount === 7 ? m : null;
    }, 5000);
    check("D：不送将的走法被接受", !!okMove);
    closeAll([wa, wb]);
    await wait(300);

    // ---- 2) 完整一局到将死 + 观战应援 + 落库 ----
    const r2 = await post("/api/room/new?game=chess&private=1", {}, { cookie: A.cookie });
    const wa2 = await connect(A.cookie, r2.data.room);
    await wait(200);
    const wb2 = await connect(B.cookie, r2.data.room);
    await waitFor(() => {
      const s = last(wb2, "state");
      return s && s.phase === "playing" ? s : null;
    }, 10000);
    const wo = await connect(C.cookie, r2.data.room, { mode: "spectate" });
    const specWelcome = await waitFor(() => {
      const m = last(wo, "welcome");
      return m && m.player === 0 ? m : null;
    }, 8000);
    check("D：观战者进房拿到观战席（player=0）", !!specWelcome);

    let played = 0;
    let notationOk = true;
    let sawCheck = false;
    let cheerPrompt = null;
    for (let i = 0; i < MATE_SEQ.length; i++) {
      const [fr, fc, tr, tc] = MATE_SEQ[i];
      const ws = i % 2 === 0 ? wa2 : wb2;
      const want = i + 1;
      send(ws, { type: "chess_move", from: { r: fr, c: fc }, to: { r: tr, c: tc }, seq: i });
      const got = await waitFor(() => {
        const m = last(wa2, "chess_move");
        return m && m.moveCount === want ? m : null;
      }, 6000);
      if (!got) break;
      played++;
      if (!got.notation || !/^[前中后一二三四五]?[帅仕相傌俥炮兵将士象馬車砲卒]/.test(got.notation)) notationOk = false;
      if (got.check) sawCheck = true;
      if (i === 0) {
        cheerPrompt = await waitFor(() => last(wo, "cheerPrompt") || null, 3000);
      }
    }
    check("D：两个真实 WS 客户端走完整局（43 手）", played === MATE_SEQ.length, `played=${played}`);
    check("D：每一步都带中文记谱", notationOk);
    check("D：对局中出现过将军", sawCheck);
    const res = await waitFor(() => last(wb2, "result") || null, 6000);
    check("D：第 43 手将死，服务端判红方胜",
      !!res && res.winner === 1 && res.reason === "checkmate", JSON.stringify(res));
    check("D：吃子大事件触发观战应援按钮",
      !!cheerPrompt && cheerPrompt.event === "capture" && cheerPrompt.label === "吃子",
      JSON.stringify(cheerPrompt || {}));
    check("D：对局双方收不到应援按钮（应援不干扰对局者）",
      !last(wa2, "cheerPrompt") && !last(wb2, "cheerPrompt"));

    // 观战者不能走子，但可以应援
    send(wo, { type: "chess_move", from: { r: 9, c: 0 }, to: { r: 8, c: 0 } });
    check("D：观战者走子被拒绝",
      !!(await waitFor(() => findErr(wo, /观战模式下不能走子/), 3000)));
    send(wo, { type: "cheer", id: "c_great" });
    const cheer = await waitFor(() => last(wa2, "cheer") || null, 4000);
    check("D：观战者应援成功并广播给全房", !!cheer && cheer.text === "太强了", JSON.stringify(cheer || {}));
    check("D：应援没有改变对局结果", last(wb2, "result")?.reason === "checkmate");

    // 落库断言
    await wait(800);
    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const game = (recent.data || []).find((x) => x.game === "chess" && x.reason === "checkmate");
    check("D：games 表落库 game='chess'、reason=checkmate、43 手",
      !!game && Number(game.move_count) === MATE_SEQ.length, JSON.stringify(game || {}));
    if (game) {
      const detail = await get("/api/game/" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("D：棋谱与回放数据完整入库",
        detail.status === 200 && Array.isArray(detail.data.moves) && detail.data.moves.length === MATE_SEQ.length
        && !!detail.data.replay && Array.isArray(detail.data.replay.moves),
        `status=${detail.status} moves=${(detail.data.moves || []).length}`);
      const prof = await get("/api/profile", { cookie: A.cookie });
      const byGame = (prof.data.profile && prof.data.profile.byGame) || {};
      check("D：game_stats.chess 落库（红方 1 胜）",
        Number(byGame.chess && byGame.chess.wins) === 1, JSON.stringify(byGame.chess || {}));
      const lb = await get("/api/leaderboard?game=chess");
      check("D：排行榜 chess 页签有数据", Array.isArray(lb.data) && lb.data.length > 0,
        JSON.stringify(lb.data || []).slice(0, 120));
      const od = await get("/api/odds?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("D：T6 实时胜率有曲线（odds.js 三处已改）",
        od.status === 200 && (od.data.rows || []).length > 0
        && (od.data.methods || []).includes("chess_material_sigmoid_v1"),
        `status=${od.status} rows=${(od.data.rows || []).length} methods=${JSON.stringify(od.data.methods || [])}`);
      const ev = await get("/api/game-events?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      const types = new Set(((ev.data && ev.data.events) || []).map((e) => e.event_type));
      check("D：T0 事件落库（start / move / capture / mate / win）",
        types.has("start") && types.has("move") && types.has("capture") && types.has("mate") && types.has("win"),
        [...types].join(","));
      const rv = await get("/api/review?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("D：复盘 chess 分支可用（不报「暂不支持」）",
        rv.status === 200 && ["ok", "empty"].includes(rv.data.status)
        && !String(rv.data.reason || "").includes("不在复盘教练的范围内"),
        `status=${rv.status} review=${rv.data.status} reason=${rv.data.reason || ""}`);
    }
    closeAll([wa2, wb2, wo]);
    await wait(300);
  }

  // ===== 阶段 D：人机三档都能走完整局 =====
  for (const lv of ["easy", "normal", "hard"]) {
    const H = await register(unique("chessBot"), "人机甲" + lv);
    const created = await post("/api/room/new?game=chess&private=1", {}, { cookie: H.cookie });
    const wh = await connect(H.cookie, created.data.room);
    await wait(250);
    send(wh, { type: "addBot", seat: 2, level: lv });
    const playing = await waitFor(() => {
      const s = last(wh, "state");
      return s && s.phase === "playing" ? s : null;
    }, 10000);
    check(`人机（${lv}）：房主补电脑后自动开局`, !!playing);
    let plies = 0;
    let result = null;
    const t0 = Date.now();
    while (plies < 120 && !result && Date.now() - t0 < 150000) {
      result = last(wh, "result") || null;      // 电脑将死时终局广播先到，必须每轮都看
      if (result) break;
      const s = cur(wh);
      if (!s) { await wait(100); continue; }
      if (s.turn !== "r") { await wait(120); continue; }
      const m = worstMove(s.board, RED);
      if (!m) { await wait(120); continue; }    // 已无合法着：等终局广播
      const want = (Number(s.moveCount) || 0) + 1;
      send(wh, { type: "chess_move", from: m.from, to: m.to, seq: Number(s.moveCount) || 0 });
      plies++;
      const got = await waitFor(() => {
        const mv = last(wh, "chess_move");
        return (mv && Number(mv.moveCount) >= want) || last(wh, "result") ? true : null;
      }, 20000);
      if (!got) break;
    }
    result = result || last(wh, "result") || null;
    // 长将判负是规则允许的终局：easy 档只有 1 层 + 随机着法，真人走「最差着」时偶尔会被电脑连将三次、
    // 由服务端按长将判负（winner=1 / loser=2）。闸门要求的是「人机三档都能走完整局到终局」，
    // 所以这里接受「电脑赢」或「电脑因长将被判负」两种合法终局。
    check(`人机（${lv}）：电脑能走完整局到终局（真人走最差着）`,
      !!result && (result.winner === 2 || (result.reason === "perpetual_check" && result.loser === 2)),
      `plies=${plies} ${Date.now() - t0}ms ${JSON.stringify(result)}`);
    closeAll([wh]);
    await wait(250);
  }

  // ===== 阶段 E：前端（浏览器端规则门面 + SVG 棋盘渲染）=====
  {
    // 1) web/chess-core.js 在最小浏览器桩里加载，并与 worker/chess-rules.js 逐项比对
    const win = { MiniArcadeAI: globalThis.MiniArcadeAI };
    win.window = win;
    const ctx = vm.createContext(win);
    vm.runInContext(fs.readFileSync("web/chess-core.js", "utf8"), ctx, { filename: "chess-core.js" });
    const C = ctx.MiniArcadeChess;
    check("E：chess-core.js 能在浏览器桩里加载并挂上 window.MiniArcadeChess", !!C && typeof C.legalMoves === "function");

    const moveKey = (m) => `${m.from.r},${m.from.c}>${m.to.r},${m.to.c}`;
    const ruleSet = (list) => list.map(moveKey).sort().join(" ");
    let bad = "";
    let checked = 0;
    for (const seed0 of [11, 20261206]) {
      let seed = seed0;
      const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
      let board = R.fenToBoard(INIT_FEN);
      let turn = RED;
      for (let step = 0; step < 40 && !bad; step++) {
        const ruleMoves = R.legalMoves(board, turn);
        const webMoves = C.legalMoves(board, turn);
        checked++;
        if (ruleSet(ruleMoves) !== ruleSet(webMoves)) { bad = `走法不一致 @${R.boardToFen(board, turn)}`; break; }
        if (R.inCheck(board, turn) !== C.inCheck(board, turn)) { bad = `inCheck 不一致 @${R.boardToFen(board, turn)}`; break; }
        if (R.positionKey(board, turn) !== C.positionKey(board, turn)) { bad = `positionKey 不一致 @${R.boardToFen(board, turn)}`; break; }
        if (R.boardToFen(board, turn) !== C.boardToFen(board, turn)) { bad = `boardToFen 不一致 @${R.boardToFen(board, turn)}`; break; }
        const oc1 = R.outcome(board, turn);
        const oc2 = C.outcome(board, turn);
        if (JSON.stringify(oc1) !== JSON.stringify(oc2)) { bad = `outcome 不一致 @${R.boardToFen(board, turn)}`; break; }
        if (!ruleMoves.length) { board = R.fenToBoard(INIT_FEN); turn = RED; continue; }
        const m = ruleMoves[Math.floor(rnd() * ruleMoves.length)];
        if (R.notation(board, m) !== C.notation(board, m)) { bad = `记谱不一致 @${R.boardToFen(board, turn)} ${moveKey(m)}`; break; }
        const found = C.findLegalMove(board, turn, m.from, m.to);
        if (!found || moveKey(found) !== moveKey(m)) { bad = `findLegalMove 不一致 @${R.boardToFen(board, turn)}`; break; }
        const next1 = R.applyMove(board, m);
        const next2 = C.applyMove(board, m);
        if (R.boardToFen(next1, R.other(turn)) !== C.boardToFen(next2, C.other(turn))) { bad = "applyMove 不一致"; break; }
        board = next1;
        turn = R.other(turn);
      }
    }
    check("E：浏览器端规则门面与 worker/chess-rules.js 逐局面一致（走法 / 将军 / 记谱 / 终局 / 局面键）",
      checked >= 80 && !bad, `${checked} 局面 ${bad}`);

    // 重复局面与长将判定同口径
    const repSeq = [
      [9, 0, 9, 1], [0, 8, 0, 7], [9, 1, 9, 0], [0, 7, 0, 8],
      [9, 0, 9, 1], [0, 8, 0, 7], [9, 1, 9, 0], [0, 7, 0, 8]
    ];
    const buildHistory = (mod) => {
      let b = R.fenToBoard("3k4r/9/9/9/9/9/9/9/9/R4K3 w - - 0 1");
      let t = RED;
      const h = [mod.positionEntry(b, t)];
      for (const [fr, fc, tr, tc] of repSeq) {
        const m = mod.findLegalMove(b, t, { r: fr, c: fc }, { r: tr, c: tc });
        b = mod.applyMove(b, m);
        t = mod.other(t);
        h.push(mod.positionEntry(b, t));
      }
      return h;
    };
    const v1 = R.repetitionVerdict(buildHistory(R));
    const v2 = C.repetitionVerdict(buildHistory(C));
    check("E：三次重复 / 长将判定与规则引擎同口径",
      JSON.stringify(v1) === JSON.stringify(v2) && v1.repeated && v1.verdict === "draw",
      `${JSON.stringify(v1)} vs ${JSON.stringify(v2)}`);

    // 2) web/chess-board.js 在最小 DOM 桩里挂载、渲染、翻转与点击换算
    const makeNode = (tag) => {
      const node = {
        tag,
        attrs: {},
        children: [],
        dataset: {},
        _text: "",
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        appendChild(c) { this.children.push(c); return c; },
        append(...cs) { for (const c of cs) this.children.push(c); },
        addEventListener(type, fn) { this._on = this._on || {}; this._on[type] = fn; },
        closest(sel) { return this.attrs.class === String(sel).replace(".", "") ? this : null; },
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        set textContent(v) { this._text = String(v); this.children = []; },
        get textContent() { return this._text; }
      };
      return node;
    };
    const domWin = {
      MiniArcadeAI: globalThis.MiniArcadeAI,
      document: { createElementNS: (ns, tag) => makeNode(tag) }
    };
    domWin.window = domWin;
    const domCtx = vm.createContext(domWin);
    vm.runInContext(fs.readFileSync("web/chess-board.js", "utf8"), domCtx, { filename: "chess-board.js" });
    const B = domWin.MiniArcadeChessBoard;
    const root = makeNode("div");
    const api = B.mount(root);
    check("E：棋盘挂载后生成 SVG（网格 + 标记 + 棋子 + 90 个点击热区）",
      !!api && root.children.length === 1 && root.children[0].tag === "svg"
      && root.children[0].children.length === 4
      && root.children[0].children[3].children.length === 90,
      `children=${root.children.length}`);

    const svg = root.children[0];
    const marksLayer = svg.children[1];
    const piecesLayer = svg.children[2];
    api.render({ board: R.fenToBoard(INIT_FEN), flipped: false, lastMove: null, selected: null, targets: [], inCheck: "" });
    check("E：初始局面渲染 32 枚棋子，棋子带中文汉字",
      piecesLayer.children.length === 32
      && piecesLayer.children.every((g) => g.children.length === 1 && g.children[0].children.length === 3
        && /[帅仕相傌俥炮兵将士象馬車砲卒]/.test(g.children[0].children[2].textContent)),
      `pieces=${piecesLayer.children.length}`);

    // 翻转：执黑时红方底线（行 9）显示在最上方
    api.render({ board: R.fenToBoard(INIT_FEN), flipped: true, lastMove: null, selected: null, targets: [], inCheck: "" });
    const redRook = piecesLayer.children.find((g) => g.attrs.class.includes("red")
      && g.children[0].children[2].textContent === "俥"
      && g.attrs.transform === "translate(8 0)");
    check("E：执黑时棋盘翻转（红方底线显示在上方）", !!redRook, JSON.stringify(piecesLayer.children.slice(0, 3).map((g) => g.attrs.transform)));

    // 选中 + 合法落点 + 最后一手 + 将军标记
    const start = R.fenToBoard(INIT_FEN);
    api.render({
      board: start,
      flipped: false,
      lastMove: { from: { r: 7, c: 7 }, to: { r: 7, c: 4 } },
      selected: { r: 9, c: 1 },
      targets: [{ r: 7, c: 0 }, { r: 7, c: 2 }],
      inCheck: ""
    });
    check("E：选中 / 最后一手 / 合法落点都会画出来",
      marksLayer.children.filter((n) => n.attrs.class === "chess-last").length === 2
      && marksLayer.children.filter((n) => n.attrs.class === "chess-selected").length === 1
      && marksLayer.children.filter((n) => n.attrs.class === "chess-target").length === 2);

    // 点击换算：显示坐标 → 棋盘坐标（翻转时行列都镜像）
    let clicked = null;
    api.onCellClick = (r, c) => { clicked = { r, c }; };
    const hit = svg.children[3].children[0];   // 显示坐标 (0,0)
    svg._on.click({ target: hit });
    const normal = clicked;
    api.render({ board: start, flipped: true });
    svg._on.click({ target: hit });
    const flippedClick = clicked;
    check("E：点击热区按当前翻转状态换算回棋盘坐标",
      normal && normal.r === 0 && normal.c === 0 && flippedClick && flippedClick.r === 9 && flippedClick.c === 8,
      `${JSON.stringify(normal)} / ${JSON.stringify(flippedClick)}`);
  }
}
