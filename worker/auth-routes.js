// 账号相关 HTTP 接口
import {
  randomHex, derive, safeEqual, DUMMY_SALT_HEX, hashPassword, hashRecovery, hashToken,
  validateUsername, validatePassword, validateDisplayName, validateMotto, sanitizeProfileText,
  getSessionToken, sessionCookie, clearCookie,
  getCurrentUser, createSession, cleanExpiredSessions,
  allocateUid, canChangeName, NAME_COOLDOWN_MS,
  isLoginBlocked, recordLoginFail, clearLoginFails,
  isRegisterBlocked, recordRegister, clientIp, passwordIssue, checkEdgeRateLimit,
  ensureGuestColumn, isGuestBlocked, recordGuest, GUEST_SESSION_SECONDS
} from "./auth.js";
import { randomInt } from "./rng.js";
import { readJsonLimited } from "./security.js";
import { json } from "./http.js";
import { liveRoomOf, ALL_GAMES } from "./room-db.js";
import { screenPublicProfileText } from "./moderation.js";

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

// 偏好 JSON：最多两层对象，叶子是短字符串/有限数字/布尔，防止塞入奇怪结构
function validPrefs(value, depth = 0) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length > 60) return false;
  for (const k of keys) {
    if (!/^[A-Za-z][A-Za-z0-9_:.-]{0,39}$/.test(k)) return false;
    const v = value[k];
    if (v === null) continue;
    if (typeof v === "object") {
      if (depth >= 2 || !validPrefs(v, depth + 1)) return false;
    } else if (typeof v === "string") {
      if (v.length > 200) return false;
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) return false;
    } else if (typeof v !== "boolean") {
      return false;
    }
  }
  return true;
}

