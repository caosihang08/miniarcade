// 测试公共工具：所有套件共用
import WebSocket from "ws";

export const BASE = process.env.TEST_BASE || "http://127.0.0.1:8791";
export const WS_BASE = BASE.replace(/^http/, "ws");

// 固定一个公网 IP 头，模拟"同一网络下的玩家"
const IP = "203.0.113.10";
// 注册每个账号换一个测试 IP：服务端按 IP 限制 30 个/小时，
// 全套测试会创建二十多个账号，固定 IP 会把自己限流。
let ipSeq = 0;
const nextIp = () => "203.0.113." + (10 + (++ipSeq % 200));

let pass = 0;
let fail = 0;
const failures = [];

export function check(name, ok, extra = "") {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    failures.push(name + (extra ? ` → ${extra}` : ""));
    console.log(`  FAIL  ${name}${extra ? "  → " + extra : ""}`);
  }
  return ok;
}

export function summary() {
  return { pass, fail, failures };
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 轮询直到条件成立（或超时返回 null）：优先用"轮询条件"而不是固定 sleep，
// 本地 wrangler dev 的 DO 唤醒 / 广播时序不稳定，固定 sleep 会读到上一份旧状态。
export async function waitFor(fn, timeoutMs = 10000, intervalMs = 80) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() >= end) return null;
    await wait(intervalMs);
  }
}

// 飞行棋状态签名：只在服务端状态真的变了时才发下一条消息，
// 状态长时间不变（消息被丢弃 / DO 还没醒）就按 retryMs 重发同一条。
export function ludoSignature(s) {
  if (!s) return "";
  return JSON.stringify([s.phase, s.turn, s.turnSeq, s.dice, s.needPass ? 1 : 0, s.sixStreak || 0]);
}

// 飞行棋对局驱动：只读服务端广播的状态来推进对局（掷骰 / 走棋 / 过牌），
// 不上报任何结果。时间上限用毫秒而不是固定次数，给足余量；开局用轮询条件等待。
// opts: { maxMs, intervalMs, retryMs, stopWhen(state, result) }
// result.seatTookOff[座位] 逐座位记录「是否已有棋子出校门」：
// 掷出 6 才能出动，是随机的——只驱动固定回合数时，某一方可能一次都没掷出 6（实测 16 次里 2 次），
// 而后续断言要查这一方本人的 six / move 事件，所以 stopWhen 里要显式等它出校门。
export async function driveLudo(a, b, opts = {}) {
  const maxMs = Number(opts.maxMs) || 20000;
  const intervalMs = Number(opts.intervalMs) || 60;
  const retryMs = Number(opts.retryMs) || 700;
  const stopWhen = typeof opts.stopWhen === "function" ? opts.stopWhen : null;
  // 座位号以服务端 welcome 为准：写死「turn === 1 就是 a」的话，座位分配顺序一变就会一直发错人
  const seatA = Number(last(a, "welcome")?.player) || 1;
  const seatB = Number(last(b, "welcome")?.player) || 2;
  const result = {
    started: false, moved: false, tookOff: false, finished: false,
    iterations: 0, elapsedMs: 0,
    seatA, seatB,
    seatMoved: {},      // 座位 -> 是否已有棋子离开营地
    seatTookOff: {}     // 座位 -> 是否已有棋子出校门（离开营地且不在家）
  };
  const begin = Date.now();

  // 1) 先等开局：轮询到 phase 离开 waiting 为止（不再靠固定 700ms）
  const first = await waitFor(() => {
    const s = last(a, "state");
    return s && s.phase !== "waiting" ? s : null;
  }, 20000, 100);
  result.started = !!first;
  if (!first) { result.elapsedMs = Date.now() - begin; return result; }

  let lastSig = "";
  let lastSendAt = 0;
  // 驱动时间从「已经开局」之后重新起算：等开局可能吃掉十几秒（DO 冷启动 / 房间还在等人），
  // 和驱动共用一个时钟会让 maxMs 只剩几秒，掷不出 6 就超时——这是飞行棋套件偶发失败的根因。
  const driveBegin = Date.now();
  while (Date.now() - driveBegin < maxMs) {
    const s = last(a, "state");
    result.iterations++;
    if (!s) { await wait(intervalMs); continue; }
    if (s.phase === "finished") { result.finished = true; break; }
    // 还没开局 / 状态滞后：继续等，不直接放弃（旧写法在这里 break，会让整局一个事件都没有）
    if (s.phase !== "playing") { await wait(intervalMs); continue; }

    // 逐座位统计：moved = 任意一方有棋子离开营地（断言文案「至少有一枚大运离开营地」）；
    // tookOff 保留原来的语义 = a 这一侧（甲）已经出校门
    for (const [seat, list] of Object.entries(s.pieces || {})) {
      const arr = Array.isArray(list) ? list : [];
      if (arr.some((p) => p && p.z !== "base")) { result.moved = true; result.seatMoved[seat] = true; }
      if (arr.some((p) => p && p.z !== "base" && p.z !== "home")) result.seatTookOff[seat] = true;
    }
    result.tookOff = !!result.seatTookOff[String(seatA)];
    if (stopWhen && stopWhen(s, result)) break;

    const ws = s.turn === seatA ? a : b;
    const sig = ludoSignature(s);
    const now = Date.now();
    if (sig === lastSig && now - lastSendAt < retryMs) { await wait(intervalMs); continue; }
    lastSig = sig;
    lastSendAt = now;

    if (!s.dice) {
      send(ws, { type: "roll" });
    } else if (s.needPass) {
      send(ws, { type: "pass" });
    } else {
      const list = (s.pieces && s.pieces[String(s.turn)]) || [];
      // 掷 6 时优先出动（起飞），否则走第一枚能走的棋子
      let idx = -1;
      if (s.dice === 6) idx = list.findIndex((p) => p && p.z === "base");
      if (idx < 0) idx = list.findIndex((p) => p && p.z !== "base" && p.z !== "home");
      if (idx < 0) idx = list.findIndex((p) => p && p.z !== "home");
      if (idx >= 0) send(ws, { type: "move", piece: idx });
      else send(ws, { type: "pass" });
    }
    await wait(intervalMs);
  }
  result.elapsedMs = Date.now() - begin;
  return result;
}

