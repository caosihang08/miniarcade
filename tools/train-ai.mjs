// 人机自对弈评估/调参：node tools/train-ai.mjs
// 四款游戏都用 web/ai-core.js 的真实决策器跑自对弈，输出 tools/ai-eval.json。
// 然后把 tuned 里的参数写回 ai-core.js 的 LEVELS，这就是"预训练精进"的落地方式。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../web/ai-core.js";
import { stepPiece, STARTS, progressOf } from "../worker/ludo-rules.js";
import * as ChessRules from "../worker/chess-rules.js";

const ai = globalThis.MiniArcadeAI;
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const COLORS = ["r", "y", "g", "b"];
const rngOf = (seed) => ai.makeRng(seed);

// ---------------- 五子棋 ----------------
function playGomoku(levelA, levelB, seed) {
  const rng = rngOf(seed);
  const board = Array.from({ length: 15 }, () => new Array(15).fill(0));
  let player = 1;
  for (let move = 0; move < 130; move++) {
    const level = player === 1 ? levelA : levelB;
    const step = ai.gomokuMove(board, player, level, { rng });
    if (!step || board[step.row]?.[step.col]) return 0;
    board[step.row][step.col] = player;
    if (ai._internal.fiveAt(board, step.row, step.col, player)) return player;
    player = player === 1 ? 2 : 1;
  }
  return 0;
}

// ---------------- UNO（两人局简化规则，效果与 DO 一致）----------------
function buildUnoDeck() {
  const deck = [];
  let id = 0;
  for (const c of COLORS) {
    deck.push({ i: "c" + id++, c, v: "0" });
    for (let n = 1; n <= 9; n++) {
      deck.push({ i: "c" + id++, c, v: String(n) });
      deck.push({ i: "c" + id++, c, v: String(n) });
    }
    for (const v of ["skip", "rev", "d2"]) {
      deck.push({ i: "c" + id++, c, v });
      deck.push({ i: "c" + id++, c, v });
    }
  }
  for (const v of ["wild", "w4"]) {
    for (let n = 0; n < 4; n++) deck.push({ i: "c" + id++, c: "w", v });
  }
  return deck;
}
function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}
function unoPlayable(card, top, color, hand) {
  if (card.c === "w") return !(card.v === "w4" && hand.some((c) => c.c === color));
  return card.c === color || card.v === top.v;
}
function playUno(levelA, levelB, seed) {
  const rng = rngOf(seed);
  let deck = buildUnoDeck();
  shuffle(deck, rng);
  const hands = [deck.splice(0, 7), deck.splice(0, 7)];
  let top = deck.shift();
  while (top.c === "w") { deck.push(top); shuffle(deck, rng); top = deck.shift(); }
  const discard = [top];
  // 与 DO 一致：牌堆空了就把弃牌堆（保留顶牌）洗回去
  const drawOne = () => {
    if (!deck.length) {
      const rest = discard.slice(0, -1);
      if (!rest.length) return null;
      deck = rest; shuffle(deck, rng); discard.length = 0; discard.push(top);
    }
    const c = deck.shift();
    seen.__count++;
    return c;
  };
  let color = top.c;
  let turn = 0;
  const seen = { __count: 1, [color]: 1 };
  for (let step = 0; step < 1400; step++) {
    const hand = hands[turn];
    const counts = { 1: hands[0].length, 2: hands[1].length };
    const decision = ai.unoMove({
      you: turn + 1,
      hand, top, currentColor: color, handCounts: { 1: counts[1], 2: counts[2] },
      discard: discard.map((c) => ({ c: c.c, v: c.v })),
      deckCount: deck.length,
      nextCount: counts[turn === 0 ? 2 : 1], deckCount: deck.length,
      canW4: !hand.some((c) => c.c === color), canPass: false, seen
    }, turn === 0 ? levelA : levelB, { rng });
    if (decision.type === "draw") {
      const card = drawOne();
      if (!card) return -1; // 牌堆与弃牌堆都空，按和局计
      hand.push(card);
      if (!unoPlayable(card, top, color, hand)) { turn = 1 - turn; continue; }
    }
    if (decision.type === "pass") { turn = 1 - turn; continue; }
    const idx = hand.findIndex((c) => c.i === decision.cardId);
    const card = idx < 0 ? hand.find((c) => unoPlayable(c, top, color, hand)) : hand[idx];
    if (!card || !unoPlayable(card, top, color, hand)) { turn = 1 - turn; continue; }
    hand.splice(hand.indexOf(card), 1);
    // 摸到牌后直接跟出时 decision.color 可能为空，必须选一个真实颜色
    color = card.c === "w"
      ? (COLORS.includes(decision.color) ? decision.color
        : ai._internal.dominantColor(ai._internal.colorCounts(hand)))
      : card.c;
    top = card;
    discard.push(card);
    seen.__count++;
    if (seen[color] !== undefined) seen[color]++;
    if (!hand.length) return turn;
    if (card.v === "skip" || card.v === "rev" || card.v === "d2" || card.v === "w4") {
      const n = card.v === "d2" ? 2 : card.v === "w4" ? 4 : 0;
      for (let k = 0; k < n; k++) {
        const victim = hands[1 - turn];
        const c = drawOne();
        if (c) victim.push(c);
      }
      // 两人局：跳过/反转都等价于再来一次
    } else {
      turn = 1 - turn;
    }
  }
  return -1;
}

