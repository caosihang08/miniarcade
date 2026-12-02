-- ⚠️ 只执行一次：v2 → v3 增量迁移（保留所有现有账号数据）
-- 新增：登录失败限流表
CREATE TABLE IF NOT EXISTS login_fails (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
