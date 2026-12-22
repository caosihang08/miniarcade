// T6 服务端实时胜率引擎：纯函数估算 + 局面哈希缓存 + 熔断降级 + 时序存储 + 查询 API。
//
// 铁律：
//  - 只做"轻量可复现估算"，不是真实胜率真值；所有数字都能追溯到「输入局面 → 公式/参数 → 输出」。
//  - 不改任何游戏的规则、计分、胜负判定；不改 web/ai-core.js / web/go-core.js 的决策算法。
//    围棋只**只读复用** go-core.js 里现成的 areaScore + 1/(1+exp(-diff/12))（k=12），不另造公式。
//  - 胜率只写独立表 game_odds，不写 game_stats，不影响主积分与排行榜。
//  - 计算是纯函数：同一局面重复计算结果逐位一致（测试里有断言）。
import { getCurrentUser } from "./auth.js";
import { json, parseJsonArray, runBatch, stableStringify } from "./http.js";
import { TRACK, ENTRIES, LANE_LEN, stepPiece, progressOf } from "./ludo-rules.js";
import "../web/go-core.js";

const Go = globalThis.MiniArcadeGo;

// ===================================================================
// 参数常量（全部写进 innovation-log.md，测试里逐条断言）
// ===================================================================

// ---- 熔断与缓存 ----
export const CIRCUIT_MS = 50;                 // 单次计算超过 50ms → 降级
export const CIRCUIT_CONSECUTIVE_ALERT = 3;   // 连续降级达到 3 次 → 报警到日志
export const CACHE_LIMIT = 512;               // 内存缓存条目上限（超出按先进先出淘汰）
export const MAX_ODDS_ROWS = 4000;            // 单局曲线最多返回多少行
export const GAME_ID_RE = /^[\w.:-]{1,64}$/;
export const ODDS_NOTE = "这是轻量估算，不是真实胜率真值（斗地主是信息不完全博弈，胜率按地主方 / 农民方两方估算）";

// ---- 五子棋：连子威胁评分 → sigmoid(w·score + b) ----
export const GOMOKU_SIZE = 15;
export const GOMOKU_WEIGHTS = {
  five: 100,        // 五连（已获胜）
  openFour: 30,     // 活四
  four: 12,         // 冲四
  openThree: 6,     // 活三
  sleepThree: 2,    // 眠三
  openTwo: 1,       // 活二
  sleepTwo: 0.4     // 眠二
};
export const GOMOKU_SCALE = 0.08;             // w：sigmoid 的斜率
export const GOMOKU_BIAS = 0;                 // b：sigmoid 的偏置
export const GOMOKU_LIGHT_STONE = 0.15;       // 降级方法里"子数差"的折算权重
export const GOMOKU_ITER_CAP = 20000;        // 扫描步数上限（15×15×4 方向 = 900，远小于上限）

// ---- 围棋：只读复用 go-core.js 的目差映射 ----
export const GO_K = 12;                       // 1/(1+exp(-diff/12))，与 go-core.js 第 713 行一致
export const GO_ITER_CAP = 4000;

// ---- UNO：剩余手牌 + 关键牌 → 期望轮次 → softmax（多项 logistic）----
export const UNO_KEY_VALUES = new Set(["w4", "wild", "skip"]);
export const UNO_BASE_PLAYS = 1.0;            // 每轮基础出牌张数
export const UNO_KEY_PLAY_BONUS = 0.35;       // 每张关键牌带来的额外出牌效率
export const UNO_HAND_EPS = 0.5;              // 手牌数 +0.5：避免 0 张时除出 0 轮
export const UNO_TEMPERATURE = 3.0;           // softmax 温度（单位：期望轮次）
export const UNO_ITER_CAP = 64;

// ---- 飞行棋：马尔可夫 DP 期望剩余掷骰数 → 领先度 → softmax ----
export const LUDO_DIE = [1, 2, 3, 4, 5, 6];
export const LUDO_DIE_PROB = 1 / 6;
export const LUDO_TEMPERATURE = 12;           // softmax 温度（单位：期望剩余掷骰数）
export const LUDO_DP_ITER_CAP = 400;          // 归家道值迭代上限
export const LUDO_DP_EPS = 1e-9;              // 归家道值迭代收敛阈值
export const LUDO_ITER_CAP = 20000;           // 状态转移总步数上限（实测约 3.7k，远小于上限）
export const LUDO_LIGHT_TEMPERATURE = 250;    // 降级方法：按 progressOf 进度之和做 softmax

