// T3 AI 复盘教练：消费 T0 事件 + T6 胜率曲线，对关键手给出「一句评价 + 一个可计算的依据」，
// 并在末端生成一页复盘报告（关键手列表 / 双方优劣区间 / 一句总结）。
//
// 铁律（违反即失败）：
//  - 只**只读调用** web/ai-core.js 的 gomokuMove / unoMove / ludoMove 与 web/go-core.js 的 aiMove，
//    绝不修改算法文件。围棋的 playouts / timeMs 通过 aiMove 已有的 opts 参数传入（调用方参数，不是算法改动）。
//  - 胜率数字**只能**来自 T6 的 game_odds 表；报告里标注方法名与「估算」性质，绝不编造百分比。
//  - 措辞一律用「倾向 / 建议」，不写成确定性结论。
//  - 复盘结果只写独立表 game_reviews，不碰主积分、排行榜、成就表，也不参与任何判定。
//  - 预计算 + 缓存：同一局只算一次（主键 game_id），并且最多评估 N 个关键手（N = REVIEW_MAX_KEY_MOVES）。
import { getCurrentUser } from "./auth.js";
import { json, parseJsonArray } from "./http.js";
import { TRACK, STARTS, stepPiece, progressOf, clonePos } from "./ludo-rules.js";
import { DEGRADED_METHODS, MAX_ODDS_ROWS, ODDS_NOTE } from "./odds.js";
import * as Chess from "./chess-rules.js";
import * as Tetris from "./tetris-rules.js";
import * as Ddz from "./doudizhu-rules.js";
import { choosePlacement } from "./tetris-ai.js";
import "../web/ai-core.js";
import "../web/go-core.js";

const AI = globalThis.MiniArcadeAI;
const Go = globalThis.MiniArcadeGo;

// ===================================================================
// 参数常量（全部写进 innovation-log.md，测试里逐条断言）
// ===================================================================

export const REVIEW_MAX_KEY_MOVES = 8;        // N：一次复盘最多评估多少个关键手
export const REVIEW_MIN_DELTA = 0.02;         // 胜率变化阈值：|delta| ≥ 2% 才算候选关键手
export const REVIEW_BIG_EVENT_BONUS = 0.05;   // 带 T0 大事件的步在排序里额外加权
export const REVIEW_AI_BUDGET_MS = 8000;      // AI 评估总预算；超了就少评估（降级，报告写样本数）
export const REVIEW_MAX_EVENTS = 500;         // 单局最多读多少条 T0 事件（与 /api/game-events 上限一致）
export const REVIEW_GAME_ID_RE = /^[\w.:-]{1,64}$/;
export const REVIEW_NOTE = ODDS_NOTE;         // 「这是轻量估算，不是真实胜率真值」
export const REVIEW_AI_NOTE = "AI 建议来自 web/ai-core.js / web/go-core.js 的只读调用（算法文件零改动）";
export const REVIEW_STATUS = { OK: "ok", EMPTY: "empty", UNSUPPORTED: "unsupported" };

// AI 难度档：只用算法文件里现成的档位，不新增档位、不改参数表
export const REVIEW_LEVELS = { gomoku: "hard", go: "normal", uno: "hard", ludo: "hard", chess: "hard", tetris: "hard", doudizhu: "hard" };
// 围棋 MCTS 的预算通过 aiMove 的 opts 传入（算法文件里已有这两个 opts），保证复盘不拖慢请求
export const REVIEW_GO_PLAYOUTS = 120;
export const REVIEW_GO_TIME_MS = 150;
// 象棋的搜索预算同样走 chessMove 已有的 opts（timeMs / maxDepth），不新增档位、不改参数表
export const REVIEW_CHESS_TIME_MS = 250;
export const REVIEW_CHESS_MAX_DEPTH = 4;

// 算「关键手」时认的大事件（都来自 T0 事件表）
export const REVIEW_BIG_EVENTS = new Set([
  "capture", "go_capture", "four", "open_four", "five",
  "home", "truck", "uno_catch", "penalty", "win", "draw", "resign",
  "check", "mate",
  "tetris_clear", "tetris_garbage", "tetris_ko", "tetris_pc",
  "doudizhu_bomb", "doudizhu_rocket", "doudizhu_spring", "doudizhu_win"
]);

export const REVIEW_INSERT_SQL = `INSERT OR REPLACE INTO game_reviews
  (game_id, game, status, key_count, ai_calls, compute_ms, payload_json, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

// ===================================================================
// 小工具
// ===================================================================

const COLOR_NAME = { r: "红", y: "黄", g: "绿", b: "蓝", w: "万能" };
const FACE_NAME = { skip: "跳过", rev: "反转", d2: "+2", wild: "万能", w4: "+4 万能" };
const PIECE_NAME = ["一号", "二号", "三号", "四号"];

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function seededRand(seed) {
  let s = (Number(seed) >>> 0) || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nowMs() {
  return (typeof performance !== "undefined" && performance && performance.now)
    ? performance.now()
    : Date.now();
}

export function fmtPct(p) {
  const v = Math.round((Number(p) || 0) * 1000) / 10;
  return v.toFixed(1) + "%";
}

export function fmtDelta(d) {
  const v = Math.round((Number(d) || 0) * 1000) / 10;
  if (v > 0) return "+" + v.toFixed(1) + "%";
  if (v < 0) return "−" + Math.abs(v).toFixed(1) + "%";
  return "±0.0%";
}

export function cardLabel(card) {
  if (!card) return "未知牌";
  if (card.c === "w") return card.v === "w4" ? "+4 万能" : "万能";
  return `${COLOR_NAME[card.c] || ""} ${FACE_NAME[card.v] || card.v}`.trim();
}

export function pieceLabel(idx) {
  const n = Number(idx);
  return (PIECE_NAME[n] || `${n + 1} 号`) + "大运";
}

// 固定种子：同一局同一步的 AI 建议可复现（不随请求时间变化）
export function seedOf(gameId, ply) {
  const s = `${gameId}#${ply}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

function parseObject(raw) {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : null;
  } catch (e) {
    return null;
  }
}

// ===================================================================
// 四款游戏的「每一步」重建（只读棋谱 / 回放，不改任何判定）
// 每个 step：{ ply, seat, kind, actualLabel, events?, evaluate() }
//   evaluate() 只在选中为关键手时才调用 → 里面才真正发生 AI 只读调用
// ===================================================================

