// MiniArcade 俄罗斯方块对战（tetris）规则引擎
//
// **纯函数**：不 import DO、不读 storage、不碰 D1，可直接单测（tests/suite-tetris-rules.mjs）。
// 随机只用 `crypto.getRandomValues`（与 worker/rng.js 同一套 Fisher-Yates + 拒绝采样，均匀无偏，
// 但**不可种子化**——所以每袋的实际顺序、每次垃圾行的缺口列都必须由房间层落库，回放靠存下来的
// bags / holes 重演，不靠 seed）。
// **本文件不 import 任何模块**：`web/tetris-core.js` 是它的逐字节副本（测试里有 MD5 守卫），
// 前端回放直接 import 同一个引擎，不另写一份规则。

// 拒绝采样：把 32 位随机数均匀映射到 [0, max)，不会因为取模而偏向小数字
function randomInt(max) {
  const n = Math.floor(Number(max));
  if (!(n > 0)) return 0;
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let v = 0;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % n;
}

// 原地 Fisher-Yates 洗牌（与 worker/rng.js 的 shuffle 完全一致）
export function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export const COLS = 10;
export const ROWS = 40;
export const HIDDEN_ROWS = 20;          // 行 0..19 隐藏，行 20..39 可见
export const SPAWN_X = 3;
export const SPAWN_Y = 18;              // 出生在缓冲区底部：I 块占 18..21，其余占 18..19/20
export const NEXT_COUNT = 5;            // Next 预览 5 个
export const MATCH_MS = 5 * 60 * 1000;  // 单局上限 5 分钟

export const TYPES = ["I", "O", "T", "S", "Z", "J", "L"];
// 盘面里用 1..7 存方块类型，0 = 空
export const TYPE_ID = { I: 1, O: 2, T: 3, S: 4, Z: 5, J: 6, L: 7 };

// 4 个朝向的格子相对坐标 [dy, dx]（dy 向下为正）。O 块四个朝向相同。
export const SHAPES = {
  I: [
    [[0, 1], [1, 1], [2, 1], [3, 1]],
    [[2, 0], [2, 1], [2, 2], [2, 3]],
    [[0, 2], [1, 2], [2, 2], [3, 2]],
    [[1, 0], [1, 1], [1, 2], [1, 3]]
  ],
  O: [
    [[0, 0], [0, 1], [1, 0], [1, 1]],
    [[0, 0], [0, 1], [1, 0], [1, 1]],
    [[0, 0], [0, 1], [1, 0], [1, 1]],
    [[0, 0], [0, 1], [1, 0], [1, 1]]
  ],
  T: [
    [[0, 1], [1, 0], [1, 1], [1, 2]],
    [[0, 1], [1, 1], [1, 2], [2, 1]],
    [[1, 0], [1, 1], [1, 2], [2, 1]],
    [[0, 1], [1, 0], [1, 1], [2, 1]]
  ],
  S: [
    [[0, 1], [0, 2], [1, 0], [1, 1]],
    [[0, 1], [1, 1], [1, 2], [2, 2]],
    [[1, 1], [1, 2], [2, 0], [2, 1]],
    [[0, 0], [1, 0], [1, 1], [2, 1]]
  ],
  Z: [
    [[0, 0], [0, 1], [1, 1], [1, 2]],
    [[0, 2], [1, 1], [1, 2], [2, 1]],
    [[1, 0], [1, 1], [2, 1], [2, 2]],
    [[0, 1], [1, 0], [1, 1], [2, 0]]
  ],
  J: [
    [[0, 0], [1, 0], [1, 1], [1, 2]],
    [[0, 1], [0, 2], [1, 1], [2, 1]],
    [[1, 0], [1, 1], [1, 2], [2, 2]],
    [[0, 1], [1, 1], [2, 0], [2, 1]]
  ],
  L: [
    [[0, 2], [1, 0], [1, 1], [1, 2]],
    [[0, 1], [1, 1], [2, 1], [2, 2]],
    [[1, 0], [1, 1], [1, 2], [2, 0]],
    [[0, 0], [0, 1], [1, 1], [2, 1]]
  ]
};