// ---- 中国象棋：子力差 + 位置分 → sigmoid（红方视角）----
export const CHESS_VALUES = { K: 10000, R: 1000, N: 450, C: 500, A: 200, B: 200, P: 100 };
export const CHESS_K = 400;                   // sigmoid 的斜率：单车优势 ≈ 0.92，一兵优势 ≈ 0.56
export const CHESS_TEMPO = 30;                // 轮到谁走谁占一点先手
export const CHESS_ITER_CAP = 2000;           // 扫描格数上限（10×9 = 90，远小于上限）

// ---- 俄罗斯方块：双方堆叠质量评分 → sigmoid ----
// 任务书 6.5：s = 0.6*(1-高度占比) - 0.3*空洞率 - 0.1*凹凸度 + 0.2*消行进度，
// 再用 sigmoid((sMe - sFoe) * k) 映射到 0–1，k 取 4。
export const TETRIS_ROWS = 20;                // 可见区行数（高度占比的分母）
export const TETRIS_MAX_BUMPINESS = 180;      // 凹凸度归一化上限（9 个间隔 × 20 行）
export const TETRIS_K = 4;                    // sigmoid 斜率
export const TETRIS_LINES_FULL = 40;          // 消行进度归一化上限（消满 40 行算 100%）
export const TETRIS_PENDING_PENALTY = 0.02;   // 每行待落垃圾额外扣分（对手送来的垃圾还没落底）
export const TETRIS_ITER_CAP = 400;           // 扫描格数上限（40×10 = 400）

// ---- 斗地主：地主方 vs 农民方两方（**估算**，信息不完全博弈）----
// 任务书 7.5：s = 0.5 + 0.15*(农民剩余-地主剩余*2)/17 + 0.1*(地主大牌数-2)，sigmoid(s*2)
export const DDZ_K = 2;
export const DDZ_ITER_CAP = 64;

// sides: [{ seat, landlord, remain, strength }]，返回 { 1: 地主方胜率, 2: 农民方胜率 }
export function doudizhuHandSigmoid(sides, light = false, counter = null) {
  const list = (sides || []).map((s) => ({ seat: Number(s && s.seat), raw: s || {} }));
  if (!list.length) return {};
  const landlord = list.find((s) => Number(s.raw.landlord) === 1) || list[0];
  const farmers = list.filter((s) => s !== landlord);
  const lRemain = Math.max(0, Number(landlord.raw.remain) || 0);
  const fRemain = farmers.reduce((a, s) => a + Math.max(0, Number(s.raw.remain) || 0), 0);
  const strength = light ? 0 : Math.max(0, Number(landlord.raw.strength) || 0);
  const bigCards = Math.round(strength * 12);
  if (counter) counter.tick(list.length + 1);
  const s = 0.5 + 0.15 * (fRemain - lRemain * 2) / 17 + 0.1 * (bigCards - 2);
  const p = clampProb(sigmoid(s * DDZ_K));
  // 座位号 1 = 地主方、2 = 农民方（两方口径，不是三个人各一个概率）
  return { 1: p, 2: clampProb(1 - p) };
}

// ---- 方法名（写进 game_odds.method；降级方法以 _light 结尾）----
export const METHODS = {
  gomoku: "gomoku_threat_sigmoid_v1",
  gomokuLight: "gomoku_threat_light_v1",
  go: "go_area_diff_k12_v1",
  goLight: "go_stone_diff_light_v1",
  uno: "uno_hand_logistic_v1",
  unoLight: "uno_hand_light_v1",
  ludo: "ludo_dp_expected_rolls_v1",
  ludoLight: "ludo_progress_light_v1",
  chess: "chess_material_sigmoid_v1",
  chessLight: "chess_material_light_v1",
  tetris: "tetris_stack_sigmoid_v1",
  tetrisLight: "tetris_stack_light_v1",
  doudizhu: "doudizhu_hand_sigmoid_v1",
  doudizhuLight: "doudizhu_hand_light_v1"
};
export const DEGRADED_METHODS = new Set([
  METHODS.gomokuLight, METHODS.goLight, METHODS.unoLight, METHODS.ludoLight, METHODS.chessLight,
  METHODS.tetrisLight, METHODS.doudizhuLight
]);