// ---- 五子棋：games.moves = [[row, col, player], ...] ----
function gomokuSteps(row) {
  const moves = parseJsonArray(row.moves);
  if (!moves.length) return { supported: false, reason: "这局没有可复盘的落子记录" };
  const SIZE = 15;
  const board = Array.from({ length: SIZE }, () => new Array(SIZE).fill(0));
  const steps = [];
  const movePlies = [];
  for (let i = 0; i < moves.length; i++) {
    const mv = moves[i];
    if (!Array.isArray(mv) || mv.length < 3) {
      return { supported: false, reason: "棋谱数据不完整，无法重建局面" };
    }
    const r = Number(mv[0]);
    const c = Number(mv[1]);
    const p = Number(mv[2]) === 2 ? 2 : 1;
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= SIZE || c < 0 || c >= SIZE
      || board[r][c] !== 0) {
      return { supported: false, reason: "棋谱数据不完整，无法重建局面" };
    }
    const before = board.map((line) => line.slice());
    board[r][c] = p;
    const ply = i + 1;
    movePlies.push(ply);
    steps.push({
      ply,
      seat: p,
      kind: "move",
      actualLabel: `(${r + 1},${c + 1})`,
      evaluate() {
        if (!AI || typeof AI.gomokuMove !== "function") return null;
        const pick = AI.gomokuMove(before, p, REVIEW_LEVELS.gomoku, { seed: seedOf(row.game_id, ply) });
        if (!pick || !Number.isInteger(pick.row) || !Number.isInteger(pick.col)) return null;
        return {
          aiLabel: `(${pick.row + 1},${pick.col + 1})`,
          same: pick.row === r && pick.col === c,
          aiSource: "web/ai-core.js gomokuMove（只读调用）",
          aiLevel: REVIEW_LEVELS.gomoku
        };
      }
    });
  }
  return { supported: true, steps, movePlies, totalPlies: moves.length };
}

// ---- 围棋：replay_json = { size, handicap, komi, moves, score } ----
function goSteps(row, replay) {
  const size = Number(replay.size) || 19;
  const handicap = Number(replay.handicap) || 0;
  const moves = Array.isArray(replay.moves) ? replay.moves : parseJsonArray(row.moves);
  if (!moves.length) return { supported: false, reason: "这局没有可复盘的棋谱" };
  if (!Go || typeof Go.aiMove !== "function") {
    return { supported: false, reason: "围棋引擎未加载，无法给出 AI 建议" };
  }
  const state = Go.newState(size, handicap);
  const steps = [];
  const movePlies = [];
  for (let i = 0; i < moves.length; i++) {
    const mv = moves[i];
    if (!Array.isArray(mv) || !mv.length) {
      return { supported: false, reason: "棋谱数据不完整，无法重建局面" };
    }
    const isPass = mv[0] === "pass";
    const seat = state.current === 2 ? 2 : 1;
    const before = Go.snapshot(state);
    const capBefore = (state.captures && state.captures[seat]) || 0;
    try {
      if (isPass) Go.applyPass(state);
      else Go.applyMove(state, Number(mv[0]), Number(mv[1]));
    } catch (e) {
      return { supported: false, reason: "棋谱重放失败，无法重建局面" };
    }
    const capAfter = (state.captures && state.captures[seat]) || 0;
    const ply = i + 1;
    const label = isPass ? "虚手" : Go.coordLabel(Number(mv[0]), Number(mv[1]), size);
    movePlies.push(ply);
    steps.push({
      ply,
      seat,
      kind: isPass ? "pass" : "move",
      actualLabel: label,
      captured: Math.max(0, capAfter - capBefore),
      evaluate() {
        const pick = Go.aiMove(before, REVIEW_LEVELS.go, {
          seed: seedOf(row.game_id, ply),
          playouts: REVIEW_GO_PLAYOUTS,
          timeMs: REVIEW_GO_TIME_MS
        });
        if (!pick) return null;
        const aiLabel = pick.pass ? "虚手" : Go.coordLabel(pick.row, pick.col, size);
        return {
          aiLabel,
          same: aiLabel === label,
          aiSource: "web/go-core.js aiMove（只读调用，playouts/timeMs 走 opts）",
          aiLevel: REVIEW_LEVELS.go
        };
      }
    });
  }
  return { supported: true, steps, movePlies, totalPlies: moves.length };
}

// ---- UNO：replay_json = { initial: { hands, deck, discard, currentColor, direction, turn, seats }, events } ----
function unoView(state, seat, seats) {
  const hand = ((state.hands && state.hands[String(seat)]) || []).map((c) => ({ c: c.c, v: c.v, i: c.i }));
  const discard = (state.discard || []).map((c) => ({ c: c.c, v: c.v }));
  const counts = {};
  for (const n of seats) counts[n] = ((state.hands && state.hands[String(n)]) || []).length;
  const idx = seats.indexOf(seat);
  const dir = Number(state.direction) === -1 ? -1 : 1;
  const next = seats.length
    ? seats[(((idx + dir) % seats.length) + seats.length) % seats.length]
    : seat;
  // seen 与 uno-room.js 的 seenCounts 同口径：只看当前弃牌堆（history 里的条目没有 t 字段，不参与统计）
  const seen = { __count: discard.length, r: 0, y: 0, g: 0, b: 0 };
  for (const c of discard) if (seen[c.c] !== undefined) seen[c.c]++;
  return {
    you: seat,
    hand,
    discard,
    deckCount: (state.deck || []).length,
    top: discard[discard.length - 1] || null,
    currentColor: state.color,
    handCounts: counts,
    nextCount: counts[next] || 0,
    canW4: !hand.some((c) => c.c === state.color),
    canPass: Number(state.hasDrawn) === seat,
    seen
  };
}