// 简化 SRS 的踢墙偏移（相对原位置）：原位、左 1、右 1、上 1、下 1
export const ROTATE_OFFSETS = [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]];

// 攻击量基础表（送给对手的垃圾行数）
// 非 T-Spin：单 0 / 双 1 / 三 2 / 四 4
export const ATTACK_NORMAL = [0, 0, 1, 2, 4];
// T-Spin：单 2 / 双 4 / 三 6（任务书只列到双，这里按同一规律补三）
export const ATTACK_TSPIN = [0, 2, 4, 6];
export const PC_BONUS = 5;              // 全消额外 +5（在基础值之上）
export const B2B_BONUS = 1;             // B2B 从第二次起 +1 行

// 连击加成：combo 是「连续消行次数 - 1」（0 = 首次消行，无加成）
// 2–3 连 → +1，4–5 连 → +2，6–7 连 → +3，8 连以上 → +4
export function comboBonus(combo) {
  const c = Number(combo) || 0;
  if (c <= 0) return 0;
  if (c <= 2) return 1;
  if (c <= 4) return 2;
  if (c <= 6) return 3;
  return 4;
}

// 重力：初始 800ms，每消 10 行减 80ms，下限 120ms
export const GRAVITY_BASE_MS = 800;
export const GRAVITY_STEP_MS = 80;
export const GRAVITY_LINES_PER_STEP = 10;
export const GRAVITY_MIN_MS = 120;
export const SOFT_DROP_MS = 40;         // 软降一格折算 40ms
export const ALARM_FALLBACK_MS = 500;   // alarm 兜底间隔（玩家不操作时方块最多晚 500ms 落一格）

export function gravityInterval(lines) {
  const lv = Math.floor(Math.max(0, Number(lines) || 0) / GRAVITY_LINES_PER_STEP);
  return Math.max(GRAVITY_MIN_MS, GRAVITY_BASE_MS - lv * GRAVITY_STEP_MS);
}

// ===== 盘面 =====
export function createBoard() {
  return Array.from({ length: ROWS }, () => new Array(COLS).fill(0));
}

export function cloneBoard(board) {
  return board.map((row) => row.slice());
}

// 某个格子是否被占（出界一律算被占）
export function occupied(board, r, c) {
  if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return true;
  return board[r][c] !== 0;
}

// 当前块是否与盘面碰撞
export function collide(board, type, rot, x, y) {
  const cells = SHAPES[type][((rot % 4) + 4) % 4];
  for (const [dy, dx] of cells) {
    if (occupied(board, y + dy, x + dx)) return true;
  }
  return false;
}

export function spawnPos() {
  return { x: SPAWN_X, y: SPAWN_Y };
}

export function spawnPiece(board, type) {
  const { x, y } = spawnPos();
  return { type, rot: 0, x, y };
}

// 新块出生格被占 → 顶出
export function isTopOut(board, type) {
  return collide(board, type, 0, SPAWN_X, SPAWN_Y);
}

// 平移：能移就返回新块，否则 null
export function tryMove(board, cur, dx, dy) {
  const nx = cur.x + dx;
  const ny = cur.y + dy;
  if (collide(board, cur.type, cur.rot, nx, ny)) return null;
  return { ...cur, x: nx, y: ny };
}

// 简化 SRS 旋转：依次试 5 个偏移，取第一个不碰撞的；都不行返回 null（不扣锁定延迟）
export function tryRotate(board, cur, dir = 1) {
  const rot = (((cur.rot + (dir >= 0 ? 1 : -1)) % 4) + 4) % 4;
  for (const [dy, dx] of ROTATE_OFFSETS) {
    const nx = cur.x + dx;
    const ny = cur.y + dy;
    if (!collide(board, cur.type, rot, nx, ny)) {
      return { ...cur, rot, x: nx, y: ny };
    }
  }
  return null;
}