export const ODDS_INSERT_SQL = `INSERT OR REPLACE INTO game_odds
  (game_id, ply, seat, win_prob, delta, method, compute_ms, position_hash, computed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// ===================================================================
// 小工具
// ===================================================================

function nowMs() {
  return (typeof performance !== "undefined" && performance && performance.now)
    ? performance.now()
    : Date.now();
}

export function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

// 多项 logistic（softmax）：保证各座位胜率之和为 1
export function softmax(scores, temperature) {
  const t = temperature > 0 ? temperature : 1;
  const list = scores.map((s) => (Number.isFinite(s) ? s : 0));
  if (!list.length) return [];
  const max = Math.max(...list);
  const exps = list.map((s) => Math.exp((s - max) / t));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((e) => e / sum);
}

function clampProb(p) {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(0, Math.min(1, p));
}

// 迭代计数器：超过上限就标记 capped，交给外层降级
function makeCounter(cap) {
  const c = Number.isFinite(cap) ? cap : Infinity;
  return {
    n: 0,
    capped: false,
    tick(k = 1) {
      this.n += k;
      if (this.n > c) this.capped = true;
    }
  };
}

// 局面快照的 SHA-256（十六进制）：内存缓存与 D1 缓存的键
export async function hashSnapshot(game, snapshot) {
  const text = String(game || "") + "|" + stableStringify(snapshot);
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ===================================================================
// 五子棋：连子威胁评分
// ===================================================================

// 扫描全盘，统计某一方的连子威胁得分。light=true 时只数四连 / 五连（降级方法）。
export function gomokuThreatScore(board, size, player, light = false, counter = null) {
  const W = GOMOKU_WEIGHTS;
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  const inside = (r, c) => r >= 0 && r < size && c >= 0 && c < size;
  let score = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!board[r] || board[r][c] !== player) continue;
      for (const [dr, dc] of dirs) {
        if (counter) counter.tick(1);
        const pr = r - dr;
        const pc = c - dc;
        // 不是这一串的起点：前一格同色时跳过，保证每串只算一次
        if (inside(pr, pc) && board[pr][pc] === player) continue;
        let len = 1;
        let rr = r + dr;
        let cc = c + dc;
        while (inside(rr, cc) && board[rr][cc] === player) { len++; rr += dr; cc += dc; }
        let openEnds = 0;
        if (inside(rr, cc) && board[rr][cc] === 0) openEnds++;
        if (inside(pr, pc) && board[pr][pc] === 0) openEnds++;
        if (len >= 5) score += W.five;
        else if (len === 4) {
          if (openEnds >= 2) score += W.openFour;
          else if (openEnds === 1) score += W.four;
        } else if (len === 3) {
          if (light) continue;
          if (openEnds >= 2) score += W.openThree;
          else if (openEnds === 1) score += W.sleepThree;
        } else if (len === 2) {
          if (light) continue;
          if (openEnds >= 2) score += W.openTwo;
          else if (openEnds === 1) score += W.sleepTwo;
        }
      }
    }
  }
  return score;
}

function gomokuStoneCount(board, size, player) {
  let n = 0;
  for (let r = 0; r < size; r++) {
    const row = board[r];
    if (!row) continue;
    for (let c = 0; c < size; c++) if (row[c] === player) n++;
  }
  return n;
}

// 返回 { "1": 黑方胜率, "2": 白方胜率 }
export function gomokuOdds(board, size = GOMOKU_SIZE, light = false, counter = null) {
  let diff = gomokuThreatScore(board, size, 1, light, counter)
    - gomokuThreatScore(board, size, 2, light, counter);
  if (light) {
    diff += (gomokuStoneCount(board, size, 1) - gomokuStoneCount(board, size, 2)) * GOMOKU_LIGHT_STONE;
  }
  const p1 = clampProb(sigmoid(GOMOKU_SCALE * diff + GOMOKU_BIAS));
  return { 1: p1, 2: clampProb(1 - p1) };
}

// ===================================================================
// 围棋：只读复用 go-core.js 的「目差 → 胜率」映射
// ===================================================================

// diff = 黑目数 − 白目数 − 贴目；胜率 = 1/(1+exp(-diff/12))（黑方视角）
// areaScore / engine 都来自 web/go-core.js 的 _internal，只读调用，不改原文件。
export function goOdds(board, size, komi, light = false, counter = null) {
  const k = Number.isFinite(Number(komi)) ? Number(komi) : 0;
  let diff;
  if (light || !Go || !Go._internal) {
    let bs = 0;
    let ws = 0;
    for (let i = 0; i < board.length; i++) {
      if (counter) counter.tick(1);
      if (board[i] === 1) bs++;
      else if (board[i] === 2) ws++;
    }
    diff = bs - ws - k;
  } else {
    const e = Go._internal.engine(size);
    const sc = Go._internal.areaScore(e, Int8Array.from(board));
    if (counter) counter.tick(board.length);
    diff = sc.black - sc.white - k;
  }
  const p1 = clampProb(1 / (1 + Math.exp(-diff / GO_K)));
  return { 1: p1, 2: clampProb(1 - p1) };
}

// ===================================================================
// UNO：剩余手牌 + 关键牌 → 期望轮次 → softmax
// ===================================================================

// hands: [{ seat, count, key }]，key = 关键牌（+4 / 万能 / 跳过）张数
export function unoExpectedRounds(hands, light = false) {
  return (hands || []).map((h) => {
    const plays = UNO_BASE_PLAYS + (light ? 0 : UNO_KEY_PLAY_BONUS * (Number(h.key) || 0));
    return (Math.max(0, Number(h.count) || 0) + UNO_HAND_EPS) / plays;
  });
}

export function unoOdds(hands, light = false, counter = null) {
  const list = (hands || []).map((h) => ({
    seat: Number(h.seat),
    count: Number(h.count) || 0,
    key: Number(h.key) || 0
  }));
  if (counter) counter.tick(list.length);
  const rounds = unoExpectedRounds(list, light);
  const probs = softmax(rounds.map((r) => -r), UNO_TEMPERATURE);
  const out = {};
  list.forEach((h, i) => { out[h.seat] = clampProb(probs[i]); });
  return out;
}

// ===================================================================
// 飞行棋：马尔可夫 DP 期望剩余掷骰数 → 领先度 → softmax
// ===================================================================

const ludoTables = new Map();

// 每个棋子的"期望剩余掷骰数"表：状态 = 营地 / 校门口 / 外圈 52 格 / 归家道 5 格 / 地道。
// 转移直接用 ludo-rules.js 的 stepPiece（同色跳 4、大运重卡 12、归家道回弹都在里面），
// 因此这份 DP 与服务端判定用的是同一套规则，不会分叉。
function ludoValueTable(color, counter = null) {
  const cached = ludoTables.get(color);
  if (cached) return cached;
  const die = LUDO_DIE;
  const p = LUDO_DIE_PROB;

  // 1) 归家道：只有 5 个状态且带回弹，做值迭代到收敛
  const lane = new Array(LANE_LEN).fill(0);
  for (let it = 0; it < LUDO_DP_ITER_CAP; it++) {
    let maxDelta = 0;
    for (let i = 0; i < LANE_LEN; i++) {
      let acc = 0;
      for (const d of die) {
        if (counter) counter.tick(1);
        const pos = stepPiece({ z: "lane", i }, color, d).pos;
        acc += pos.z === "home" ? 0 : (pos.z === "lane" ? lane[pos.i] : 0);
      }
      const v = 1 + acc * p;
      const delta = Math.abs(v - lane[i]);
      if (delta > maxDelta) maxDelta = delta;
      lane[i] = v;
    }
    if (maxDelta < LUDO_DP_EPS) break;
  }

  // 2) 外圈：只会朝归家道入口单调前进，所以按"到入口的剩余步数"从小到大一遍算完（精确解）
  const distOf = (i) => ((ENTRIES[color] - i + TRACK.length) % TRACK.length) + 1 + LANE_LEN;
  const order = [];
  for (let i = 0; i < TRACK.length; i++) order.push(i);
  order.sort((a, b) => distOf(a) - distOf(b));
  const track = new Array(TRACK.length).fill(0);
  for (const i of order) {
    let acc = 0;
    for (const d of die) {
      if (counter) counter.tick(1);
      const pos = stepPiece({ z: "track", i }, color, d).pos;
      acc += pos.z === "home" ? 0
        : (pos.z === "lane" ? lane[pos.i] : (pos.z === "track" ? track[pos.i] : 0));
    }
    track[i] = 1 + acc * p;
  }

  // 3) 校门口：第 1 步落在本方起飞点，之后沿外圈继续
  let gateAcc = 0;
  for (const d of die) {
    if (counter) counter.tick(1);
    const pos = stepPiece({ z: "gate", i: 0 }, color, d).pos;
    gateAcc += pos.z === "home" ? 0
      : (pos.z === "lane" ? lane[pos.i] : (pos.z === "track" ? track[pos.i] : 0));
  }
  const gate = 1 + gateAcc * p;

  // 4) 营地：只有掷 6 才能出动（1/6），其余点数原地不动
  //    V = 1 + V(gate)/6 + 5V/6  →  V = 6 + V(gate)
  const base = die.length + gate;

  const table = { lane, track, gate, base };
  ludoTables.set(color, table);
  return table;
}

export function ludoPieceValue(pos, table) {
  if (!pos || pos.z === "base") return table.base;
  if (pos.z === "gate") return table.gate;
  if (pos.z === "track") return table.track[pos.i] || 0;
  if (pos.z === "lane") return table.lane[pos.i] || 0;
  return 0;   // home
}

// sides: [{ seat, faction, pieces: [pos, ...] }]
export function ludoExpectedRolls(sides, counter = null) {
  return (sides || []).map((s) => {
    const table = ludoValueTable(Number(s.faction) || 0, counter);
    const pieces = Array.isArray(s.pieces) ? s.pieces : [];
    let sum = 0;
    for (const p of pieces) {
      if (counter) counter.tick(1);
      sum += ludoPieceValue(p, table);
    }
    return sum;
  });
}

export function ludoOdds(sides, light = false, counter = null) {
  const list = (sides || []).map((s) => ({
    seat: Number(s.seat),
    faction: Number(s.faction) || 0,
    pieces: Array.isArray(s.pieces) ? s.pieces : []
  }));
  let scores;
  if (light) {
    // 降级：不做 DP，直接用规则里的 progressOf 进度之和当"领先度"
    scores = list.map((s) => s.pieces.reduce((sum, p) => sum + progressOf(p, s.faction), 0));
    if (counter) counter.tick(list.length);
    const probs = softmax(scores, LUDO_LIGHT_TEMPERATURE);
    const out = {};
    list.forEach((s, i) => { out[s.seat] = clampProb(probs[i]); });
    return out;
  }
  const rolls = ludoExpectedRolls(list, counter);
  const probs = softmax(rolls.map((r) => -r), LUDO_TEMPERATURE);
  const out = {};
  list.forEach((s, i) => { out[s.seat] = clampProb(probs[i]); });
  return out;
}

// ===================================================================
// 中国象棋：子力差 + 位置分 → sigmoid（红方视角）
// ===================================================================

// 单枚棋子的分值：子力价值 + 位置分（light=true 时只有子力价值）
export function chessPieceScore(piece, r, c, light = false) {
  const type = String((piece && piece.type) || "").toUpperCase();
  const base = CHESS_VALUES[type] || 0;
  if (light || !base) return base;
  let pos = 0;
  if (type === "P") {
    // 兵：推进越多越值钱，过河后陡增
    const adv = piece.side === "b" ? r : 9 - r;
    pos = adv >= 5 ? 40 + (adv - 5) * 30 : adv * 4;
  } else if (type === "N" || type === "R" || type === "C") {
    // 车 / 马 / 炮：越靠近中路越好
    pos = (4 - Math.abs(c - 4)) * 8;
  }
  return base + pos;
}

// board：10×9，格子里是 null 或 { type, side }；turn："r" / "b"
export function chessOdds(board, turn = "r", light = false, counter = null) {
  let red = 0;
  let black = 0;
  for (let r = 0; r < 10; r++) {
    const row = (board && board[r]) || [];
    for (let c = 0; c < 9; c++) {
      const p = row[c];
      if (!p) continue;
      if (counter) counter.tick(1);
      const v = chessPieceScore(p, r, c, light);
      if (p.side === "b") black += v;
      else red += v;
    }
  }
  let diff = red - black;
  if (turn === "b") diff -= CHESS_TEMPO;
  else diff += CHESS_TEMPO;
  const p1 = clampProb(sigmoid(diff / CHESS_K));
  return { 1: p1, 2: clampProb(1 - p1) };
}

// ===================================================================
// 俄罗斯方块：堆叠质量评分 → sigmoid
// ===================================================================

// 单侧局面评分（越高越安全）。side = { maxHeight, holes, bumpiness, pending, lines, alive }
// light=true 时只保留高度与消行两项（降级方法，不扫盘面）
export function tetrisSideScore(side, light = false, counter = null) {
  const s = side && typeof side === "object" ? side : {};
  const height = Math.max(0, Math.min(1, (Number(s.maxHeight) || 0) / TETRIS_ROWS));
  const lines = Math.max(0, Math.min(1, (Number(s.lines) || 0) / TETRIS_LINES_FULL));
  let score = 0.6 * (1 - height) + 0.2 * lines;
  if (counter) counter.tick(1);
  if (!light) {
    const holes = Math.max(0, Math.min(1, (Number(s.holes) || 0) / TETRIS_ROWS));
    const bump = Math.max(0, Math.min(1, (Number(s.bumpiness) || 0) / TETRIS_MAX_BUMPINESS));
    score -= 0.3 * holes + 0.1 * bump;
  }
  score -= TETRIS_PENDING_PENALTY * Math.max(0, Math.trunc(Number(s.pending) || 0));
  // 已经顶出（没有当前块）的一方直接判 0 分
  if (s.alive === false) score = -1;
  return score;
}

// sides: [{ seat, maxHeight, holes, bumpiness, pending, lines, alive }]，返回 { 座位: 胜率 }
export function tetrisStackSigmoid(sides, light = false, counter = null) {
  const list = (sides || []).map((s) => ({ seat: Number(s && s.seat), raw: s || {} }));
  if (!list.length) return {};
  const scores = list.map((s) => tetrisSideScore(s.raw, light, counter));
  const out = {};
  if (list.length === 1) {
    out[list[0].seat] = clampProb(sigmoid(scores[0] * TETRIS_K));
    return out;
  }
  // 两方零和：以 1 号位为视角算 sigmoid，另一方取补
  const p1 = clampProb(sigmoid((scores[0] - scores[1]) * TETRIS_K));
  out[list[0].seat] = p1;
  out[list[1].seat] = clampProb(1 - p1);
  return out;
}

// ===================================================================
// 统一入口：计算 + 熔断降级
// ===================================================================

function seatsOf(game, snapshot) {
  if (game === "gomoku" || game === "go" || game === "chess" || game === "tetris") return [1, 2];
  // 斗地主按「地主方 / 农民方」两方算（座位号 1 = 地主方、2 = 农民方），不是三个人各一个概率
  if (game === "doudizhu") return [1, 2];
  const list = Array.isArray(snapshot && snapshot.seats) ? snapshot.seats : [];
  return [...new Set(list.map((n) => Number(n)).filter((n) => Number.isFinite(n)))].sort((a, b) => a - b);
}

function runMethod(game, snapshot, light, counter) {
  if (game === "gomoku") {
    const board = (snapshot && snapshot.board) || [];
    const size = Number(snapshot && snapshot.size) || GOMOKU_SIZE;
    const probs = gomokuOdds(board, size, light, counter);
    return { method: light ? METHODS.gomokuLight : METHODS.gomoku, probs };
  }
  if (game === "go") {
    const board = (snapshot && snapshot.board) || [];
    const size = Number(snapshot && snapshot.size) || 19;
    const probs = goOdds(board, size, snapshot ? snapshot.komi : 0, light, counter);
    return { method: light ? METHODS.goLight : METHODS.go, probs };
  }
  if (game === "uno") {
    const probs = unoOdds((snapshot && snapshot.hands) || [], light, counter);
    return { method: light ? METHODS.unoLight : METHODS.uno, probs };
  }
  if (game === "ludo") {
    const probs = ludoOdds((snapshot && snapshot.sides) || [], light, counter);
    return { method: light ? METHODS.ludoLight : METHODS.ludo, probs };
  }
  if (game === "chess") {
    const probs = chessOdds((snapshot && snapshot.board) || [], (snapshot && snapshot.turn) || "r", light, counter);
    return { method: light ? METHODS.chessLight : METHODS.chess, probs };
  }
  if (game === "tetris") {
    const probs = tetrisStackSigmoid((snapshot && snapshot.sides) || [], light, counter);
    return { method: light ? METHODS.tetrisLight : METHODS.tetris, probs };
  }
  if (game === "doudizhu") {
    const probs = doudizhuHandSigmoid((snapshot && snapshot.sides) || [], light, counter);
    return { method: light ? METHODS.doudizhuLight : METHODS.doudizhu, probs };
  }
  return null;
}

// 降级统计（模块级）：连续降级达到阈值就报警到日志，不静默
const stats = { computed: 0, degraded: 0, consecutive: 0, alerts: 0, lastReason: "" };

function noteDegrade(game, reason) {
  stats.degraded++;
  stats.consecutive++;
  stats.lastReason = `${game}:${reason}`;
  console.error(`[odds] 降级 #${stats.degraded}（连续 ${stats.consecutive}）${game} → ${reason}`);
  if (stats.consecutive >= CIRCUIT_CONSECUTIVE_ALERT) {
    stats.alerts++;
    console.error(`[odds] 报警：连续 ${stats.consecutive} 次降级，最近一次 ${game}（${reason}）`);
  }
}