// ---------------- 飞行棋（与 DO 同构的两人局）----------------
function playLudo(levelA, levelB, seed) {
  const rng = rngOf(seed);
  const pieces = [[0, 1, 2, 3].map((i) => ({ z: "base", i })), [0, 1, 2, 3].map((i) => ({ z: "base", i }))];
  let turn = 0;
  for (let rolls = 0; rolls < 2500; rolls++) {
    const value = Math.floor(rng() * 6) + 1;
    const faction = turn;
    const mine = pieces[turn];
    const legal = mine.map((p, idx) => ({ p, idx }))
      .filter(({ p }) => p.z !== "home" && (p.z !== "base" || value === 6));
    if (!legal.length) { turn = 1 - turn; continue; }
    const moves = legal.map(({ p, idx }) => {
      const walked = p.z === "base" ? null : stepPiece(p, faction, value);
      const to = walked ? walked.pos : { z: "track", i: STARTS[faction] };
      const events = walked ? walked.events : [{ t: "takeoff" }];
      let capture = 0, risk = 0, block = 0;
      if (to.z === "track") {
        for (const op of pieces[1 - turn]) {
          if (!op || op.z !== "track") continue;
          if (op.i === to.i) capture++;
          const dist = (to.i - op.i + 52) % 52;
          if (dist >= 1 && dist <= 6) risk += (7 - dist) / 7;
          const ahead = (op.i - to.i + 52) % 52;
          if (ahead >= 1 && ahead <= 6) block += (7 - ahead) / 7;
        }
      }
      return {
        idx, to, capture, risk, block,
        home: to.z === "home", entersLane: to.z === "lane" && p.z !== "lane",
        jump: events.some((e) => e.t === "jump"), truck: events.some((e) => e.t === "truck"),
        takeoff: p.z === "base", safe: to.z === "track" && STARTS.includes(to.i),
        progress: progressOf(to, faction) - progressOf(p, faction)
      };
    });
    const pickIdx = ai.ludoMove({ moves }, turn === 0 ? levelA : levelB, { rng });
    const pick = moves.find((m) => m.idx === pickIdx) || moves[0];
    mine[pick.idx] = pick.to;
    let captured = false;
    if (pick.to.z === "track") {
      for (const op of pieces[1 - turn]) {
        if (op && op.z === "track" && op.i === pick.to.i) {
          op.z = "base"; op.i = Number(op.idx ?? 0); captured = true;
        }
      }
    }
    if (mine.every((p) => p.z === "home")) return turn;
    if (value !== 6 && !captured) turn = 1 - turn;
  }
  const score = (side) => pieces[side].reduce((n, p) => n + progressOf(p, side), 0);
  return score(0) === score(1) ? -1 : score(0) > score(1) ? 0 : 1;
}

