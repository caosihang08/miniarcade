-- ⚠️ 只执行一次：v1 → v2 增量迁移（保留所有现有账号数据）
-- 新增：固定 UID、个性宣言、昵称修改时间戳、UID 计数器
-- 重复执行会因列已存在而报错，这属于正常现象，不要重试
-- 全新部署请直接用 schema.sql，不要用本文件
ALTER TABLE users ADD COLUMN uid TEXT;
ALTER TABLE users ADD COLUMN motto TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN name_changed_at INTEGER NOT NULL DEFAULT 0;

-- UID 分配计数器（原子递增，避免并发重号）
CREATE TABLE IF NOT EXISTS counters (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT OR IGNORE INTO counters (k, v) VALUES ('uid', 10000000);

-- 已有账号的 uid 留空，由应用层在首次访问时惰性分配（逻辑见 worker/auth.js）
-- uid 唯一性由应用层分配逻辑 + 唯一索引保证
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uid ON users(uid);
