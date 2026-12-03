// 人机房间共用工具：从 Worker 注入的 header 读取难度，在 DO 状态里放 bot 座位。
// AI 决策本身来自 web/ai-core.js（浏览器与 Worker 共用同一份实现）。
import "../web/ai-core.js";

const LEVELS = { easy: 1, normal: 1, hard: 1 };
const BOT_PREFIX = "bot:";

export function ai() { return globalThis.MiniArcadeAI; }

export function normalizeLevel(raw) {
  const key = String(raw || "").toLowerCase();
  return LEVELS[key] ? key : "";
}

export function levelFromHeaders(source) {
  const headers = source && typeof source.get === "function" ? source : source?.headers;
  return normalizeLevel(headers && headers.get("X-Bot-Level"));
}

export function botName(level) {
  const lv = normalizeLevel(level) || "normal";
  return "电脑·" + (ai() ? ai().profile(lv).name : lv);
}

// 在指定空位放一个电脑。房主可随时给空位补人机；已有人/已是电脑时按"换难度"处理。
// 阶段限制：空位只能在 waiting 补；已有电脑允许对局中改难度（不影响规则）。
export function addBot(state, seat, level, maxSeats) {
  const lv = normalizeLevel(level);
  if (!lv) return { ok: false, error: "难度不存在" };
  const n = Number(seat);
  const limit = Number(maxSeats) || 0;
  if (!Number.isInteger(n) || n < 1 || (limit && n > limit)) {
    return { ok: false, error: "座位号无效" };
  }
  const cur = state.seats[String(n)];
  const alreadyBot = !!(state.bots && state.bots[String(n)]);
  if (cur && !alreadyBot) return { ok: false, error: "这个座位已经有人了" };
  if (!alreadyBot && state.phase !== "waiting") {
    return { ok: false, error: "对局已开始，不能再添加电脑" };
  }
  state.bots = state.bots || {};
  const pid = `${BOT_PREFIX}${state.roomId || "room"}:${n}`;
  state.bots[String(n)] = { level: lv, name: botName(lv), pid };
  state.seats[String(n)] = {
    pid,
    uid: "",
    name: state.bots[String(n)].name,
    connected: true,
    disconnectedAt: 0,
    joinedAt: cur && cur.joinedAt ? cur.joinedAt : Date.now(),
    isBot: true
  };
  return { ok: true, level: lv, name: state.bots[String(n)].name };
}

export function removeBot(state, seat) {
  const n = Number(seat);
  if (!state.bots || !state.bots[String(n)]) return { ok: false, error: "这个座位没有电脑" };
  if (state.phase !== "waiting") return { ok: false, error: "对局已开始，不能移除电脑" };
  delete state.bots[String(n)];
  state.seats[String(n)] = null;
  return { ok: true };
}

export function botLevelAt(state, seat) {
  const b = state.bots ? state.bots[String(seat)] : null;
  return b ? b.level : "";
}

// 只在等待阶段放一次 bot 座位；重连、第二个真人加入都不会重复添加
export function ensureBot(state, seat, level) {
  if (state.phase !== "waiting") return false;
  return addBot(state, seat, level, 0).ok;
}

export function isBot(state, seat) {
  return !!(state.bots && state.bots[String(seat)]);
}

export function botSeats(state) {
  return Object.keys(state.bots || {}).map(Number).filter((n) => n > 0);
}

export function botEntry(state, seat) {
  return state.bots ? state.bots[String(seat)] : null;
}

// 房主继任、战绩写入、在线计数都要排除 bot
export function humanSeats(state, seats) {
  return (seats || []).filter((n) => !isBot(state, n));
}

export function isBotPid(pid) {
  return String(pid || "").startsWith(BOT_PREFIX);
}

// 统一的 bot 调度器：避免重复 setTimeout，DO 休眠后也不会连续排两个
export class BotScheduler {
  constructor(doInstance) {
    this.do = doInstance;
    this.timer = null;
    this.serial = 0;
  }

  // fn 必须返回一个 Promise；执行完如果还想继续（例如飞行棋掷出 6），再次调用 schedule
  schedule(fn, delay = 320) {
    if (this.timer) return;
    const serial = ++this.serial;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (serial !== this.serial) return;
      try { await fn(); } catch (e) { /* bot 不能让房间崩溃 */ }
    }, delay);
  }

  clear() {
    this.serial++;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
}

