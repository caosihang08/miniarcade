-- 增量迁移 v15（T6 服务端实时胜率引擎）：每一步的胜率时序
-- 只记录"服务端算出来的估算胜率"，与主积分、排行榜、成就表完全独立。
-- 主键 (game_id, ply, seat) 保证"每一步每个座位一行"；用 INSERT OR REPLACE 写入，
-- 因为悔棋会让步号回退，下一步需要重写同一 ply。
-- position_hash 是局面快照的 SHA-256：同一局面不重复计算（内存缓存 + D1 缓存）。
CREATE TABLE IF NOT EXISTS game_odds (
  game_id TEXT NOT NULL,
  ply INTEGER NOT NULL DEFAULT 0,          -- 第几步（0 = 开局局面）
  seat INTEGER NOT NULL DEFAULT 0,          -- 座位号（1/2 或多人局的 1..N）
  win_prob REAL NOT NULL DEFAULT 0.5,       -- 该座位这一步的估算胜率
  delta REAL NOT NULL DEFAULT 0,            -- 相对上一步（ply-1）的变化
  method TEXT NOT NULL DEFAULT '',          -- 算法名；降级时写降级方法名
  compute_ms REAL NOT NULL DEFAULT 0,       -- 这一步的实算耗时（毫秒）
  position_hash TEXT NOT NULL DEFAULT '',   -- 局面快照哈希，缓存键
  computed_at INTEGER NOT NULL,
  PRIMARY KEY (game_id, ply, seat)
);

-- 回放页按 game_id 拉整条曲线
CREATE INDEX IF NOT EXISTS idx_game_odds_game ON game_odds(game_id, ply, seat);

-- D1 缓存：同一局面（position_hash）之前算过就直接复用，避免重复计算
CREATE INDEX IF NOT EXISTS idx_game_odds_hash ON game_odds(position_hash, game_id);
