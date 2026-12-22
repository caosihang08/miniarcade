-- 账号表：username 用于登录，uid 是终身不变的公开身份号
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  uid TEXT UNIQUE,
  display_name TEXT NOT NULL,
  motto TEXT NOT NULL DEFAULT '',
  name_changed_at INTEGER NOT NULL DEFAULT 0,
  silent INTEGER NOT NULL DEFAULT 0,
  is_guest INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_guest_created ON users(is_guest, created_at);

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
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 登录失败计数：按 IP 限流，防撞库
CREATE TABLE IF NOT EXISTS login_fails (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_fails_window ON login_fails(window_start);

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
CREATE INDEX IF NOT EXISTS idx_rooms_match ON rooms(is_public, game, phase, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rooms_host ON rooms(host_user_id, updated_at DESC);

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
CREATE INDEX IF NOT EXISTS idx_games_game ON games(game, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_games_multi ON games(played_at DESC) WHERE players_json != '';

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
CREATE INDEX IF NOT EXISTS idx_messages_from_time ON messages(from_user_id, created_at DESC);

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

-- 对局事件流（T0 服务端事件底座，与 migrate-v13.sql 一致）：
-- 只记录服务端已判定的事实，供成就 / 复盘 / 胜率共用。
-- 幂等唯一键是 4 列：同一回合（seq）可能出现多个同类事件，
-- 三列键会把它们吞掉，所以必须带上 payload_json 的哈希一起判重。
CREATE TABLE IF NOT EXISTS game_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL,
  room_id TEXT NOT NULL DEFAULT '',
  game TEXT NOT NULL DEFAULT 'gomoku',
  seq INTEGER NOT NULL DEFAULT 0,
  actor_user_id TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  payload_hash TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(game_id, seq, event_type, payload_hash)
);

CREATE INDEX IF NOT EXISTS idx_game_events_game ON game_events(game_id, seq, id);
CREATE INDEX IF NOT EXISTS idx_game_events_actor ON game_events(actor_user_id, created_at DESC);
-- 按事件类型过滤（T4 观战应援的「收到 10 次应援」计数，与 migrate-v18.sql 一致）
CREATE INDEX IF NOT EXISTS idx_game_events_type ON game_events(event_type, created_at DESC);

-- 成就解锁记录与跨局进度（T1 全站成就系统，与 migrate-v14.sql 一致）：
-- 成就定义在 worker/achievements.js（配置即代码），这里只存解锁事实；
-- 与主积分、排行榜完全独立，不写 game_stats，不影响 rating。
-- 主键 (user_id, ach_key) 保证重复触发只留一行（幂等）。
CREATE TABLE IF NOT EXISTS user_achievements (
  user_id TEXT NOT NULL,
  ach_key TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL,
  game_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, ach_key)
);

CREATE INDEX IF NOT EXISTS idx_user_achievements_key ON user_achievements(ach_key, user_id);

-- 跨局进度：win_gomoku / win_go / win_uno / win_ludo（四款各赢一局）、bot_streak（人机连胜）
CREATE TABLE IF NOT EXISTS achievement_progress (
  user_id TEXT NOT NULL,
  ach_key TEXT NOT NULL,
  value INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, ach_key)
);

-- 每一步的胜率时序（T6 服务端实时胜率引擎，与 migrate-v15.sql 一致）：
-- 只记录服务端算出来的估算胜率，与主积分、排行榜、成就表完全独立。
-- 主键 (game_id, ply, seat) 保证"每一步每个座位一行"；INSERT OR REPLACE 写入（悔棋会回退步号）。
-- position_hash 是局面快照的 SHA-256：同一局面不重复计算（内存缓存 + D1 缓存）。
CREATE TABLE IF NOT EXISTS game_odds (
  game_id TEXT NOT NULL,
  ply INTEGER NOT NULL DEFAULT 0,
  seat INTEGER NOT NULL DEFAULT 0,
  win_prob REAL NOT NULL DEFAULT 0.5,
  delta REAL NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT '',
  compute_ms REAL NOT NULL DEFAULT 0,
  position_hash TEXT NOT NULL DEFAULT '',
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (game_id, ply, seat)
);

CREATE INDEX IF NOT EXISTS idx_game_odds_hash ON game_odds(position_hash, computed_at DESC);

-- 对局复盘报告（T3 AI 复盘教练，与 migrate-v16.sql 一致）：
-- 一局一份，主键 game_id；第一次请求时预计算并落库，之后直接读缓存（回放播放不卡顿）。
-- 只存复盘结论，与主积分、排行榜、成就表、胜率表完全独立。
CREATE TABLE IF NOT EXISTS game_reviews (
  game_id TEXT NOT NULL,
  game TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  key_count INTEGER NOT NULL DEFAULT 0,
  ai_calls INTEGER NOT NULL DEFAULT 0,
  compute_ms REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (game_id)
);

CREATE INDEX IF NOT EXISTS idx_game_reviews_status ON game_reviews(status, created_at DESC);

