-- 增量迁移 v6：社交能力（观战列表 / 静默行动 / 留言板 / 观战入口）
-- 全部为新增，不动已有数据

-- 静默行动：1 = 观战时不出现在别人的观战列表里
ALTER TABLE users ADD COLUMN silent INTEGER NOT NULL DEFAULT 0;

-- 正在对局的房间：排行榜据此显示"观战"按钮
ALTER TABLE players ADD COLUMN active_room TEXT NOT NULL DEFAULT '';
ALTER TABLE players ADD COLUMN active_at INTEGER NOT NULL DEFAULT 0;

-- 留言板：每个用户一块，公开可读
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_user_id TEXT NOT NULL,     -- 留言板主人
  from_user_id TEXT NOT NULL,      -- 留言者
  from_name TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_board ON messages(board_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(from_user_id, board_user_id, created_at DESC);