function unoSteps(row, replay) {
  const init = replay.initial || {};
  const seats = (init.seats || []).map((s) => Number(s.seat)).filter((n) => Number.isFinite(n));
  const events = Array.isArray(replay.events) ? replay.events : [];
  if (!seats.length) return { supported: false, reason: "回放数据里没有座位信息" };
  if (!events.length) return { supported: false, reason: "回放数据里没有操作事件" };
  if (!AI || typeof AI.unoMove !== "function") {
    return { supported: false, reason: "UNO 决策器未加载，无法给出 AI 建议" };
  }
  const names = {};
  for (const s of init.seats || []) names[String(s.seat)] = s.name || `座位 ${s.seat}`;

  let cur = {
    hands: clone(init.hands || {}),
    deck: clone(init.deck || []),
    discard: clone(init.discard || []),
    color: init.currentColor || "r",
    direction: Number(init.direction) === -1 ? -1 : 1,
    turn: Number(init.turn) || 0,
    hasDrawn: 0,
    uno: 0
  };
  const states = [clone(cur)];
  const steps = [];
  const movePlies = [];
  const removeFromDeck = (deck, id) => {
    const at = deck.findIndex((c) => c && c.i === id);
    if (at >= 0) deck.splice(at, 1);
  };

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const before = states[i];
    const ply = i + 1;
    if (ev.t === "play") {
      const seat = Number(ev.seat);
      const hand = cur.hands[String(seat)] || (cur.hands[String(seat)] = []);
      const at = hand.findIndex((c) => c && ev.card && c.i === ev.card.i);
      if (at >= 0) hand.splice(at, 1);
      if (ev.card) cur.discard.push(clone(ev.card));
      cur.color = ev.color || cur.color;
      for (const d of ev.draws || []) {
        const target = cur.hands[String(d.seat)] || (cur.hands[String(d.seat)] = []);
        for (const card of d.cards || []) {
          removeFromDeck(cur.deck, card.i);
          target.push(clone(card));
        }
      }
      cur.turn = Number(ev.turn) || cur.turn;
      if (ev.dir) cur.direction = Number(ev.dir) === -1 ? -1 : 1;
      cur.hasDrawn = 0;
      movePlies.push(ply);
      const actualCard = ev.card || null;
      const actualLabel = cardLabel(actualCard)
        + (actualCard && actualCard.c === "w" ? ` → ${COLOR_NAME[ev.color] || ""}` : "");
      steps.push({
        ply,
        seat,
        kind: "play",
        actualLabel,
        evaluate() {
          const view = unoView(before, seat, seats);
          const d = AI.unoMove(view, REVIEW_LEVELS.uno, { seed: seedOf(row.game_id, ply) });
          if (!d) return null;
          if (d.type === "play") {
            const card = (view.hand || []).find((c) => c.i === d.cardId) || null;
            const aiLabel = card
              ? cardLabel(card) + (card.c === "w" ? ` → ${COLOR_NAME[d.color] || ""}` : "")
              : "（AI 建议的牌不在手牌里）";
            return {
              aiLabel,
              same: !!card && !!actualCard && card.i === actualCard.i,
              aiSource: "web/ai-core.js unoMove（只读调用）",
              aiLevel: REVIEW_LEVELS.uno
            };
          }
          return {
            aiLabel: d.type === "pass" ? "过牌" : "摸牌",
            same: false,
            aiSource: "web/ai-core.js unoMove（只读调用）",
            aiLevel: REVIEW_LEVELS.uno
          };
        }
      });
    } else if (ev.t === "draw") {
      if (ev.card) {
        removeFromDeck(cur.deck, ev.card.i);
        const hand = cur.hands[String(ev.seat)] || (cur.hands[String(ev.seat)] = []);
        hand.push(clone(ev.card));
      }
      cur.turn = Number(ev.turn) || cur.turn;
      cur.hasDrawn = ev.hasDrawn ? Number(ev.seat) : 0;
      movePlies.push(ply);
    } else if (ev.t === "pass") {
      cur.turn = Number(ev.turn) || cur.turn;
      cur.hasDrawn = 0;
      movePlies.push(ply);
    } else if (ev.t === "shuffle") {
      // 与服务端 reshuffle 同口径：弃牌堆只留顶上一张，其余洗回牌堆
      cur.deck = clone(ev.deck || []);
      cur.discard = cur.discard.slice(-1);
    } else if (ev.t === "uno") {
      cur.uno = Number(ev.seat) || 0;
    } else if (ev.t === "catch") {
      const hand = cur.hands[String(ev.victim)] || (cur.hands[String(ev.victim)] = []);
      for (const card of ev.cards || []) {
        removeFromDeck(cur.deck, card.i);
        hand.push(clone(card));
      }
    }
    states.push(clone(cur));
  }
  return { supported: true, steps, movePlies, totalPlies: events.length, names };
}

// ---- 飞行棋：replay_json = { initial: { seats:[{seat,name,faction}], pieces }, events } ----
// 合法走法与走法摘要按 ludo-room.js 的 legalMoves / moveSummary 只读复刻：
// 几何与规则全部来自 ludo-rules.js 的 stepPiece / progressOf（服务端判定用的同一份纯函数），
// 测试里用真实对局逐手核对「复刻的 from/to/effects 与服务端记录的事件完全一致」。
export function ludoLegalMoves(pieces, dice) {
  const out = [];
  (pieces || []).forEach((p, idx) => {
    if (!p || p.z === "home") return;
    if (p.z === "base") {
      if (Number(dice) === 6) out.push(idx);
      return;
    }
    out.push(idx);
  });
  return out;
}

export function ludoMoveSummary(piecesBySeat, factions, seats, seat, idx, dice) {
  const faction = Number(factions[String(seat)]) || 0;
  const pieces = piecesBySeat[String(seat)] || [];
  const from = clonePos(pieces[idx]);
  const walked = from.z === "base" ? null : stepPiece(from, faction, dice);
  const to = walked ? walked.pos : { z: "gate", i: 0 };
  const events = walked ? walked.events : [{ t: "takeoff" }];
  let capture = 0;
  let captureValue = 0;
  let risk = 0;
  let threatValue = 0;
  if (to.z === "track") {
    for (const other of seats) {
      if (other === seat) continue;
      const of = Number(factions[String(other)]) || 0;
      for (const op of piecesBySeat[String(other)] || []) {
        if (!op) continue;
        if (op.z === "track") {
          if (op.i === to.i) {
            capture++;
            captureValue += progressOf(op, of);
          }
          const dist = (to.i - op.i + TRACK.length) % TRACK.length;
          if (dist >= 1 && dist <= 6) risk += 1 / 6;
          const ahead = (op.i - to.i + TRACK.length) % TRACK.length;
          if (ahead >= 1 && ahead <= 6) threatValue += progressOf(op, of) / 6;
        } else if (op.z === "gate") {
          const dist = (to.i - STARTS[of] + TRACK.length) % TRACK.length;
          if (dist >= 0 && dist <= 5) risk += 1 / 6;
        }
      }
    }
    if (risk > 1) risk = 1;
  }
  return {
    idx, to, from, events,
    takeoff: from.z === "base",
    home: to.z === "home",
    lane: to.z === "lane",
    bounce: events.some((e) => e.t === "bounce"),
    entersLane: to.z === "lane" && from.z !== "lane",
    jump: events.some((e) => e.t === "jump"),
    truck: events.some((e) => e.t === "truck"),
    capture, captureValue, risk, threatValue,
    loss: progressOf(to, faction),
    progress: progressOf(to, faction) - progressOf(from, faction)
  };
}

