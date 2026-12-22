// 线上轻量 RUM 性能遥测与站长健康面板（M2.3 · 无 PII、日聚合、30 天自动清理）
import { getCurrentUser, clientIp, isRateLimited, bumpRate } from "./auth.js";
import { readJsonLimited } from "./security.js";
import { json, runBatch } from "./http.js";
import { ALL_GAMES } from "./room-db.js";

const VALID_GAMES = new Set(ALL_GAMES);
const KEEP_DAYS = 30;
const TEL_RATE_MAX = 60;
const TEL_RATE_WINDOW_MS = 60 * 60 * 1000;
let _telReady = false;

export async function ensureTelemetryTable(env) {
  if (_telReady || !env || !env.DB) return;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS perf_metrics (
         day_key TEXT NOT NULL,
         game TEXT NOT NULL,
         samples INTEGER NOT NULL DEFAULT 0,
         rtt_sum INTEGER NOT NULL DEFAULT 0,
         rtt_max INTEGER NOT NULL DEFAULT 0,
         p95_max INTEGER NOT NULL DEFAULT 0,
         fps_drops INTEGER NOT NULL DEFAULT 0,
         reconnects INTEGER NOT NULL DEFAULT 0,
         js_errors INTEGER NOT NULL DEFAULT 0,
         updated_at INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (day_key, game)
       )`
    ).run();
    _telReady = true;
  } catch (e) { /* 暂不可用时下次重试，不误置就绪 */ }
}

function bjDayKey(now = Date.now()) {
  const d = new Date(now + 8 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function isAdminUser(user, env) {
  if (!user || !user.uid || user.isGuest) return false;
  const raw = String((env && env.ADMIN_UIDS) || "").trim();
  if (!raw) return false;
  const set = new Set(raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean));
  return set.has(String(user.uid));
}

export async function prunePerfMetrics(env, now = Date.now()) {
  if (!env || !env.DB) return 0;
  await ensureTelemetryTable(env);
  const cutoff = bjDayKey(now - KEEP_DAYS * 24 * 60 * 60 * 1000);
  try {
    const res = await env.DB.prepare("DELETE FROM perf_metrics WHERE day_key < ?").bind(cutoff).run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
  } catch (e) {
    return 0;
  }
}

export async function handleTelemetry(pathname, request, env) {
  if (pathname === "/api/telemetry") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
    }
    const parsed = await readJsonLimited(request, 2048);
    if (parsed.error) return json({ error: parsed.error }, parsed.status || 400);
    const body = parsed.data || {};
    const game = String(body.game || "").toLowerCase();
    if (!VALID_GAMES.has(game)) return json({ error: "无效的游戏标识" }, 400);

    // 按 IP 限流防刷库污染监控面板（IP 仅进短期计数桶，不写入 perf_metrics）
    const ip = clientIp(request);
    if (ip) {
      const blocked = await isRateLimited(env, `tel:${ip}`, TEL_RATE_MAX, TEL_RATE_WINDOW_MS);
      if (blocked) return json({ error: "上报过于频繁" }, 429);
      await bumpRate(env, `tel:${ip}`, TEL_RATE_WINDOW_MS);
    }

    const clamp = (v, lo, hi) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : 0;
    };
    const rttAvg = clamp(body.rttAvg, 0, 10000);
    const rttP95 = clamp(body.rttP95, 0, 10000);
    const fpsDrops = clamp(body.fpsDrops, 0, 10000);
    const reconnects = clamp(body.reconnects, 0, 100);
    const jsErrors = clamp(body.jsErrors, 0, 100);

    await ensureTelemetryTable(env);
    const now = Date.now();
    const dayKey = bjDayKey(now);
    await env.DB.prepare(
      `INSERT INTO perf_metrics (day_key, game, samples, rtt_sum, rtt_max, p95_max, fps_drops, reconnects, js_errors, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day_key, game) DO UPDATE SET
         samples = samples + 1,
         rtt_sum = rtt_sum + excluded.rtt_sum,
         rtt_max = MAX(rtt_max, excluded.rtt_max),
         p95_max = MAX(p95_max, excluded.p95_max),
         fps_drops = fps_drops + excluded.fps_drops,
         reconnects = reconnects + excluded.reconnects,
         js_errors = js_errors + excluded.js_errors,
         updated_at = excluded.updated_at`
    ).bind(dayKey, game, rttAvg, rttAvg, rttP95, fpsDrops, reconnects, jsErrors, now).run();
    return json({ ok: true });
  }

  if (pathname === "/api/admin/health") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const user = await getCurrentUser(request, env);
    if (!user) return json({ error: "请先登录" }, 401);
    if (!isAdminUser(user, env)) return json({ error: "无权访问" }, 403);

    await ensureTelemetryTable(env);
    const since = bjDayKey(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const { results: metrics } = await env.DB.prepare(
      `SELECT day_key, game, samples, rtt_sum, rtt_max, p95_max, fps_drops, reconnects, js_errors, updated_at
         FROM perf_metrics
        WHERE day_key >= ?
        ORDER BY day_key DESC, game ASC`
    ).bind(since).all();

    const totals = await runBatch(env.DB, [
      env.DB.prepare(
        `SELECT SUM(CASE WHEN COALESCE(is_guest, 0) = 0 THEN 1 ELSE 0 END) AS users,
                SUM(CASE WHEN COALESCE(is_guest, 0) = 1 THEN 1 ELSE 0 END) AS guests
           FROM users`
      ),
      env.DB.prepare("SELECT COUNT(*) AS n FROM games"),
      env.DB.prepare("SELECT COUNT(*) AS n FROM rooms")
    ]);
    const uRow = totals[0]?.results?.[0] || {};
    return json({
      now: Date.now(),
      totals: {
        users: Number(uRow.users) || 0,
        guests: Number(uRow.guests) || 0,
        games: Number(totals[1]?.results?.[0]?.n) || 0,
        rooms: Number(totals[2]?.results?.[0]?.n) || 0
      },
      metrics: (metrics || []).map((r) => ({
        day: r.day_key,
        game: r.game,
        samples: r.samples,
        avgRtt: r.samples > 0 ? Math.round(r.rtt_sum / r.samples) : 0,
        maxRtt: r.rtt_max,
        maxP95: r.p95_max,
        fpsDrops: r.fps_drops,
        reconnects: r.reconnects,
        jsErrors: r.js_errors
      }))
    });
  }

  return null;
}
