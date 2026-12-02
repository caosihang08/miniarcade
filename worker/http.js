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