function ludoSteps(row, replay) {
  const init = replay.initial || {};
  const seatInfo = Array.isArray(init.seats) ? init.seats : [];
  const seats = seatInfo.map((s) => Number(s.seat)).filter((n) => Number.isFinite(n));
  const events = Array.isArray(replay.events) ? replay.events : [];
  if (!seats.length) return { supported: false, reason: "回放数据里没有座位信息" };
  if (!events.length) return { supported: false, reason: "回放数据里没有操作事件" };
  if (!AI || typeof AI.ludoMove !== "function") {
    return { supported: false, reason: "飞行棋决策器未加载，无法给出 AI 建议" };
  }
  const factions = {};
  const names = {};
  for (const s of seatInfo) {
    factions[String(s.seat)] = Number(s.faction) || 0;
    names[String(s.seat)] = s.name || `座位 ${s.seat}`;
  }
  const cur = { pieces: clone(init.pieces || {}) };
  const states = [clone(cur)];
  const steps = [];
  const movePlies = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const before = states[i];
    const ply = i + 1;
    if (ev.t === "move" || ev.t === "takeoff") {
      const seat = Number(ev.seat);
      const dice = Number(ev.steps) || 0;
      const piece = Number(ev.piece);
      movePlies.push(ply);
      steps.push({
        ply,
        seat,
        kind: "ludo_move",
        actualLabel: pieceLabel(piece),
        dice,
        evaluate() {
          const pieces = before.pieces[String(seat)] || [];
          const legal = ludoLegalMoves(pieces, dice);
          if (!legal.length) return null;
          const choices = legal.map((idx) => ludoMoveSummary(before.pieces, factions, seats, seat, idx, dice));
          const opponents = seats.filter((n) => n !== seat).map((n) => {
            const list = before.pieces[String(n)] || [];
            return {
              seat: n,
              progress: list.reduce((sum, p) => sum + progressOf(p, factions[String(n)]), 0),
              home: list.filter((p) => p && p.z === "home").length
            };
          });
          const pick = AI.ludoMove({ moves: choices, opponents }, REVIEW_LEVELS.ludo, {
            seed: seedOf(row.game_id, ply)
          });
          if (!Number.isInteger(pick)) return null;
          return {
            aiLabel: pieceLabel(pick),
            same: pick === piece,
            aiSource: "web/ai-core.js ludoMove（只读调用）",
            aiLevel: REVIEW_LEVELS.ludo
          };
        }
      });
      const key = String(seat);
      if (!cur.pieces[key]) cur.pieces[key] = [];
      cur.pieces[key][piece] = clone(ev.to);
    } else if (ev.t === "capture") {
      const key = String(ev.victim);
      if (cur.pieces[key]) cur.pieces[key][Number(ev.piece)] = { z: "base", i: Number(ev.piece) };
    }
    states.push(clone(cur));
  }
  return { supported: true, steps, movePlies, totalPlies: events.length, names };
}

// ---- 中国象棋：games.moves = [[fromR, fromC, toR, toC], ...]，replay_json.moves 带中文记谱 ----
function chessSteps(row, replay) {
  const list = parseJsonArray(row.moves);
  if (!list.length) return { supported: false, reason: "这局没有可复盘的走子记录" };
  if (!AI || typeof AI.chessMove !== "function") {
    return { supported: false, reason: "象棋决策器未加载，无法给出 AI 建议" };
  }
  const notes = Array.isArray(replay.moves) ? replay.moves : [];
  let board = Chess.fenToBoard(Chess.INIT_FEN);
  let turn = Chess.RED;
  const steps = [];
  const movePlies = [];
  for (let i = 0; i < list.length; i++) {
    const mv = list[i];
    if (!Array.isArray(mv) || mv.length < 4) {
      return { supported: false, reason: "棋谱数据不完整，无法重建局面" };
    }
    const from = { r: Number(mv[0]), c: Number(mv[1]) };
    const to = { r: Number(mv[2]), c: Number(mv[3]) };
    const legal = Chess.findLegalMove(board, turn, from, to);
    if (!legal) return { supported: false, reason: "棋谱数据不完整，无法重建局面" };
    const before = board.map((line) => line.slice());
    const side = turn;                                  // 闭包捕获：turn 后面还会变
    const seat = side === Chess.RED ? 1 : 2;
    const label = (notes[i] && notes[i].notation) || Chess.notation(board, legal);
    board = Chess.applyMove(board, legal);
    const ply = i + 1;
    movePlies.push(ply);
    steps.push({
      ply,
      seat,
      kind: "move",
      actualLabel: label,
      captured: legal.captured ? 1 : 0,
      evaluate() {
        const pick = AI.chessMove(before, side, REVIEW_LEVELS.chess, {
          seed: seedOf(row.game_id, ply),
          timeMs: REVIEW_CHESS_TIME_MS,
          maxDepth: REVIEW_CHESS_MAX_DEPTH,
          maxNodes: 40000
        });
        if (!pick || !pick.from || !pick.to) return null;
        const m = Chess.findLegalMove(before, side, pick.from, pick.to);
        const aiLabel = m
          ? Chess.notation(before, m)
          : `(${pick.from.r + 1},${pick.from.c + 1})→(${pick.to.r + 1},${pick.to.c + 1})`;
        return {
          aiLabel,
          same: pick.from.r === from.r && pick.from.c === from.c
            && pick.to.r === to.r && pick.to.c === to.c,
          aiSource: "web/ai-core.js chessMove（只读调用）",
          aiLevel: REVIEW_LEVELS.chess
        };
      }
    });
    turn = Chess.other(turn);
  }
  return { supported: true, steps, movePlies, totalPlies: list.length };
}

