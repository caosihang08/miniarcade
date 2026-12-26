// 账号认证工具：全部基于 Web Crypto（Cloudflare Workers 环境）
// 密码绝不明文存储：PBKDF2 + 随机盐，只存哈希
import { runBatch } from "./http.js";

const PBKDF2_ITERATIONS = 100000; // 兼顾安全性与 Workers 免费层 CPU 限额
const SESSION_DAYS = 30;
const COOKIE_NAME = "ma_session";
const DUMMY_SALT_HEX = "0123456789abcdef0123456789abcdef";

function toHex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
function randomHex(byteLen) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return toHex(bytes.buffer);
}

// SHA-256 摘要（用于 token、恢复码的哈希）
async function sha256(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return toHex(hash);
}

// PBKDF2 派生：相同密码 + 相同盐 → 相同哈希
async function derive(password, saltHex) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: fromHex(saltHex), iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key, 256
  );
  return toHex(bits);
}

// 常数时间比较，避免时序攻击（这里两个串等长）
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hashPassword(password, saltHex) { return derive(password, saltHex); }
async function hashRecovery(code) { return sha256("recovery:" + code); }
async function hashToken(token) { return sha256("session:" + token); }

// 校验注册/登录输入
function validateUsername(u) {
  return typeof u === "string" && /^[a-zA-Z0-9_]{3,20}$/.test(u);
}
function validatePassword(p) {
  // 公开站点建议至少 8 位；上限 64 防止超长输入拖慢 PBKDF2
  return typeof p === "string" && p.length >= 8 && p.length <= 64;
}
// 清理控制字符、双向文本覆盖与零宽空白，防止空白昵称或界面错乱
function sanitizeProfileText(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/\u3000/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}
function validateDisplayName(n) {
  if (typeof n !== "string") return false;
  const clean = sanitizeProfileText(n);
  const len = [...clean].length;
  return len >= 1 && len <= 12;
}
function validateMotto(m) {
  if (typeof m !== "string") return false;
  return [...sanitizeProfileText(m)].length <= 60;
}

// 昵称修改冷却：30 分钟
const NAME_COOLDOWN_MS = 30 * 60 * 1000;

// ===== 登录/注册限流 =====
// 复用 login_fails 表（列名 ip，实际存的是"作用域:键"复合字符串，当作 TEXT 主键用）
//
// 设计原则：同一 WiFi / 同一校园网下所有人的公网 IP 相同，
// 所以不能按"每 IP 固定次数"卡死，否则一人输错密码会连累全场。
// 改为：按「IP + 账号」隔离计数，另加一个宽松的 IP 整体上限兜底脚本化攻击。

// 登录失败：单个"IP + 账号"15 分钟内 8 次；同一账号跨 IP 1 小时 30 次；同一 IP 整体 1 小时 80 次
const LOGIN_USER_MAX = 8;
const LOGIN_USER_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_ACCT_MAX = 30;
const LOGIN_ACCT_WINDOW_MS = 60 * 60 * 1000;
const LOGIN_IP_MAX = 80;
const LOGIN_IP_WINDOW_MS = 60 * 60 * 1000;

// 注册：同一 IP 每小时 30 个账号（覆盖十来人聚会，同时挡住批量注册）
const REGISTER_MAX = 30;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const GUEST_MAX = 40;
const GUEST_WINDOW_MS = 60 * 60 * 1000;
const GUEST_SESSION_SECONDS = 24 * 60 * 60;
const GUEST_TTL_MS = 48 * 60 * 60 * 1000;

let _guestColReady = false;
async function ensureGuestColumn(env) {
  if (_guestColReady || !env || !env.DB) return;
  try {
    await env.DB.prepare("ALTER TABLE users ADD COLUMN is_guest INTEGER NOT NULL DEFAULT 0").run();
    _guestColReady = true;
  } catch (e) {
    const msg = String((e && e.message) || e || "").toLowerCase();
    // 只有确认列已存在时才置就绪，避免瞬时 D1 错误永久跳过迁移
    if (msg.includes("duplicate column")) _guestColReady = true;
  }
}

async function isRateLimited(env, key, max, windowMs) {
  if (!key || !env || !env.DB) return null; // 拿不到客户端 IP 时不做限流，避免所有人共用同一个桶
  const row = await env.DB.prepare(
    "SELECT count, window_start FROM login_fails WHERE ip = ?"
  ).bind(key).first();
  if (!row) return null;
  if (Date.now() - row.window_start > windowMs) return null;
  if (row.count < max) return null;
  return { until: row.window_start + windowMs };
}

