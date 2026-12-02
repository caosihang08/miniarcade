-- 账号表：username 用于登录，uid 是终身不变的公开身份号
CREATE TABLE IF NOT EXISTS users (
  user_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  uid TEXT UNIQUE,
  display_name TEXT NOT NULL,
  motto TEXT NOT NULL DEFAULT '',
  name_changed_at INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- UID 分配计数器
CREATE TABLE IF NOT EXISTS counters (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT OR IGNORE INTO counters (k, v) VALUES ('uid', 10000000);

-- 会话表：只存 token 的哈希，原始 token 仅在浏览器 Cookie 里
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- 登录失败计数：按 IP 限流，防撞库
CREATE TABLE IF NOT EXISTS login_fails (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

-- 房间号表：房间空置后由 Durable Object 回收删除
-- created_at 创建时间；last_active_at 最后一次有人进房的时间（用于孤儿清理）
CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL DEFAULT 0
);

-- 战绩表：按账号 ID 归属
CREATE TABLE IF NOT EXISTS players (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  losses INTEGER NOT NULL DEFAULT 0,
  draws INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
