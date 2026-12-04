-- 账号表：username 用于登录，uid 是终身不变的公开身份号
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  uid TEXT UNIQUE,
  display_name TEXT NOT NULL,
  motto TEXT NOT NULL DEFAULT '',
  name_changed_at INTEGER NOT NULL DEFAULT 0,
  silent INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- UID 分配计数器
CREATE TABLE IF NOT EXISTS counters (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT OR IGNORE INTO counters (k, v) VALUES ('uid', 10000000);

-- 会话表：只存 token 的哈希，原始 token 仅在浏览器 Cookie 里
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 登录失败计数：按 IP 限流，防撞库
CREATE TABLE IF NOT EXISTS login_fails (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

-- 房间号表：房间空置后由 Durable Object 回收删除
-- created_at 创建时间；last_active_at 最后一次有人进房的时间（用于孤儿清理）
CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY,
  game TEXT NOT NULL DEFAULT 'gomoku',
  is_public INTEGER NOT NULL DEFAULT 1,      -- 0 = 私密，不出现在首页列表
  host_user_id TEXT NOT NULL DEFAULT '',
  host_name TEXT NOT NULL DEFAULT '',
  player_count INTEGER NOT NULL DEFAULT 0,
  max_players INTEGER NOT NULL DEFAULT 2,
  phase TEXT NOT NULL DEFAULT 'waiting',
  bot_level TEXT NOT NULL DEFAULT '',          -- 人机难度：'' | easy | normal | hard
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_rooms_public ON rooms(is_public, updated_at DESC);

-- 个人偏好：设置与新手指引进度，跟着账号走（换设备可恢复）
-- 空字符串表示"这个字段没有存过"，PUT 时用于保留原值
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL DEFAULT '',
  guide_json TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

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
  game TEXT NOT NULL DEFAULT 'gomoku',   -- gomoku / uno
  players_json TEXT NOT NULL DEFAULT '', -- 多玩家对局的参与者列表
  score_json TEXT NOT NULL DEFAULT '',  -- UNO 综合评分结算明细（JSON 数组）
  replay_json TEXT NOT NULL DEFAULT '', -- 完整回放：初始牌局 + 操作事件（JSON）
  played_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_games_black ON games(black_user_id, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_white ON games(white_user_id, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_played ON games(played_at DESC);

-- 留言板：每个用户一块，公开可读
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_user_id TEXT NOT NULL,
  from_user_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_board ON messages(board_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_user_id, board_user_id, created_at DESC);

-- 按游戏分开的战绩与积分（多游戏支持）
CREATE TABLE IF NOT EXISTS game_stats (
  user_id TEXT NOT NULL,
  game TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  rating INTEGER NOT NULL DEFAULT 1000,
  bot_day TEXT NOT NULL DEFAULT '',      -- 最近一次人机局加分日期（北京时间）
  bot_gain INTEGER NOT NULL DEFAULT 0,   -- 当天已累计的人机加分，用于每日上限
  active_room TEXT NOT NULL DEFAULT '',
  active_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, game)
);

CREATE INDEX IF NOT EXISTS idx_game_stats_game ON game_stats(game, rating DESC, wins DESC);