// ---- 俄罗斯方块：replay_json = { bags:{1,2}, ops:{1,2}, locks:[...], result } ----
// 步号 = 服务端每锁定一块 +1（与 game_odds 的 ply 对齐）；每一步用落库的 bags + ops 重演，
// 拿到「锁定前局面 + 当时手里的块」，再只读调用 worker/tetris-ai.js 给一个建议落点。
function tetrisSteps(row, replay) {
  const bags = (replay && replay.bags) || {};
  const ops = (replay && replay.ops) || {};
  const locks = Array.isArray(replay && replay.locks) ? replay.locks : [];
  if (!locks.length) return { supported: false, reason: "这局没有可复盘的锁定记录" };

  const traces = {};
  for (const seat of [1, 2]) {
    const list = Array.isArray(ops[String(seat)]) ? ops[String(seat)] : [];
    const bagList = Array.isArray(bags[String(seat)]) ? bags[String(seat)] : [];
    traces[seat] = Tetris.replayBoard(bagList, list, { trace: true }).trace || [];
  }
  // 每侧第 k 次锁定 ↔ 该侧 trace 里第 k 条 lock/place/harddrop
  const cursor = { 1: 0, 2: 0 };
  const steps = [];
  const movePlies = [];
  const names = {};
  for (const lk of locks) {
    const seat = Number(lk && lk.seat) || 0;
    if (seat !== 1 && seat !== 2) continue;
    const trace = traces[seat];
    let entry = null;
    while (cursor[seat] < trace.length) {
      const e = trace[cursor[seat]++];
      const kind = String((e && e.op && e.op.type) || "");
      if (kind === "lock" || kind === "place" || kind === "harddrop" || kind === "bot") { entry = e; break; }
    }
    if (!entry || !entry.before || !entry.before.cur) continue;
    const ply = Number(lk.ply) || (steps.length + 1);
    const piece = entry.before.cur;
    const before = entry.before.board;
    const label = `${piece.type} 块落在第 ${piece.x + 1} 列`
      + (lk.cleared > 0 ? `，消 ${lk.cleared} 行` : "")
      + (lk.tspin ? "（T-Spin）" : "");
    movePlies.push(ply);
    steps.push({
      ply,
      seat,
      kind: "lock",
      actualLabel: label,
      captured: Number(lk.cleared) || 0,
      evaluate() {
        const pick = choosePlacement(before, piece.type, REVIEW_LEVELS.tetris, seededRand(seedOf(row.game_id, ply)));
        if (!pick) return null;
        const same = Number(pick.x) === Number(piece.x) && Number(pick.rot) === Number(piece.rot);
        return {
          aiLabel: `${piece.type} 块落在第 ${pick.x + 1} 列（旋转 ${pick.rot}）`,
          same,
          aiSource: "worker/tetris-ai.js choosePlacement（只读调用）",
          aiLevel: REVIEW_LEVELS.tetris
        };
      }
    });
  }
  if (!steps.length) return { supported: false, reason: "回放数据不完整，无法重建局面" };
  return { supported: true, steps, movePlies, totalPlies: steps.length, names };
}

// ---- 斗地主：replay_json = { hands, bottom, bids, plays:[{seat,cards,type}], result } ----
// 步号 = plays 的序号（与 game_odds 的 ply 对齐）；每一步用同一个规则引擎重判牌型，
// AI 建议只读调用 worker/doudizhu-rules.js 的 choosePlay（复盘时三家手牌全部可见）。
function doudizhuSteps(row, replay) {
  const plays = Array.isArray(replay && replay.plays) ? replay.plays : [];
  if (!plays.length) return { supported: false, reason: "这局没有可复盘的出牌记录" };
  const deckById = new Map();
  for (const id of [...Object.values(replay.hands || {}).flat(), ...(replay.bottom || [])]) {
    const m = String(id).match(/^(\d+)/);
    if (!m) continue;
    const rank = Number(m[1]);
    deckById.set(String(id), { id: String(id), rank, suit: String(id).includes("JOKER") ? "" : String(id).slice(String(rank).length) });
  }
  const hands = {};
  for (const seat of [1, 2, 3]) {
    hands[seat] = (replay.hands && replay.hands[String(seat)] ? replay.hands[String(seat)] : [])
      .map((id) => deckById.get(String(id))).filter(Boolean);
  }
  const landlord = Number(replay.result && replay.result.landlord) || 0;
  // replay.hands 存的是发牌时 17 张，出牌阶段开始前地主拿走 3 张底牌（20 张）
  if (landlord && hands[landlord] && Array.isArray(replay.bottom)) {
    const bottomCards = replay.bottom.map((id) => deckById.get(String(id))).filter(Boolean);
    hands[landlord] = Ddz.sortHand([...hands[landlord], ...bottomCards]);
  }
  const steps = [];
  const movePlies = [];
  let lastPlayInfo = null;
  let lastPlaySeat = 0;
  let passRun = 0;
  for (let i = 0; i < plays.length; i++) {
    const p = plays[i];
    const seat = Number(p.seat) || 0;
    if (!seat || !hands[seat]) continue;
    const cards = (p.cards || []).map((id) => deckById.get(String(id))).filter(Boolean);
    const before = hands[seat].slice();
    const prevInfoAtStep = lastPlayInfo;
    const prevSeatAtStep = lastPlaySeat;
    const remainAtStep = { 1: hands[1].length, 2: hands[2].length, 3: hands[3].length };
    if (p.type === "pass" || !cards.length) {
      passRun += 1;
      if (passRun >= 2) {
        lastPlayInfo = null;
        lastPlaySeat = 0;
        passRun = 0;
      }
    } else {
      hands[seat] = Ddz.removeCards(hands[seat], cards);
      lastPlayInfo = Ddz.analyze(cards);
      lastPlaySeat = seat;
      passRun = 0;
    }
    const ply = i + 1;
    movePlies.push(ply);
    const label = p.type === "pass"
      ? "不出"
      : `${Ddz.TYPE_LABEL[p.type] || p.type}（${cards.map((c) => Ddz.cardLabel(c)).join(" ")}）`;
    const oddsSeat = landlord ? (seat === landlord ? 1 : 2) : seat;
    steps.push({
      ply,
      seat,
      oddsSeat,
      kind: p.type === "pass" ? "pass" : "play",
      actualLabel: label,
      captured: 0,
      evaluate() {
        const pick = Ddz.choosePlay(before, prevInfoAtStep, {
          level: REVIEW_LEVELS.doudizhu, mySeat: seat, isLandlord: seat === landlord,
          teammateSeat: seat === landlord ? 0 : [1, 2, 3].find((n) => n !== landlord && n !== seat),
          lastSeat: prevSeatAtStep, remain: remainAtStep
        });
        if (!pick) {
          if (p.type === "pass") {
            return {
              aiLabel: "不出",
              same: true,
              aiSource: "worker/doudizhu-rules.js choosePlay（只读调用）",
              aiLevel: REVIEW_LEVELS.doudizhu
            };
          }
          return null;
        }
        const pickInfo = Ddz.analyze(pick);
        return {
          aiLabel: `${(pickInfo && Ddz.TYPE_LABEL[pickInfo.type]) || "出牌"}（${pick.map((c) => Ddz.cardLabel(c)).join(" ")}）`,
          same: pick.length === cards.length && pick.every((c, k) => c.id === cards[k].id),
          aiSource: "worker/doudizhu-rules.js choosePlay（只读调用）",
          aiLevel: REVIEW_LEVELS.doudizhu
        };
      },
      _cards: cards
    });
  }
  if (!steps.length) return { supported: false, reason: "回放数据不完整，无法重建牌局" };
  const names = {};
  const sc = parseJsonArray(row.score_json);
  for (const r of sc) {
    if (r && r.seat) names[String(r.seat)] = `${r.isLandlord ? "地主" : "农民"}（${r.name || ("座位 " + r.seat)}）`;
  }
  return { supported: true, steps, movePlies, totalPlies: steps.length, names, landlord };
}