function noteOk() {
  stats.computed++;
  stats.consecutive = 0;
}

export function getOddsStats() {
  return { ...stats };
}

// 纯函数：输入「局面快照 + 游戏类型」，输出「各方胜率 + 方法名 + 耗时」。
// opts.budgetMs / opts.iterCap 只给测试用（用来强制触发熔断），线上用默认值。
export function computeOdds(game, snapshot, opts = {}) {
  const g = String(game || "");
  const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : CIRCUIT_MS;
  const iterCap = Number.isFinite(opts.iterCap) ? opts.iterCap : null;
  const seats = seatsOf(g, snapshot);
  if (!seats.length) return null;

  const t0 = nowMs();
  let full = null;
  let reason = "";
  const counter = makeCounter(iterCap === null ? defaultIterCap(g) : iterCap);
  try {
    full = runMethod(g, snapshot, false, counter);
  } catch (e) {
    full = null;
    reason = "error:" + ((e && e.message) || e);
  }
  const fullMs = nowMs() - t0;

  let used = full;
  let degraded = false;
  if (!full) {
    degraded = true;
    if (!reason) reason = "unsupported";
  } else if (counter.capped) {
    degraded = true;
    reason = "iter_cap";
  } else if (fullMs > budgetMs) {
    degraded = true;
    reason = `timeout_${Math.round(fullMs)}ms`;
  }

  if (degraded) {
    try {
      used = runMethod(g, snapshot, true, null);
    } catch (e) {
      used = null;
      reason += "|light_error:" + ((e && e.message) || e);
    }
    noteDegrade(g, reason);
  } else {
    noteOk();
  }
  const computeMs = Math.max(0, nowMs() - t0);

  if (!used) return null;
  const rows = seats
    .filter((s) => Number.isFinite(Number(used.probs[s])))
    .map((s) => ({ seat: s, winProb: clampProb(Number(used.probs[s])) }));
  if (!rows.length) return null;
  return {
    game: g,
    method: used.method,
    degraded: degraded || DEGRADED_METHODS.has(used.method),
    reason,
    computeMs,
    fullMs,
    seats: rows
  };
}

