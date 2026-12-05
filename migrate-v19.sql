-- 增量迁移 v19（T5 异步对弈 / 挑战书）：建 challenges 表
-- 挑战书的对局状态**全部存 D1**（棋盘 / 走子序列 / 轮次 / 时间戳），
-- 不复用实时房间的 DO 对局状态机：DO 休眠不会丢状态，WS 只做"对手走了一步"的在线通知。
--
-- 铁律：
--  - 只增不改：只建一张新表 + 三个索引，不动任何已有表结构、列或既有索引。
--  - 与主积分、主排行榜、历史战绩、成就、胜率、周赛表完全独立：
--    绝不写 game_stats，绝不影响 rating，绝不改 games 表，绝不参与任何对局判定。
--  - 胜负只由服务端判定（五子棋判定只读复用 worker/game-room.js 的 checkWinner）。
--
-- 状态机只有两个状态，不存在"永久挂起"：
--   active   对局进行中；每一步都有 turn_deadline（服务端毫秒时间戳）
--   finished 已结束；reason = five | draw | resign | timeout
-- 超时判负的触发路径见 worker/challenges.js 的 sweepExpiredChallenges / settleIfExpired：
--   任何 /api/challenges* 请求都会先做一次有界全局扫描，把已过期的对局判负。
CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,                        -- 服务端生成的挑战书编号（c + 随机十六进制）
  game TEXT NOT NULL DEFAULT 'gomoku',        -- 本次范围只做五子棋
  challenger_user_id TEXT NOT NULL,           -- 发起方 = 1 号位（黑）
  challenger_name TEXT NOT NULL DEFAULT '',
  challenger_uid TEXT NOT NULL DEFAULT '',
  opponent_user_id TEXT NOT NULL,             -- 应战方 = 2 号位（白）
  opponent_name TEXT NOT NULL DEFAULT '',
  opponent_uid TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',      -- active | finished
  board_json TEXT NOT NULL DEFAULT '[]',      -- 15×15 棋盘：0 空 / 1 黑 / 2 白
  moves_json TEXT NOT NULL DEFAULT '[]',      -- 走子序列 [[row, col, seat], ...]
  move_count INTEGER NOT NULL DEFAULT 0,
  turn INTEGER NOT NULL DEFAULT 1,            -- 该谁走：1 = 发起方 2 = 应战方
  winner INTEGER NOT NULL DEFAULT 0,          -- 0 未定 / 1 / 2 / 3 平局
  reason TEXT NOT NULL DEFAULT '',            -- five | draw | resign | timeout
  win_line_json TEXT NOT NULL DEFAULT '[]',   -- 五连的胜利线（服务端 checkWinner 的原样结果）
  turn_started_at INTEGER NOT NULL DEFAULT 0, -- 这一步开始时间
  turn_deadline INTEGER NOT NULL DEFAULT 0,   -- 这一步的截止时间（超时即判负）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);

-- 我的挑战书列表（我发起的 / 我收到的），按最近更新时间倒序
CREATE INDEX IF NOT EXISTS idx_challenges_challenger ON challenges(challenger_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_challenges_opponent ON challenges(opponent_user_id, updated_at DESC);
-- 超时扫描：WHERE status = 'active' AND turn_deadline <= ? ORDER BY turn_deadline ASC
CREATE INDEX IF NOT EXISTS idx_challenges_deadline ON challenges(status, turn_deadline);