// ===================================================================
// T0 事件对齐：把服务端事件挂到步号上
//  - 第 k 条 move 事件 ↔ movePlies[k]（四款都是"每个动作一条 move 事件"）
//  - 其余事件（capture / go_capture / four / open_four / home / truck / penalty …）
//    挂在同一 actor 最近的那一步上（服务端就是在那个动作里连续发出来的）
// ===================================================================
export function alignEvents(t0Events, movePlies, steps) {
  const byPly = new Map();
  const lastPlyByActor = new Map();
  const seatByPly = new Map((steps || []).map((s) => [s.ply, s.seat]));
  let k = 0;
  let matched = 0;
  let mismatched = 0;
  for (const e of t0Events || []) {
    const type = String(e.event_type || "");
    const actor = String(e.actor_user_id || "");
    if (type === "move" && k < movePlies.length) {
      const ply = movePlies[k++];
      if (!byPly.has(ply)) byPly.set(ply, []);
      byPly.get(ply).push(e);
      lastPlyByActor.set(actor, ply);
      // 交叉核对：payload 里的 moveCount（gomoku / go）应等于步号
      const mc = e.payload && Number(e.payload.moveCount);
      if (Number.isFinite(mc) && mc > 0) {
        if (mc === ply) matched++;
        else mismatched++;
      }
      continue;
    }
    // 新游戏（俄罗斯方块 / 斗地主）不发 "move"，直接带 payload.ply，按 ply 精确对齐
    const explicitPly = e.payload && Number(e.payload.ply);
    if (Number.isFinite(explicitPly) && explicitPly > 0 && seatByPly.has(explicitPly)) {
      if (!byPly.has(explicitPly)) byPly.set(explicitPly, []);
      byPly.get(explicitPly).push(e);
      if (actor) lastPlyByActor.set(actor, explicitPly);
      continue;
    }
    const ply = lastPlyByActor.get(actor);
    if (ply === undefined) continue;
    if (!byPly.has(ply)) byPly.set(ply, []);
    byPly.get(ply).push(e);
  }
  return { byPly, matched, mismatched, seatByPly };
}

// ===================================================================
// 关键手选取（纯函数，测试直接断言）
// 规则：候选 = |delta| ≥ REVIEW_MIN_DELTA 或 带 T0 大事件的决策步；
//       排序 = |delta| + 大事件加权，降序（步号升序兜底）；取前 N 个。
// ===================================================================
export function selectKeyMoves(steps, oddsRows, opts = {}) {
  const max = Number.isFinite(opts.max) ? Math.max(1, Math.trunc(opts.max)) : REVIEW_MAX_KEY_MOVES;
  const minDelta = Number.isFinite(opts.minDelta) ? opts.minDelta : REVIEW_MIN_DELTA;
  const bonus = Number.isFinite(opts.bonus) ? opts.bonus : REVIEW_BIG_EVENT_BONUS;
  const byKey = new Map();
  for (const r of oddsRows || []) byKey.set(`${Number(r.ply) || 0}:${Number(r.seat) || 0}`, r);
  const cands = [];
  for (const s of steps || []) {
    const oSeat = Number(s.oddsSeat || s.seat) || 0;
    const row = byKey.get(`${s.ply}:${oSeat}`);
    const delta = row ? Math.abs(Number(row.delta) || 0) : 0;
    const bigs = (s.events || []).map((e) => String(e.event_type || ""))
      .filter((t) => REVIEW_BIG_EVENTS.has(t));
    if (delta < minDelta && !bigs.length) continue;
    cands.push({ step: s, delta, bigs, score: delta + (bigs.length ? bonus : 0) });
  }
  cands.sort((a, b) => (b.score - a.score) || (a.step.ply - b.step.ply));
  return cands.slice(0, max);
}

// ===================================================================
// 双方优劣区间（纯函数）：每一步取估算胜率最高的座位，合并成连续区间
// ===================================================================
export function advantageRanges(oddsRows) {
  const byPly = new Map();
  for (const r of oddsRows || []) {
    const ply = Number(r.ply) || 0;
    if (!byPly.has(ply)) byPly.set(ply, []);
    byPly.get(ply).push(r);
  }
  const plies = [...byPly.keys()].sort((a, b) => a - b);
  const out = [];
  let cur = null;
  for (const ply of plies) {
    const list = byPly.get(ply);
    let best = list[0];
    for (const r of list) if (Number(r.win_prob) > Number(best.win_prob)) best = r;
    const seat = Number(best.seat) || 0;
    const p = Number(best.win_prob) || 0;
    if (cur && cur.seat === seat && ply === cur.to + 1) {
      cur.to = ply;
      cur.sum += p;
      cur.n += 1;
    } else {
      cur = { seat, from: ply, to: ply, sum: p, n: 1 };
      out.push(cur);
    }
  }
  return out.map((c) => ({
    seat: c.seat, from: c.from, to: c.to, avg: c.sum / c.n
  }));
}

// ===================================================================
// 评价文案（措辞一律「倾向 / 建议」，数字只来自 T6 与真实 AI 调用）
// ===================================================================
export function buildComment(key) {
  const head = `第 ${key.ply} 手（${key.seatName}）`;
  const parts = [];
  const ev = key.evidence || {};
  const hasOdds = ev.winBefore !== null && ev.winBefore !== undefined
    && ev.winAfter !== null && ev.winAfter !== undefined;
  if (key.ai) {
    if (key.ai.same) parts.push(`AI 首选与实际一致（${key.action}）`);
    else parts.push(`AI 首选是 ${key.ai.aiLabel}，实际走 ${key.action}`);
  } else {
    parts.push(`这一步实际走 ${key.action}（这一步没有拿到 AI 建议）`);
  }
  if (hasOdds) {
    const method = ev.method ? `方法 ${ev.method}${ev.degraded ? "（已降级）" : ""}，` : "";
    parts.push(`这步之后服务端估计胜率从 ${fmtPct(ev.winBefore)} 变为 ${fmtPct(ev.winAfter)}（${method}估算）`);
  }
  const cap = key.captured || 0;
  const capEvent = (ev.events || []).some((e) => e.type === "go_capture" || e.type === "capture");
  if ((cap > 0 || capEvent) && hasOdds) {
    const word = key.game === "go" ? "提子" : key.game === "tetris" ? "消行" : "吃子";
    parts.push(`这次${word}让局面评分（服务端估计胜率）从 ${fmtPct(ev.winBefore)} 变为 ${fmtPct(ev.winAfter)}`);
  }
  let tail;
  if (key.ai && !key.ai.same) {
    tail = "建议复盘时对比这两个点；AI 建议仅供参考。";
  } else if (key.ai && key.ai.same && hasOdds && Number(ev.delta) < 0) {
    tail = "倾向认为这里还有更稳的下法。";
  } else if (key.ai && key.ai.same) {
    tail = "倾向认为这一手与 AI 建议一致。";
  } else {
    tail = "这一步只提供胜率变化，暂不给 AI 对比。";
  }
  return `${head}：${parts.join("；")}。${tail}`;
}

