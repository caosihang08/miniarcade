// 统一安全响应头 + CSRF 校验 + 请求体大小限制
// 目标：防 XSS、点击劫持、MIME 嗅探、信息泄露、混合内容、跨站请求伪造、超大请求

// 内容安全策略：本站没有内联脚本、没有外部资源，可以卡得很严
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'"
].join("; ");

// JSON 请求体上限：本站最大请求只有昵称/宣言，8KB 足够
const MAX_JSON_BYTES = 8 * 1024;

function isLocal(host) {
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host || "");
}

// 给任意 Response 追安全头
function withSecurityHeaders(response, request) {
  // WebSocket 升级响应（101）必须原样返回，包装会破坏握手
  if (response.status === 101 || response.webSocket) return response;

  const url = new URL(request.url);
  const https = url.protocol === "https:";
  const local = isLocal(url.host);

  const headers = new Headers(response.headers);

  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "geolocation=(), camera=(), microphone=(), payment=()");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");

  // 只在真正的 HTTPS 环境注入 HSTS
  headers.set("Content-Security-Policy", CSP);
  if (https && !local) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

// CSRF 纵深防御：状态变更请求校验 Origin
// SameSite=Lax 已挡掉大部分跨站 POST，这里再挡一层（也覆盖部分老浏览器）
// 只校验浏览器发来的请求（带 Origin）；curl 等无 Origin 的请求放行
function checkPostOrigin(request) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;

  const origin = request.headers.get("Origin");
  if (!origin) return true; // 非浏览器客户端不带 Origin

  const url = new URL(request.url);
  return origin === url.origin;
}

// 安全读取 JSON：限制大小，避免超大 payload 拖垮 Worker
async function readJsonLimited(request) {
  const lenHeader = request.headers.get("Content-Length");
  if (lenHeader && Number(lenHeader) > MAX_JSON_BYTES) {
    return { error: "请求体过大" };
  }
  let text;
  try {
    text = await request.text();
  } catch (e) {
    return { error: "读取请求失败" };
  }
  if (text.length > MAX_JSON_BYTES) return { error: "请求体过大" };
  try {
    const data = JSON.parse(text);
    // JSON 合法但不是对象（如 null / 数字）时统一返回空对象，避免后续取值抛错
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "请求格式错误" };
    }
    return { data };
  } catch (e) {
    return { error: "请求格式错误" };
  }
}

export { withSecurityHeaders, checkPostOrigin, readJsonLimited, MAX_JSON_BYTES };
