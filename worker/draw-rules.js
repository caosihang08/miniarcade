// 你画我猜规则引擎：纯函数、无副作用、不依赖 Durable Object / D1 / 系统时钟。
// 词库来自 worker/draw-words.js（纯数据文件，只被 Worker import、随 bundle 打包，
// 刻意不放 web/：静态资源目录里的文件都能被边缘直接下载，拿到词库 = 猜词作弊）。
//
// 铁律：
//  - 答案是否正确**只在服务端**判定（这里是唯一判定入口）；前端只做展示与输入。
//  - 回合超时由服务端 onTimer()（alarm 驱动）推进，不依赖客户端请求；
//    服务端下发 startedAt + roundDuration，客户端据此算剩余时间，不靠本地倒计时。
//  - 不做模糊编辑距离匹配：只认「完全一致 / 别名表 / 词根 / 包含关系」，避免误判。
//  - 时间一律由调用方传进来（payload.now），本模块不读系统时钟，保证可复现。
import "./draw-words.js";
import { screenMessage, MESSAGE_MAX_LEN } from "./moderation.js";

const bank = () => globalThis.MiniArcadeDrawWords;

// ===== 回合状态机 =====
export const PHASES = {
  WAITING: "waiting",   // 等人 / 等房主开局
  DRAWING: "drawing",   // 回合开始：题目只下发给画者，画者开始作画
  GUESSING: "guessing", // 开放猜词
  JUDGING: "judging",   // 服务端权威结算本回合（有人猜对 / 全员猜对 / 超时 / 作废）
  RESULT: "result"      // 揭晓答案与得分，随后进入下一轮
};
export const PHASE_ORDER = [PHASES.WAITING, PHASES.DRAWING, PHASES.GUESSING, PHASES.JUDGING, PHASES.RESULT];

// 合法转移表：阶段 → { 动作: 下一阶段 }。guess 是 guessing 上的自转移（猜错不结束回合）。
export const TRANSITIONS = {
  [PHASES.WAITING]: { start: PHASES.DRAWING },
  [PHASES.DRAWING]: { open: PHASES.GUESSING, timeout: PHASES.JUDGING, abort: PHASES.JUDGING },
  [PHASES.GUESSING]: {
    guess: PHASES.GUESSING,
    judge: PHASES.JUDGING,
    timeout: PHASES.JUDGING,
    abort: PHASES.JUDGING
  },
  [PHASES.JUDGING]: { settle: PHASES.RESULT },
  [PHASES.RESULT]: { next: PHASES.DRAWING, finish: PHASES.WAITING }
};

// ===== 计时与输入上限 =====
export const ROUND_DURATION_MS = 60 * 1000;   // 单回合时长（服务端下发 roundDuration）
export const RESULT_DURATION_MS = 5 * 1000;   // 结果展示时长
export const MAX_GUESS_LEN = 20;              // 猜词长度上限（字符数）
// 只接受中文 / 英文 / 数字（允许词内空格与连字符，如 "Harry Potter" / "Spider-Man"；其余标点与符号一律拒绝）
const GUESS_CLEAN_RE = /^[\u4e00-\u9fffA-Za-z0-9 -]+$/;
const ZERO_WIDTH_RE = /[\u200b-\u200f\u2028\u2029\ufeff]/g;

export const VERDICT = { CORRECT: "correct", CLOSE: "close", WRONG: "wrong" };

// ===== 计分常量 =====
export const SCORE = {
  GUESS_FIRST: 100,        // 第一个猜对的基础分
  GUESS_STEP: 20,          // 之后每多一个人猜对，递减这么多
  GUESS_MIN: 40,           // 递减下限（再多人猜对也不低于它）
  TIME_BONUS_MAX: 20,      // 剩余时间奖励上限（越快猜对越高）
  DRAWER_PER_CORRECT: 30,  // 画者：本回合每有人猜对
  DRAWER_ALL_BONUS: 50,    // 画者：本回合猜者全部猜对
  ROUND_CAP: 300,          // 单回合得分上限（防刷）
  DAILY_CAP: 1500          // 每日得分上限（防刷）
};