function parsePrefs(raw) {
  try {
    const v = JSON.parse(raw || "null");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch (e) { return null; }
}

export async function handleAuth(pathname, request, env) {
  // 查询当前登录状态（顺带为迁移前的老账号补齐 UID）
  if (pathname === "/api/me" && request.method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ user: null });
    const uid = user.uid || await allocateUid(env, user.userId);
    return json({ user: { ...user, uid } });
  }

  // 个人主页资料：账号信息 + 战绩 + 昵称冷却（合并为单次 game_stats 读取）
  if (pathname === "/api/profile" && request.method === "GET") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const uid = user.uid || await allocateUid(env, user.userId);
    const [row, perGameRes, cooldown, live] = await Promise.all([
      env.DB.prepare(
        "SELECT display_name, motto, name_changed_at, created_at, silent FROM users WHERE user_id = ?"
      ).bind(user.userId).first(),
      env.DB.prepare(
        "SELECT game, wins, losses, draws, rating FROM game_stats WHERE user_id = ?"
      ).bind(user.userId).all(),
      canChangeName(env, user.userId),
      liveRoomOf(env, user.userId, 2 * 60 * 60 * 1000, { publicOnly: false })
    ]);
    const perGame = perGameRes?.results || [];
    const byGame = {};
    for (const g of ALL_GAMES) {
      const r = perGame.find((x) => x.game === g);
      byGame[g] = {
        wins: r?.wins || 0,
        losses: r?.losses || 0,
        draws: r?.draws || 0,
        rating: r?.rating ?? 1000
      };
    }
    const stats = byGame.gomoku;
    return json({
      profile: {
        userId: user.userId,
        uid,
        username: user.username,
        displayName: row?.display_name || user.displayName,
        motto: row?.motto || "",
        createdAt: row?.created_at || 0,
        silent: !!(row?.silent),
        isGuest: !!user.isGuest,
        wins: stats.wins,
        losses: stats.losses,
        draws: stats.draws,
        rating: stats.rating,
        byGame,
        inGame: !!live,
        activeRoom: live ? live.room : "",
        activeGame: live ? live.game : ""
      },
      cooldown
    });
  }

  // 修改资料：昵称（30分钟冷却）/ 宣言（随时可改）
  if (pathname === "/api/profile" && request.method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const body = parsed.data;

    const wantsName = body.displayName !== undefined;
    const wantsMotto = body.motto !== undefined;
    const wantsSilent = body.silent !== undefined;
    if (!wantsName && !wantsMotto && !wantsSilent) return json({ error: "没有要修改的内容" }, 400);

    // 静默行动：观战时不出现在别人的观战列表里（随时可改，无冷却）
    if (wantsSilent) {
      await env.DB.prepare("UPDATE users SET silent = ? WHERE user_id = ?")
        .bind(body.silent ? 1 : 0, user.userId).run();
    }

    // 两个字段独立处理：一个失败不影响另一个，避免"改昵称被冷却拒绝连宣言都存不上"
    let nameError = null, mottoError = null;
    let nameChanged = false;
    let cooldown = null;

    if (wantsMotto) {
      const motto = sanitizeProfileText(body.motto);
      const modMotto = screenPublicProfileText(motto);
      if (!validateMotto(motto)) {
        mottoError = "宣言最多 60 字";
      } else if (!modMotto.ok) {
        mottoError = modMotto.reason;
      } else {
        await env.DB.prepare(
          "UPDATE users SET motto = ? WHERE user_id = ?"
        ).bind(motto, user.userId).run();
      }
    }

    if (wantsName) {
      const newName = sanitizeProfileText(body.displayName);
      const modName = screenPublicProfileText(newName);
      if (!validateDisplayName(newName)) {
        nameError = "昵称需 1-12 个字符";
      } else if (!modName.ok) {
        nameError = modName.reason;
      } else {
        const current = await env.DB.prepare(
          "SELECT display_name FROM users WHERE user_id = ?"
        ).bind(user.userId).first();
        if (newName === current?.display_name) {
          nameError = "新昵称与当前相同";
        } else {
          const cd = await canChangeName(env, user.userId);
          if (!cd.allowed) {
            nameError = "昵称 30 分钟内只能修改一次";
            cooldown = cd;
          } else {
            // 条件更新：只有 name_changed_at 仍是刚才读到的值才生效。
            // 否则两个并发请求会同时通过冷却检查，30 分钟冷却形同虚设。
            const expected = cd.nextAt - NAME_COOLDOWN_MS;
            const upd = await env.DB.prepare(
              "UPDATE users SET display_name = ?, name_changed_at = ? WHERE user_id = ? AND name_changed_at = ?"
            ).bind(newName, Date.now(), user.userId, expected).run();
            if (!upd.meta || upd.meta.changes !== 1) {
              nameError = "昵称 30 分钟内只能修改一次";
              cooldown = await canChangeName(env, user.userId);
            } else {
              // 同步排行榜里的显示名，避免改名后看板还是旧名
              await env.DB.prepare(
                "UPDATE game_stats SET name = ? WHERE user_id = ?"
              ).bind(newName, user.userId).run();
              nameChanged = true;
            }
          }
        }
      }
    }

    // 两个都失败才算失败；只有一个失败时返回 200 并说明哪项没成功
    if (nameError && mottoError) {
      return json({ error: nameError, nameError, mottoError }, 400);
    }
    return json({
      ok: true,
      nameChanged,
      nameError: nameError || null,
      mottoError: mottoError || null,
      silent: wantsSilent ? !!body.silent : undefined,
      cooldown
    }, 200);
  }

  // 注册
  if (pathname === "/api/register" && request.method === "POST") {
    // 边缘速率限制优先于 JSON 解析、D1 查询与 PBKDF2，零 D1/CPU 消耗挡住刷注册脚本
    const regIp = clientIp(request);
    if (regIp && !(await checkEdgeRateLimit(env && env.RL_AUTH, `reg:${regIp}`))) {
      return json({ error: "当前网络注册过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    if (!(await checkEdgeRateLimit(env && env.RL_GLOBAL_SIGNUP, "global:register"))) {
      return json({ error: "当前注册通道繁忙，请稍后再试" }, 429, { "Retry-After": "60" });
    }

    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const body = parsed.data;

    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    const displayName = sanitizeProfileText(body.displayName);

    if (!validateUsername(username)) return json({ error: "账号需 3-20 位字母、数字或下划线" }, 400);
    if (!validatePassword(password)) return json({ error: "密码需 8-64 位" }, 400);
    if (!validateDisplayName(displayName)) return json({ error: "昵称需 1-12 个字符" }, 400);
    const modName = screenPublicProfileText(displayName);
    if (!modName.ok) return json({ error: modName.reason }, 400);

    // 弱密码拦截
    const pwIssue = passwordIssue(password);
    if (pwIssue) return json({ error: pwIssue }, 400);

    // 注册频率限制（小时级持久桶）：同一 IP 每小时最多 30 个账号（够十来人聚会，同时挡批量注册）
    const regBlocked = await isRegisterBlocked(env, regIp);
    if (regBlocked) {
      const remainMin = Math.ceil((regBlocked.until - Date.now()) / 60000);
      return json({ error: `当前网络注册过于频繁，请 ${remainMin} 分钟后再试` }, 429);
    }

    const exists = await env.DB.prepare("SELECT user_id FROM users WHERE username = ?").bind(username).first();
    if (exists) return json({ error: "该账号已被注册" }, 409);

    const userId = randomHex(16);
    const salt = randomHex(16);
    const passwordHash = await hashPassword(password, salt);
    const recoveryCode = makeRecoveryCode();
    const recoveryHash = await hashRecovery(normalizeCode(recoveryCode));

    try {
      await env.DB.prepare(
        `INSERT INTO users (user_id, username, display_name, password_hash, salt, recovery_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(userId, username, displayName, passwordHash, salt, recoveryHash, Date.now()).run();
    } catch (e) {
      if (/UNIQUE/i.test(String(e && e.message || e))) {
        return json({ error: "该账号已被注册" }, 409);
      }
      throw e;
    }

    // 注册时立即分配终身不变的 UID
    const uid = await allocateUid(env, userId);
    // 计数（只有真正创建成功才计入配额）
    await recordRegister(env, regIp);

    await cleanExpiredSessions(env);
    const session = await createSession(env, userId);

    return json({
      ok: true,
      uid,           // 终身不变，注册页会重点提示
      recoveryCode,  // 仅此一次返回，之后无法再查看
      user: { userId, uid, username, displayName }
    }, 200, { "Set-Cookie": sessionCookie(session.token, session.maxAge) });
  }

  // 登录
  if (pathname === "/api/login" && request.method === "POST") {
    const ip = clientIp(request);
    if (ip && !(await checkEdgeRateLimit(env && env.RL_AUTH, `login:${ip}`))) {
      return json({ error: "当前网络登录尝试过多，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const body = parsed.data;
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (!username || !password) return json({ error: "请填写账号和密码" }, 400);
    // 上限 64 位：防止构造超长密码拖垮 100k 次 PBKDF2 CPU 预算
    if (password.length > 64) return json({ error: "账号或密码错误" }, 401);

    // 限流（小时级持久桶）：同一账号在同一网络下失败过多只锁该账号；跨 IP 单账号与 IP 整体另有兜底上限
    const blocked = await isLoginBlocked(env, ip, username);
    if (blocked) {
      const remainMin = Math.ceil((blocked.until - Date.now()) / 60000);
      const msg = blocked.scope === "account"
        ? `该账号密码错误次数过多，请 ${remainMin} 分钟后再试`
        : `当前网络登录尝试过多，请 ${remainMin} 分钟后再试`;
      return json({ error: msg }, 429);
    }

    await ensureGuestColumn(env);
    const row = await env.DB.prepare(
      "SELECT user_id, username, display_name, password_hash, salt, is_guest FROM users WHERE username = ?"
    ).bind(username).first();
    if (!row || row.is_guest) {
      // 执行一次等价 PBKDF2 均衡响应耗时，防止时序枚举用户名
      await derive(password, DUMMY_SALT_HEX);
      await recordLoginFail(env, ip, username);
      return json({ error: "账号或密码错误" }, 401);
    }

    const computed = await derive(password, row.salt);
    if (!safeEqual(computed, row.password_hash)) {
      await recordLoginFail(env, ip, username);
      return json({ error: "账号或密码错误" }, 401);
    }

    // 登录成功清空该账号在本网络的失败计数
    await clearLoginFails(env, ip, username);
    await cleanExpiredSessions(env);
    const session = await createSession(env, row.user_id);
    const uid = await allocateUid(env, row.user_id);
    return json({
      ok: true,
      user: { userId: row.user_id, uid, username: row.username, displayName: row.display_name }
    }, 200, { "Set-Cookie": sessionCookie(session.token, session.maxAge) });
  }

  // 游客免注册快速试玩：显式 POST 创建 24h 临时会话（不破坏匿名 401 边界）
  if (pathname === "/api/auth/guest" && request.method === "POST") {
    const ip = clientIp(request);
    if (ip && !(await checkEdgeRateLimit(env && env.RL_AUTH, `guest:${ip}`))) {
      return json({ error: "当前网络试玩创建过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    if (!(await checkEdgeRateLimit(env && env.RL_GLOBAL_SIGNUP, "global:guest"))) {
      return json({ error: "当前试玩通道繁忙，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    await ensureGuestColumn(env);
    const blocked = await isGuestBlocked(env, ip);
    if (blocked) {
      const remainMin = Math.ceil((blocked.until - Date.now()) / 60000);
      return json({ error: `当前网络试玩创建过于频繁，请 ${remainMin} 分钟后再试` }, 429);
    }
    let body = {};
    try {
      const parsed = await readJsonLimited(request);
      if (!parsed.error && parsed.data && typeof parsed.data === "object") body = parsed.data;
    } catch (e) { /* 允许空请求体 */ }
    const rawName = sanitizeProfileText(body.displayName);
    const modGuest = screenPublicProfileText(rawName);
    const displayName = (validateDisplayName(rawName) && modGuest.ok) ? rawName : `游客·${1000 + randomInt(9000)}`;
    const userId = "guest_" + randomHex(12);
    const username = "guest_" + randomHex(6);
    const dummy = randomHex(32);
    await env.DB.prepare(
      `INSERT INTO users (user_id, username, display_name, password_hash, salt, recovery_hash, is_guest, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
    ).bind(userId, username, displayName, dummy, dummy, dummy, Date.now()).run();
    const uid = await allocateUid(env, userId);
    await recordGuest(env, ip);
    await cleanExpiredSessions(env);
    const session = await createSession(env, userId, GUEST_SESSION_SECONDS);
    return json({
      ok: true,
      user: { userId, uid, username, displayName, silent: false, isGuest: true }
    }, 200, { "Set-Cookie": sessionCookie(session.token, session.maxAge) });
  }

  // 游客一键转正：原地保留 user_id / UID 与本局全部战绩，转为 30 天正式账号
  if (pathname === "/api/auth/upgrade" && request.method === "POST") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先进入游戏或登录" }, 401);
    if (!user.isGuest) return json({ error: "当前已是正式账号" }, 400);

    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const body = parsed.data;
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");
    const displayName = sanitizeProfileText(body.displayName);

    if (!validateUsername(username)) return json({ error: "账号需 3-20 位字母、数字或下划线" }, 400);
    if (!validatePassword(password)) return json({ error: "密码需 8-64 位" }, 400);
    if (!validateDisplayName(displayName)) return json({ error: "昵称需 1-12 个字符" }, 400);
    const modUp = screenPublicProfileText(displayName);
    if (!modUp.ok) return json({ error: modUp.reason }, 400);
    const pwIssue = passwordIssue(password);
    if (pwIssue) return json({ error: pwIssue }, 400);

    const regIp = clientIp(request);
    if (regIp && !(await checkEdgeRateLimit(env && env.RL_AUTH, `reg:${regIp}`))) {
      return json({ error: "当前网络注册过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    const regBlocked = await isRegisterBlocked(env, regIp);
    if (regBlocked) {
      const remainMin = Math.ceil((regBlocked.until - Date.now()) / 60000);
      return json({ error: `当前网络注册过于频繁，请 ${remainMin} 分钟后再试` }, 429);
    }

    const exists = await env.DB.prepare("SELECT user_id FROM users WHERE username = ?").bind(username).first();
    if (exists) return json({ error: "该账号已被注册" }, 409);

    const salt = randomHex(16);
    const passwordHash = await hashPassword(password, salt);
    const recoveryCode = makeRecoveryCode();
    const recoveryHash = await hashRecovery(normalizeCode(recoveryCode));

    try {
      const upd = await env.DB.prepare(
        `UPDATE users
            SET username = ?, display_name = ?, password_hash = ?, salt = ?, recovery_hash = ?, is_guest = 0
          WHERE user_id = ? AND is_guest = 1`
      ).bind(username, displayName, passwordHash, salt, recoveryHash, user.userId).run();
      if (!upd.meta || upd.meta.changes !== 1) {
        return json({ error: "账号状态已变更，请刷新重试" }, 409);
      }
    } catch (e) {
      if (/UNIQUE/i.test(String(e && e.message || e))) {
        return json({ error: "该账号已被注册" }, 409);
      }
      throw e;
    }

    await env.DB.prepare("UPDATE game_stats SET name = ? WHERE user_id = ?").bind(displayName, user.userId).run();
    const oldToken = getSessionToken(request);
    if (oldToken) {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hashToken(oldToken)).run();
    }
    await recordRegister(env, regIp);
    const uid = user.uid || await allocateUid(env, user.userId);
    const session = await createSession(env, user.userId);
    return json({
      ok: true,
      upgraded: true,
      uid,
      recoveryCode,
      user: { userId: user.userId, uid, username, displayName, isGuest: false }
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
    const ip = clientIp(request);
    if (ip && !(await checkEdgeRateLimit(env && env.RL_AUTH, `rec:${ip}`))) {
      return json({ error: "尝试过于频繁，请稍后再试" }, 429, { "Retry-After": "60" });
    }
    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const body = parsed.data;
    const username = String(body.username || "").trim().toLowerCase();
    const code = normalizeCode(body.recoveryCode);
    const newPassword = String(body.newPassword || "");

    if (!validatePassword(newPassword)) return json({ error: "新密码需 8-64 位" }, 400);
    const pwIssue = passwordIssue(newPassword);
    if (pwIssue) return json({ error: pwIssue }, 400);
    if (!username || !code) return json({ error: "请填写账号和恢复码" }, 400);

    const blocked = await isLoginBlocked(env, ip, username);
    if (blocked) {
      const remainMin = Math.ceil((blocked.until - Date.now()) / 60000);
      return json({ error: `尝试过于频繁，请 ${remainMin} 分钟后再试` }, 429);
    }

    const row = await env.DB.prepare(
      "SELECT user_id, recovery_hash FROM users WHERE username = ?"
    ).bind(username).first();
    if (!row) {
      await recordLoginFail(env, ip, username);
      return json({ error: "账号或恢复码不正确" }, 401);
    }

    const codeHash = await hashRecovery(code);
    if (!safeEqual(codeHash, row.recovery_hash)) {
      await recordLoginFail(env, ip, username);
      return json({ error: "账号或恢复码不正确" }, 401);
    }
    await clearLoginFails(env, ip, username);

    const salt = randomHex(16);
    const passwordHash = await hashPassword(newPassword, salt);
    const newCode = makeRecoveryCode();
    const newCodeHash = await hashRecovery(normalizeCode(newCode));
    // 条件更新：校验 recovery_hash 仍是刚才匹配的值，彻底封堵同一恢复码并发重放竞态
    const upd = await env.DB.prepare(
      "UPDATE users SET password_hash = ?, salt = ?, recovery_hash = ? WHERE user_id = ? AND recovery_hash = ?"
    ).bind(passwordHash, salt, newCodeHash, row.user_id, row.recovery_hash).run();
    if (!upd.meta || upd.meta.changes !== 1) {
      return json({ error: "恢复码已失效，请重新尝试" }, 409);
    }
    // 旧会话全部失效
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.user_id).run();

    return json({ ok: true, recoveryCode: newCode });
  }

  // ===== 个人偏好：设置与新手指引进度，跟着账号走 =====
  if (pathname === "/api/prefs" && request.method === "GET") {
    const user = await getCurrentUser(request, env);
    // 未登录也返回 200，前端不用为"没登录"处理一个 401 分支
    if (!user) return json({ loggedIn: false, settings: null, guide: null, updatedAt: 0 });
    const row = await env.DB.prepare(
      "SELECT settings_json, guide_json, updated_at FROM user_prefs WHERE user_id = ?"
    ).bind(user.userId).first();
    return json({
      loggedIn: true,
      userId: user.userId,
      settings: parsePrefs(row?.settings_json),
      guide: parsePrefs(row?.guide_json),
      updatedAt: row?.updated_at || 0
    });
  }

  if (pathname === "/api/prefs" && request.method === "PUT") {
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const body = parsed.data;
    const hasSettings = body.settings !== undefined;
    const hasGuide = body.guide !== undefined;
    if (!hasSettings && !hasGuide) return json({ error: "没有要保存的内容" }, 400);

    let settingsJson = "";
    let guideJson = "";
    if (hasSettings) {
      if (!validPrefs(body.settings)) return json({ error: "设置格式不正确" }, 400);
      settingsJson = JSON.stringify(body.settings);
      if (settingsJson.length > 6000) return json({ error: "设置内容过长" }, 400);
    }
    if (hasGuide) {
      if (!validPrefs(body.guide)) return json({ error: "引导进度格式不正确" }, 400);
      guideJson = JSON.stringify(body.guide);
      if (guideJson.length > 6000) return json({ error: "引导内容过长" }, 400);
    }

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO user_prefs (user_id, settings_json, guide_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         settings_json = CASE WHEN excluded.settings_json = '' THEN user_prefs.settings_json ELSE excluded.settings_json END,
         guide_json = CASE WHEN excluded.guide_json = '' THEN user_prefs.guide_json ELSE excluded.guide_json END,
         updated_at = excluded.updated_at`
    ).bind(user.userId, settingsJson, guideJson, now).run();

    const row = await env.DB.prepare(
      "SELECT settings_json, guide_json, updated_at FROM user_prefs WHERE user_id = ?"
    ).bind(user.userId).first();
    return json({
      ok: true,
      settings: parsePrefs(row?.settings_json),
      guide: parsePrefs(row?.guide_json),
      updatedAt: row?.updated_at || now
    });
  }

  return null; // 不是认证接口
}
