-- 增量迁移 v12：房间记录人机难度，邀请链接进入也能保留 bot 设置
ALTER TABLE rooms ADD COLUMN bot_level TEXT NOT NULL DEFAULT '';