// ===== 答案判定 =====

// 归一化：NFKC（全角折半角）→ 去零宽字符 → 去空白 / 标点 / 符号 → 小写
// 非字符串 / 非数字一律归一为空串（防止对象、数组、布尔被当成答案的一部分）
export function normalizeGuess(text) {
  if (typeof text !== "string" && typeof text !== "number") return "";
  return bank().fold(text);
}

// 受限输入校验（服务端第一道门）：长度 ≤ 20、只允许中文 / 英文 / 数字（词内可含空格）
// 返回 { ok, reason, text }；text 是归一化后的结果，reason ∈ "" | empty | too_long | bad_chars
export function validateGuess(raw) {
  const cleaned = String(raw == null ? "" : raw)
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "")
    .trim();
  if (!cleaned) return { ok: false, reason: "empty", text: "" };
  if ([...cleaned].length > MAX_GUESS_LEN) return { ok: false, reason: "too_long", text: "" };
  if (!GUESS_CLEAN_RE.test(cleaned)) return { ok: false, reason: "bad_chars", text: "" };
  const text = normalizeGuess(cleaned);
  if (!text) return { ok: false, reason: "empty", text: "" };
  return { ok: true, reason: "", text };
}

// 三档判定：正确 / 接近 / 错误。
//  - 正确：归一化后与答案完全一致，或命中词库 aliases 表里的别名
//  - 接近：命中词库 roots 表里的词根，或与答案是包含关系（长度都 ≥ 2）——不做编辑距离
//  - 错误：其余
// opts 可传 { entry }（词条）或 { aliases, roots }；不传时按答案去词库查。
export function judgeGuess(guess, answer, opts = {}) {
  const g = normalizeGuess(guess);
  const a = normalizeGuess(answer);
  if (!g || !a) return { verdict: VERDICT.WRONG, reason: "empty", hint: "" };

  const entry = (opts && opts.entry) || bank().entryOf(answer) || null;
  const aliases = [...((opts && opts.aliases) || []), ...(entry ? entry.aliases : [])].map(normalizeGuess);
  const roots = [...((opts && opts.roots) || []), ...(entry ? entry.roots : [])].map(normalizeGuess);

  if (g === a) return { verdict: VERDICT.CORRECT, reason: "exact", hint: "" };
  if (aliases.includes(g)) return { verdict: VERDICT.CORRECT, reason: "alias", hint: "" };
  if (roots.includes(g)) return { verdict: VERDICT.CLOSE, reason: "root", hint: "很接近了" };
  // 限制 g.includes(a) 仅在长度接近（差 ≤ 2）时判接近，杜绝把 10 个候选词拼进一条 20 字猜词套答案
  if (g.length >= 2 && a.length >= 2 && (a.includes(g) || (g.includes(a) && g.length <= a.length + 2))) {
    return { verdict: VERDICT.CLOSE, reason: "contains", hint: "方向对了，再想想" };
  }
  return { verdict: VERDICT.WRONG, reason: "miss", hint: "" };
}

// ===== 出题 =====

