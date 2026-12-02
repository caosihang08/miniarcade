-- 增量迁移 v11：完整回放数据
-- UNO 记录初始牌局（各家手牌/牌堆顺序/弃牌堆）与操作事件，
-- 前端可还原任意一步的手牌、牌堆下一张牌，并支持进度条跳转。
ALTER TABLE games ADD COLUMN replay_json TEXT NOT NULL DEFAULT '';
