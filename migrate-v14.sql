-- 增量迁移 v14（T1 全站成就系统）：成就解锁记录与跨局进度
-- 成就定义是"配置即代码"（worker/achievements.js），这里只存"谁在什么时候解锁了哪个成就"。
-- 与主积分、排行榜完全独立：成就只写这两张表，不写 game_stats，不影响 rating。
-- 主键 (user_id, ach_key) 保证同一成就重复触发也只会有一行（幂等）。
CREATE TABLE IF NOT EXISTS user_achievements (
  user_id TEXT NOT NULL,
  ach_key TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL,
  game_id TEXT NOT NULL DEFAULT '',   -- 触发解锁的那一局（没有对局上下文时为空）
  PRIMARY KEY (user_id, ach_key)
);

-- 按成就统计已解锁人数（稀有度分档用），同时避免全表扫描
CREATE INDEX IF NOT EXISTS idx_user_achievements_key ON user_achievements(ach_key, user_id);

-- 跨局进度：只放"需要多局累积"的中间状态
--   win_gomoku / win_go / win_uno / win_ludo：四款各赢一局的四个标记
--   bot_streak：人机连胜的连续胜场计数（输了清零）
CREATE TABLE IF NOT EXISTS achievement_progress (
  user_id TEXT NOT NULL,
  ach_key TEXT NOT NULL,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, ach_key)
);
