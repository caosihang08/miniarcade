// 账号相关 HTTP 接口
import {
  randomHex, derive, safeEqual, hashPassword, hashRecovery, hashToken,
  validateUsername, validatePassword, validateDisplayName,
  getSessionToken, sessionCookie, clearCookie,
  getCurrentUser, createSession, cleanExpiredSessions
} from "./auth.js";

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers }
  });
}

// 生成易读的恢复码：16 位，显示成 XXXX-XXXX-XXXX-XXXX
function makeRecoveryCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 去掉易混淆的 0/O/1/I
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const raw = [...bytes].map(b => chars[b % chars.length]).join("");
  return raw.match(/.{1,4}/g).join("-");
}
function normalizeCode(s) {
  return typeof s === "string" ? s.replace(/[-\s]/g, "").toUpperCase() : "";
}

export async function handleAuth(pathname, request, env) {
  // 查询当前登录状态
  if (pathname === "/api/me" && request.method === "GET") {
    const user = await getCurrentUser(request, env);
    return json({ user });
  }

  // 注册
  if (pathname === "/api/register" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "请求格式错误" }, 400); }

    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    const displayName = String(body.displayName || "").trim();

    if (!validateUsername(username)) return json({ error: "账号需 3-20 位字母、数字或下划线" }, 400);
    if (!validatePassword(password)) return json({ error: "密码需 6-64 位" }, 400);
    if (!validateDisplayName(displayName)) return json({ error: "昵称需 1-12 个字符" }, 400);

    const exists = await env.DB.prepare("SELECT user_id FROM users WHERE username = ?").bind(username).first();
    if (exists) return json({ error: "该账号已被注册" }, 409);

    const userId = randomHex(16);
    const salt = randomHex(16);
    const passwordHash = await hashPassword(password, salt);
    const recoveryCode = makeRecoveryCode();
    const recoveryHash = await hashRecovery(normalizeCode(recoveryCode));

    await env.DB.prepare(
      `INSERT INTO users (user_id, username, display_name, password_hash, salt, recovery_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(userId, username, displayName, passwordHash, salt, recoveryHash, Date.now()).run();

    await cleanExpiredSessions(env);
    const session = await createSession(env, userId);

    return json({
      ok: true,
      recoveryCode, // 仅此一次返回，之后无法再查看
      user: { userId, username, displayName }
    }, 200, { "Set-Cookie": sessionCookie(session.token, session.maxAge) });
  }

  // 登录
  if (pathname === "/api/login" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "请求格式错误" }, 400); }
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (!username || !password) return json({ error: "请填写账号和密码" }, 400);

    const row = await env.DB.prepare(
      "SELECT user_id, username, display_name, password_hash, salt FROM users WHERE username = ?"
    ).bind(username).first();
    if (!row) return json({ error: "账号或密码错误" }, 401);

    const computed = await derive(password, row.salt);
    if (!safeEqual(computed, row.password_hash)) return json({ error: "账号或密码错误" }, 401);

    await cleanExpiredSessions(env);
    const session = await createSession(env, row.user_id);
    return json({
      ok: true,
      user: { userId: row.user_id, username: row.username, displayName: row.display_name }
    }, 200, { "Set-Cookie": sessionCookie(session.token, session.maxAge) });
  }

  // 退出登录
  if (pathname === "/api/logout" && request.method === "POST") {
    const token = getSessionToken(request);
    if (token) {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hashToken(token)).run();
    }
    return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  }

  // 凭恢复码重置密码（同时作废旧恢复码，发放新的）
  if (pathname === "/api/recover" && request.method === "POST") {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "请求格式错误" }, 400); }
    const username = String(body.username || "").trim().toLowerCase();
    const code = normalizeCode(body.recoveryCode);
    const newPassword = String(body.newPassword || "");

    if (!validatePassword(newPassword)) return json({ error: "新密码需 6-64 位" }, 400);
    const row = await env.DB.prepare(
      "SELECT user_id, recovery_hash FROM users WHERE username = ?"
    ).bind(username).first();
    if (!row) return json({ error: "账号不存在" }, 404);

    const codeHash = await hashRecovery(code);
    if (!safeEqual(codeHash, row.recovery_hash)) return json({ error: "恢复码不正确" }, 401);

    const salt = randomHex(16);
    const passwordHash = await hashPassword(newPassword, salt);
    const newCode = makeRecoveryCode();
    const newCodeHash = await hashRecovery(normalizeCode(newCode));
    await env.DB.prepare(
      "UPDATE users SET password_hash = ?, salt = ?, recovery_hash = ? WHERE user_id = ?"
    ).bind(passwordHash, salt, newCodeHash, row.user_id).run();
    // 旧会话全部失效
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.user_id).run();

    return json({ ok: true, recoveryCode: newCode });
  }

  return null; // 不是认证接口
}
