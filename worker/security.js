// 统一安全响应头 + CSRF 校验 + 请求体大小限制
// 目标：防 XSS、点击劫持、MIME 嗅探、信息泄露、混合内容、跨站请求伪造、超大请求

// 内容安全策略：本站没有内联脚本、没有外部资源，可以卡得很严
// media-src 放行 data: 以支持 sound-synth.js 的离线 WAV 兜底音频播放
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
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

// 校验请求是否来自跨站浏览器上下文（Origin → Sec-Fetch-Site → Referer 三层纵深校验）
// 兼容不带浏览器来源头的非浏览器客户端；浏览器跨站请求与 Origin: null 一律拦截
function isAllowedBrowserOrigin(request) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin) {
    try {
      return new URL(origin).origin === url.origin;
    } catch (e) {
      return false;
    }
  }
  const sfs = (request.headers.get("Sec-Fetch-Site") || "").toLowerCase();
  if (sfs === "cross-site") return false;
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch (e) {
      return false;
    }
  }
  return true;
}

// CSRF 纵深防御：状态变更请求校验 Origin / Sec-Fetch-Site / Referer
// SameSite=Lax 已挡掉大部分跨站 POST，这里再挡一层（也覆盖部分老浏览器）
function checkPostOrigin(request) {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  return isAllowedBrowserOrigin(request);
}

// WebSocket 握手来源校验：防止跨站 WebSocket 劫持（CSWSH）
function checkWsOrigin(request) {
  return isAllowedBrowserOrigin(request);
}

// 安全流式读取 JSON：按真实 UTF-8 字节数在流读取阶段即时截断，防止分块超大 payload 拖垮 Worker 内存
async function readJsonLimited(request, maxBytes = MAX_JSON_BYTES) {
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Math.trunc(Number(maxBytes))
    : MAX_JSON_BYTES;
  const lenHeader = request.headers.get("Content-Length");
  if (lenHeader && Number(lenHeader) > limit) {
    return { error: "请求体过大", status: 413 };
  }
  let text = "";
  try {
    if (request.body && typeof request.body.getReader === "function") {
      const reader = request.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let total = 0;
      const chunks = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          try { await reader.cancel(); } catch (e) { /* 忽略 */ }
          return { error: "请求体过大", status: 413 };
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      text = chunks.join("");
    } else {
      text = await request.text();
      if (new TextEncoder().encode(text).byteLength > limit) {
        return { error: "请求体过大", status: 413 };
      }
    }
  } catch (e) {
    return { error: "读取请求失败", status: 400 };
  }
  try {
    const data = JSON.parse(text);
    // JSON 合法但不是对象（如 null / 数字）时统一返回错误，避免后续取值抛错
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { error: "请求格式错误", status: 400 };
    }
    return { data };
  } catch (e) {
    return { error: "请求格式错误", status: 400 };
  }
}

export { withSecurityHeaders, checkPostOrigin, checkWsOrigin, readJsonLimited, MAX_JSON_BYTES };