// 硬降：落到最底，返回 { cur, dropped }（dropped = 下落格数）
export function hardDrop(board, cur) {
  let y = cur.y;
  let dropped = 0;
  while (!collide(board, cur.type, cur.rot, cur.x, y + 1)) {
    y += 1;
    dropped += 1;
  }
  return { cur: { ...cur, y }, dropped };
}

// 锁定：把当前块写进盘面，返回新盘面
export function lockPiece(board, cur) {
  const next = cloneBoard(board);
  const id = TYPE_ID[cur.type];
  const cells = SHAPES[cur.type][((cur.rot % 4) + 4) % 4];
  for (const [dy, dx] of cells) {
    const r = cur.y + dy;
    const c = cur.x + dx;
    if (r >= 0 && r < ROWS && c >= 0 && c < COLS) next[r][c] = id;
  }
  return next;
}

// 消行：返回 { board, cleared, rows }（rows 是被消掉的行号，从下往上）
export function clearLines(board) {
  const rows = [];
  const kept = [];
  for (let r = 0; r < ROWS; r++) {
    if (board[r].every((v) => v !== 0)) rows.push(r);
    else kept.push(board[r]);
  }
  if (!rows.length) return { board, cleared: 0, rows: [] };
  const blanks = Array.from({ length: rows.length }, () => new Array(COLS).fill(0));
  return { board: [...blanks, ...kept], cleared: rows.length, rows };
}

export function isBoardEmpty(board) {
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      if (board[r][c] !== 0) return false;
    }
  }
  return true;
}

// ===== T-Spin 简化判定 =====
// 最后一步操作是旋转；T 块中心四角中至少 3 个被占（墙壁或已有块）。
// 不做 Mini / T3 细分（说明书如实写「简化判定」）。
export function isTSpin(board, cur, lastWasRotate) {
  if (!lastWasRotate) return false;
  if (cur.type !== "T") return false;
  const cy = cur.y + 1;
  const cx = cur.x + 1;
  const corners = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  let n = 0;
  for (const [dy, dx] of corners) {
    if (occupied(board, cy + dy, cx + dx)) n += 1;
  }
  return n >= 3;
}

// ===== 攻击量 =====
// 输入：{ cleared, tspin, combo, b2b, pc }
//  b2b 表示「本次是连续第二次以上的四消 / T-Spin」（已经含加成条件）
export function garbageAttack({ cleared = 0, tspin = false, combo = 0, b2b = false, pc = false } = {}) {
  if (!cleared) return 0;
  const base = tspin
    ? (ATTACK_TSPIN[cleared] ?? 0)
    : (ATTACK_NORMAL[cleared] ?? 0);
  let total = base + comboBonus(combo);
  if (b2b) total += B2B_BONUS;
  if (pc) total += PC_BONUS;
  return total;
}

// 这次消行是否算「B2B 候选」（四消或 T-Spin）
export function isB2BCandidate(cleared, tspin) {
  return cleared >= 4 || (tspin && cleared >= 1);
}

// 抵消：自己消行时先用攻击量抵消 pendingGarbage，抵消不完的差额才发给对手
export function resolveGarbage(attack, pending) {
  const a = Math.max(0, Math.trunc(Number(attack) || 0));
  const p = Math.max(0, Math.trunc(Number(pending) || 0));
  const cancel = Math.min(a, p);
  return { toOpponent: a - cancel, pending: p - cancel };
}

// 随机取一个缺口列（不等于 exclude）。默认用 crypto 洗牌取第一个不等于 exclude 的列，
// 不引入可预测序列。**房间层必须把自己实际取到的列记进 ops**，否则回放无法复现垃圾行。
export function pickHoleColumn(exclude = -1, shuffleFn = shuffle) {
  const cols = shuffleFn(Array.from({ length: COLS }, (_, i) => i));
  for (const c of cols) if (c !== exclude) return c;
  return cols[0];
}

