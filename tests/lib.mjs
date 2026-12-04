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
