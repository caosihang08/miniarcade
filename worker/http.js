// 统一的 HTTP 小工具：所有 API 共用一份 JSON 响应与容错解析
// 之前 index / auth-routes / social-routes 各自复制了一份 json()，行为容易走偏

export function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      // API 一律不缓存：否则改名、登出、设置同步后会读到旧值
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

// 容错解析 JSON 数组：数据库里的坏数据回退为空数组
export function parseJsonArray(raw) {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value : [];
  } catch (e) {
    return [];
  }
}

// 兼容 D1 batch 与本地测试 shim（无 batch 方法时自动顺序执行）
export async function runBatch(db, stmts) {
  if (!db || !Array.isArray(stmts) || !stmts.length) return [];
  if (typeof db.batch === "function") return db.batch(stmts);
  const out = [];
  for (const s of stmts) {
    if (s && typeof s.all === "function") out.push(await s.all());
    else if (s && typeof s.run === "function") out.push(await s.run());
    else out.push({ results: [] });
  }
  return out;
}

// 确定性 JSON 序列化：键排序并遵守标准 JSON 语义（对象跳过 undefined/function，数组映射为 null）
export function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) {
    return "[" + value.map((v) => (v === undefined || typeof v === "function" || typeof v === "symbol" ? "null" : stableStringify(v))).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    parts.push(JSON.stringify(k) + ":" + stableStringify(v));
  }
  return "{" + parts.join(",") + "}";
}
