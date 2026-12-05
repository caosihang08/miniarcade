-- 增量迁移 v16（T3 AI 复盘教练）：每局的复盘报告（预计算 + 缓存）
-- 只存"复盘结论"，与主积分、排行榜、成就表、胜率表完全独立：
-- 不写 game_stats，不影响 rating，不参与任何判定。
-- 主键 game_id 保证"一局一份报告"：第一次请求时算一次并落库，之后直接读缓存，
-- 回放页反复打开不会重复跑 AI（回放播放不卡顿）。
-- payload_json 是完整的报告体（关键手列表 / 优劣区间 / 一句总结 / 方法与口径）。
CREATE TABLE IF NOT EXISTS game_reviews (
  game_id TEXT NOT NULL,
  game TEXT NOT NULL DEFAULT '',          -- gomoku / go / uno / ludo
  status TEXT NOT NULL DEFAULT '',         -- ok（有评价）/ empty（暂无关键手）/ unsupported（暂不支持）
  key_count INTEGER NOT NULL DEFAULT 0,    -- 实际评估的关键手数量
  ai_calls INTEGER NOT NULL DEFAULT 0,     -- 实际发生的 AI 只读调用次数
  compute_ms REAL NOT NULL DEFAULT 0,      -- 生成这份报告的总耗时
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (game_id)
);

-- 运维用：按状态 + 时间看复盘生成情况（查询接口本身走主键，不需要额外索引）
CREATE INDEX IF NOT EXISTS idx_game_reviews_status ON game_reviews(status, created_at DESC);