// 垃圾行落底：从底部顶入 n 行（每行 9 实 1 空），顶部 n 行被推出；返回 { board, hole }
// hole 是「最后一行」的缺口列，下一次落底时要求缺口列不与上一行相同
export function applyGarbage(board, n, prevHole = -1, pickHole = null) {
  const count = Math.max(0, Math.trunc(Number(n) || 0));
  if (!count) return { board, hole: prevHole };
  const pick = pickHole || ((exclude) => pickHoleColumn(exclude));
  const next = cloneBoard(board);
  next.splice(0, count);               // 顶部被推出
  let hole = prevHole;
  for (let i = 0; i < count; i++) {
    hole = pick(hole);
    const row = new Array(COLS).fill(8); // 8 = 垃圾行填充（与 1..7 的方块区分，前端统一画成灰色）
    row[hole] = 0;
    next.push(row);
  }
  return { board: next, hole };
}

// ===== 7-bag =====
// shuffleFn 形参是为了让单测能传确定性洗牌；默认用 worker/rng.js 的 crypto shuffle。
export function newBag(shuffleFn = shuffle) {
  return shuffleFn(TYPES.slice());
}

// 从 bag 队列里补到 NEXT_COUNT + 1 个（当前块之外还要 5 个 Next）
// queue: 已抽出的块序列（队首是下一个）；bags: 已生成的袋（每袋 7 个），回放要落库的就是它
// 返回 { queue, bags }
export function fillQueue(queue, bags, shuffleFn = shuffle) {
  const q = queue.slice();
  const b = bags.slice();
  while (q.length <= NEXT_COUNT) {
    const bag = newBag(shuffleFn);
    b.push(bag);
    for (const t of bag) q.push(t);
  }
  return { queue: q, bags: b };
}

// ===== 盘面度量（胜率与 AI 用）=====
// 每列高度（从可见区顶往下找到最高方块，再算到可见区底的高度），只统计可见区
export function columnHeights(board) {
  const h = new Array(COLS).fill(0);
  for (let c = 0; c < COLS; c++) {
    let n = 0;
    for (let r = HIDDEN_ROWS; r < ROWS; r++) {
      if (board[r][c] !== 0) { n = ROWS - r; break; }
    }
    h[c] = n;
  }
  return h;
}

// 空洞数：某列里「被上方方块盖住的空格」个数
export function countHoles(board) {
  let holes = 0;
  for (let c = 0; c < COLS; c++) {
    let seen = false;
    for (let r = HIDDEN_ROWS; r < ROWS; r++) {
      if (board[r][c] !== 0) seen = true;
      else if (seen) holes += 1;
    }
  }
  return holes;
}

// 凹凸度：相邻列高度差之和
export function bumpiness(board) {
  const h = columnHeights(board);
  let b = 0;
  for (let c = 0; c < COLS - 1; c++) b += Math.abs(h[c] - h[c + 1]);
  return b;
}

export function boardMetrics(board) {
  const h = columnHeights(board);
  const maxH = h.reduce((m, v) => (v > m ? v : m), 0);
  return {
    heights: h,
    maxHeight: maxH,
    holes: countHoles(board),
    bumpiness: bumpiness(board)
  };
}

// 对手缩略盘用：可见区每行压成 10 个字符（'.' 空 / '#' 占），不带完整 40×10 矩阵
export function visibleRowsString(board) {
  const out = [];
  for (let r = HIDDEN_ROWS; r < ROWS; r++) {
    let s = "";
    for (let c = 0; c < COLS; c++) s += board[r][c] !== 0 ? "#" : ".";
    out.push(s);
  }
  return out.join("/");
}