function hashSeed(seed) {
  const s = String(seed == null ? "" : seed);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// 按 seed 从词库确定性选词；category 为空 / 未知时从全库选。
// opts.exclude：本次要排除的词（避免同一局重复出题）。
export function pickWord(seed, category, opts = {}) {
  const b = bank();
  const key = String(category || "").trim();
  const pool = key && b.BY_CATEGORY[key] ? b.BY_CATEGORY[key] : b.WORDS;
  const exclude = new Set((opts.exclude || []).map(normalizeGuess));
  const candidates = pool.filter((e) => !exclude.has(normalizeGuess(e.word)));
  const list = candidates.length ? candidates : pool;
  const index = hashSeed(seed) % list.length;
  const entry = list[index];
  return {
    word: entry.word,
    category: entry.category,
    categoryLabel: b.categoryLabel(entry.category),
    aliases: entry.aliases.slice(),
    roots: entry.roots.slice(),
    length: [...entry.word].length,
    index,
    poolSize: list.length
  };
}

// 给猜者的提示：只有分类与字数，**绝不含答案**。
export function publicHint(word) {
  const b = bank();
  const entry = (word && typeof word === "object" && word.word) ? word : b.entryOf(word);
  if (!entry) return { category: "", categoryLabel: "", length: 0 };
  return {
    category: entry.category,
    categoryLabel: b.categoryLabel(entry.category),
    length: [...entry.word].length
  };
}

// ===== 回合状态机 =====

function blankRound() {
  return {
    phase: PHASES.WAITING,
    roundIndex: 0,
    drawerSeat: 0,
    drawerOrder: [],
    word: "",            // 答案：只在服务端保存，下发时按座位过滤
    category: "",
    categoryLabel: "",
    wordLen: 0,          // 给猜者的字数提示
    startedAt: 0,        // 本回合开始时间戳（服务端下发）
    roundDuration: 0,    // 本回合时长（服务端下发）
    endedAt: 0,
    reason: "",          // guessed | all_guessed | timeout | abort
    correctSeats: [],    // 本回合猜对的座位（按猜对先后）
    guesses: [],         // 本回合猜词记录 [{ seat, text, verdict, at }]
    scores: {}           // 各座位累计分
  };
}

// 轮流当画者：order 里当前画者的下一位（到头回到第一位）
export function nextDrawerSeat(order, current) {
  const list = Array.isArray(order) ? order.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (!list.length) return 0;
  const i = list.indexOf(Number(current));
  return list[(i + 1) % list.length];
}

function startRound(cur, payload, roundIndex, drawerSeat) {
  const order = Array.isArray(payload.drawerOrder) && payload.drawerOrder.length
    ? payload.drawerOrder.map(Number)
    : (Array.isArray(cur.drawerOrder) ? cur.drawerOrder.slice() : []);
  const entry = payload.entry || pickWord(payload.seed, payload.category, { exclude: payload.exclude });
  return {
    ...blankRound(),
    phase: PHASES.DRAWING,
    roundIndex,
    drawerSeat: Number(drawerSeat) || 0,
    drawerOrder: order,
    word: entry.word,
    category: entry.category,
    categoryLabel: entry.categoryLabel || bank().categoryLabel(entry.category),
    wordLen: [...entry.word].length,
    startedAt: Number.isFinite(Number(payload.now)) ? Number(payload.now) : 0,
    roundDuration: Number(payload.roundDuration) > 0 ? Number(payload.roundDuration) : ROUND_DURATION_MS,
    scores: cur.scores && typeof cur.scores === "object" ? { ...cur.scores } : {}
  };
}

// 状态机入口：roundState(round, action, payload) → { ok, error?, verdict?, round }
// round 是新的对象（不改入参）；payload.now 由调用方传入，本模块不读系统时钟。
// 注意：注释里也不要写系统时钟 API 的字面量（tests/suite-draw-rules.mjs 会做纯度扫描）。
export function roundState(round, action, payload = {}) {
  const cur = (round && typeof round === "object") ? { ...blankRound(), ...round } : blankRound();
  const phase = String(cur.phase || PHASES.WAITING);
  const act = String(action || "");
  const p = (payload && typeof payload === "object") ? payload : {};
  const next = (TRANSITIONS[phase] || {})[act];
  if (!next) {
    return { ok: false, error: `阶段 ${phase} 不允许动作 ${act}`, phase, round: cur };
  }
  const now = Number.isFinite(Number(p.now)) ? Number(p.now) : 0;

  if (act === "start") {
    const order = Array.isArray(p.drawerOrder) && p.drawerOrder.length ? p.drawerOrder : cur.drawerOrder;
    const seat = Number(p.drawerSeat) || (Array.isArray(order) && order.length ? Number(order[0]) : 0);
    const roundIndex = Number.isFinite(Number(p.roundIndex)) ? Number(p.roundIndex) : 0;
    return { ok: true, phase: next, round: startRound(cur, { ...p, drawerOrder: order }, roundIndex, seat) };
  }

  if (act === "open") {
    return { ok: true, phase: next, round: { ...cur, phase: PHASES.GUESSING } };
  }

  if (act === "guess") {
    const seat = Number(p.seat) || 0;
    const text = normalizeGuess(p.text);
    const judged = judgeGuess(p.text, cur.word, { entry: p.entry });
    const verdict = judged.verdict;
    const already = cur.correctSeats.includes(seat);
    const correct = verdict === VERDICT.CORRECT && !already;
    const guesses = cur.guesses.concat([{ seat, text, verdict, at: now }]);
    const correctSeats = correct ? cur.correctSeats.concat([seat]) : cur.correctSeats.slice();
    return {
      ok: true,
      phase: PHASES.GUESSING,
      verdict,
      hint: judged.hint || "",     // 只回给猜者本人的提示（接近档），不进任何广播
      correct,
      round: { ...cur, phase: PHASES.GUESSING, guesses, correctSeats }
    };
  }

  if (act === "judge" || act === "timeout" || act === "abort") {
    const reason = act === "timeout" ? "timeout"
      : act === "abort" ? "abort"
      : (String(p.reason || "") || (cur.correctSeats.length ? "guessed" : "timeout"));
    return {
      ok: true,
      phase: next,
      round: { ...cur, phase: PHASES.JUDGING, reason, endedAt: now || cur.endedAt }
    };
  }

  if (act === "settle") {
    return {
      ok: true,
      phase: next,
      round: {
        ...cur,
        phase: PHASES.RESULT,
        scores: (p.scores && typeof p.scores === "object") ? { ...p.scores } : cur.scores
      }
    };
  }

  if (act === "next") {
    const order = Array.isArray(p.drawerOrder) && p.drawerOrder.length ? p.drawerOrder : cur.drawerOrder;
    const seat = Number(p.drawerSeat) || nextDrawerSeat(order, cur.drawerSeat);
    return {
      ok: true,
      phase: next,
      round: startRound(cur, { ...p, drawerOrder: order }, (Number(cur.roundIndex) || 0) + 1, seat)
    };
  }

  // finish：全部轮完，回到等待（房主可再开一局）
  return { ok: true, phase: next, round: { ...cur, phase: PHASES.WAITING } };
}

// 本回合还剩多少毫秒（客户端与服务端同一套算法：startedAt + roundDuration - now）
export function remainingMs(round, now) {
  const r = round && typeof round === "object" ? round : {};
  if (r.phase !== PHASES.DRAWING && r.phase !== PHASES.GUESSING) return 0;
  const started = Number(r.startedAt) || 0;
  const duration = Number(r.roundDuration) || 0;
  if (!started || !duration) return 0;
  return Math.max(0, started + duration - (Number(now) || 0));
}

// 回合是否已超时（服务端 onTimer 用它决定要不要推进）
export function isExpired(round, now) {
  const r = round && typeof round === "object" ? round : {};
  if (r.phase !== PHASES.DRAWING && r.phase !== PHASES.GUESSING) return false;
  const started = Number(r.startedAt) || 0;
  const duration = Number(r.roundDuration) || 0;
  if (!started || !duration) return false;
  return (Number(now) || 0) >= started + duration;
}

// 到点时该推进的动作：drawing / guessing 超时 → "timeout"；其余阶段返回 null
export function timeoutAction(round, now) {
  return isExpired(round, now) ? "timeout" : null;
}

// ===== 权限（纯判定，阶段 C 的通道校验用）=====

// 谁能猜：必须是座位上的猜者（不是画者、不是观战者、没猜对过），且回合处于 guessing
export function canGuess(round, seat) {
  const r = round && typeof round === "object" ? round : {};
  const n = Number(seat);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, reason: "spectator" };
  if (r.phase !== PHASES.GUESSING) return { ok: false, reason: "phase" };
  if (Number(r.drawerSeat) === n) return { ok: false, reason: "drawer" };
  if ((r.correctSeats || []).includes(n)) return { ok: false, reason: "already" };
  return { ok: true, reason: "" };
}