-- 周赛主题与周榜分数（T2 周赛制 + 独立赛季榜，与 migrate-v17.sql 一致）：
-- 与主积分、主排行榜、历史战绩完全独立：不写 game_stats，不影响 rating，不改 games 表。
-- seasons 每个周 ID 一行（第一次有人得分时落库），season_scores 主键 (week_id, user_id)。
CREATE TABLE IF NOT EXISTS seasons (
  week_id TEXT PRIMARY KEY,
  theme_key TEXT NOT NULL DEFAULT '',
  game TEXT NOT NULL DEFAULT '',
  variant TEXT NOT NULL DEFAULT '',
  metric TEXT NOT NULL DEFAULT '',
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS season_scores (
  week_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  game TEXT NOT NULL DEFAULT '',
  variant TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (week_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_season_scores_rank ON season_scores(week_id, score DESC, updated_at ASC);

-- 周赛每日得分上限（P9 防刷，与 migrate-v20.sql 一致）：
-- 按北京时间自然日记录每人每天已计入周榜的分数，超出上限的部分不再计分。
-- 与主积分、主排行榜、历史战绩完全独立：只增一张独立表，不动 seasons / season_scores / game_stats / games。
CREATE TABLE IF NOT EXISTS season_daily_scores (
  day_key TEXT NOT NULL,
  week_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day_key, user_id)
);

CREATE INDEX IF NOT EXISTS idx_season_daily_user ON season_daily_scores (user_id, day_key);

-- 异步对弈 / 挑战书（T5，与 migrate-v19.sql 一致）：
-- 对局状态全部存 D1（棋盘 / 走子序列 / 轮次 / 时间戳），不复用实时房间的 DO 对局状态机，
-- WS 只做"对手走了一步"的在线通知。与主积分、主排行榜、历史战绩、成就、胜率、周赛表完全独立：
-- 不写 game_stats，不影响 rating，不改 games 表，不参与任何对局判定。
CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  game TEXT NOT NULL DEFAULT 'gomoku',
  challenger_user_id TEXT NOT NULL,
  challenger_name TEXT NOT NULL DEFAULT '',
  challenger_uid TEXT NOT NULL DEFAULT '',
  opponent_user_id TEXT NOT NULL,
  opponent_name TEXT NOT NULL DEFAULT '',
  opponent_uid TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',      -- active | finished
  board_json TEXT NOT NULL DEFAULT '[]',
  moves_json TEXT NOT NULL DEFAULT '[]',
  move_count INTEGER NOT NULL DEFAULT 0,
  turn INTEGER NOT NULL DEFAULT 1,
  winner INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  win_line_json TEXT NOT NULL DEFAULT '[]',
  turn_started_at INTEGER NOT NULL DEFAULT 0,
  turn_deadline INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_challenges_challenger ON challenges(challenger_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_challenges_opponent ON challenges(opponent_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_challenges_deadline ON challenges(status, turn_deadline);
-- 保留期清理用：已结束的挑战书按 finished_at 批量删除
CREATE INDEX IF NOT EXISTS idx_challenges_finished ON challenges(status, finished_at);
-- 原子约束：同一对玩家同款游戏同时最多一局活跃挑战书（防并发重复建单）
CREATE UNIQUE INDEX IF NOT EXISTS idx_challenges_active_pair
  ON challenges(game, challenger_user_id, opponent_user_id) WHERE status = 'active';

-- 人机局每日加分流水（P1 周上限 / 递减收益，与 migrate-v21.sql 一致）：
-- 每天每人每款游戏一行，只记实际入账的正分（输棋不写行），用于计算本周累计。
-- 只增不改：不动 game_stats / games / 主积分 / 主排行榜。
CREATE TABLE IF NOT EXISTS bot_daily_gain (
  user_id TEXT NOT NULL,
  game TEXT NOT NULL,
  day TEXT NOT NULL,
  gain INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, game, day)
);

CREATE INDEX IF NOT EXISTS idx_bot_daily_gain_day ON bot_daily_gain (day);

-- M2.3 轻量匿名性能遥测（按日 + 游戏聚合，30 天自动清理）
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

-- M3.1 每日任务进度与每日一题解题记录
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
CREATE INDEX IF NOT EXISTS idx_daily_solves_day ON daily_puzzle_solves(day_key);

-- M3.3 好友关系与房内邀请
CREATE TABLE IF NOT EXISTS friendships (
  user_a TEXT NOT NULL,
  user_b TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_a, user_b)
);
CREATE INDEX IF NOT EXISTS idx_friendships_a ON friendships(user_a, status);
CREATE INDEX IF NOT EXISTS idx_friendships_b ON friendships(user_b, status);

CREATE TABLE IF NOT EXISTS room_invites (
  id TEXT PRIMARY KEY,
  from_user_id TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  game TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invites_to ON room_invites(to_user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_invites_expires ON room_invites(expires_at);