// 单条原子 SQL 完成窗口重置或自增，彻底消除并发 SELECT→UPDATE 重置竞态
async function bumpRate(env, key, windowMs) {
  if (!key || !env || !env.DB) return; // 无 IP 不计数
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO login_fails (ip, count, window_start) VALUES (?, 1, ?)
     ON CONFLICT(ip) DO UPDATE SET
       count = CASE WHEN excluded.window_start - login_fails.window_start > ? THEN 1 ELSE login_fails.count + 1 END,
       window_start = CASE WHEN excluded.window_start - login_fails.window_start > ? THEN excluded.window_start ELSE login_fails.window_start END`
  ).bind(key, now, windowMs, windowMs).run();
}

async function clearRate(env, key) {
  if (!key || !env || !env.DB) return;
  await env.DB.prepare("DELETE FROM login_fails WHERE ip = ?").bind(key).run();
}

// 登录失败计数：查"IP+账号"、"跨 IP 单账号"与"IP 整体"三个桶
async function isLoginBlocked(env, ip, username) {
  const exact = await isRateLimited(env, ip ? `login:${ip}:${username}` : "", LOGIN_USER_MAX, LOGIN_USER_WINDOW_MS);
  if (exact) return { ...exact, scope: "account" };
  const byAcct = await isRateLimited(env, username ? `login_acct:${username}` : "", LOGIN_ACCT_MAX, LOGIN_ACCT_WINDOW_MS);
  if (byAcct) return { ...byAcct, scope: "account" };
  const byIp = await isRateLimited(env, ip ? `login_ip:${ip}` : "", LOGIN_IP_MAX, LOGIN_IP_WINDOW_MS);
  return byIp ? { ...byIp, scope: "ip" } : null;
}

async function recordLoginFail(env, ip, username) {
  if (username) await bumpRate(env, `login_acct:${username}`, LOGIN_ACCT_WINDOW_MS);
  if (!ip) return;
  await bumpRate(env, `login:${ip}:${username}`, LOGIN_USER_WINDOW_MS);
  await bumpRate(env, `login_ip:${ip}`, LOGIN_IP_WINDOW_MS);
}

// 登录成功只清掉精确桶与账号桶，不动 IP 整体桶（防止用有效账号给攻击者清零）
async function clearLoginFails(env, ip, username) {
  if (username) await clearRate(env, `login_acct:${username}`);
  if (!ip) return;
  await clearRate(env, `login:${ip}:${username}`);
}

// 注册 / 游客频率限制
const isRegisterBlocked = (env, ip) => isRateLimited(env, ip ? `reg:${ip}` : "", REGISTER_MAX, REGISTER_WINDOW_MS);
const recordRegister = (env, ip) => bumpRate(env, ip ? `reg:${ip}` : "", REGISTER_WINDOW_MS);
const isGuestBlocked = (env, ip) => isRateLimited(env, ip ? `guest:${ip}` : "", GUEST_MAX, GUEST_WINDOW_MS);
const recordGuest = (env, ip) => bumpRate(env, ip ? `guest:${ip}` : "", GUEST_WINDOW_MS);

// 原生边缘速率限制（Cloudflare Workers ratelimits 绑定，零 D1 读写消耗）
// 未配置绑定（如纯单测 stub）或瞬时异常时平滑放行并交由 D1 限流兜底，不误伤正常用户
async function checkEdgeRateLimit(binding, key) {
  if (!binding || typeof binding.limit !== "function" || !key) return true;
  try {
    const res = await binding.limit({ key: String(key) });
    return !res || res.success !== false;
  } catch (e) {
    return true;
  }
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "";
}

// 常见弱密码（小写比较）
const WEAK_PASSWORDS = new Set([
  "12345678", "123456789", "1234567890", "password", "password1", "passw0rd",
  "qwertyui", "qwerty123", "abc12345", "abcd1234", "11111111", "00000000",
  "88888888", "66666666", "a1234567", "admin123", "iloveyou", "woaini1314"
]);

// 密码强度：长度 + 不是纯重复/纯数字/常见弱密码
function passwordIssue(p) {
  if (typeof p !== "string" || p.length < 8 || p.length > 64) return "密码需 8-64 位";
  if (WEAK_PASSWORDS.has(p.toLowerCase())) return "这个密码太常见了，换一个";
  if (/^(.)\1+$/.test(p)) return "密码不能是同一个字符重复";
  if (/^\d+$/.test(p)) return "密码不能全是数字";
  return null;
}

// 原子分配终身不变的 8 位数字 UID
async function allocateUid(env, userId) {
  // 已有则直接返回（保证不可修改）
  const existing = await env.DB.prepare("SELECT uid FROM users WHERE user_id = ?").bind(userId).first();
  if (existing && existing.uid) return existing.uid;

  // 计数器原子递增，保证并发不重号
  const row = await env.DB.prepare(
    "INSERT INTO counters (k, v) VALUES ('uid', 10000001) ON CONFLICT(k) DO UPDATE SET v = v + 1 RETURNING v"
  ).first();
  const uid = String(row.v);

  // 只有 uid 为空时才写入，避免覆盖已分配的值
  await env.DB.prepare(
    "UPDATE users SET uid = ? WHERE user_id = ? AND (uid IS NULL OR uid = '')"
  ).bind(uid, userId).run();

  const final = await env.DB.prepare("SELECT uid FROM users WHERE user_id = ?").bind(userId).first();
  return final ? final.uid : uid;
}

// 昵称是否可修改，返回 {allowed, nextAt, remainMs}
async function canChangeName(env, userId) {
  const row = await env.DB.prepare(
    "SELECT name_changed_at FROM users WHERE user_id = ?"
  ).bind(userId).first();
  const last = row?.name_changed_at || 0;
  const remain = last + NAME_COOLDOWN_MS - Date.now();
  return {
    allowed: remain <= 0,
    nextAt: last + NAME_COOLDOWN_MS,
    remainMs: Math.max(0, remain)
  };
}

// 从 Cookie 头里取会话 token
function getSessionToken(request) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === COOKIE_NAME) {
      try { return decodeURIComponent(rest.join("=")); } catch (e) { return null; }
    }
  }
  return null;
}

// 生成会话 Cookie（HttpOnly 防 XSS 读取，SameSite=Lax 防 CSRF）
function sessionCookie(token, maxAgeSeconds) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}
function clearCookie() {
  return `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

// 解析当前登录用户；无有效会话返回 null
async function getCurrentUser(request, env) {
  const token = getSessionToken(request);
  if (!token) return null;
  await ensureGuestColumn(env);
  const row = await env.DB.prepare(
    "SELECT s.user_id, s.expires_at, u.username, u.display_name, u.uid, u.silent, u.is_guest FROM sessions s JOIN users u ON u.user_id = s.user_id WHERE s.token_hash = ?"
  ).bind(await hashToken(token)).first();
  if (!row || row.expires_at < Date.now()) return null;
  // 顺带带上 uid / silent / isGuest：/api/me 与 WebSocket 握手就不用再查一次 users
  return {
    userId: row.user_id,
    username: row.username,
    displayName: row.display_name,
    uid: row.uid || "",
    silent: !!row.silent,
    isGuest: !!row.is_guest
  };
}

// 创建会话并写入 D1（可选 maxAgeSeconds，默认 30 天；游客 24 小时）
async function createSession(env, userId, maxAgeSeconds = SESSION_DAYS * 24 * 60 * 60) {
  const token = randomHex(32);
  const expiresAt = Date.now() + maxAgeSeconds * 1000;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
  ).bind(await hashToken(token), userId, expiresAt).run();
  return { token, maxAge: maxAgeSeconds };
}

