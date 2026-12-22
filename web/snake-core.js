// MiniArcade 第九款：12 人联机贪吃蛇（snake）规则引擎
//
// **纯函数**：不 import DO、不读 storage、不碰 D1，可直接单测（tests/suite-snake-rules.mjs）。
// **本文件不 import 任何模块**：`web/snake-core.js` 是它的逐字节副本（测试里有 MD5 守卫），
// 前端用同一个引擎做插值与本地绘制，不另写一份规则。
//
// 口径（任务书 8.1）：
//  - 地图 64×40，全图可见，不做视野裁剪
//  - 服务端固定 15Hz（66ms 一帧）推进，所有蛇同一帧同时移动一格
//  - 开局先有 2.5 秒准备期（PREP_MS）：蛇身已摆好但不移动，玩家先找到自己的蛇
//  - **碰撞判定顺序（严格照做，否则会出现「谁先算谁赢」的不公平）**：
//      1) 先按各自当前方向算出所有蛇的新头位置（此时不写盘面）
//      2) 新头出界 → 死；新头撞到任何蛇的身体（含自己，不含本帧所有蛇的旧头）→ 死
//      3) 两个及以上蛇的新头落在同一格 → 这几条同归于尽
//      4) 存活蛇的新头写入盘面，尾部按是否吃到食物决定是否弹出
//      5) 本帧死亡的蛇，身体立刻转为食物、不再阻挡（避免连锁误死）
//  - 食物：常驻约 40 个；普通 +1 长度；金色 +3（每 30 秒刷 1 个，10 秒后消失）；吃到立刻在随机空格补一个
//  - 加速：速度翻倍（每帧移动 2 格），每秒消耗 1 节长度；长度 ≤ 5 不能加速
//  - 死亡即出局转观战；最后存活者胜；同一帧全死按「存活帧数 → 最终长度」排名
//  - 单局上限 5 分钟；到时按「存活 → 长度 → 击杀数」排名
//  - 不做复活、不做围圈圈地、不做穿墙

export const COLS = 64;
export const ROWS = 40;
export const TICK_MS = 66;                  // 15Hz（层 2 实测中，达标才保留）
export const MAX_CATCHUP = 8;               // 最多补算 8 帧（66ms tick 下保持约 530ms 的总容忍）
export const PREP_MS = 2500;                // 开局准备期：只展示开局站位，不推进（给玩家找自己的蛇）
export const MATCH_MS = 5 * 60 * 1000;
export const FOOD_TARGET = 40;              // 常驻食物数
export const GOLD_EVERY_MS = 30 * 1000;     // 每 30 秒刷 1 个金色食物
export const GOLD_LIFE_MS = 10 * 1000;      // 金色食物 10 秒后消失
export const GOLD_LEN = 3;
export const START_LEN = 3;
export const BOOST_MIN_LEN = 5;             // 长度 ≤ 5 不能加速
export const BOOST_COST_PER_SEC = 1;        // 每秒消耗 1 节
export const MAX_SEATS = 12;
export const INPUT_QUEUE = 2;               // 每人长度 2 的输入队列
export const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];   // 0 上 / 1 右 / 2 下 / 3 左

// 拒绝采样 + Fisher-Yates（与 worker/rng.js 一致；不可种子化，所以食物位置不回放、不存 seed）
function randomInt(max, rnd) {
  const n = Math.floor(Number(max));
  if (!(n > 0)) return 0;
  if (rnd) return Math.min(n - 1, Math.floor(rnd() * n));
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let v = 0;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % n;
}

export function shuffle(arr, rnd) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1, rnd);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function opposite(dir) {
  return (Number(dir) + 2) % 4;
}

// 能否转向：不能直接反向（180° 掉头）
export function canTurn(curDir, nextDir) {
  const a = Number(curDir);
  const b = Number(nextDir);
  if (!Number.isInteger(b) || b < 0 || b > 3) return false;
  if (a === b) return false;
  return opposite(a) !== b;
}

export function inBounds(x, y) {
  return x >= 0 && x < COLS && y >= 0 && y < ROWS;
}