function defaultIterCap(game) {
  if (game === "gomoku") return GOMOKU_ITER_CAP;
  if (game === "go") return GO_ITER_CAP;
  if (game === "uno") return UNO_ITER_CAP;
  if (game === "ludo") return LUDO_ITER_CAP;
  if (game === "chess") return CHESS_ITER_CAP;
  if (game === "tetris") return TETRIS_ITER_CAP;
  if (game === "doudizhu") return DDZ_ITER_CAP;
  return 100000;
}

// ===================================================================
// 缓存 + 存储
// ===================================================================

const memoryCache = new Map();

function cacheGet(key) {
  return memoryCache.get(key) || null;
}

function cacheSet(key, value) {
  if (memoryCache.size >= CACHE_LIMIT) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, value);
}

export function clearOddsCache() {
  memoryCache.clear();
  ludoTables.clear();
}

// D1 缓存：同一局面之前算过（position_hash 命中）就直接复用，不重复算
async function readD1Cache(db, hash, seats) {
  try {
    const { results } = await db.prepare(
      `SELECT game_id, ply, seat, win_prob, method, compute_ms FROM game_odds
        WHERE position_hash = ? ORDER BY computed_at DESC LIMIT 32`
    ).bind(hash).all();
    const groups = new Map();
    for (const r of results || []) {
      const k = `${r.game_id}#${r.ply}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    }
    for (const rows of groups.values()) {
      const method = String(rows[0].method || "");
      if (!method || DEGRADED_METHODS.has(method)) continue;
      const map = new Map(rows.map((r) => [Number(r.seat), r]));
      if (!seats.every((s) => map.has(s))) continue;
      return {
        method,
        computeMs: Number(rows[0].compute_ms) || 0,
        seats: seats.map((s) => ({ seat: s, winProb: clampProb(Number(map.get(s).win_prob)) }))
      };
    }
  } catch (e) {
    console.error("[odds] D1 缓存读取失败", (e && e.message) || e);
  }
  return null;
}

// 悔棋时清理被撤回步号之后的残留胜率行，避免终局步数变短时留下孤儿高 ply 行污染曲线与复盘
export async function pruneOddsAfter(env, gameId, maxPly) {
  const db = env && env.DB;
  if (!db || !gameId) return 0;
  const ply = Math.max(0, Math.trunc(Number(maxPly) || 0));
  try {
    const res = await db.prepare(
      "DELETE FROM game_odds WHERE game_id = ? AND ply > ?"
    ).bind(String(gameId), ply).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  } catch (e) {
    console.error("[odds] 悔棋清理失败", gameId, ply, (e && e.message) || e);
    return 0;
  }
}

// 一次完整的胜率任务：算（或取缓存）→ 读上一步 → 写时序 → 返回可广播的结果
export async function computeAndStoreOdds(env, job) {
  const db = env && env.DB;
  if (!db || !job) return null;
  const game = String(job.game || "");
  const gameId = String(job.gameId || "");
  const ply = Math.max(0, Math.trunc(Number(job.ply) || 0));
  if (!game || !gameId) return null;

  const seats = seatsOf(game, job.snapshot);
  if (!seats.length) return null;

  const hash = await hashSnapshot(game, job.snapshot);
  const cacheKey = `${game}:${hash}`;

  let core = cacheGet(cacheKey);
  let cached = !!core;
  if (!core) {
    core = await readD1Cache(db, hash, seats);
    cached = !!core;
  }
  if (!core) {
    const computed = computeOdds(game, job.snapshot);
    if (!computed) return null;
    core = {
      method: computed.method,
      computeMs: computed.computeMs,
      seats: computed.seats
    };
  }
  if (!DEGRADED_METHODS.has(core.method)) cacheSet(cacheKey, core);

  // delta：相对上一步（ply-1）同一座位的变化；开局（ply=0）记 0
  let prevMap = new Map();
  if (ply > 0) {
    try {
      const { results } = await db.prepare(
        "SELECT seat, win_prob FROM game_odds WHERE game_id = ? AND ply = ?"
      ).bind(gameId, ply - 1).all();
      prevMap = new Map((results || []).map((r) => [Number(r.seat), Number(r.win_prob)]));
    } catch (e) {
      console.error("[odds] 读取上一步胜率失败", gameId, ply, (e && e.message) || e);
    }
  }

  const now = Date.now();
  const rows = core.seats.map((s) => {
    const prev = prevMap.has(s.seat) ? Number(prevMap.get(s.seat)) : null;
    return {
      seat: s.seat,
      winProb: s.winProb,
      delta: prev === null ? 0 : s.winProb - prev
    };
  });

  try {
    await runBatch(db, rows.map((r) => db.prepare(ODDS_INSERT_SQL).bind(
      gameId, ply, r.seat, r.winProb, r.delta, core.method, core.computeMs, hash, now
    )));
  } catch (e) {
    console.error("[odds] 写入失败", gameId, ply, (e && e.message) || e);
    return null;
  }

  return {
    gameId,
    game,
    ply,
    method: core.method,
    degraded: DEGRADED_METHODS.has(core.method),
    computeMs: core.computeMs,
    positionHash: hash,
    cached,
    seats: rows
  };
}

// ===================================================================
// 查询 API：/api/odds?game_id=...
// ===================================================================

export async function handleOdds(pathname, request, env) {
  if (pathname !== "/api/odds") return null;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const db = env && env.DB;
  if (!db) return json({ error: "数据库暂不可用" }, 500);
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "请先登录" }, 401);

  const url = new URL(request.url);
  const gameId = (url.searchParams.get("game_id") || "").trim();
  if (!gameId) return json({ error: "需要 game_id" }, 400);
  if (!GAME_ID_RE.test(gameId)) return json({ error: "对局编号格式不正确" }, 400);

  const game = await db.prepare(
    "SELECT game_id, game, black_user_id, white_user_id, players_json FROM games WHERE game_id = ?"
  ).bind(gameId).first();
  let isParticipant = false;
  if (game) {
    const participants = parseJsonArray(game.players_json);
    isParticipant = game.black_user_id === user.userId
      || game.white_user_id === user.userId
      || participants.includes(user.userId);
    if (!isParticipant) return json({ error: "只能查看自己参与的对局胜率" }, 403);
  } else {
    // 对局还没结算（games 行未写）：先查 T0 事件本人记录，再兜底核验是否正在该局房间内（避免后手玩家首步前 404）
    const mine = await db.prepare(
      "SELECT 1 AS ok FROM game_events WHERE game_id = ? AND actor_user_id = ? LIMIT 1"
    ).bind(gameId, user.userId).first();
    if (!mine) {
      const liveMatch = await db.prepare(
        `SELECT 1 AS ok FROM game_events ge
           JOIN game_stats gs ON gs.active_room = ge.room_id AND gs.user_id = ? AND gs.active_at > ?
          WHERE ge.game_id = ? AND ge.room_id != '' LIMIT 1`
      ).bind(user.userId, Date.now() - 2 * 60 * 60 * 1000, gameId).first().catch(() => null);
      if (!liveMatch) return json({ error: "对局不存在" }, 404);
    }
  }

  const { results } = await db.prepare(
    `SELECT ply, seat, win_prob, delta, method, compute_ms, position_hash, computed_at
       FROM game_odds WHERE game_id = ? ORDER BY ply ASC, seat ASC LIMIT ?`
  ).bind(gameId, MAX_ODDS_ROWS).all();
  const rows = (results || []).map((r) => ({
    ply: Number(r.ply) || 0,
    seat: Number(r.seat) || 0,
    win_prob: Number(r.win_prob),
    delta: Number(r.delta),
    method: String(r.method || ""),
    compute_ms: Number(r.compute_ms) || 0,
    position_hash: String(r.position_hash || ""),
    computed_at: Number(r.computed_at) || 0
  }));
  return json({
    game_id: gameId,
    game: String((game && game.game) || ""),
    note: ODDS_NOTE,
    methods: [...new Set(rows.map((r) => r.method))],
    degradedRows: rows.filter((r) => DEGRADED_METHODS.has(r.method)).length,
    rows
  });
}
