-- ⚠️ 只执行一次：v3 → v4 增量迁移（保留所有现有数据）
-- rooms 增加 last_active_at，与 created_at 区分语义
ALTER TABLE rooms ADD COLUMN last_active_at INTEGER NOT NULL DEFAULT 0;
-- 已有房间用创建时间兜底作为活跃时间
UPDATE rooms SET last_active_at = created_at WHERE last_active_at = 0;
