-- 增量迁移 v9：保存 UNO 综合评分的结算明细（名次、表现分、积分变动）
-- 纯追加列，老对局默认为空字符串，不影响五子棋棋谱与历史数据。
ALTER TABLE games ADD COLUMN score_json TEXT NOT NULL DEFAULT '';
