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

// 只在等待阶段放一次 bot 座位；重连、第二个真人加入都不会重复添加
export function ensureBot(state, seat, level) {
  const lv = normalizeLevel(level);
  if (!lv || state.phase !== "waiting") return false;
  state.bots = state.bots || {};
  const key = String(seat);
  if (state.bots[key]) return false;
  state.bots[key] = { level: lv, name: botName(lv), pid: `${BOT_PREFIX}${state.roomId || "room"}:${seat}` };
  const old = state.seats[key];
  state.seats[key] = {
    pid: state.bots[key].pid,
    uid: "",
    name: state.bots[key].name,
    connected: true,
    disconnectedAt: 0,
    joinedAt: old ? old.joinedAt : Date.now(),
    isBot: true
  };
  return true;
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
