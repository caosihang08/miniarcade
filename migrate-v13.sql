-- 增量迁移 v13（T0 服务端事件底座）：对局事件流
-- 只记录服务端已判定的事实，供成就 / 复盘 / 胜率共用。
-- 幂等唯一键是 4 列：同一回合（seq）可能出现多个同类事件
-- （例如连掷三个 6、一回合吃两子），三列键会把它们吞掉，
-- 所以必须带上 payload_json 的哈希一起判重。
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