// ===== 状态 =====
export function newState(opts = {}) {
  return {
    snakes: {},          // { 座位: { id, body:[[x,y],...], dir, alive, len, boost, queue:[], frames, kills, maxLen } }
    food: [],            // [{ x, y, kind:0|1, bornAt }]
    tick: 0,
    startedAt: 0,
    nextGoldAt: 0,
    over: false,
    ranking: [],
    deaths: []           // 本帧死亡的蛇（用于转食物与广播）
  };
}

// 生成一条蛇：长度 3，出生在随机空格，朝向随机；整条初始蛇身及周围 1 格内不能有别的蛇或食物
export function spawnSnake(state, id, rnd) {
  const occupied = new Uint8Array(COLS * ROWS);
  for (const s of Object.values(state.snakes)) {
    if (!s) continue;
    for (const [x, y] of s.body) {
      if (inBounds(x, y)) occupied[y * COLS + x] = 1;
    }
  }
  for (const f of state.food) {
    if (inBounds(f.x, f.y)) occupied[f.y * COLS + f.x] = 1;
  }
  let best = null;
  let bestDir = 0;
  for (let attempt = 0; attempt < 250; attempt++) {
    const x = 3 + randomInt(COLS - 6, rnd);
    const y = 3 + randomInt(ROWS - 6, rnd);
    const dir = randomInt(4, rnd);
    const [bx, by] = DIRS[opposite(dir)];
    let clash = false;
    for (let i = 0; i < START_LEN && !clash; i++) {
      const cx = x + bx * i;
      const cy = y + by * i;
      for (let dy = -1; dy <= 1 && !clash; dy++) {
        for (let dx = -1; dx <= 1 && !clash; dx++) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (!inBounds(nx, ny) || occupied[ny * COLS + nx]) clash = true;
        }
      }
    }
    if (!clash) { best = [x, y]; bestDir = dir; break; }
  }
  if (!best) {
    best = [3 + randomInt(COLS - 6, rnd), 3 + randomInt(ROWS - 6, rnd)];
    bestDir = randomInt(4, rnd);
  }
  const dir = bestDir;
  const body = [];
  for (let i = 0; i < START_LEN; i++) {
    const [dx, dy] = DIRS[opposite(dir)];      // 身体朝反方向排开
    body.push([best[0] + dx * i, best[1] + dy * i]);
  }
  state.snakes[String(id)] = {
    id: Number(id), body, dir, alive: true, len: START_LEN, boost: false, queue: [],
    frames: 0, kills: 0, maxLen: START_LEN
  };
  return state.snakes[String(id)];
}

// 在随机空格补一个食物（避开所有蛇身与已有食物）；可复用调用方的整数占用表避免每颗食物重建 Set
export function spawnFood(state, kind = 0, now = 0, rnd, occupiedBuf = null) {
  let occupied = occupiedBuf;
  if (!occupied) {
    occupied = new Uint8Array(COLS * ROWS);
    for (const s of Object.values(state.snakes)) {
      if (!s || !s.alive) continue;
      for (const [x, y] of s.body) {
        if (inBounds(x, y)) occupied[y * COLS + x] = 1;
      }
    }
    for (const f of state.food) {
      if (inBounds(f.x, f.y)) occupied[f.y * COLS + f.x] = 1;
    }
  }
  for (let attempt = 0; attempt < 400; attempt++) {
    const x = randomInt(COLS, rnd);
    const y = randomInt(ROWS, rnd);
    const idx = y * COLS + x;
    if (occupied[idx]) continue;
    occupied[idx] = 1;
    const f = { x, y, kind: kind ? 1 : 0, bornAt: now };
    state.food.push(f);
    return f;
  }
  return null;
}

// 初始化：把所有蛇排好、食物补满
export function initMatch(state, seats, now = Date.now(), rnd) {
  state.snakes = {};
  state.food = [];
  state.tick = 0;
  state.startedAt = now;
  state.nextGoldAt = now + GOLD_EVERY_MS;
  state.over = false;
  state.ranking = [];
  state.deaths = [];
  for (const seat of seats) spawnSnake(state, seat, rnd);
  const occupied = new Uint8Array(COLS * ROWS);
  for (const s of Object.values(state.snakes)) {
    if (!s || !s.alive) continue;
    for (const [x, y] of s.body) {
      if (inBounds(x, y)) occupied[y * COLS + x] = 1;
    }
  }
  for (let i = 0; i < FOOD_TARGET; i++) spawnFood(state, 0, now, rnd, occupied);
  return state;
}

