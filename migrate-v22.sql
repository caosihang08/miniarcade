-- migrate-v22.sql：全站深度审计 D1 增量迁移
-- 1) 补齐 M1-M5 新表（幂等）
-- 2) 补齐高频查询与定时清理所需的全部缺失索引
-- 3) 清理与主键完全重叠的冗余索引 idx_game_odds_game，优化 idx_game_odds_hash

CREATE TABLE IF NOT EXISTS perf_metrics (
  day_key TEXT NOT NULL,
  game TEXT NOT NULL,
  samples INTEGER NOT NULL DEFAULT 0,
  rtt_sum INTEGER NOT NULL DEFAULT 0,
  rtt_max INTEGER NOT NULL DEFAULT 0,
  p95_max INTEGER NOT NULL DEFAULT 0,
  fps_drops INTEGER NOT NULL DEFAULT 0,
  reconnects INTEGER NOT NULL DEFAULT 0,
  js_errors INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day_key, game)
);

CREATE TABLE IF NOT EXISTS daily_progress (
  user_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  tasks_json TEXT NOT NULL,
  completed_all INTEGER NOT NULL DEFAULT 0,
  streak INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day_key)
);

CREATE TABLE IF NOT EXISTS daily_puzzle_solves (
  user_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  puzzle_id TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL DEFAULT 0,
  solved_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day_key)
);

CREATE TABLE IF NOT EXISTS friendships (
  user_a TEXT NOT NULL,
  user_b TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_a, user_b)
);

CREATE TABLE IF NOT EXISTS room_invites (
  id TEXT PRIMARY KEY,
  from_user_id TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  game TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_guest_created ON users(is_guest, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_login_fails_window ON login_fails(window_start);
CREATE INDEX IF NOT EXISTS idx_rooms_match ON rooms(is_public, game, phase, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rooms_host ON rooms(host_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_game ON games(game, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_multi ON games(played_at DESC) WHERE players_json != '';
CREATE INDEX IF NOT EXISTS idx_messages_from_time ON messages(from_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_daily_solves_day ON daily_puzzle_solves(day_key);
CREATE INDEX IF NOT EXISTS idx_friendships_a ON friendships(user_a, status);
CREATE INDEX IF NOT EXISTS idx_friendships_b ON friendships(user_b, status);
CREATE INDEX IF NOT EXISTS idx_invites_to ON room_invites(to_user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_invites_expires ON room_invites(expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_challenges_active_pair
  ON challenges(game, challenger_user_id, opponent_user_id) WHERE status = 'active';

DROP INDEX IF EXISTS idx_game_odds_game;
DROP INDEX IF EXISTS idx_game_odds_hash;
CREATE INDEX IF NOT EXISTS idx_game_odds_hash ON game_odds(position_hash, computed_at DESC);