export function buildSummary(info) {
  const bits = [];
  bits.push(`本局共评估 ${info.evaluated} 个关键手（上限 ${info.maxKeyMoves} 个${info.truncated ? "，因 AI 预算用尽提前收尾" : ""}）`);
  if (info.biggest) {
    bits.push(`估算胜率波动最大的一步是第 ${info.biggest.ply} 手（${info.biggest.seatName}，${fmtDelta(info.biggest.delta)}）`);
  }
  if (info.ranges && info.ranges.length) {
    // ply=0 是开局局面，只用来当基线，不参与"占优区间"的挑选
    const pool = info.ranges.filter((r) => r.to >= 1);
    if (pool.length) {
      const top = pool.slice().sort((a, b) => (b.to - b.from) - (a.to - a.from))[0];
      bits.push(`第 ${top.from}–${top.to} 步由${top.name}占优（估算均值 ${fmtPct(top.avg)}）`);
    }
  } else {
    bits.push("这局没有可用的胜率曲线");
  }
  if (info.winnerText) bits.push(info.winnerText);
  return bits.join("；") + "。以上均为轻量估算，仅供复盘参考。";
}

// ===================================================================
// 主流程：读库 → 重建 → 对齐 → 选关键手 → 只读调用 AI → 组装报告
// ===================================================================
export async function buildReview(db, row, opts = {}) {
  const t0 = nowMs();
  const gameId = String(row.game_id || "");
  const game = String(row.game || "");
  const base = {
    game_id: gameId,
    game,
    note: REVIEW_NOTE,
    aiNote: REVIEW_AI_NOTE,
    maxKeyMoves: REVIEW_MAX_KEY_MOVES,
    minDelta: REVIEW_MIN_DELTA,
    aiBudgetMs: REVIEW_AI_BUDGET_MS
  };

  const replay = parseObject(row.replay_json) || {};
  let built = null;
  if (game === "gomoku") built = gomokuSteps(row);
  else if (game === "go") built = goSteps(row, replay);
  else if (game === "uno") built = unoSteps(row, replay);
  else if (game === "ludo") built = ludoSteps(row, replay);
  else if (game === "chess") built = chessSteps(row, replay);
  else if (game === "tetris") built = tetrisSteps(row, replay);
  else if (game === "doudizhu") built = doudizhuSteps(row, replay);
  else {
    return {
      ...base,
      status: REVIEW_STATUS.UNSUPPORTED,
      reason: "这款游戏不在复盘教练的范围内（只支持五子棋 / 围棋 / UNO / 飞行棋 / 中国象棋 / 俄罗斯方块 / 斗地主）",
      keys: [], ranges: [], summary: "", evaluated: 0, aiCalls: 0, truncated: false,
      computeMs: Math.max(0, nowMs() - t0)
    };
  }
  if (!built.supported) {
    return {
      ...base,
      status: REVIEW_STATUS.UNSUPPORTED,
      reason: built.reason || "这局没有可用于复盘的数据",
      keys: [], ranges: [], summary: "", evaluated: 0, aiCalls: 0, truncated: false,
      computeMs: Math.max(0, nowMs() - t0)
    };
  }

  const [{ results: oddsRaw }, { results: eventsRaw }] = await Promise.all([
    db.prepare(
      `SELECT ply, seat, win_prob, delta, method, compute_ms, position_hash, computed_at
         FROM game_odds WHERE game_id = ? ORDER BY ply ASC, seat ASC LIMIT ?`
    ).bind(gameId, MAX_ODDS_ROWS).all(),
    db.prepare(
      `SELECT id, seq, actor_user_id, actor_name, event_type, payload_json
         FROM game_events WHERE game_id = ? ORDER BY seq ASC, id ASC LIMIT ?`
    ).bind(gameId, REVIEW_MAX_EVENTS).all()
  ]);

  const odds = (oddsRaw || []).map((r) => ({
    ply: Number(r.ply) || 0,
    seat: Number(r.seat) || 0,
    win_prob: Number(r.win_prob),
    delta: Number(r.delta),
    method: String(r.method || ""),
    compute_ms: Number(r.compute_ms) || 0
  }));
  const t0Events = (eventsRaw || []).map((r) => ({
    id: Number(r.id) || 0,
    seq: Number(r.seq) || 0,
    actor_user_id: String(r.actor_user_id || ""),
    actor_name: String(r.actor_name || ""),
    event_type: String(r.event_type || ""),
    payload: parseObject(r.payload_json) || {}
  }));

  const aligned = alignEvents(t0Events, built.movePlies, built.steps);
  for (const s of built.steps) s.events = aligned.byPly.get(s.ply) || [];

  // 座位名：五子棋 / 围棋用 games 的 black_name / white_name；象棋用红 / 黑；UNO / 飞行棋用回放里的座位名
  const nameOf = (seat) => {
    if (game === "gomoku" || game === "go") {
      const n = Number(seat) === 2 ? row.white_name : row.black_name;
      return `${Number(seat) === 2 ? "白" : "黑"}方${n ? "（" + n + "）" : ""}`;
    }
    if (game === "chess") {
      const n = Number(seat) === 2 ? row.white_name : row.black_name;
      return `${Number(seat) === 2 ? "黑" : "红"}方${n ? "（" + n + "）" : ""}`;
    }
    if (game === "tetris") {
      const n = Number(seat) === 2 ? row.white_name : row.black_name;
      return `${Number(seat) === 2 ? "2 号位" : "1 号位"}${n ? "（" + n + "）" : ""}`;
    }
    return (built.names && built.names[String(seat)]) || `座位 ${seat}`;
  };

  const selected = selectKeyMoves(built.steps, odds, opts);
  const oddsByKey = new Map(odds.map((r) => [`${r.ply}:${r.seat}`, r]));
  const keys = [];
  let aiCalls = 0;
  let truncated = false;
  let biggest = null;
  const budget = Number.isFinite(opts.budgetMs) ? opts.budgetMs : REVIEW_AI_BUDGET_MS;

  for (const cand of selected) {
    const step = cand.step;
    if (nowMs() - t0 > budget) {
      truncated = true;
      console.error(`[review] AI 预算用尽，提前收尾：${gameId} 已评估 ${keys.length} 个关键手`);
      break;
    }
    const oSeat = Number(step.oddsSeat || step.seat) || 0;
    const before = oddsByKey.get(`${step.ply - 1}:${oSeat}`) || null;
    const after = oddsByKey.get(`${step.ply}:${oSeat}`) || null;
    let ai = null;
    try {
      ai = step.evaluate();
      if (ai) aiCalls++;
    } catch (e) {
      console.error("[review] AI 只读调用失败", gameId, step.ply, (e && e.message) || e);
      ai = null;
    }
    const key = {
      ply: step.ply,
      seat: step.seat,
      seatName: nameOf(step.seat),
      game,
      kind: step.kind,
      action: step.actualLabel,
      captured: step.captured || 0,
      ai,
      evidence: {
        source: "T6 game_odds（服务端估算）" + (ai ? " + AI 只读调用" : ""),
        winBefore: before ? before.win_prob : null,
        winAfter: after ? after.win_prob : null,
        delta: after ? after.delta : null,
        method: after ? after.method : "",
        degraded: after ? DEGRADED_METHODS.has(after.method) : false,
        computeMs: after ? after.compute_ms : 0,
        events: (step.events || []).map((e) => ({ type: e.event_type, actor: e.actor_name }))
      }
    };
    key.comment = buildComment(key);
    keys.push(key);
    const absDelta = Math.abs(Number(key.evidence.delta) || 0);
    if (!biggest || absDelta > Math.abs(Number(biggest.delta) || 0)) {
      biggest = { ply: key.ply, seatName: key.seatName, delta: key.evidence.delta || 0 };
    }
  }

  const rangeNameOf = (seat) => {
    if (game === "doudizhu") return Number(seat) === 1 ? "地主方" : "农民方";
    return nameOf(seat);
  };
  const ranges = advantageRanges(odds).map((r) => ({ ...r, name: rangeNameOf(r.seat) }));
  const maxPly = odds.length ? Math.max(...odds.map((r) => r.ply)) : 0;
  const oddsComplete = maxPly >= built.totalPlies;
  let winnerText = "";
  if (game === "gomoku" || game === "go" || game === "chess" || game === "tetris") {
    const w = Number(row.winner) || 0;
    if (w === 1 || w === 2) winnerText = `终局由${nameOf(w)}取胜`;
    else if (w === 3 || w === 0) winnerText = "终局为和棋";
  } else if (Number(row.winner) > 0) {
    winnerText = `终局由${nameOf(Number(row.winner))}取胜`;
  }

  const status = keys.length ? REVIEW_STATUS.OK : REVIEW_STATUS.EMPTY;
  const eventCounts = {};
  for (const e of t0Events) eventCounts[e.event_type] = (eventCounts[e.event_type] || 0) + 1;

  const payload = {
    ...base,
    status,
    reason: keys.length ? "" : "这局没有达到关键手阈值的步（胜率变化都小于 2%，也没有 T0 大事件）",
    evaluated: keys.length,
    aiCalls,
    truncated,
    totalPlies: built.totalPlies,
    oddsRows: odds.length,
    oddsComplete,
    eventCounts,
    eventAlign: { matched: aligned.matched, mismatched: aligned.mismatched },
    winnerText,
    keys,
    ranges,
    summary: buildSummary({
      evaluated: keys.length,
      maxKeyMoves: REVIEW_MAX_KEY_MOVES,
      truncated,
      biggest,
      ranges,
      winnerText
    }),
    computeMs: Math.max(0, nowMs() - t0)
  };
  return payload;
}

