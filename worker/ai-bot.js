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

export function botName(level) {
  const lv = normalizeLevel(level) || "normal";
  return "电脑·" + (ai() ? ai().profile(lv).name : lv);
}

// 在指定空位放一个电脑。房主可随时给空位补人机；已有人/已是电脑时按"换难度"处理。
// 阶段限制：空位只能在 waiting 补；已有电脑允许对局中改难度（不影响规则）。
// 这是添加电脑的唯一入口（建房时不再指定人机难度）。
// 铁律：电脑是"每局临时的"，没有账号、不进排行榜。pid 带一次性序号，绝不复用；
// 结算完成后由 destroyBots 销毁，下一局由 reseatBots 补一台全新的电脑。
export function addBot(state, seat, level, maxSeats, opts = {}) {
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
  // 对局进行中严禁加电脑或改难度（防止临终把 easy 改 hard 刷分）；waiting/finished 或系统续补放行
  if (state.phase === "playing" && !opts.system) {
    return { ok: false, error: alreadyBot ? "对局进行中，不能切换电脑难度" : "对局已开始，不能再添加电脑" };
  }
  if (!alreadyBot && state.phase !== "waiting" && state.phase !== "finished" && !opts.system) {
    return { ok: false, error: "对局已开始，不能再添加电脑" };
  }
  state.bots = state.bots || {};
  state.botSeq = (state.botSeq || 0) + 1;
  const pid = `${BOT_PREFIX}${state.roomId || "room"}:${n}:${state.botSeq}`;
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
  // 只记住这个座位想要的难度（房间偏好，不是人机身份）：下一局在这里补全新的电脑
  state.botLevels = state.botLevels || {};
  state.botLevels[String(n)] = lv;
  return { ok: true, level: lv, name: state.bots[String(n)].name };
}

export function removeBot(state, seat) {
  const n = Number(seat);
  const hasBot = !!(state.bots && state.bots[String(n)]);
  const hasPref = !!(state.botLevels && state.botLevels[String(n)]);
  if (!hasBot && !hasPref) return { ok: false, error: "这个座位没有电脑" };
  if (state.phase === "playing") return { ok: false, error: "对局已开始，不能移除电脑" };
  if (state.bots) delete state.bots[String(n)];
  if (state.botLevels) delete state.botLevels[String(n)];   // 房主明确移除：下一局不再自动补
  if (hasBot) state.seats[String(n)] = null;
  return { ok: true };
}

// 结算完成后销毁本局所有临时人机：它们只活在这一局，不留任何身份与数据。
// 返回被清掉的座位号。
export function destroyBots(state) {
  const gone = [];
  for (const key of Object.keys(state.bots || {})) {
    const s = state.seats[key];
    if (s && isBotPid(s.pid)) state.seats[key] = null;
    delete state.bots[key];
    gone.push(Number(key));
  }
  state.bots = {};
  return gone;
}

// 新一局开始前：按房间记住的难度，在原座位补上全新的临时人机（pid 全新）。
export function reseatBots(state, maxSeats) {
  const out = [];
  for (const [key, lv] of Object.entries(state.botLevels || {})) {
    if (state.seats[key]) continue;      // 这个座位已经有人或已有电脑
    const r = addBot(state, Number(key), lv, maxSeats, { system: true });
    if (r.ok) out.push(Number(key));
  }
  return out;
}

export function botLevelAt(state, seat) {
  const b = state.bots ? state.bots[String(seat)] : null;
  return b ? b.level : "";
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

// 统一的 bot 调度器：走 DO 的 alarm 队列，DO 休眠后到点仍会触发。
// （setTimeout 在 hibernation WebSocket 的 DO 里会被丢弃，bot 会因此停摆）
export class BotScheduler {
  constructor(doInstance) {
    this.do = doInstance;
  }

  // 排一次"到点让电脑行动"；同类只保留最早的排程，到点由房间的 onTimer 重新读状态再决定
  schedule(delay = 320) {
    return this.do.queueTimer("bot", Date.now() + delay).catch(() => { /* 排不上就等下一次消息 */ });
  }

  clear() {
    return this.do.cancelTimer("bot").catch(() => { /* 同上 */ });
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
  const me = Number(seat);
  const seated = Object.keys(state.seats || {})
    .map(Number)
    .filter((n) => n > 0 && state.seats[String(n)]);
  const rest = seated.filter((n) => n !== me);
  if (rest.some((n) => !isBot(state, n))) return false;   // 还有真人对手：必须对方同意
  // 本局电脑已随结算销毁：按房间记住的电脑位判断，下一局会补一台全新的电脑
  const pending = Object.keys(state.botLevels || {})
    .map(Number)
    .filter((n) => n > 0 && n !== me && !state.seats[String(n)]);
  return rest.length > 0 || pending.length > 0;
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
  setTimeout(() => { if (!room._dissolving) sayAsBot(room, state, seat, text, kind); }, gap + (delay || 700));
  return true;
}

// 开局打招呼：只在有电脑的房间里说一句，避免每局都吵
export function botGreeting(room, state) {
  const seat = firstBotSeat(state, 0);
  if (!seat) return;
  setTimeout(() => { if (!room._dissolving) sayAsBot(room, state, seat, "开局了，多指教"); }, 1200);
}

// 终局礼貌语：赢的电脑说"承让"，输的电脑说"好局，佩服"
// 结算后会立刻销毁临时电脑，所以必须先快照座位与名字，不能在回调里重查 state.seats/state.bots
export function botFinishLine(room, state, winnerSeat) {
  const speakers = botSeats(state)
    .map((n) => ({ seat: n, name: state.seats[String(n)]?.name || "" }))
    .filter((x) => !!x.name);
  if (!speakers.length) return;
  setTimeout(() => {
    if (room._dissolving) return;
    for (const sp of speakers) {
      room.broadcast({
        type: "say",
        player: sp.seat,
        name: sp.name,
        uid: "",
        kind: "text",
        text: sp.seat === winnerSeat ? "承让" : "好局，佩服",
        emoji: "",
        tone: "friendly"
      });
    }
  }, 900);
}

// 电脑答应重开时说一句
export function botRematchLine(room, state, seat) {
  if (!isBot(state, seat)) return;
  setTimeout(() => { if (!room._dissolving) sayAsBot(room, state, seat, "再来一局！"); }, 600);
}