// ===== 一手「锁定并结算」的纯函数（房间层调它，避免规则散在 DO 里）=====
// 输入：board（落子前）、cur（已经落到位的块）、ctx = { combo, b2b, pending, lastWasRotate, prevHole, pickHole }
// 返回：
//   board      锁定 + 消行（+ 无消行时的垃圾落底）之后的盘面
//   cleared / tspin / pc / combo / b2b   新状态
//   attack     本次总攻击量（未抵消）
//   toOpponent 抵消 pending 后真正发给对手的行数
//   pending    结算后的 pendingGarbage
//   landed     本次落底的垃圾行数（无消行时）
//   hole       最新缺口列
export function lockAndResolve(board, cur, ctx = {}) {
  const locked = lockPiece(board, cur);
  const { board: afterClear, cleared, rows } = clearLines(locked);
  const tspin = isTSpin(board, cur, !!ctx.lastWasRotate);
  const pc = cleared > 0 && isBoardEmpty(afterClear);
  // combo = 连续消行次数 - 1；上一手没消行时 ctx.combo 是 -1，本次消行即从 0 起算
  const prevCombo = Number.isFinite(Number(ctx.combo)) ? Number(ctx.combo) : -1;
  const combo = cleared > 0 ? prevCombo + 1 : -1;
  const candidate = isB2BCandidate(cleared, tspin);
  const prevB2B = !!ctx.b2b;
  const b2b = cleared > 0 && candidate && prevB2B;   // 连续第二次以上才给加成
  const attack = garbageAttack({ cleared, tspin, combo, b2b, pc });

  let pending = Math.max(0, Math.trunc(Number(ctx.pending) || 0));
  let toOpponent = 0;
  let landed = 0;
  let out = afterClear;
  let hole = Number.isInteger(ctx.prevHole) ? ctx.prevHole : -1;

  if (cleared > 0) {
    // 有消行：先抵消 pending，抵消不完才发给对手；pending 不会落底
    const r = resolveGarbage(attack, pending);
    toOpponent = r.toOpponent;
    pending = r.pending;
  } else {
    // 没消行：剩余 pending 全部落底
    if (pending > 0) {
      const g = applyGarbage(afterClear, pending, hole, ctx.pickHole || null);
      out = g.board;
      hole = g.hole;
      landed = pending;
      pending = 0;
    }
  }

  return {
    board: out,
    cleared,
    rows,
    tspin,
    pc,
    combo,
    b2b,
    // 下一次消行时若仍是候选才算 B2B；**中间不消行的锁定不打断 B2B**（只有非候选的消行才打断）
    b2bNext: cleared > 0 ? candidate : prevB2B,
    attack,
    toOpponent,
    pending,
    landed,
    hole
  };
}

