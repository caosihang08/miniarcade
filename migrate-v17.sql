-- 增量迁移 v17（T2 周赛制 + 独立赛季榜）：周主题记录与周榜分数
-- 周榜与主积分、主排行榜、历史战绩完全独立：
--   不写 game_stats，不影响 rating，不改 games 表，不参与任何对局判定。
-- 只增不改：两张新表 + 一个排名索引。
--
-- seasons：每个周 ID 一行，记录这一周的主题（游戏 / 变体 / 计分口径）与时间边界。
--   主题本身由服务端按周序号轮换算出来（worker/seasons.js 的 SEASON_THEMES），
--   第一次有人在这一周得分时才把这一行落库，所以"旧榜保留可查"靠的是这张表 + season_scores。
-- season_scores：本周在该主题下的表现。主键 (week_id, user_id) 保证一人一周一行，
--   分数用 ON CONFLICT 累加（同一周同一主题多次得分只加不减）。
--   game / variant 冗余存一份，便于不依赖 seasons 表也能按周查榜。
CREATE TABLE IF NOT EXISTS seasons (
  week_id TEXT PRIMARY KEY,            -- 服务端计算的周 ID（ISO 周，如 2026-W49）
  theme_key TEXT NOT NULL DEFAULT '',  -- 主题 key（SEASON_THEMES 里的一项）
  game TEXT NOT NULL DEFAULT '',       -- gomoku / go / uno / ludo
  variant TEXT NOT NULL DEFAULT '',    -- 规则变体（只用现有开关）：围棋 size=9；无变体为空串
  metric TEXT NOT NULL DEFAULT '',     -- 计分口径：wins（胜场）/ captures（吃子数）
  starts_at INTEGER NOT NULL,          -- 本周开始（北京时间周一 00:00）的毫秒时间戳
  ends_at INTEGER NOT NULL,            -- 本周结束（下一周周一 00:00）的毫秒时间戳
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

-- 周榜排序：按分数降序、同分按先达成者靠前，避免全表扫描
CREATE INDEX IF NOT EXISTS idx_season_scores_rank ON season_scores(week_id, score DESC, updated_at ASC);