// ===== 机器人的"社交"能力 =====
// 目标：像真人一样有基本回应，但不刷屏、不影响对局节奏。
// 只回快捷语白名单里的内容，回复表按语义选一句，同一条消息最多回一次。

const REPLY_BY_TEXT = {
  "GG，打得不错": "GG，打得不错",
  "好运": "好运",
  "这步妙啊": "过奖了",
  "承让": "承让",
  "再来一局？": "再来一局！",
  "手滑了": "没事，继续",
  "好局，佩服": "好局，佩服",
  "让我想想": "不着急，慢慢来",
  "不着急，慢慢来": "好",
  "轮到你咯": "马上",
  "看好了": "看好了",
  "就差一点": "还早呢",
  "这局稳了": "别急，下完再说",
  "运气不错嘛": "运气不错嘛",
  "ez": "😎",
  "下一局见": "下一局见"
};

export function othersAllBots(state, seat) {
  const seated = Object.keys(state.seats || {})
    .map(Number)
    .filter((n) => n > 0 && state.seats[String(n)]);
  const rest = seated.filter((n) => n !== Number(seat));
  return rest.length > 0 && rest.every((n) => isBot(state, n));
}

export function firstBotSeat(state, exceptSeat) {
  return botSeats(state).find((n) => n !== Number(exceptSeat) && state.seats[String(n)]) || 0;
}

// 机器人发言：走和真人完全一样的广播结构，前端不用区分
// emoji 回复要和文字回复分开：前端靠 kind 决定用气泡还是大号表情
export function sayAsBot(room, state, seat, text, kind) {
  const s = state.seats[String(seat)];
  if (!s || !isBot(state, seat) || !text) return;
  const isEmoji = kind === "emoji";
  room.broadcast({
    type: "say",
    player: seat,
    name: s.name,
    uid: "",
    kind: isEmoji ? "emoji" : "text",
    text: isEmoji ? "" : text,
    emoji: isEmoji ? text : "",
    tone: "friendly"
  });
}

export function replyTextFor(resolved) {
  if (!resolved) return "";
  if (resolved.kind === "emoji") return resolved.emoji || "";
  return REPLY_BY_TEXT[resolved.text] || "";
}

// 真人说完话后，让一台电脑隔 0.6–1.2 秒回一句（带房间级节流，避免多人房刷屏）
export function scheduleBotReply(room, state, fromSeat, resolved, delay) {
  const text = replyTextFor(resolved);
  if (!text) return false;
  const seat = firstBotSeat(state, fromSeat);
  if (!seat) return false;
  // 不丢消息：和上一条间隔不足 1.2 秒时，顺延到冷却结束再回，
  // 否则玩家连着发两条，第二条会被静默吞掉。
  const now = Date.now();
  const last = room._lastBotChatAt || 0;
  const gap = Math.max(0, 1200 - (now - last));
  room._lastBotChatAt = now + gap;
  const kind = resolved.kind === "emoji" ? "emoji" : "text";
  setTimeout(() => { sayAsBot(room, state, seat, text, kind); }, gap + (delay || 700));
  return true;
}

// 开局打招呼：只在有电脑的房间里说一句，避免每局都吵
export function botGreeting(room, state) {
  const seat = firstBotSeat(state, 0);
  if (!seat) return;
  setTimeout(() => { sayAsBot(room, state, seat, "开局了，多指教"); }, 1200);
}

// 终局礼貌语：赢的电脑说"承让"，输的电脑说"好局，佩服"
export function botFinishLine(room, state, winnerSeat) {
  const seats = botSeats(state).filter((n) => state.seats[String(n)]);
  if (!seats.length) return;
  setTimeout(() => {
    for (const seat of seats) {
      sayAsBot(room, state, seat, seat === winnerSeat ? "承让" : "好局，佩服");
    }
  }, 900);
}

// 电脑答应重开时说一句
export function botRematchLine(room, state, seat) {
  if (!isBot(state, seat)) return;
  setTimeout(() => { sayAsBot(room, state, seat, "再来一局！"); }, 600);
}