// 复盘重演用：按**存储下来的 bags** + 同一 ops 序列重放，产出最终盘面。
// 不用 seed 重新随机——worker/rng.js 的 shuffle 不可种子化，只存 seed 无法复现。
// bags: [[7 个类型], ...]（房间层每生成一袋就 push 一袋进 state.bags）
// ops:  房间层按时间顺序记下的操作流，单侧自包含：
//   { type:"move", dir }            左右移动一格
//   { type:"rotate", dir }          旋转
//   { type:"softdrop" }             软降一格
//   { type:"hold" }                 存块
//   { type:"harddrop" }             硬降并锁定（没有 cur 时按当前块硬降）
//   { type:"lock", cur, spin, holes }    重力落底锁定（cur = 锁定时的块位置）
//   { type:"place", cur, spin, holes }   电脑直接摆位锁定
//   { type:"garbage", n }           收到对手送来的 n 行垃圾（进 pending）
//   cur 省略时按「当前块硬降」处理（老数据 / 单测向量兼容）；spin=1 表示最后一步是旋转（T-Spin 判定）；
//   holes 是本次落底实际用掉的缺口列（必须原样记录，否则垃圾行无法复现）。
// opts.maxOps：只重演前 N 个操作（回放页逐步播放时用）
// opts.trace：返回每一步的 before / after（复盘教练取「锁定前局面」用）
export function replayBoard(bags, ops, opts = {}) {
  const bagLog = Array.isArray(bags) ? bags.map((b) => b.slice()) : [];
  let bagIdx = 0;
  let queue = [];
  let board = createBoard();
  let cur = null;
  let hold = null;
  let holdUsed = false;
  let combo = -1;
  let b2bNext = false;
  let pending = 0;
  let hole = -1;
  let lines = 0;
  let attacks = 0;
  const trace = [];
  const limit = Number.isFinite(Number(opts.maxOps)) ? Number(opts.maxOps) : Infinity;
  const wantTrace = !!opts.trace;

  const takeNext = () => {
    if (!queue.length) {
      const bag = bagLog[bagIdx];
      if (!bag) return null;          // 存储的袋用完了：回放数据不完整
      bagIdx += 1;
      queue = bag.slice();
    }
    return queue.shift();
  };
  const nextPiece = () => {
    const type = takeNext();
    if (!type) return null;
    holdUsed = false;
    return spawnPiece(board, type);
  };
  // 按记录下来的缺口列落底：没有记录（老数据 / 单测向量）就退回随机取列
  const holePicker = (holes) => {
    if (!Array.isArray(holes) || !holes.length) return null;
    let i = 0;
    return (exclude) => {
      const c = Number(holes[i]);
      i += 1;
      return Number.isInteger(c) && c >= 0 && c < COLS ? c : pickHoleColumn(exclude);
    };
  };
  const lockAt = (target, spin, holes) => {
    const res = lockAndResolve(board, target, {
      combo,
      b2b: b2bNext,
      pending,
      lastWasRotate: !!spin,
      prevHole: hole,
      pickHole: holePicker(holes)
    });
    board = res.board;
    combo = res.combo;
    b2bNext = res.b2bNext;
    pending = res.pending;
    hole = res.hole;
    lines += res.cleared;
    attacks += res.toOpponent;
    return res;
  };
  const snapshot = () => ({
    board: cloneBoard(board),
    cur: cur ? { ...cur } : null,
    hold,
    holdUsed,
    combo,
    b2bNext,
    pending,
    hole,
    lines,
    attacks
  });

  cur = nextPiece();
  const list = Array.isArray(ops) ? ops : [];
  for (let i = 0; i < list.length && i < limit; i++) {
    if (!cur) break;
    const op = list[i];
    const kind = String((op && op.type) || "");
    const before = wantTrace ? snapshot() : null;
    let res = null;
    if (kind === "move") {
      const m = tryMove(board, cur, Number(op.dir) < 0 ? -1 : 1, 0);
      if (m) cur = m;
    } else if (kind === "rotate") {
      const r = tryRotate(board, cur, Number(op.dir) < 0 ? -1 : 1);
      if (r) cur = r;
    } else if (kind === "softdrop") {
      const m = tryMove(board, cur, 0, 1);
      if (m) cur = m;
    } else if (kind === "garbage") {
      pending += Math.max(0, Math.trunc(Number(op.n) || 0));
    } else if (kind === "harddrop" || kind === "lock" || kind === "place" || kind === "bot") {
      const recorded = op.cur && op.cur.type ? {
        type: String(op.cur.type),
        rot: ((Number(op.cur.rot) || 0) % 4 + 4) % 4,
        x: Number(op.cur.x) || 0,
        y: Number(op.cur.y) || 0
      } : null;
      const target = recorded || hardDrop(board, cur).cur;
      res = lockAt(target, op.spin, op.holes);
      cur = nextPiece();
      if (cur && isTopOut(board, cur.type)) { cur = null; break; }
    } else if (kind === "hold") {
      if (!holdUsed) {
        const swap = hold;
        hold = cur.type;
        cur = swap ? spawnPiece(board, swap) : nextPiece();
        holdUsed = true;
      }
    }
    if (wantTrace) trace.push({ i, op, before, res, after: snapshot() });
  }
  return { board, lines, attacks, hold, cur, combo, b2bNext, pending, hole, bagIdx, trace };
}