// 转向入队：每人长度 2 的输入队列，超出的丢弃
export function queueTurn(snake, dir) {
  if (!snake || !snake.alive) return false;
  const last = snake.queue.length ? snake.queue[snake.queue.length - 1] : snake.dir;
  if (!canTurn(last, dir)) return false;
  if (snake.queue.length >= INPUT_QUEUE) return false;
  snake.queue.push(Number(dir));
  return true;
}

export function setBoost(snake, on) {
  if (!snake || !snake.alive) return false;
  if (on && snake.len <= BOOST_MIN_LEN) { snake.boost = false; return false; }
  snake.boost = !!on;
  return true;
}

// ===== 一帧推进（纯计算，不 await）=====
// 返回 { changed, deaths: [{id, killer, body}], ate: [{id, kind}], bornFood: [...] }
export function step(state, now = Date.now(), rnd) {
  const out = { changed: false, deaths: [], ate: [], gold: null };
  if (state.over) return out;
  const ids = Object.keys(state.snakes).map(Number).sort((a, b) => a - b);
  const alive = ids.map((id) => state.snakes[String(id)]).filter((s) => s && s.alive);
  if (!alive.length) { state.over = true; return out; }

  // 0) 每条蛇先取一个方向（输入队列），加速时本帧走 2 格
  const moves = new Map();
  for (const s of alive) {
    if (s.queue.length) s.dir = s.queue.shift();
    const steps = s.boost && s.len > BOOST_MIN_LEN ? 2 : 1;
    moves.set(s.id, { steps, heads: [] });
  }

  // 1) 先按各自当前方向算出所有蛇的新头位置（此时不写盘面）
  const heads = new Map();
  for (const s of alive) {
    const m = moves.get(s.id);
    let [x, y] = s.body[0];
    for (let i = 0; i < m.steps; i++) {
      const [dx, dy] = DIRS[s.dir];
      x += dx;
      y += dy;
      m.heads.push([x, y]);
    }
    heads.set(s.id, m.heads);
  }

  // 2) 判定：新头出界 → 死；新头撞到任何存活蛇的整条身体（含旧头 body[0]，因为旧头在本帧成为新颈部）→ 死
  // 含 body[0] 可彻底杜绝「垂直穿颈形成交叉」「面对面擦身对穿」「加速跨过对手蛇头」三类幽灵穿身 bug。
  // 用平铺整数表直接存 ownerId（零字符串分配，碰撞与找击杀者均 O(1)）
  const bodyOwner = new Int16Array(COLS * ROWS);
  for (const s of alive) {
    for (let i = 0; i < s.body.length; i++) {
      const [bx, by] = s.body[i];
      if (inBounds(bx, by) && !bodyOwner[by * COLS + bx]) bodyOwner[by * COLS + bx] = s.id;
    }
  }
  const dead = new Map();     // id -> killer
  const headCell = new Map(); // key -> [snakeIds]（记录撞墙/撞身之前经过的新头格，供第 3 步头对头同归于尽判定）
  for (const s of alive) {
    for (const [x, y] of heads.get(s.id)) {
      if (!inBounds(x, y)) { dead.set(s.id, 0); break; }
      const key = y * COLS + x;
      const owner = bodyOwner[key];
      if (owner) {
        dead.set(s.id, owner);
        break;
      }
      let list = headCell.get(key);
      if (!list) { list = []; headCell.set(key, list); }
      if (!list.includes(s.id)) list.push(s.id);   // 同一条蛇的多格不能算「两条蛇」
    }
  }

  // 3) 两个及以上蛇的新头落在同一格 → 这几条同归于尽
  // 加速时一条蛇一帧走 2 格，每一格都要参与判定（即便其中一方在第 2 格才撞到旧头，第 1 格对撞依然成立）
  for (const list of headCell.values()) {
    if (list.length >= 2) {
      for (const id of list) {
        if (!dead.has(id)) dead.set(id, list.find((o) => o !== id) || id);
      }
    }
  }

  // 4) 存活蛇的新头写入盘面，尾部按是否吃到食物决定是否弹出
  const foodAt = new Map();
  for (const f of state.food) foodAt.set(f.y * COLS + f.x, f);
  let ateAny = false;
  for (const s of alive) {
    if (dead.has(s.id)) continue;
    const h = heads.get(s.id);
    for (const [x, y] of h) {
      s.body.unshift([x, y]);
      const fKey = y * COLS + x;
      const f = foodAt.get(fKey);
      if (f) {
        f._eaten = true;
        ateAny = true;
        foodAt.delete(fKey);
        s.len += f.kind ? GOLD_LEN : 1;
        out.ate.push({ id: s.id, kind: f.kind });
      } else if (s.body.length > s.len) {
        s.body.pop();
      }
    }
    // 加速消耗：按每秒消耗 BOOST_COST_PER_SEC 节换算帧数（15Hz 下每 15 帧掉 1 节）；长度 ≤5 自动停加速
    const drainTicks = Math.max(1, Math.round(1000 / TICK_MS));
    if (s.boost && s.len > BOOST_MIN_LEN) {
      s.boostAcc = (s.boostAcc || 0) + 1;
      if (s.boostAcc >= drainTicks) {
        s.boostAcc = 0;
        s.len = Math.max(1, s.len - BOOST_COST_PER_SEC);
        while (s.body.length > s.len && s.body.length > 1) s.body.pop();
        if (s.len <= BOOST_MIN_LEN) s.boost = false;
      }
    }
    s.frames += 1;
    if (s.len > s.maxLen) s.maxLen = s.len;
  }
  if (ateAny) state.food = state.food.filter((f) => !f._eaten);

  // 5) 本帧死亡的蛇：身体立刻转为食物（坐标去重防止叠颗残留）、不再阻挡
  const existingFood = new Set(state.food.map((f) => f.y * COLS + f.x));
  for (const [id, killer] of dead.entries()) {
    const s = state.snakes[String(id)];
    if (!s) continue;
    s.alive = false;
    s.boost = false;
    s.queue = [];
    for (const [x, y] of s.body) {
      if (!inBounds(x, y)) continue;
      const fk = y * COLS + x;
      if (existingFood.has(fk)) continue;
      existingFood.add(fk);
      state.food.push({ x, y, kind: 0, bornAt: now });
    }
    if (killer && killer !== id) {
      const k = state.snakes[String(killer)];
      if (k && k.alive) k.kills += 1;
    }
    out.deaths.push({ id, killer: killer && killer !== id ? killer : 0, body: s.body.map(([x, y]) => [x, y]) });
  }
  out.changed = true;

  // 补食物 + 金色食物（共享一份平铺占用表，不逐颗重建 Set）
  let normal = 0;
  for (const f of state.food) if (f.kind === 0) normal++;
  const needGold = now >= (state.nextGoldAt || 0);
  if (normal < FOOD_TARGET || needGold) {
    const occupied = new Uint8Array(COLS * ROWS);
    for (const s of alive) {
      if (!s.alive) continue;
      for (const [x, y] of s.body) if (inBounds(x, y)) occupied[y * COLS + x] = 1;
    }
    for (const f of state.food) if (inBounds(f.x, f.y)) occupied[f.y * COLS + f.x] = 1;
    for (let i = normal; i < FOOD_TARGET; i++) spawnFood(state, 0, now, rnd, occupied);
    if (needGold) {
      const g = spawnFood(state, 1, now, rnd, occupied);
      if (g) out.gold = g;
      state.nextGoldAt = now + GOLD_EVERY_MS;
    }
  }
  state.food = state.food.filter((f) => f.kind === 0 || now - f.bornAt < GOLD_LIFE_MS);

  state.tick += 1;
  // 终局：多人局只剩一条（或 0 条）存活即结束；单人练习局要等蛇死了或时间到
  const stillAlive = ids.map((id) => state.snakes[String(id)]).filter((s) => s && s.alive);
  if (stillAlive.length === 0 || (stillAlive.length === 1 && ids.length >= 2)) {
    state.over = true;
    state.ranking = rankOf(state, stillAlive.length === 1 ? stillAlive[0].id : 0);
  }
  return out;
}