// 谁能画：只有当前画者，且回合处于 drawing / guessing
export function canDraw(round, seat) {
  const r = round && typeof round === "object" ? round : {};
  const n = Number(seat);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, reason: "spectator" };
  if (r.phase !== PHASES.DRAWING && r.phase !== PHASES.GUESSING) return { ok: false, reason: "phase" };
  if (Number(r.drawerSeat) !== n) return { ok: false, reason: "not_drawer" };
  return { ok: true, reason: "" };
}

// ===== 计分 =====

function clampScore(raw, info) {
  const roundUsed = Math.max(0, Math.trunc(Number(info.roundUsed) || 0));
  const dailyUsed = Math.max(0, Math.trunc(Number(info.dailyUsed) || 0));
  let points = Math.max(0, Math.trunc(Number(raw) || 0));
  let capped = "";
  const roundRoom = Math.max(0, SCORE.ROUND_CAP - roundUsed);
  if (points > roundRoom) { points = roundRoom; capped = "round"; }
  const dailyRoom = Math.max(0, SCORE.DAILY_CAP - dailyUsed);
  if (points > dailyRoom) { points = dailyRoom; capped = capped || "daily"; }
  return {
    points,
    raw: Math.max(0, Math.trunc(Number(raw) || 0)),
    capped,
    roundUsed: roundUsed + points,
    dailyUsed: dailyUsed + points
  };
}

