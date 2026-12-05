-- P0/P1 维护迁移（只增不改）：
-- 1) 挑战书保留期清理索引：已结束的对局按 finished_at 批量删除，避免表无限增长。
-- 2) 人机局每日加分流水：每天每人每款游戏一行，只记实际入账的正分（输棋不写行），
--    用于计算本周累计，实现周上限与递减收益。不动 game_stats / games / 主积分 / 主排行榜。
CREATE INDEX IF NOT EXISTS idx_challenges_finished ON challenges(status, finished_at);

CREATE TABLE IF NOT EXISTS bot_daily_gain (
  user_id TEXT NOT NULL,
  game TEXT NOT NULL,
  day TEXT NOT NULL,
  gain INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, game, day)
);

CREATE INDEX IF NOT EXISTS idx_bot_daily_gain_day ON bot_daily_gain (day);
