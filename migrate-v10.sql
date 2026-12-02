-- 增量迁移 v10：个人偏好跟随账号 + 清理历史遗留表
-- 1) 设置与新手指引进度存到账号下，换设备/换浏览器自动恢复
-- 2) players 表在 v7 已迁入 game_stats，运行时不再使用，清掉减少冗余

CREATE TABLE IF NOT EXISTS user_prefs (
  user_id TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL DEFAULT '',
  guide_json TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

DROP TABLE IF EXISTS players;
