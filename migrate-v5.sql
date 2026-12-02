-- 增量迁移 v5（P2 成长层）：积分 + 对局棋谱
-- 只做加法，不重建表，保留所有现有账号与战绩

-- 积分：Elo，初始 1000
ALTER TABLE players ADD COLUMN rating INTEGER NOT NULL DEFAULT 1000;

-- 对局记录：存完整棋谱，供复盘
CREATE TABLE IF NOT EXISTS games (
  game_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  black_user_id TEXT,
  white_user_id TEXT,
  black_name TEXT NOT NULL DEFAULT '',
  white_name TEXT NOT NULL DEFAULT '',
  winner INTEGER NOT NULL DEFAULT 0,     -- 1 黑 2 白 3 平局
  reason TEXT NOT NULL DEFAULT 'five',   -- five / draw / resign
  move_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  moves TEXT NOT NULL DEFAULT '[]',      -- JSON: [[row,col,player], ...]
  played_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_games_black ON games(black_user_id, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_white ON games(white_user_id, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_played ON games(played_at DESC);
