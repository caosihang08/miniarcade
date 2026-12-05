-- 增量迁移 v18（T4 观战应援）：给 game_events 补一个按事件类型的索引
-- 应援行为本身写进已有的 game_events 表（新增事件类型 `cheer`，表结构不变），
-- T1 的「送出 / 收到 10 次应援」直接消费这张表计数：
--   送出：WHERE event_type = 'cheer' AND actor_user_id = ?      （已有 idx_game_events_actor 覆盖）
--   收到：WHERE event_type = 'cheer' AND json_extract(payload_json,'$.toUserId') = ?
-- 收到这一条需要先按 event_type 过滤，补这个索引避免全表扫描。
-- 只增不改：只加一个索引，不动任何已有表结构、列或既有索引。
CREATE INDEX IF NOT EXISTS idx_game_events_type ON game_events(event_type, created_at DESC);
