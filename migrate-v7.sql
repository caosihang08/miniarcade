-- 增量迁移 v7：多游戏支持（为 UNO 做准备）
-- 1) 战绩拆成"按游戏"记录：五子棋与 UNO 各自独立积分与胜负
-- 2) 房间与对局记录带上所属游戏
-- 3) 把现有 players 数据原样搬进 game_stats（game='gomoku'），不丢任何战绩

ALTER TABLE rooms ADD COLUMN game TEXT NOT NULL DEFAULT 'gomoku';
ALTER TABLE games ADD COLUMN game TEXT NOT NULL DEFAULT 'gomoku';
-- 多玩家对局（UNO 最多 4 人）无法用 black/white 两列表达，单独存参与者
ALTER TABLE games ADD COLUMN players_json TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS game_stats (
  user_id TEXT NOT NULL,
  game TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  rating INTEGER NOT NULL DEFAULT 1000,
  active_room TEXT NOT NULL DEFAULT '',
  active_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, game)
);

-- 迁移已有战绩：只搬一次，重复执行也安全
INSERT OR IGNORE INTO game_stats
  (user_id, game, name, wins, losses, draws, rating, active_room, active_at, updated_at)
SELECT user_id, 'gomoku', name, wins, losses, draws, rating,
       COALESCE(active_room, ''), COALESCE(active_at, 0), updated_at
  FROM players;

CREATE INDEX IF NOT EXISTS idx_game_stats_game ON game_stats(game, rating DESC, wins DESC);
CREATE INDEX IF NOT EXISTS idx_games_game ON games(game, played_at DESC);