// 清理过期会话（有界批量删除，避免登录/注册时触发全表长锁）
async function cleanExpiredSessions(env, limit = 200) {
  if (!env || !env.DB) return 0;
  try {
    const res = await env.DB.prepare(
      "DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE expires_at < ? LIMIT ?)"
    ).bind(Date.now(), limit).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  } catch (e) {
    return 0;
  }
}

// 定时清理超过 48 小时未转正且无活跃会话的临时游客账号（级联清除全部关联表，杜绝残留行复活进排行榜）
async function pruneExpiredGuests(env, now = Date.now()) {
  if (!env || !env.DB) return 0;
  await ensureGuestColumn(env);
  const cutoff = now - GUEST_TTL_MS;
  try {
    const { results } = await env.DB.prepare(
      `SELECT u.user_id FROM users u
        WHERE u.is_guest = 1 AND u.created_at < ?
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.user_id = u.user_id AND s.expires_at > ?)
        ORDER BY u.created_at ASC
        LIMIT 50`
    ).bind(cutoff, now).all();
    const ids = (results || []).map((r) => r.user_id).filter(Boolean);
    if (!ids.length) return 0;
    const ph = ids.map(() => "?").join(",");
    const tables = [
      "sessions", "game_stats", "season_scores", "season_daily_scores",
      "user_prefs", "user_achievements", "achievement_progress",
      "daily_progress", "daily_puzzle_solves", "bot_daily_gain"
    ];
    for (const tbl of tables) {
      try {
        await env.DB.prepare(`DELETE FROM ${tbl} WHERE user_id IN (${ph})`).bind(...ids).run();
      } catch (e) { /* 可选迁移表可能尚未建表，忽略 */ }
    }
    const res = await env.DB.prepare(`DELETE FROM users WHERE user_id IN (${ph})`).bind(...ids).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  } catch (e) {
    return 0;
  }
}

export {
  randomHex, sha256, derive, safeEqual, DUMMY_SALT_HEX,
  hashPassword, hashRecovery, hashToken,
  validateUsername, validatePassword, validateDisplayName, validateMotto, sanitizeProfileText,
  getSessionToken, sessionCookie, clearCookie,
  getCurrentUser, createSession, cleanExpiredSessions,
  allocateUid, canChangeName, NAME_COOLDOWN_MS,
  isRateLimited, bumpRate, clearRate, checkEdgeRateLimit,
  isLoginBlocked, recordLoginFail, clearLoginFails,
  isRegisterBlocked, recordRegister, clientIp, passwordIssue,
  ensureGuestColumn, isGuestBlocked, recordGuest, pruneExpiredGuests,
  GUEST_SESSION_SECONDS
};
