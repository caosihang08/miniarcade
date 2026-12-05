-- 周赛每日得分上限（P9 防刷）：按北京时间自然日记录每人每天已经计入周榜的分数。
-- 只增不改：新建一张独立表，不动 seasons / season_scores / game_stats / games，
-- 也不影响主积分、主排行榜与任何对局判定。
-- 主键 (day_key, user_id)：一天一行，跨天自然重置（day_key 由 worker/rating.js 的 dayKey() 算出）。
CREATE TABLE IF NOT EXISTS season_daily_scores (
  day_key TEXT NOT NULL,
  week_id TEXT NOT NULL DEFAULT '',
  user_id TEXT NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day_key, user_id)
);

CREATE INDEX IF NOT EXISTS idx_season_daily_user ON season_daily_scores (user_id, day_key);