// kind = "guesser"：info = { order（第几个猜对，从 1 起）, elapsedMs, roundDuration, roundUsed, dailyUsed }
// kind = "drawer" ：info = { correct（本回合猜对人数）, guessers（本回合猜者人数）, roundUsed, dailyUsed }
// 返回 { points, raw, capped, roundUsed, dailyUsed }；capped ∈ "" | "round" | "daily"
export function scoreFor(kind, info = {}) {
  const k = String(kind || "");
  const i = (info && typeof info === "object") ? info : {};
  if (k === "guesser") {
    const order = Math.max(1, Math.trunc(Number(i.order) || 1));
    const duration = Number(i.roundDuration) > 0 ? Number(i.roundDuration) : ROUND_DURATION_MS;
    const elapsed = Math.max(0, Number(i.elapsedMs) || 0);
    const remain = Math.max(0, Math.min(1, 1 - elapsed / duration));
    const base = Math.max(SCORE.GUESS_MIN, SCORE.GUESS_FIRST - (order - 1) * SCORE.GUESS_STEP);
    const bonus = Math.round(SCORE.TIME_BONUS_MAX * remain);
    return clampScore(base + bonus, i);
  }
  if (k === "drawer") {
    const correct = Math.max(0, Math.trunc(Number(i.correct) || 0));
    const guessers = Math.max(0, Math.trunc(Number(i.guessers) || 0));
    if (correct <= 0) return { points: 0, raw: 0, capped: "", roundUsed: Math.max(0, Math.trunc(Number(i.roundUsed) || 0)), dailyUsed: Math.max(0, Math.trunc(Number(i.dailyUsed) || 0)) };
    const all = guessers > 0 && correct >= guessers;
    return clampScore(SCORE.DRAWER_PER_CORRECT * correct + (all ? SCORE.DRAWER_ALL_BONUS : 0), i);
  }
  return { points: 0, raw: 0, capped: "", reason: "unknown_kind", roundUsed: 0, dailyUsed: 0 };
}

// 词库出口（测试与阶段 C/D 用）
export function wordBank() {
  return bank();
}

// ===== 阶段 C：受限输入通道的纯函数部分（猜词 / 笔画）=====
// 通道本身在 worker/draw-room.js 的 webSocketMessage 里；这里只放可单测的校验与常量。

// 猜词限频（服务端按连接计，参数同时写进 newgames-log.md）
export const GUESS_MIN_INTERVAL_MS = 1200;   // 同一连接两次猜词的最小间隔
export const GUESS_MAX_PER_MIN = 20;         // 同一连接每分钟猜词上限
// 笔画限频（超速的笔画静默丢弃，不回错误，避免刷屏）
export const STROKE_MIN_INTERVAL_MS = 20;    // 同一连接两条笔画消息的最小间隔
export const STROKE_MAX_PER_SEC = 60;        // 同一连接每秒笔画消息上限