// ===================================================================
// 查询 API：/api/review?game_id=...（预计算 + 缓存）
// ===================================================================
// 并发合并与短时内存缓存（避免未写满胜率的对局被反复并发重算 AI 复盘）
const _inFlightReviews = new Map();
const _partialReviewCache = new Map(); // gameId -> { at, payload }
const PARTIAL_REVIEW_TTL_MS = 30 * 1000;

export async function handleReview(pathname, request, env) {
  if (pathname !== "/api/review") return null;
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
  if (!REVIEW_GAME_ID_RE.test(gameId)) return json({ error: "对局编号格式不正确" }, 400);

  const row = await db.prepare(
    `SELECT game_id, game, black_user_id, white_user_id, black_name, white_name,
            winner, reason, move_count, moves, players_json, score_json, replay_json
       FROM games WHERE game_id = ?`
  ).bind(gameId).first();
  if (!row) return json({ error: "对局不存在" }, 404);
  const participants = parseJsonArray(row.players_json);
  const isParticipant = row.black_user_id === user.userId
    || row.white_user_id === user.userId
    || participants.includes(user.userId);
  if (!isParticipant) return json({ error: "只能复盘自己参与的对局" }, 403);

  // 缓存命中：同一局只算一次（回放页反复打开 / 播放都不会重复跑 AI）
  try {
    const cachedRow = await db.prepare(
      "SELECT payload_json, created_at FROM game_reviews WHERE game_id = ?"
    ).bind(gameId).first();
    const cached = cachedRow ? parseObject(cachedRow.payload_json) : null;
    if (cached && cached.game_id === gameId) {
      return json({ ...cached, cached: true, createdAt: Number(cachedRow.created_at) || 0 });
    }
  } catch (e) {
    console.error("[review] 读取缓存失败", gameId, (e && e.message) || e);
  }

  const now = Date.now();
  const partialHit = _partialReviewCache.get(gameId);
  if (partialHit && now - partialHit.at < PARTIAL_REVIEW_TTL_MS) {
    return json({ ...partialHit.payload, cached: true, createdAt: partialHit.at });
  }

  let job = _inFlightReviews.get(gameId);
  if (!job) {
    job = (async () => {
      const payload = await buildReview(db, row);
      if (payload.oddsComplete || payload.status === REVIEW_STATUS.UNSUPPORTED) {
        try {
          await db.prepare(REVIEW_INSERT_SQL).bind(
            gameId, String(row.game || ""), payload.status, payload.evaluated || 0,
            payload.aiCalls || 0, payload.computeMs || 0, JSON.stringify(payload), Date.now()
          ).run();
        } catch (e) {
          console.error("[review] 写入缓存失败", gameId, (e && e.message) || e);
        }
        _partialReviewCache.delete(gameId);
      } else {
        if (_partialReviewCache.size >= 64) _partialReviewCache.clear();
        _partialReviewCache.set(gameId, { at: Date.now(), payload });
      }
      return payload;
    })();
    _inFlightReviews.set(gameId, job);
    job.finally(() => {
      if (_inFlightReviews.get(gameId) === job) _inFlightReviews.delete(gameId);
    });
  }
  const payload = await job;
  return json({ ...payload, cached: false, createdAt: Date.now() });
}