// 排名：存活优先 → 长度 → 击杀数；全死时按「存活帧数 → 最终长度」
export function rankOf(state, lastAliveId = 0) {
  const list = Object.values(state.snakes).filter(Boolean).map((s) => ({
    id: s.id,
    alive: !!s.alive,
    len: s.len,
    kills: s.kills,
    frames: s.frames,
    maxLen: s.maxLen
  }));
  list.sort((a, b) => {
    if (a.id === lastAliveId && b.id !== lastAliveId) return -1;
    if (b.id === lastAliveId && a.id !== lastAliveId) return 1;
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    if (!a.alive && !b.alive && a.frames !== b.frames) return b.frames - a.frames;
    if (b.len !== a.len) return b.len - a.len;
    if (b.kills !== a.kills) return b.kills - a.kills;
    return a.id - b.id;
  });
  return list.map((s, i) => ({ id: s.id, rank: i + 1, len: s.len, kills: s.kills, frames: s.frames, maxLen: s.maxLen, alive: s.alive }));
}

// 时间到：按「存活 → 长度 → 击杀数」排名并终局
export function finishByTime(state) {
  state.over = true;
  state.ranking = rankOf(state, 0);
  return state.ranking;
}

// ===== 快照（带宽压缩：只发头部坐标 + 长度 + 状态，食物只发新增/删除）=====
// 蛇身由客户端自己维护；本帧死亡的蛇才带完整身体（客户端要把它画成食物）
export function snapshot(state, opts = {}) {
  const s = [];
  for (const id of Object.keys(state.snakes).map(Number).sort((a, b) => a - b)) {
    const sn = state.snakes[String(id)];
    if (!sn) continue;
    const head = sn.body[0] || [0, 0];
    s.push([sn.id, head[0], head[1], sn.len, sn.alive ? 1 : 0, sn.boost ? 1 : 0]);
  }
  const out = { t: state.tick, s };
  if (opts.food) out.f = state.food.map((f) => [f.x, f.y, f.kind]);
  if (opts.deaths && opts.deaths.length) out.d = opts.deaths.map((d) => [d.id, d.body]);
  return out;
}