// 敏感词过滤：**复用** worker/moderation.js 的 screenMessage(raw) 与 MESSAGE_MAX_LEN。
// 与留言场景的两点差异在这里显式处理（不静默跳过）：
//  1) 长度上限取更严的 MAX_GUESS_LEN（20）；MESSAGE_MAX_LEN（120）只作为外层兜底，先挡掉超长垃圾；
//  2) 留言里的「轻度粗俗」是打码放行，猜词不能打码（打码后的文本会被当成答案的一部分），所以 masked 也拒。
export function screenGuess(raw) {
  const text = String(raw == null ? "" : raw);
  if ([...text].length > MESSAGE_MAX_LEN) return { ok: false, reason: "too_long", detail: "", text: "" };
  const r = screenMessage(text);
  if (!r.ok) return { ok: false, reason: "blocked", detail: String(r.reason || ""), text: "" };
  if (r.masked) return { ok: false, reason: "masked", detail: "打码后放行的内容不能作为猜词", text: "" };
  return { ok: true, reason: "", detail: "", text: r.text };
}

// ===== 笔画事件（只同步事件，不同步画面）=====
export const STROKE_OPS = ["draw", "erase", "clear"];
export const MAX_POINTS_PER_EVENT = 120;     // 单条笔画消息的点数上限
export const MAX_STROKE_EVENTS = 2000;       // 单回合笔画事件条数上限
export const MAX_TOTAL_POINTS = 30000;       // 单回合总点数上限（防 DO 存储被撑爆）
export const STROKE_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
export const STROKE_DEFAULT_COLOR = "#1f2937";
export const STROKE_DEFAULT_WIDTH = 4;
export const STROKE_MAX_WIDTH = 40;

// 坐标必须归一化到 0–1；保留 4 位小数，减小广播体积
function normCoord(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return Math.round(n * 10000) / 10000;
}

// 校验并规范化一条笔画消息：{ op, points, color?, width? }
// 返回 { ok, reason, event }；event = { op, points:[[x,y],...], color, width }
export function validateStroke(data) {
  const d = (data && typeof data === "object") ? data : {};
  const op = String(d.op || "");
  if (!STROKE_OPS.includes(op)) return { ok: false, reason: "bad_op", event: null };
  const rawPoints = d.points == null ? [] : (Array.isArray(d.points) ? d.points : null);
  if (rawPoints === null) return { ok: false, reason: "bad_points", event: null };
  if (op === "clear") {
    if (rawPoints.length) return { ok: false, reason: "bad_points", event: null };
    return { ok: true, reason: "", event: { op, points: [], color: "", width: 0 } };
  }
  if (!rawPoints.length) return { ok: false, reason: "bad_points", event: null };
  if (rawPoints.length > MAX_POINTS_PER_EVENT) return { ok: false, reason: "too_many_points", event: null };
  const points = [];
  for (const p of rawPoints) {
    let x = null;
    let y = null;
    if (Array.isArray(p)) { x = normCoord(p[0]); y = normCoord(p[1]); }
    else if (p && typeof p === "object") { x = normCoord(p.x); y = normCoord(p.y); }
    if (x === null || y === null) return { ok: false, reason: "bad_point", event: null };
    points.push([x, y]);
  }
  let color = STROKE_DEFAULT_COLOR;
  if (d.color !== undefined && d.color !== null && d.color !== "") {
    const c = String(d.color);
    if (!STROKE_COLOR_RE.test(c)) return { ok: false, reason: "bad_color", event: null };
    color = c;
  }
  let width = STROKE_DEFAULT_WIDTH;
  if (d.width !== undefined && d.width !== null && d.width !== "") {
    const w = Number(d.width);
    if (!Number.isFinite(w) || w <= 0 || w > STROKE_MAX_WIDTH) return { ok: false, reason: "bad_width", event: null };
    width = Math.round(w);
  }
  return { ok: true, reason: "", event: { op, points, color, width } };
}

// 笔画序号：正整数；非法返回 0（调用方据此拒绝）
export function validStrokeSeq(seq) {
  const n = Number(seq);
  return Number.isInteger(n) && n >= 1 && n <= 999999 ? n : 0;
}