// ---------------- 中国象棋（规则用 worker/chess-rules.js，AI 用 ai-core.js 的 chessMove）----------------
// 返回 0 = 红胜 / 1 = 黑胜 / -1 = 和棋（重复局面或步数用尽）
function playChess(levelA, levelB, seed) {
  const rng = rngOf(seed);
  let board = ChessRules.fenToBoard(ChessRules.INIT_FEN);
  let turn = ChessRules.RED;
  const history = [ChessRules.positionEntry(board, turn)];
  const maxPlies = Number(process.env.CHESS_MAX_PLIES) || 160;
  for (let step = 0; step < maxPlies; step++) {
    const level = turn === ChessRules.RED ? levelA : levelB;
    const keys = history.slice(-12).map((h) => h.key);
    const mv = ai.chessMove(board, turn, level, { rng, historyKeys: keys });
    if (!mv) return turn === ChessRules.RED ? 1 : 0;          // 无子可动（将死 / 困毙）→ 对方胜
    const m = ChessRules.findLegalMove(board, turn, mv.from, mv.to);
    if (!m) return -1;                                          // AI 给出非法着（不应发生）：按和棋计
    board = ChessRules.applyMove(board, m);
    turn = ChessRules.other(turn);
    history.push(ChessRules.positionEntry(board, turn));
    const oc = ChessRules.outcome(board, turn);
    if (oc.over) return oc.winner === ChessRules.RED ? 0 : 1;
    const rv = ChessRules.repetitionVerdict(history);
    if (rv.repeated) {
      if (rv.verdict === "loss") return rv.loser === ChessRules.RED ? 1 : 0;   // 长将判负
      return -1;
    }
  }
  return -1;
}

// ---------------- 评估 ----------------
function series(fn, strong, weak, games) {
  let wins = 0, draws = 0;
  for (let i = 0; i < games; i++) {
    // 交替先后手，避免先手优势污染结果
    const seed = 1000 + i * 7919;
    const winner = i % 2 === 0 ? fn(strong, weak, seed) : fn(weak, strong, seed);
    const strongSide = i % 2 === 0 ? 1 : 2;
    if (winner === -1 || winner === 0) draws++;
    else if (winner === strongSide - 1 || winner === strongSide) wins++;
    else if ((winner === 1 && strongSide === 2) || (winner === 0 && strongSide === 1)) wins++;
  }
  return { games, wins, draws, rate: +(wins / games).toFixed(3) };
}

// UNO 用 0/1 座位，五子棋用 1/2，统一换算
function rateFor(game, strong, weak, n) {
  let wins = 0, draws = 0;
  for (let i = 0; i < n; i++) {
    const seed = 2026 + i * 104729;
    const strongIsFirst = i % 2 === 0;
    const winner = game === "gomoku"
      ? (strongIsFirst ? playGomoku(strong, weak, seed) : playGomoku(weak, strong, seed))
      : game === "uno"
        ? (strongIsFirst ? playUno(strong, weak, seed) : playUno(weak, strong, seed))
        : game === "chess"
          ? (strongIsFirst ? playChess(strong, weak, seed) : playChess(weak, strong, seed))
          : (strongIsFirst ? playLudo(strong, weak, seed) : playLudo(weak, strong, seed));
    if (winner === -1 || (game === "gomoku" && winner === 0)) { draws++; continue; }
    const strongSeat = game === "gomoku" ? (strongIsFirst ? 1 : 2) : (strongIsFirst ? 0 : 1);
    if (winner === strongSeat) wins++;
  }
  return { games: n, wins, draws, rate: +(wins / n).toFixed(3) };
}

const report = { at: new Date().toISOString(), matrix: {}, tuning: {} };
console.log("自对弈评估中（不联网、纯本地）…");

// UNO 运气成分大，用更多局数抹平方差；棋类 6 局足够看出梯度
const GAMES = Number(process.env.EVAL_GAMES || 0) || (process.env.EVAL_ONLY === "uno" ? 24 : 12);
const ONLY = process.env.EVAL_ONLY || "";
for (const [game, fn] of [["gomoku", playGomoku], ["uno", playUno], ["ludo", playLudo], ["chess", playChess]]) {
  if (ONLY && ONLY !== game) continue;
  const n = game === "uno" ? (Number(process.env.EVAL_GAMES) || 80)
    : game === "ludo" ? (Number(process.env.EVAL_GAMES) || 60)
    : game === "chess" ? (Number(process.env.EVAL_GAMES) || 4) : GAMES;
  report.matrix[game] = {
    "normal>easy": rateFor(game, "normal", "easy", n),
    "hard>easy": rateFor(game, "hard", "easy", n),
    "hard>normal": rateFor(game, "hard", "normal", n)
  };
  console.log(game, JSON.stringify(report.matrix[game]));
}

