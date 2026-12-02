-- 增量迁移 v8：公开房间列表 + 房间元信息
-- 1) 房间可设为私密（不出现在首页列表，仅凭房间号/链接进入）
-- 2) 房间行记录房主、人数、阶段，供首页列表展示

ALTER TABLE rooms ADD COLUMN is_public INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rooms ADD COLUMN host_user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE rooms ADD COLUMN host_name TEXT NOT NULL DEFAULT '';
ALTER TABLE rooms ADD COLUMN player_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE rooms ADD COLUMN max_players INTEGER NOT NULL DEFAULT 2;
ALTER TABLE rooms ADD COLUMN phase TEXT NOT NULL DEFAULT 'waiting';
ALTER TABLE rooms ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_rooms_public ON rooms(is_public, updated_at DESC);