export function unique(prefix) {
  return prefix + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4);
}

function headers({ cookie, ip = IP } = {}) {
  const h = { "Content-Type": "application/json", Origin: BASE, "CF-Connecting-IP": ip };
  if (cookie) h.Cookie = cookie;
  return h;
}

export async function post(path, body, opts = {}) {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: headers(opts),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})), cookie: cookieOf(res) };
}

export async function put(path, body, opts = {}) {
  const res = await fetch(BASE + path, {
    method: "PUT",
    headers: headers(opts),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

export async function get(path, opts = {}) {
  const res = await fetch(BASE + path, { headers: headers(opts) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function cookieOf(res) {
  const raw = res.headers.get("set-cookie") || "";
  const m = raw.match(/ma_session=[^;]+/);
  return m ? m[0] : "";
}

export async function register(username, displayName = "测试", password = "Test#2026abc", opts = {}) {
  const r = await post("/api/register", { username, displayName, password },
    { ...opts, ip: opts.ip || nextIp() });
  return { ...r, username, password };
}

// 建一个房间号（需已登录）
export async function createRoom(cookie) {
  const r = await post("/api/room/new", {}, { cookie });
  return r.data.room;
}

export function connect(cookie, room, opts = {}) {
  const query = `room=${encodeURIComponent(room)}` + (opts.mode ? `&mode=${encodeURIComponent(opts.mode)}` : "");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/ws?${query}`, { headers: { Cookie: cookie } });
    ws.msgs = [];
    ws.on("message", (d) => {
      try { ws.msgs.push(JSON.parse(d.toString())); } catch (e) { /* 忽略坏消息 */ }
    });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    setTimeout(() => reject(new Error("WebSocket 连接超时")), 8000);
  });
}

export const last = (ws, type) => [...ws.msgs].reverse().find((m) => m.type === type);

export function send(ws, msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

export function closeAll(list) {
  for (const ws of list) {
    try { ws.close(); } catch (e) { /* 已关闭 */ }
  }
}