// 象棋单步耗时实测（P95）：三档各 40 步，全部用真实开局与中局局面
if (!ONLY || ONLY === "chess") {
  const timing = {};
  for (const lv of ["easy", "normal", "hard"]) {
    const rng = rngOf(4242);
    let board = ChessRules.fenToBoard(ChessRules.INIT_FEN);
    let turn = ChessRules.RED;
    const times = [];
    let depthSum = 0;
    let steps = 0;
    for (let i = 0; i < 40; i++) {
      const t0 = Date.now();
      const mv = ai.chessMove(board, turn, lv, { rng, seed: 900 + i });
      times.push(Date.now() - t0);
      if (!mv) break;
      depthSum += mv.depth;
      steps++;
      const m = ChessRules.findLegalMove(board, turn, mv.from, mv.to);
      if (!m) break;
      board = ChessRules.applyMove(board, m);
      turn = ChessRules.other(turn);
      if (ChessRules.outcome(board, turn).over) break;
    }
    times.sort((a, b) => a - b);
    timing[lv] = {
      steps,
      p50: times[Math.floor(times.length * 0.5)] || 0,
      p95: times[Math.max(0, Math.floor(times.length * 0.95) - 1)] || 0,
      max: times[times.length - 1] || 0,
      avgDepth: steps ? +(depthSum / steps).toFixed(2) : 0
    };
    console.log("chess timing", lv, JSON.stringify(timing[lv]));
  }
  report.chessTiming = timing;
}

if (process.env.SELF_UNO) {
  report.matrix.uno["normal>normal"] = rateFor("uno", "normal", "normal", Number(process.env.SELF_UNO));
  console.log("uno self", JSON.stringify(report.matrix.uno["normal>normal"]));
}

// 调参：候选困难档配置 vs 旗鼓相当，取胜率最高（同胜率取更快）
// 只评估非五子棋时跳过，避免每次跑 UNO/飞行棋都白等一轮五子棋调参
const candidates = ONLY && ONLY !== "gomoku" ? [] : [
  { depth: 4, budget: 12000, width: 16, noise: 0.05 },
  { depth: 3, budget: 6000, width: 16, noise: 0.02 },
  { depth: 4, budget: 6000, width: 12, noise: 0.08 }
];
const base = { ...ai.LEVELS.hard };
for (const c of candidates) {
  Object.assign(ai.LEVELS.hard, c);
  const t = Date.now();
  const result = rateFor("gomoku", "hard", "normal", 6);
  result.msPerGame = Math.round((Date.now() - t) / 6);
  report.tuning[`d${c.depth}-b${c.budget}`] = { ...c, ...result };
  console.log("tune", c.depth, c.budget, JSON.stringify(result));
}
Object.assign(ai.LEVELS.hard, base);
const ranked = Object.entries(report.tuning).sort((a, b) =>
  b[1].rate - a[1].rate || a[1].msPerGame - b[1].msPerGame);

// 只和“旗鼓相当”比胜率是不够的：候选可能同样 6:0，但实际弱于当前困难档。
// 因此冠军候选必须再与当前困难档正面对打，过半才推荐，否则保持原参数。
if (ranked.length) {
  const top = ranked[0][1];
  const candKey = "__cand";
  ai.LEVELS[candKey] = { ...base, ...top };
  const h2h = rateFor("gomoku", candKey, "hard", Number(process.env.H2H_GAMES || 12));
  delete ai.LEVELS[candKey];
  report.tuning[ranked[0][0]].headToHead = h2h;
  if (h2h.rate > 0.5) {
    report.tuned = { key: ranked[0][0], ...top, headToHead: h2h };
    console.log("推荐困难档参数", JSON.stringify(report.tuned));
  } else {
    report.tuned = null;
    console.log(
      `候选 ${ranked[0][0]} 对当前困难档 ${h2h.wins}胜${h2h.draws}平/${h2h.games}，未过半，保持现值`
    );
  }
}

// 只评估单款游戏时保留其它游戏的既有结果（EVAL_ONLY 不该把别的游戏的数据清掉）
const outPath = path.join(ROOT, "ai-eval.json");
let merged = report;
if (ONLY) {
  try {
    const prev = JSON.parse(fs.readFileSync(outPath, "utf8")) || {};
    merged = {
      ...prev,
      ...report,
      matrix: { ...(prev.matrix || {}), ...report.matrix },
      tuning: { ...(prev.tuning || {}), ...report.tuning }
    };
    if (report.tuned === undefined) delete merged.tuned;
  } catch (e) { /* 没有旧报告就按本次结果写 */ }
}
fs.writeFileSync(outPath, JSON.stringify(merged, null, 2) + "\n");
console.log("已写入 tools/ai-eval.json");