// 12 人满房单帧序列化后必须 ≤ 2KB（测试断言）
export function snapshotBytes(state, opts = {}) {
  return JSON.stringify(snapshot(state, opts)).length;
}

// ===== AI（补位用）：BFS 找最近食物 + 避碰，三档只差前瞻深度 =====
// 障碍集合抽出来：一屋子电脑时 runBotTurn 每 120ms 会对每个电脑算一次，
// 共用一个集合能把 11 份重复的 Set 构建（每份 500+ 个字符串键）压成 1 份。
export function buildBlocked(state) {
  const blocked = new Set();
  for (const s of Object.values(state.snakes)) {
    if (!s || !s.alive) continue;
    for (let i = 0; i < s.body.length; i++) blocked.add(`${s.body[i][0]},${s.body[i][1]}`);
  }
  return blocked;
}

export function botDir(state, snake, level = "normal", sharedBlocked) {
  if (!snake || !snake.alive) return snake ? snake.dir : 0;
  const depth = level === "easy" ? 1 : level === "hard" ? 5 : 3;
  const blocked = sharedBlocked || buildBlocked(state);
  const head = snake.body[0];
  let bestDir = snake.dir;
  let bestScore = -Infinity;
  for (let d = 0; d < 4; d++) {
    if (d === opposite(snake.dir)) continue;
    const [dx, dy] = DIRS[d];
    let x = head[0] + dx;
    let y = head[1] + dy;
    let ok = true;
    for (let i = 0; i < depth; i++) {
      if (!inBounds(x, y) || blocked.has(`${x},${y}`)) { ok = false; break; }
      x += dx;
      y += dy;
    }
    if (!ok) continue;
    // 离最近食物的曼哈顿距离（越近越好）
    let near = Infinity;
    for (const f of state.food) {
      const dist = Math.abs(f.x - (head[0] + dx)) + Math.abs(f.y - (head[1] + dy));
      if (dist < near) near = dist;
    }
    const score = -near + (d === snake.dir ? 0.5 : 0);
    if (score > bestScore) { bestScore = score; bestDir = d; }
  }
  return bestDir;
}
