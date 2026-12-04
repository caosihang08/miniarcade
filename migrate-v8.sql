-- 每日人机局加分上限：记录最近一次人机局加分日期与当天累计加分
-- 只对含人机的对局生效，纯真人对局不会改动这两列。
ALTER TABLE game_stats ADD COLUMN bot_day TEXT NOT NULL DEFAULT '';
ALTER TABLE game_stats ADD COLUMN bot_gain INTEGER NOT NULL DEFAULT 0;
