// MiniArcade 人机内核：三款游戏共用一份难度与决策实现
// 浏览器用 <script src="ai-core.js"> 加载；Worker 侧 import 本文件后从 globalThis 取。
//
// 设计要点：
//  - 五子棋：棋形查表 + 邻域增量 + α-β + 置换表 + 强制手剪枝 + 迭代加深
//  - UNO：牌型收益 + 剩余可出牌规划 + 下家跟牌概率 + 多对手威胁
//  - 飞行棋：前进/吃子/进家道收益 - 被吃概率 × 棋子价值 + 针对领先者
// 难度只由 LEVELS 控制；硬底线（成五必走、挡五必挡）不随难度弱化。
const MiniArcadeAI = (() => {
  "use strict";

  const LEVELS = {
    easy: {
      key: "easy", name: "轻松拿捏", desc: "走得随性，会漏掉一些机会，适合热身",
      depth: 1, budget: 500, width: 6, noise: 0.80, mistake: 0.40, pool: 8,
      random: 0.18, simple: true, unoRandom: 0.85, timeMs: 12
    },
    normal: {
      key: "normal", name: "旗鼓相当", desc: "会算四层、会挡威胁，认真打才有胜算",
      depth: 4, budget: 9000, width: 10, noise: 0.10, mistake: 0.03, pool: 1, unoPool: 2, timeMs: 80
    },
    hard: {
      key: "hard", name: "无法反制", desc: "深搜 + 算杀 + 记牌，几乎不给反击机会",
      depth: 6, budget: 24000, width: 12, noise: 0.04, mistake: 0, pool: 1, quiesce: true, timeMs: 120
    }
  };
  const LEVEL_KEYS = ["easy", "normal", "hard"];
  function profile(key) { return LEVELS[key] || LEVELS.normal; }

  function makeRng(seed) {
    let s = (Number(seed) >>> 0) || (Date.now() >>> 0);
    return () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const jitter = (rng, amount) => (rng() * 2 - 1) * amount;

  // ===================================================================
  // 五子棋：15×15 扁平棋盘 + 棋形查表
  // ===================================================================
  const SIZE = 15, CELLS = SIZE * SIZE;
  const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
  const WIN = 10000000;
  const INF = 1e15;
  const DEF_W = 1.04;

  // 邻域偏移（切比雪夫半径 2），用于增量维护"附近有棋子的空点"
  const NEI = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const list = [];
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          if (!dr && !dc) continue;
          const nr = r + dr, nc = c + dc;
          if (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE) list.push(nr * SIZE + nc);
        }
      }
      NEI.push(list);
    }
  }

  // 9 格窗口 → 分值。3^9 种组合一次性建表，热路径只查表。
  const POW3 = [1, 3, 9, 27, 81, 243, 729, 2187, 6561];
  const LINE_TABLE = (() => {
    const t = new Int32Array(19683);
    for (let code = 0; code < 19683; code++) {
      let x = code, s = "";
      for (let k = 0; k < 9; k++) {
        const d = x % 3;
        x = (x - d) / 3;
        s += d === 0 ? "." : d === 1 ? "x" : "o";
      }
      if (s.includes("xxxxx")) t[code] = WIN;
      else if (/\.xxxx\./.test(s) || /\.xxx\.x\./.test(s) || /\.x\.xxx\./.test(s) || /\.xx\.xx\./.test(s)) t[code] = 240000;
      else if (/xxxx/.test(s)) t[code] = 30000;
      else if (/\.xxx\./.test(s) || /\.xx\.x\./.test(s) || /\.x\.xx\./.test(s)) t[code] = 9000;
      else if (/xxx/.test(s)) t[code] = 900;
      else if (/\.xx\./.test(s)) t[code] = 420;
      else if (/xx/.test(s)) t[code] = 55;
      else t[code] = 8;
    }
    return t;
  })();

  function lineCode(b, idx, dr, dc, p) {
    const r = (idx / SIZE) | 0, c = idx % SIZE;
    let code = 0;
    for (let k = -4; k <= 4; k++) {
      const rr = r + dr * k, cc = c + dc * k;
      let v = 2;                              // 越界与对手都视为阻挡
      if (rr >= 0 && rr < SIZE && cc >= 0 && cc < SIZE) {
        const q = b[rr * SIZE + cc];
        v = q === 0 ? 0 : q === p ? 1 : 2;
      }
      code += v * POW3[k + 4];
    }
    return code;
  }

  // 以 idx 为落点、p 为落子方，四个方向的棋形总分
  function scorePoint(b, idx, p) {
    let total = 0;
    for (let d = 0; d < 4; d++) {
      // 空点中心在 code 里记为 0，查表前补上"自己"的权重
      total += LINE_TABLE[lineCode(b, idx, DIRS[d][0], DIRS[d][1], p) + POW3[4]];
    }
    return total;
  }

  // 已经落在棋盘上的棋子：中心本身就是 p，无需补权重
  function shapeAt(b, idx, p) {
    let total = 0;
    for (let d = 0; d < 4; d++) total += LINE_TABLE[lineCode(b, idx, DIRS[d][0], DIRS[d][1], p)];
    return total;
  }

  function fiveFlat(b, idx, p) {
    const r = (idx / SIZE) | 0, c = idx % SIZE;
    for (let d = 0; d < 4; d++) {
      const dr = DIRS[d][0], dc = DIRS[d][1];
      let n = 1;
      for (const sign of [-1, 1]) {
        for (let k = 1; k < 5; k++) {
          const rr = r + dr * k * sign, cc = c + dc * k * sign;
          if (rr < 0 || rr >= SIZE || cc < 0 || cc >= SIZE) break;
          if (b[rr * SIZE + cc] !== p) break;
          n++;
        }
      }
      if (n >= 5) return true;
    }
    return false;
  }

  function evalFor(b, p, defW) {
    let score = 0;
    for (let i = 0; i < CELLS; i++) {
      const v = b[i];
      if (v === p) score += shapeAt(b, i, p);
      else if (v) score -= shapeAt(b, i, 3 - p) * (defW || DEF_W);
    }
    return score;
  }

  // Zobrist：增量维护，用于置换表
  const Z = (() => {
    const rng = makeRng(0x5eed1234);
    const a = new Int32Array(CELLS * 2), b2 = new Int32Array(CELLS * 2);
    for (let i = 0; i < CELLS * 2; i++) {
      a[i] = (rng() * 4294967296) | 0;
      b2[i] = (rng() * 4294967296) | 0;
    }
    return { a, b: b2 };
  })();

  function place(b, near, idx, p, ctx) {
    b[idx] = p;
    const list = NEI[idx];
    for (let i = 0; i < list.length; i++) near[list[i]]++;
    const k = idx * 2 + p - 1;
    ctx.h1 ^= Z.a[k]; ctx.h2 ^= Z.b[k];
  }
  function unplace(b, near, idx, p, ctx) {
    b[idx] = 0;
    const list = NEI[idx];
    for (let i = 0; i < list.length; i++) near[list[i]]--;
    const k = idx * 2 + p - 1;
    ctx.h1 ^= Z.a[k]; ctx.h2 ^= Z.b[k];
  }

  // 生成候选：能成五直接只走这一步；对手能成五则只考虑堵点
  function genMoves(b, near, turn, width) {
    const opp = 3 - turn;
    const list = [];
    const blocks = [];
    for (let i = 0; i < CELLS; i++) {
      if (b[i] || !near[i]) continue;
      const own = scorePoint(b, i, turn);
      if (own >= WIN) return [{ idx: i, s: WIN }];
      const def = scorePoint(b, i, opp);
      if (def >= WIN) blocks.push(i);
      const r = (i / SIZE) | 0, c = i % SIZE;
      const center = 14 - (Math.abs(r - 7) + Math.abs(c - 7));
      list.push({ idx: i, s: own * 1.08 + def * 0.92 + center * 12 });
    }
    if (blocks.length) return blocks.slice(0, Math.max(2, width)).map((idx) => ({ idx, s: WIN / 2 }));
    list.sort((a, c) => c.s - a.s);
    return list.slice(0, width);
  }

  const ttKey = (turn, ctx) => (ctx.h1 >>> 0) + ":" + (ctx.h2 >>> 0) + ":" + turn;

  function search(b, near, turn, depth, alpha, beta, ply, ctx) {
    ctx.nodes++;
    if (ctx.nodes > ctx.budget) { ctx.aborted = true; return evalFor(b, turn, ctx.defW); }
    if (ctx.deadline && (ctx.nodes & 255) === 0 && Date.now() > ctx.deadline) {
      ctx.aborted = true;
      return evalFor(b, turn, ctx.defW);
    }
    if (depth <= 0) {
      // 战术延伸：叶子节点若当前一方能一步成五，直接按胜局计，避免"看得深却漏杀"
      if (ctx.quiesce) {
        const q = genMoves(b, near, turn, 4);
        if (q.length && q[0].s >= WIN) return WIN - ply;
      }
      return evalFor(b, turn, ctx.defW);
    }

    const key = ttKey(turn, ctx);
    const hit = ctx.tt.get(key);
    let ttBest = -1;
    if (hit && hit.d >= depth) {
      if (hit.f === 0) return hit.v;
      if (hit.f === 1 && hit.v >= beta) return hit.v;
      if (hit.f === 2 && hit.v <= alpha) return hit.v;
    }
    if (hit) ttBest = hit.best;

    let moves = genMoves(b, near, turn, ctx.width);
    if (!moves.length) return 0;
    if (ttBest >= 0) {
      const at = moves.findIndex((m) => m.idx === ttBest);
      if (at > 0) moves.unshift(moves.splice(at, 1)[0]);
    }

    const alpha0 = alpha;
    let best = -INF, bestIdx = moves[0].idx;
    for (let i = 0; i < moves.length; i++) {
      const idx = moves[i].idx;
      place(b, near, idx, turn, ctx);
      let v;
      if (fiveFlat(b, idx, turn)) v = WIN - ply;
      else v = -search(b, near, 3 - turn, depth - 1, -beta, -alpha, ply + 1, ctx);
      unplace(b, near, idx, turn, ctx);
      if (v > best) { best = v; bestIdx = idx; }
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
      if (ctx.aborted && ctx.nodes > ctx.budget * 1.2) break;
    }

    if (!ctx.aborted) {
      if (ctx.tt.size > 80000) ctx.tt.clear();
      const flag = best <= alpha0 ? 2 : best >= beta ? 1 : 0;
      ctx.tt.set(key, { d: depth, v: best, f: flag, best: bestIdx });
    }
    return best;
  }

  function board2Flat(board) {
    const b = new Int8Array(CELLS);
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) b[r * SIZE + c] = board[r] && board[r][c] ? board[r][c] : 0;
    }
    return b;
  }

  function gomokuMove(boardInput, player, levelKey, opts = {}) {
    const cfg = profile(levelKey);
    const rng = opts.rng || makeRng(opts.seed);
    const me = player === 1 ? 1 : 2;
    const opp = 3 - me;
    const b = board2Flat(boardInput);
    const near = new Uint8Array(CELLS);
    let stones = 0;
    for (let i = 0; i < CELLS; i++) {
      if (!b[i]) continue;
      stones++;
      const list = NEI[i];
      for (let k = 0; k < list.length; k++) near[list[k]]++;
    }
    if (!stones) return { row: 7, col: 7 };

    // 硬底线：自己能成五就下，对手能成五就挡（低难度按 mistake 失手）
    for (let i = 0; i < CELLS; i++) {
      if (b[i] || !near[i]) continue;
      b[i] = me;
      const win = fiveFlat(b, i, me);
      b[i] = 0;
      if (win && (cfg.mistake === 0 || rng() > cfg.mistake)) return { row: (i / SIZE) | 0, col: i % SIZE };
    }
    for (let i = 0; i < CELLS; i++) {
      if (b[i] || !near[i]) continue;
      b[i] = opp;
      const danger = fiveFlat(b, i, opp);
      b[i] = 0;
      if (danger && (cfg.mistake === 0 || rng() > cfg.mistake * 0.6)) return { row: (i / SIZE) | 0, col: i % SIZE };
    }

    // 轻松档：偶尔随手下一手，制造"会漏机会"的新手感
    if (cfg.random && rng() < cfg.random) {
      const pool = [];
      for (let i = 0; i < CELLS; i++) if (!b[i] && near[i]) pool.push(i);
      if (pool.length) {
        const idx = pool[Math.floor(rng() * pool.length)];
        return { row: (idx / SIZE) | 0, col: idx % SIZE };
      }
    }

    const ctx = {
      nodes: 0, budget: cfg.budget, width: cfg.width,
      deadline: cfg.timeMs ? Date.now() + cfg.timeMs : 0,
      tt: new Map(), h1: 0, h2: 0, aborted: false, quiesce: !!cfg.quiesce,
      defW: cfg.defW || DEF_W
    };
    for (let i = 0; i < CELLS; i++) {
      if (!b[i]) continue;
      const k = i * 2 + b[i] - 1;
      ctx.h1 ^= Z.a[k]; ctx.h2 ^= Z.b[k];
    }

    let roots = genMoves(b, near, me, Math.max(cfg.width, 8));
    // 棋盘已满：没有可落子的格子，返回 null 让调用方按平局处理
    if (!roots.length) return null;
    let scored = roots.map((m) => ({ idx: m.idx, score: m.s }));

    // 轻松档 depth=1：只做一层评估，循环至少要跑一次，否则噪声与随机性完全失效
    for (let depth = Math.min(2, cfg.depth); depth <= cfg.depth; depth++) {
      let alpha = -INF;
      const round = [];
      let completed = true;
      let first = true;
      for (const m of roots) {
        place(b, near, m.idx, me, ctx);
        let v;
        if (fiveFlat(b, m.idx, me)) v = WIN;
        else if (first) v = -search(b, near, opp, depth - 1, -INF, INF, 1, ctx);
        else {
          // PVS：先窄窗试探，超过 alpha 再全窗复搜，保证分数可用于选点
          v = -search(b, near, opp, depth - 1, -alpha - 1, -alpha, 1, ctx);
          if (!ctx.aborted && v > alpha) v = -search(b, near, opp, depth - 1, -INF, INF, 1, ctx);
        }
        unplace(b, near, m.idx, me, ctx);
        if (ctx.aborted) { completed = false; break; }
        first = false;
        round.push({ idx: m.idx, score: v + m.s * 0.02 });
        if (v > alpha) alpha = v;
      }
      if (completed && round.length) {
        round.sort((a, c) => c.score - a.score);
        scored = round;
        roots = round.map((r) => ({ idx: r.idx, s: r.score }));
      }
      if (ctx.aborted || ctx.nodes > ctx.budget) break;
    }

    if (!scored.length) return { row: (roots[0].idx / SIZE) | 0, col: roots[0].idx % SIZE };
    // 兜底：任何一项缺 score 都用启发分补上，避免 NaN 让噪声比较全部失效
    for (const s of scored) if (!Number.isFinite(s.score)) s.score = s.s || 0;
    const pool = scored.slice(0, Math.max(1, cfg.pool));
    let pick = pool[0];
    if (pool.length > 1) {
      let bestKey = -Infinity;
      for (const p of pool) {
        const key = p.score + jitter(rng, cfg.noise * 90000);
        if (key > bestKey) { bestKey = key; pick = p; }
      }
    }
    return { row: (pick.idx / SIZE) | 0, col: pick.idx % SIZE };
  }

  // ===================================================================
  // UNO：牌型收益 + 手牌规划 + 下家跟牌概率
  // ===================================================================
  const COLORS = ["r", "y", "g", "b"];
  const HARD_RISK = 52;
  const COLOR_TOTAL = 25;      // 每色 25 张（0 一张，1-9/功能牌各两张）
  const DECK_TOTAL = 108;

  function unoPlayable(card, view) {
    if (card.c === "w") {
      if (card.v === "w4" && view.canW4 === false) return false;
      return true;
    }
    return card.c === view.currentColor || card.v === view.top?.v;
  }

  function colorCounts(hand) {
    const m = { r: 0, y: 0, g: 0, b: 0 };
    for (const c of hand) if (m[c.c] !== undefined) m[c.c]++;
    return m;
  }

  function dominantColor(counts) {
    let best = "r";
    for (const c of COLORS) if (counts[c] > counts[best]) best = c;
    return counts[best] ? best : "r";
  }

  // 未见牌里该色的比例 → 下家至少一张能跟上的概率
  function followRisk(view, color) {
    const seen = view.seen || {};
    const unseen = Math.max(1, DECK_TOTAL - (seen.__count || 0));
    const matched = Math.max(0, seen[color] || 0);
    const unseenColor = Math.max(0, COLOR_TOTAL - matched);
    const p = Math.min(0.95, unseenColor / unseen);
    const n = Math.max(1, view.nextCount || 2);
    return 1 - Math.pow(1 - p, n);
  }

  function chooseColor(hand, view, cfg) {
    const counts = colorCounts(hand);
    if (cfg.simple) return COLORS[Math.floor((view.__rng || makeRng)() * 4)];
    let best = dominantColor(counts), bestScore = -Infinity;
    for (const c of COLORS) {
      let s = counts[c] * 6;
      if (view.__exact) s += view.__exact.some((x) => x.c === c) ? -30 : 36;
      if (cfg.key !== "easy") s -= followRisk(view, c) * (cfg.key === "hard" ? HARD_RISK * 1.5 : 10);
      if (s > bestScore) { bestScore = s; best = c; }
    }
    return best;
  }

  function unoCardScore(card, view, cfg) {
    const hand = view.hand || [];
    const counts = colorCounts(hand);
    const dom = dominantColor(counts);
    const wilds = hand.filter((c) => c.c === "w").length;
    const short = hand.length <= 2;
    const nextN = view.nextCount || 2;
    const others = Object.entries(view.handCounts || {})
      .filter(([seat, n]) => Number(seat) !== Number(view.you) && n > 0)
      .map(([, n]) => n);
    const minOther = others.length ? Math.min(...others) : 9;
    const pressure = minOther <= 2;
    let s = 0;

    if (card.v === "skip") s += short ? 78 : 34;
    else if (card.v === "d2") s += short ? 90 : 40;
    else if (card.v === "rev") s += short ? 58 : 12;
    else if (card.v === "w4") s += short ? 84 : (wilds >= 2 ? 2 : -22);
    else if (card.v === "wild") s += short ? 66 : (wilds >= 2 ? 0 : -18);
    else s += Number(card.v) * 1.4;

    if (card.c === dom) s += 14;
    if (card.c !== "w" && card.c === view.currentColor) s += 8;
    if (cfg.simple) {
      // 新手习惯：舍不得用功能牌，优先甩数字牌
      if (["skip", "rev", "d2", "wild", "w4"].includes(card.v)) s -= 26;
      return s + jitter(view.__rng || makeRng(), cfg.noise * 45);
    }

    // 有人快出完：优先压制下家；下家只剩 1 张时功能牌价值极高
    if (pressure && cfg.key === "hard") {
      const attack = ["skip", "d2", "w4"].includes(card.v);
      if (attack) s += nextN <= 1 ? 100 : 45;
    }

    // 残局：能直接出完的牌永远最优
    if (hand.length === 1) s += 10000;
    else if (hand.length === 2 && ["d2", "skip", "w4"].includes(card.v)) s += 30;

    // 手牌规划：出完还能接上多少张；无牌可接会很难受
    const colorAfter = card.c === "w" ? chooseColor(hand, view, cfg) : card.c;
    // 残局精确记牌：知道对手手上没有这个颜色/点数时，放心出
    if (cfg.key === "hard") {
      const exact = view.__exact || null;
      if (exact && exact.length) {
        const col = card.c === "w" ? chooseColor(hand, view, cfg) : card.c;
        const canFollow = exact.some((x) => x.c === "w" || x.c === col || x.v === card.v);
        if (card.c === "w") s += canFollow ? -12 : 38;
        else s += canFollow ? -14 : 26;
        if (exact.length === 1 && ["skip", "d2", "w4"].includes(card.v)) s += 115;
      }
    }

    if (cfg.key !== "easy") {
      if (card.c === "w") {
        const c = chooseColor(hand, view, cfg);
        s -= followRisk(view, c) * (cfg.key === "hard" ? HARD_RISK * 1.04 : 8);
      } else {
        s -= followRisk(view, card.c) * (cfg.key === "hard" ? HARD_RISK : 8);
      }
    }
    return s + (cfg.noise ? jitter(view.__rng || makeRng(), cfg.noise * 55) : 0);
  }

  // ===== 困难档：残局精确记牌 =====
  // 牌堆摸空后，"未见牌"就只剩对手手牌，可以精确知道对手能接什么颜色/点数。
  const CANON = (() => {
    const list = [];
    for (const c of COLORS) {
      list.push({ c, v: "0" });
      for (let n = 1; n <= 9; n++) { list.push({ c, v: String(n) }); list.push({ c, v: String(n) }); }
      for (const v of ["skip", "rev", "d2"]) { list.push({ c, v }); list.push({ c, v }); }
    }
    for (const v of ["wild", "w4"]) for (let i = 0; i < 4; i++) list.push({ c: "w", v });
    return list;
  })();

  function takeOne(pool, c, v) {
    const at = pool.findIndex((x) => x.c === c && x.v === v);
    if (at >= 0) pool.splice(at, 1);
  }

  function unseenPool(view) {
    const pool = CANON.map((x) => ({ c: x.c, v: x.v }));
    for (const card of view.hand || []) takeOne(pool, card.c, card.v);
    for (const card of view.discard || []) takeOne(pool, card.c, card.v);
    return pool;
  }

  // 牌堆空 → 未见牌就是对手手牌；否则返回 null
  function exactOpponent(view) {
    if (Number(view.deckCount) !== 0) return null;
    const pool = unseenPool(view);
    const counts = Object.entries(view.handCounts || {})
      .filter(([seat]) => Number(seat) !== Number(view.you));
    if (counts.length !== 1) return null;
    return pool.length === Number(counts[0][1]) ? pool : null;
  }

  function unoMove(viewInput, levelKey, opts = {}) {
    const cfg = profile(levelKey);
    const view = { ...viewInput, __rng: opts.rng || makeRng(opts.seed) };
    view.__exact = levelKey === "hard" ? exactOpponent(view) : null;
    const hand = view.hand || [];
    const playable = hand.filter((c) => unoPlayable(c, view));
    if (!playable.length) return { type: "draw" };

    // 只剩一张：能出就出，别犹豫
    if (hand.length === 1) {
      const card = playable[0];
      return { type: "play", cardId: card.i,
        color: card.c === "w" ? chooseColor(hand, view, cfg) : card.c };
    }
    // 轻松档偶尔随手出一张：新手能赢，但不会觉得被机器碾压
    if (cfg.key === "easy" && view.__rng() < (cfg.unoRandom || 0.32)) {
      const card = playable[Math.floor(view.__rng() * playable.length)];
      return { type: "play", cardId: card.i,
        color: card.c === "w" ? chooseColor(hand, view, cfg) : card.c };
    }

    const scored = playable.map((c) => ({ card: c, score: unoCardScore(c, view, cfg) }))
      .sort((a, b) => b.score - a.score);
    const poolN = cfg.unoPool || cfg.pool;
    const pick = poolN > 1
      ? scored[Math.floor(view.__rng() * Math.min(poolN, scored.length))]
      : scored[0];
    const card = pick.card;
    let color = card.c === "w" ? chooseColor(hand, view, cfg) : card.c;
    if (!COLORS.includes(color)) color = dominantColor(colorCounts(hand));

    // 摸牌后若最优牌分很低且不紧急，过牌保存万能牌
    if (cfg.key !== "hard" && view.canPass && pick.score < -22 && hand.length > 4 && (view.nextCount || 0) > 1) {
      return { type: "pass" };
    }
    return { type: "play", cardId: card.i, color };
  }

  // ===================================================================
  // 飞行棋：收益 - 期望损失；服务端已把每个走法整理成 moves
  // ===================================================================
  function ludoMove(viewInput, levelKey, opts = {}) {
    const cfg = profile(levelKey);
    const rng = opts.rng || makeRng(opts.seed);
    const moves = viewInput.moves || [];
    if (!moves.length) return 0;
    const opponents = viewInput.opponents || [];
    const lead = opponents.length
      ? Math.max(...opponents.map((o) => (o.home || 0) * 1000 + (o.progress || 0)))
      : 0;
    const hard = cfg.key === "hard";
    const riskW = hard ? 0.6 : 0;

    const scored = moves.map((m) => {
      let s = (m.progress || 0) * 0.55
        + (m.home ? 520 : 0)
        + (m.captureValue || 0) * (hard ? 1.05 : 0.5)
        + (m.capture || 0) * 35
        + (m.entersLane ? 58 : 0)
        + (m.truck ? 58 : 0)
        + (m.jump ? 18 : 0)
        + (m.takeoff ? 88 : 0);
      // 进家道后不会被吃，额外奖励；回弹是纯损失
      if (m.lane && hard) s += 26;
      if (m.bounce) s -= 80;
      if (cfg.key !== "easy") {
        const loss = Math.max(20, m.loss || m.progress || 20);
        s -= (m.risk || 0) * loss * riskW;
      }
      // 对手快赢了：吃他比单纯前进更值钱
      if (hard) s += (m.threatValue || 0) * 0.85;
      if (hard && lead >= 900) s += (m.captureValue || 0) * 0.5;
      return { idx: m.idx, score: s + jitter(rng, cfg.noise * 90) };
    }).sort((a, b) => b.score - a.score);

    if (cfg.pool > 1) return scored[Math.floor(rng() * Math.min(cfg.pool, scored.length))].idx;
    return scored[0].idx;
  }

  // ===================================================================
  // 中国象棋（第五款）：negamax + α-β + 迭代加深 + 双 32 位 Zobrist 置换表
  //  + 杀手着法 / 历史启发 + 将军延伸 + 静默搜索（延伸吃子）+ 重复局面惩罚
  // 规则与 worker/chess-rules.js 同源：走法生成逐条对齐（tests/suite-chess.mjs 里交叉校验），
  // 这里只做"决策"，不参与任何服务端判定；服务端人机由 worker/ai-bot.js 同步直接调用。
  // ===================================================================
  const XR = 10, XC = 9, XCELLS = 90;
  const XCHAR = ["", "K", "A", "B", "N", "R", "C", "P"];   // 1 帅/将 2 仕/士 3 相/象 4 傌/馬 5 俥/車 6 炮/砲 7 兵/卒
  const XVAL = [0, 10000, 200, 200, 450, 1000, 500, 100];
  const XMATE = 30000;
  const XINF = 1000000000;
  const XMAX_EXT = 2;                 // 将军延伸上限（每条搜索线）
  const XQ_MAX = 6;                   // 静默搜索最大层数（只延伸吃子 / 应将）
  const XTT_BITS = 18;
  const XTT_SIZE = 1 << XTT_BITS;
  const XTT_MASK = XTT_SIZE - 1;
  const XMAX_PLY = 48;
  const XDIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const XDIAG = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  const XDIAG2 = [[-2, -2], [-2, 2], [2, -2], [2, 2]];
  // 马：从马位出发的 8 个落点 + 马腿（相对马位）
  const XKNIGHT = [
    [-2, -1, -1, 0], [-2, 1, -1, 0], [2, -1, 1, 0], [2, 1, 1, 0],
    [-1, -2, 0, -1], [1, -2, 0, -1], [-1, 2, 0, 1], [1, 2, 0, 1]
  ];
  // 马：从目标格反推马位 + 马腿（相对目标格）
  const XKNIGHT_FROM = [
    [-2, -1, -1, -1], [-2, 1, -1, 1], [2, -1, 1, -1], [2, 1, 1, 1],
    [-1, -2, -1, -1], [-1, 2, -1, 1], [1, -2, 1, -1], [1, 2, 1, 1]
  ];

  // 位置表（红方视角，行 0 = 黑方底线）；黑方按行镜像
  const XPST = (() => {
    const rows = (list) => {
      const out = new Int16Array(XCELLS);
      for (let r = 0; r < XR; r++) {
        const row = list[r] || [];
        for (let c = 0; c < XC; c++) out[r * XC + c] = row[c] || 0;
      }
      return out;
    };
    const zero = () => new Array(XC).fill(0);
    return {
      7: rows([   // 兵：过河后价值陡增，靠近九宫更有威胁
        [9, 9, 9, 11, 13, 11, 9, 9, 9],
        [19, 24, 34, 42, 44, 42, 34, 24, 19],
        [19, 24, 32, 37, 37, 37, 32, 24, 19],
        [19, 23, 27, 29, 30, 29, 27, 23, 19],
        [14, 18, 20, 27, 29, 27, 20, 18, 14],
        [7, 0, 13, 0, 16, 0, 13, 0, 7],
        [7, 0, 7, 0, 15, 0, 7, 0, 7],
        zero(), zero(), zero()
      ]),
      4: rows([   // 傌：河口与卧槽位最好，窝在底线最差
        [4, 8, 16, 12, 4, 12, 16, 8, 4],
        [4, 10, 28, 16, 8, 16, 28, 10, 4],
        [12, 14, 16, 20, 18, 20, 16, 14, 12],
        [8, 24, 18, 24, 20, 24, 18, 24, 8],
        [6, 16, 14, 18, 16, 18, 14, 16, 6],
        [4, 12, 16, 14, 12, 14, 16, 12, 4],
        [2, 6, 8, 6, 10, 6, 8, 6, 2],
        [4, 2, 8, 8, 4, 8, 8, 2, 4],
        [0, 2, 4, 4, -2, 4, 4, 2, 0],
        [0, -4, 0, 0, 0, 0, 0, -4, 0]
      ]),
      5: rows([   // 俥：占肋道 / 河口 / 沉底
        [14, 14, 12, 18, 16, 18, 12, 14, 14],
        [16, 20, 18, 24, 26, 24, 18, 20, 16],
        [12, 12, 12, 18, 18, 18, 12, 12, 12],
        [12, 18, 16, 22, 22, 22, 16, 18, 12],
        [12, 14, 12, 18, 18, 18, 12, 14, 12],
        [12, 16, 14, 20, 20, 20, 14, 16, 12],
        [6, 10, 8, 14, 14, 14, 8, 10, 6],
        [4, 8, 6, 14, 12, 14, 6, 8, 4],
        [8, 4, 8, 16, 8, 16, 8, 4, 8],
        [-2, 10, 6, 14, 12, 14, 6, 10, -2]
      ]),
      6: rows([   // 炮：巡河 / 中炮好，缩在底线差
        [6, 4, 0, -10, -12, -10, 0, 4, 6],
        [2, 2, 0, -4, -14, -4, 0, 2, 2],
        [2, 2, 0, -10, -8, -10, 0, 2, 2],
        [0, 0, -2, 4, 10, 4, -2, 0, 0],
        [0, 0, 0, 2, 8, 2, 0, 0, 0],
        [-2, 0, 4, 2, 6, 2, 4, 0, -2],
        [0, 0, 0, 2, 4, 2, 0, 0, 0],
        [4, 0, 8, 6, 10, 6, 8, 0, 4],
        [0, 2, 4, 6, 6, 6, 4, 2, 0],
        [0, 0, 2, 6, 6, 6, 2, 0, 0]
      ]),
      2: rows([   // 仕：九宫中心（士心）最好
        zero(), zero(), zero(), zero(), zero(), zero(), zero(),
        [0, 0, 0, 12, 0, 12, 0, 0, 0],
        [0, 0, 0, 0, 22, 0, 0, 0, 0],
        [0, 0, 0, 12, 0, 12, 0, 0, 0]
      ]),
      3: rows([   // 相：河口相 / 中相较好
        zero(), zero(), zero(), zero(), zero(),
        [0, 0, 10, 0, 0, 0, 10, 0, 0],
        zero(),
        [12, 0, 0, 0, 16, 0, 0, 0, 12],
        zero(),
        [0, 0, 6, 0, 0, 0, 6, 0, 0]
      ]),
      1: rows([   // 帅：坐镇底线中心最稳
        zero(), zero(), zero(), zero(), zero(), zero(), zero(), zero(),
        [0, 0, 0, 0, 4, 0, 0, 0, 0],
        [0, 0, 0, 6, 14, 6, 0, 0, 0]
      ])
    };
  })();

  // Zobrist：双 32 位（避免 53 位精度问题），键 = (棋子编码 + 7) * 90 + 格
  const XZ = (() => {
    const rng = makeRng(0xC4E55);
    const a = new Int32Array(15 * XCELLS);
    const b2 = new Int32Array(15 * XCELLS);
    for (let i = 0; i < 15 * XCELLS; i++) {
      a[i] = (rng() * 4294967296) | 0;
      b2[i] = (rng() * 4294967296) | 0;
    }
    return { a, b: b2, side1: (rng() * 4294967296) | 0, side2: (rng() * 4294967296) | 0 };
  })();

  function xInPalace(side, r, c) {
    if (c < 3 || c > 5) return false;
    return side > 0 ? (r >= 7 && r <= 9) : (r >= 0 && r <= 2);
  }
  function xOwnHalf(side, r) { return side > 0 ? r >= 5 : r <= 4; }
  function xCrossed(side, r) { return side > 0 ? r <= 4 : r >= 5; }
  function xSideOf(v) { return v > 0 ? 1 : -1; }

  // 伪合法走法生成：编码 from * 90 + to，写进 out，返回条数
  function xGen(b, side, out) {
    let n = 0;
    for (let sq = 0; sq < XCELLS; sq++) {
      const v = b[sq];
      if (!v || xSideOf(v) !== side) continue;
      const t = v > 0 ? v : -v;
      const r = (sq / XC) | 0;
      const c = sq % XC;
      if (t === 1 || t === 2) {
        const steps = t === 1 ? XDIRS : XDIAG;
        for (let k = 0; k < 4; k++) {
          const tr = r + steps[k][0];
          const tc = c + steps[k][1];
          if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
          if (!xInPalace(side, tr, tc)) continue;
          const tv = b[tr * XC + tc];
          if (tv && xSideOf(tv) === side) continue;
          out[n++] = sq * XCELLS + tr * XC + tc;
        }
      } else if (t === 3) {
        for (let k = 0; k < 4; k++) {
          const tr = r + XDIAG2[k][0];
          const tc = c + XDIAG2[k][1];
          if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
          if (!xOwnHalf(side, tr)) continue;                       // 象不过河
          if (b[(r + XDIAG2[k][0] / 2) * XC + (c + XDIAG2[k][1] / 2)]) continue;   // 塞象眼
          const tv = b[tr * XC + tc];
          if (tv && xSideOf(tv) === side) continue;
          out[n++] = sq * XCELLS + tr * XC + tc;
        }
      } else if (t === 4) {
        for (let k = 0; k < 8; k++) {
          const tr = r + XKNIGHT[k][0];
          const tc = c + XKNIGHT[k][1];
          if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
          if (b[(r + XKNIGHT[k][2]) * XC + (c + XKNIGHT[k][3])]) continue;          // 蹩马腿
          const tv = b[tr * XC + tc];
          if (tv && xSideOf(tv) === side) continue;
          out[n++] = sq * XCELLS + tr * XC + tc;
        }
      } else if (t === 5) {
        for (let k = 0; k < 4; k++) {
          const dr = XDIRS[k][0];
          const dc = XDIRS[k][1];
          let tr = r + dr;
          let tc = c + dc;
          while (tr >= 0 && tr < XR && tc >= 0 && tc < XC) {
            const tv = b[tr * XC + tc];
            if (tv) {
              if (xSideOf(tv) !== side) out[n++] = sq * XCELLS + tr * XC + tc;
              break;
            }
            out[n++] = sq * XCELLS + tr * XC + tc;
            tr += dr;
            tc += dc;
          }
        }
      } else if (t === 6) {
        for (let k = 0; k < 4; k++) {
          const dr = XDIRS[k][0];
          const dc = XDIRS[k][1];
          let tr = r + dr;
          let tc = c + dc;
          while (tr >= 0 && tr < XR && tc >= 0 && tc < XC && !b[tr * XC + tc]) {
            out[n++] = sq * XCELLS + tr * XC + tc;
            tr += dr;
            tc += dc;
          }
          if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
          tr += dr;
          tc += dc;
          while (tr >= 0 && tr < XR && tc >= 0 && tc < XC && !b[tr * XC + tc]) { tr += dr; tc += dc; }
          if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
          const tv = b[tr * XC + tc];
          if (xSideOf(tv) !== side) out[n++] = sq * XCELLS + tr * XC + tc;   // 翻山吃子
        }
      } else {
        const fwd = side > 0 ? -1 : 1;
        const tr = r + fwd;
        if (tr >= 0 && tr < XR) {
          const tv = b[tr * XC + c];
          if (!tv || xSideOf(tv) !== side) out[n++] = sq * XCELLS + tr * XC + c;
        }
        if (!xCrossed(side, r)) continue;                               // 未过河只能前进
        for (let dc = -1; dc <= 1; dc += 2) {
          const tc = c + dc;
          if (tc < 0 || tc >= XC) continue;
          const tv = b[r * XC + tc];
          if (tv && xSideOf(tv) === side) continue;
          out[n++] = sq * XCELLS + r * XC + tc;
        }
      }
    }
    return n;
  }

  function xPawnAttacks(side, pr, pc, r, c) {
    const fwd = side > 0 ? -1 : 1;
    if (pr + fwd === r && pc === c) return true;
    return xCrossed(side, pr) && pr === r && Math.abs(pc - c) === 1;
  }

  // (r, c) 是否被 by 攻击：只读扫描（与 chess-rules.js 的 isAttacked 同口径）
  function xAttacked(b, r, c, by) {
    for (let k = 0; k < 4; k++) {
      const dr = XDIRS[k][0];
      const dc = XDIRS[k][1];
      let tr = r + dr;
      let tc = c + dc;
      let screen = 0;
      while (tr >= 0 && tr < XR && tc >= 0 && tc < XC) {
        const p = b[tr * XC + tc];
        if (p) {
          if (screen === 0) {
            if (xSideOf(p) === by) {
              const t = p > 0 ? p : -p;
              if (t === 5) return true;
              if (t === 1 && Math.abs(tr - r) + Math.abs(tc - c) === 1) return true;
              if (t === 7 && xPawnAttacks(by, tr, tc, r, c)) return true;
            }
            screen = 1;
          } else {
            if (xSideOf(p) === by && (p === 6 || p === -6)) return true;   // 炮：隔恰好一子
            break;
          }
        }
        tr += dr;
        tc += dc;
      }
    }
    for (let k = 0; k < 8; k++) {
      const nr = r + XKNIGHT_FROM[k][0];
      const nc = c + XKNIGHT_FROM[k][1];
      if (nr < 0 || nr >= XR || nc < 0 || nc >= XC) continue;
      const p = b[nr * XC + nc];
      if (!p || xSideOf(p) !== by || (p !== 4 && p !== -4)) continue;
      if (b[(r + XKNIGHT_FROM[k][2]) * XC + (c + XKNIGHT_FROM[k][3])]) continue;   // 蹩马腿
      return true;
    }
    for (let k = 0; k < 4; k++) {
      const nr = r + XDIAG[k][0];
      const nc = c + XDIAG[k][1];
      if (nr < 0 || nr >= XR || nc < 0 || nc >= XC) continue;
      if (!xInPalace(by, nr, nc) || !xInPalace(by, r, c)) continue;
      const p = b[nr * XC + nc];
      if (p && xSideOf(p) === by && (p === 2 || p === -2)) return true;
    }
    for (let k = 0; k < 4; k++) {
      const nr = r + XDIAG2[k][0];
      const nc = c + XDIAG2[k][1];
      if (nr < 0 || nr >= XR || nc < 0 || nc >= XC) continue;
      if (!xOwnHalf(by, nr) || !xOwnHalf(by, r)) continue;
      if (b[(r + XDIAG2[k][0] / 2) * XC + (c + XDIAG2[k][1] / 2)]) continue;   // 塞象眼
      const p = b[nr * XC + nc];
      if (p && xSideOf(p) === by && (p === 3 || p === -3)) return true;
    }
    return false;
  }

  function xKingSq(b, side) {
    const r0 = side > 0 ? 7 : 0;
    for (let r = r0; r <= r0 + 2; r++) {
      for (let c = 3; c <= 5; c++) {
        if (b[r * XC + c] === side) return r * XC + c;
      }
    }
    return -1;
  }

  // side 是否正被将军（含白脸将；缺将按不合法返回 true）
  function xInCheck(b, side) {
    const ks = xKingSq(b, side);
    if (ks < 0) return true;
    const r = (ks / XC) | 0;
    const c = ks % XC;
    const os = xKingSq(b, -side);
    if (os >= 0 && os % XC === c) {
      const or = (os / XC) | 0;
      let blocked = false;
      for (let rr = Math.min(r, or) + 1; rr < Math.max(r, or); rr++) {
        if (b[rr * XC + c]) { blocked = true; break; }
      }
      if (!blocked) return true;                                            // 白脸将
    }
    return xAttacked(b, r, c, -side);
  }

  function xMake(ctx, from, to, piece, victim) {
    ctx.b[to] = piece;
    ctx.b[from] = 0;
    const k = (piece + 7) * XCELLS;
    ctx.h1 ^= XZ.a[k + from] ^ XZ.a[k + to];
    ctx.h2 ^= XZ.b[k + from] ^ XZ.b[k + to];
    if (victim) {
      const kv = (victim + 7) * XCELLS + to;
      ctx.h1 ^= XZ.a[kv];
      ctx.h2 ^= XZ.b[kv];
    }
    ctx.h1 ^= XZ.side1;
    ctx.h2 ^= XZ.side2;
  }

  function xUnmake(ctx, from, to, piece, victim) {
    ctx.b[from] = piece;
    ctx.b[to] = victim;
    const k = (piece + 7) * XCELLS;
    ctx.h1 ^= XZ.a[k + from] ^ XZ.a[k + to];
    ctx.h2 ^= XZ.b[k + from] ^ XZ.b[k + to];
    if (victim) {
      const kv = (victim + 7) * XCELLS + to;
      ctx.h1 ^= XZ.a[kv];
      ctx.h2 ^= XZ.b[kv];
    }
    ctx.h1 ^= XZ.side1;
    ctx.h2 ^= XZ.side2;
  }

  // 机动性：车 / 炮 / 马的可用落点（每格 2 分，炮翻山吃子 3 分）
  function xMobility(b, side) {
    let m = 0;
    for (let sq = 0; sq < XCELLS; sq++) {
      const v = b[sq];
      if (!v || xSideOf(v) !== side) continue;
      const t = v > 0 ? v : -v;
      if (t !== 4 && t !== 5 && t !== 6) continue;
      const r = (sq / XC) | 0;
      const c = sq % XC;
      if (t === 4) {
        for (let k = 0; k < 8; k++) {
          const tr = r + XKNIGHT[k][0];
          const tc = c + XKNIGHT[k][1];
          if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
          if (b[(r + XKNIGHT[k][2]) * XC + (c + XKNIGHT[k][3])]) continue;
          const tv = b[tr * XC + tc];
          if (tv && xSideOf(tv) === side) continue;
          m += 2;
        }
        continue;
      }
      for (let k = 0; k < 4; k++) {
        const dr = XDIRS[k][0];
        const dc = XDIRS[k][1];
        let tr = r + dr;
        let tc = c + dc;
        while (tr >= 0 && tr < XR && tc >= 0 && tc < XC) {
          const tv = b[tr * XC + tc];
          if (tv) {
            if (t === 6) {
              let rr = tr + dr;
              let cc = tc + dc;
              while (rr >= 0 && rr < XR && cc >= 0 && cc < XC && !b[rr * XC + cc]) { rr += dr; cc += dc; }
              if (rr >= 0 && rr < XR && cc >= 0 && cc < XC && xSideOf(b[rr * XC + cc]) !== side) m += 3;
            }
            break;
          }
          m += 2;
          tr += dr;
          tc += dc;
        }
      }
    }
    return m;
  }

  // 将帅安全：贴身护卫加分；帅所在纵线到对方底线之间无任何子（敞开）扣分
  function xSafety(b, side) {
    const ks = xKingSq(b, side);
    if (ks < 0) return 0;
    const r = (ks / XC) | 0;
    const c = ks % XC;
    let s = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const tr = r + dr;
        const tc = c + dc;
        if (tr < 0 || tr >= XR || tc < 0 || tc >= XC) continue;
        const v = b[tr * XC + tc];
        if (v && xSideOf(v) === side) s += 6;
      }
    }
    const fwd = side > 0 ? -1 : 1;
    let open = true;
    for (let tr = r + fwd; tr >= 0 && tr < XR; tr += fwd) {
      if (b[tr * XC + c]) { open = false; break; }
    }
    if (open) s -= 40;
    return s;
  }

  // 评估：子力 + 位置表 + 机动性 + 将帅安全；红方视角，黑方取负
  function xEval(b, side) {
    let red = 0;
    let black = 0;
    for (let sq = 0; sq < XCELLS; sq++) {
      const v = b[sq];
      if (!v) continue;
      const t = v > 0 ? v : -v;
      if (v > 0) {
        red += XVAL[t] + XPST[t][sq];
      } else {
        const r = (sq / XC) | 0;
        black += XVAL[t] + XPST[t][(XR - 1 - r) * XC + (sq % XC)];
      }
    }
    red += xMobility(b, 1) + xSafety(b, 1);
    black += xMobility(b, -1) + xSafety(b, -1);
    const diff = red - black;
    return side > 0 ? diff : -diff;
  }

  function xOrder(ctx, moves, n, ply, side, ttMove) {
    const sc = ctx.orderBuf;
    const b = ctx.b;
    const histBase = side > 0 ? 0 : XCELLS * XCELLS;
    for (let i = 0; i < n; i++) {
      const mv = moves[i];
      let s;
      if (mv === ttMove && ttMove) s = 1 << 28;
      else {
        const from = (mv / XCELLS) | 0;
        const to = mv % XCELLS;
        const victim = b[to];
        if (victim) {
          const att = b[from];
          s = (1 << 24) + XVAL[victim > 0 ? victim : -victim] * 16 - XVAL[att > 0 ? att : -att];
        } else if (mv === ctx.killers[ply * 2]) s = (1 << 23) + 1;
        else if (mv === ctx.killers[ply * 2 + 1]) s = 1 << 23;
        else s = ctx.history[histBase + mv];
      }
      sc[i] = s;
    }
    for (let i = 0; i < n; i++) {
      let best = i;
      for (let j = i + 1; j < n; j++) if (sc[j] > sc[best]) best = j;
      if (best !== i) {
        const tm = moves[i]; moves[i] = moves[best]; moves[best] = tm;
        const ts = sc[i]; sc[i] = sc[best]; sc[best] = ts;
      }
    }
  }

  function xQuiesce(ctx, alpha, beta, ply, side, qdepth) {
    ctx.nodes++;
    if ((ctx.nodes & 1023) === 0 && ctx.deadline && Date.now() > ctx.deadline) { ctx.aborted = true; return 0; }
    if (ctx.maxNodes && ctx.nodes > ctx.maxNodes) { ctx.aborted = true; return 0; }
    if (ply >= XMAX_PLY - 1 || qdepth >= XQ_MAX) return xEval(ctx.b, side);
    const inChk = xInCheck(ctx.b, side);
    let best = -XINF;
    if (!inChk) {
      const stand = xEval(ctx.b, side);
      if (stand >= beta) return stand;
      best = stand;
      if (stand > alpha) alpha = stand;
    }
    const moves = ctx.moveBuf[ply];
    const n = xGen(ctx.b, side, moves);
    xOrder(ctx, moves, n, ply, side, 0);
    let legal = 0;
    for (let i = 0; i < n; i++) {
      const mv = moves[i];
      const from = (mv / XCELLS) | 0;
      const to = mv % XCELLS;
      const victim = ctx.b[to];
      if (!inChk && !victim) continue;                      // 只延伸吃子（被将军时必须应将）
      const piece = ctx.b[from];
      xMake(ctx, from, to, piece, victim);
      if (xInCheck(ctx.b, side)) { xUnmake(ctx, from, to, piece, victim); continue; }
      legal++;
      const v = -xQuiesce(ctx, -beta, -alpha, ply + 1, -side, qdepth + 1);
      xUnmake(ctx, from, to, piece, victim);
      if (ctx.aborted) return 0;
      if (v > best) best = v;
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
    }
    if (inChk && !legal) return -XMATE + ply;               // 被将军且无子可应：将死
    return best;
  }

  function xSearch(ctx, depth, alpha, beta, ply, side, ext) {
    ctx.nodes++;
    if ((ctx.nodes & 1023) === 0 && ctx.deadline && Date.now() > ctx.deadline) { ctx.aborted = true; return 0; }
    if (ctx.maxNodes && ctx.nodes > ctx.maxNodes) { ctx.aborted = true; return 0; }
    if (ply > 0) {
      // 重复局面惩罚：搜索路径 / 已知历史里出现过同一局面 → 按和棋计（0）
      // path 的最后一项是父节点刚压入的"当前局面"，所以只查它之前的祖先
      const h1 = ctx.h1;
      const h2 = ctx.h2;
      const lim = ctx.pathLen - 1;
      for (let i = 0; i < lim; i++) if (ctx.path1[i] === h1 && ctx.path2[i] === h2) return 0;
      for (let i = 0; i < ctx.histLen; i++) if (ctx.hist1[i] === h1 && ctx.hist2[i] === h2) return 0;
    }
    if (ply >= XMAX_PLY - 1) return xEval(ctx.b, side);
    if (depth <= 0) return xQuiesce(ctx, alpha, beta, ply, side, 0);

    const tt = ctx.tt;
    const idx = (ctx.h1 >>> 0) & XTT_MASK;
    let ttMove = 0;
    if (tt.k1[idx] === ctx.h1 && tt.k2[idx] === ctx.h2) {
      ttMove = tt.move[idx];
      if (tt.depth[idx] >= depth) {
        let v = tt.score[idx];
        if (v > XMATE - 200) v -= ply;
        else if (v < -XMATE + 200) v += ply;
        const f = tt.flag[idx];
        if (f === 0) return v;
        if (f === 1 && v >= beta) return v;
        if (f === 2 && v <= alpha) return v;
      }
    }

    if (xInCheck(ctx.b, side) && ext < XMAX_EXT) { depth++; ext++; }   // 将军延伸
    const moves = ctx.moveBuf[ply];
    const n = xGen(ctx.b, side, moves);
    xOrder(ctx, moves, n, ply, side, ttMove);

    const alpha0 = alpha;
    let best = -XINF;
    let bestMove = 0;
    let legal = 0;
    const histBase = side > 0 ? 0 : XCELLS * XCELLS;
    for (let i = 0; i < n; i++) {
      const mv = moves[i];
      const from = (mv / XCELLS) | 0;
      const to = mv % XCELLS;
      const piece = ctx.b[from];
      const victim = ctx.b[to];
      xMake(ctx, from, to, piece, victim);
      if (xInCheck(ctx.b, side)) { xUnmake(ctx, from, to, piece, victim); continue; }
      legal++;
      if (ctx.pathLen < XMAX_PLY) { ctx.path1[ctx.pathLen] = ctx.h1; ctx.path2[ctx.pathLen] = ctx.h2; ctx.pathLen++; }
      let v;
      if (legal === 1) v = -xSearch(ctx, depth - 1, -beta, -alpha, ply + 1, -side, ext);
      else {
        v = -xSearch(ctx, depth - 1, -alpha - 1, -alpha, ply + 1, -side, ext);
        if (!ctx.aborted && v > alpha && v < beta) v = -xSearch(ctx, depth - 1, -beta, -alpha, ply + 1, -side, ext);
      }
      ctx.pathLen--;
      xUnmake(ctx, from, to, piece, victim);
      if (ctx.aborted) return 0;
      if (v > best) { best = v; bestMove = mv; }
      if (best > alpha) alpha = best;
      if (alpha >= beta) {
        if (!victim) {
          ctx.killers[ply * 2 + 1] = ctx.killers[ply * 2];
          ctx.killers[ply * 2] = mv;
          ctx.history[histBase + mv] += depth * depth;
        }
        break;
      }
    }
    if (!legal) return -XMATE + ply;                        // 无子可动：将死或困毙都判负

    let store = best;
    if (store > XMATE - 200) store += ply;
    else if (store < -XMATE + 200) store -= ply;
    tt.k1[idx] = ctx.h1;
    tt.k2[idx] = ctx.h2;
    tt.depth[idx] = depth;
    tt.flag[idx] = best <= alpha0 ? 2 : (best >= beta ? 1 : 0);
    tt.score[idx] = store;
    tt.move[idx] = bestMove;
    return best;
  }

  function xToFlat(input) {
    const b = new Int8Array(XCELLS);
    if (typeof input === "string") {
      const rows = input.trim().split(/\s+/)[0].split("/");
      for (let r = 0; r < XR; r++) {
        const row = rows[r] || "";
        let c = 0;
        for (const ch of row) {
          if (ch >= "1" && ch <= "9") { c += Number(ch); continue; }
          const t = XCHAR.indexOf(ch.toUpperCase());
          if (t > 0 && c < XC) b[r * XC + c] = ch === ch.toUpperCase() ? t : -t;
          c++;
        }
      }
      return b;
    }
    for (let r = 0; r < XR; r++) {
      const row = (input && input[r]) || [];
      for (let c = 0; c < XC; c++) {
        const p = row[c];
        if (!p) continue;
        const t = XCHAR.indexOf(String(p.type || "").toUpperCase());
        if (t <= 0) continue;
        b[r * XC + c] = p.side === "b" ? -t : t;
      }
    }
    return b;
  }

  function xPlacement(b) {
    let out = "";
    for (let r = 0; r < XR; r++) {
      let gap = 0;
      for (let c = 0; c < XC; c++) {
        const v = b[r * XC + c];
        if (!v) { gap++; continue; }
        if (gap) { out += String(gap); gap = 0; }
        out += v > 0 ? XCHAR[v] : XCHAR[-v].toLowerCase();
      }
      if (gap) out += String(gap);
      if (r < XR - 1) out += "/";
    }
    return out;
  }

  // 与 chess-rules.js 的 positionKey 同格式（摆法 + 轮走方）
  function xKey(b, side) {
    return xPlacement(b) + " " + (side > 0 ? "w" : "b");
  }

  function xLegalFlat(b, side) {
    const buf = new Int32Array(256);
    const n = xGen(b, side, buf);
    const out = [];
    for (let i = 0; i < n; i++) {
      const mv = buf[i];
      const from = (mv / XCELLS) | 0;
      const to = mv % XCELLS;
      const piece = b[from];
      const victim = b[to];
      b[to] = piece;
      b[from] = 0;
      const bad = xInCheck(b, side);
      b[from] = piece;
      b[to] = victim;
      if (!bad) out.push(mv);
    }
    return out;
  }

  // 三档难度（象棋专用；不改三款老游戏共用的 LEVELS）
  const CHESS_LEVELS = {
    easy: {
      key: "easy", name: "轻松拿捏", desc: "只看一步、偶尔随手，适合热身",
      depth: 1, timeMs: 120, noise: 120, pool: 5, random: 0.12, quiesce: false, maxNodes: 20000
    },
    normal: {
      key: "normal", name: "旗鼓相当", desc: "算三层、会吃子也会应将",
      depth: 3, timeMs: 450, noise: 8, pool: 1, random: 0, quiesce: true, maxNodes: 300000
    },
    hard: {
      key: "hard", name: "无法反制", desc: "迭代加深到 6 层（残局 8 层）+ 静默搜索",
      depth: 6, endgameDepth: 8, endgamePieces: 14, timeMs: 1200, noise: 0, pool: 1, random: 0,
      quiesce: true, maxNodes: 900000
    }
  };
  function chessProfile(key) { return CHESS_LEVELS[key] || CHESS_LEVELS.normal; }

  function chessMove(boardInput, side, levelKey, opts = {}) {
    const cfg = chessProfile(levelKey);
    const t0 = Date.now();
    const rng = opts.rng || makeRng(opts.seed);
    const sd = (side === "b" || side === "black" || side === 2 || side === -1) ? -1 : 1;
    const b = xToFlat(boardInput);
    const rootMoves = xLegalFlat(b, sd);
    if (!rootMoves.length) return null;

    const ctx = {
      b,
      h1: 0,
      h2: 0,
      nodes: 0,
      aborted: false,
      deadline: 0,
      maxNodes: Number(opts.maxNodes) || cfg.maxNodes || 0,
      tt: {
        k1: new Int32Array(XTT_SIZE),
        k2: new Int32Array(XTT_SIZE),
        depth: new Int8Array(XTT_SIZE),
        flag: new Int8Array(XTT_SIZE),
        score: new Int32Array(XTT_SIZE),
        move: new Int32Array(XTT_SIZE)
      },
      killers: new Int32Array(XMAX_PLY * 2),
      history: new Int32Array(2 * XCELLS * XCELLS),
      moveBuf: Array.from({ length: XMAX_PLY }, () => new Int32Array(256)),
      orderBuf: new Int32Array(256),
      path1: new Int32Array(XMAX_PLY),
      path2: new Int32Array(XMAX_PLY),
      pathLen: 0,
      hist1: new Int32Array(0),
      hist2: new Int32Array(0),
      histLen: 0
    };
    for (let sq = 0; sq < XCELLS; sq++) {
      const v = b[sq];
      if (!v) continue;
      const k = (v + 7) * XCELLS + sq;
      ctx.h1 ^= XZ.a[k];
      ctx.h2 ^= XZ.b[k];
    }
    if (sd < 0) { ctx.h1 ^= XZ.side1; ctx.h2 ^= XZ.side2; }

    // 根走法按 MVV-LVA 预排序（首轮）；之后每轮按上一轮分数重排
    const n = rootMoves.length;
    const order = rootMoves.slice();
    xOrder(ctx, order, n, 0, sd, 0);

    // 已知历史局面（服务端 positions 的 key）：命中即视为重复
    const historyKeys = Array.isArray(opts.historyKeys) ? opts.historyKeys : [];
    const keyCount = new Map();
    for (const k of historyKeys) keyCount.set(String(k), (keyCount.get(String(k)) || 0) + 1);

    let pieces = 0;
    for (let sq = 0; sq < XCELLS; sq++) if (b[sq]) pieces++;
    let maxDepth = Number(opts.maxDepth) || cfg.depth;
    if (cfg.endgameDepth && pieces <= cfg.endgamePieces) maxDepth = Math.max(maxDepth, cfg.endgameDepth);
    const timeMs = Number(opts.timeMs) || cfg.timeMs || 0;
    ctx.deadline = timeMs ? t0 + timeMs : 0;

    let ranked = order.map((mv) => ({ mv, s: 0 }));
    let bestMove = ranked[0].mv;
    let bestScore = 0;
    let reached = 0;
    // 搜索路径里先放根局面：走回根局面也算重复
    ctx.path1[0] = ctx.h1;
    ctx.path2[0] = ctx.h2;
    ctx.pathLen = 1;
    for (let depth = 1; depth <= maxDepth; depth++) {
      const round = new Array(n).fill(0);
      let alpha = -XINF;
      let ok = true;
      for (let i = 0; i < n; i++) {
        const mv = ranked[i].mv;
        const from = (mv / XCELLS) | 0;
        const to = mv % XCELLS;
        const piece = ctx.b[from];
        const victim = ctx.b[to];
        xMake(ctx, from, to, piece, victim);
        ctx.path1[ctx.pathLen] = ctx.h1;
        ctx.path2[ctx.pathLen] = ctx.h2;
        ctx.pathLen++;
        let v;
        if (i === 0) v = -xSearch(ctx, depth - 1, -XINF, XINF, 1, -sd, 0);
        else {
          v = -xSearch(ctx, depth - 1, -alpha - 1, -alpha, 1, -sd, 0);
          if (!ctx.aborted && v > alpha) v = -xSearch(ctx, depth - 1, -XINF, -alpha, 1, -sd, 0);
        }
        ctx.pathLen--;
        xUnmake(ctx, from, to, piece, victim);
        if (ctx.aborted) { ok = false; break; }
        // 重复局面惩罚：走完这一步若让已知局面第 3 次出现，按"接近和棋/长将"扣分
        if (keyCount.size) {
          const k = xKey(ctx.b, -sd);
          const seen = keyCount.get(k) || 0;
          if (seen >= 2) v -= 400;
          else if (seen === 1) v -= 40;
        }
        round[i] = v;
        if (v > alpha) alpha = v;
      }
      if (!ok) break;                                   // 超时：保留上一轮（较浅层数）的结果
      reached = depth;
      ranked = ranked.map((p, i) => ({ mv: p.mv, s: round[i] })).sort((x, y) => y.s - x.s);
      bestMove = ranked[0].mv;
      bestScore = ranked[0].s;
      // 软停：已用掉一半以上时间就不再加深
      if (timeMs && Date.now() - t0 > timeMs * 0.5) break;
      if (bestScore > XMATE - 200 || bestScore < -XMATE + 200) break;   // 已算到杀棋
    }

    // 简单档：按 noise 在前 pool 个走法里挑，偶尔随手走一步
    let pick = bestMove;
    if (cfg.pool > 1 || cfg.random > 0) {
      if (cfg.random > 0 && rng() < cfg.random) {
        // 随手走一步，但绝不走进「已知局面第 3 次出现」的着法：
        // 服务端在第三次重复时会判和，连续照将时直接判长将方负——easy 档不能因为随手把自己送掉。
        let candidates = rootMoves;
        if (keyCount.size) {
          const safe = [];
          for (const mv of rootMoves) {
            const f = (mv / XCELLS) | 0;
            const t = mv % XCELLS;
            const piece = ctx.b[f];
            const victim = ctx.b[t];
            xMake(ctx, f, t, piece, victim);
            const seen = keyCount.get(xKey(ctx.b, -sd)) || 0;
            xUnmake(ctx, f, t, piece, victim);
            if (seen < 2) safe.push(mv);
          }
          if (safe.length) candidates = safe;
        }
        pick = candidates[Math.floor(rng() * candidates.length)];
      } else {
        const pool = ranked.slice(0, Math.max(1, Math.min(cfg.pool, ranked.length)));
        let bestKey = -Infinity;
        for (const p of pool) {
          const key = p.s + jitter(rng, cfg.noise);
          if (key > bestKey) { bestKey = key; pick = p.mv; }
        }
      }
    }

    const from = (pick / XCELLS) | 0;
    const to = pick % XCELLS;
    return {
      from: { r: (from / XC) | 0, c: from % XC },
      to: { r: (to / XC) | 0, c: to % XC },
      score: bestScore,
      depth: reached,
      nodes: ctx.nodes,
      ms: Date.now() - t0,
      level: cfg.key
    };
  }

  // ===================================================================
  // 本地人机配置（三款游戏共用，localStorage 持久化）
  // ===================================================================
  const CFG_KEY = "miniarcade_bot_config_v1";
  function botConfig(game) {
    let raw = {};
    try { raw = JSON.parse(localStorage.getItem(CFG_KEY) || "{}") || {}; } catch (e) { /* 忽略 */ }
    const one = raw[game] || {};
    return {
      enabled: !!one.enabled,
      level: LEVELS[one.level] ? one.level : "normal",
      side: one.side === "black" ? "black" : "white"
    };
  }
  function setBotConfig(game, value) {
    let raw = {};
    try { raw = JSON.parse(localStorage.getItem(CFG_KEY) || "{}") || {}; } catch (e) { /* 忽略 */ }
    raw[game] = { ...botConfig(game), ...value };
    try { localStorage.setItem(CFG_KEY, JSON.stringify(raw)); } catch (e) { /* 隐私模式忽略 */ }
  }

  // 兼容旧调用：2D 棋盘五连判断
  function fiveAt2D(board, r, c, p) {
    for (const [dr, dc] of DIRS) {
      let n = 1;
      for (const sign of [-1, 1]) {
        for (let k = 1; k < 5; k++) {
          const rr = r + dr * k * sign, cc = c + dc * k * sign;
          const v = rr >= 0 && rr < SIZE && cc >= 0 && cc < SIZE ? board[rr][cc] : -1;
          if (v !== p) break;
          n++;
        }
      }
      if (n >= 5) return true;
    }
    return false;
  }

  return {
    LEVELS, LEVEL_KEYS, profile, makeRng,
    gomokuMove, unoMove, ludoMove,
    chessMove, chessLevels: CHESS_LEVELS, chessProfile,
    botConfig, setBotConfig, CONFIG_KEY: CFG_KEY,
    _internal: {
      fiveAt: fiveAt2D, colorCounts, dominantColor, followRisk,
      chess: {
        toFlat: xToFlat, gen: xGen, inCheck: xInCheck, eval: xEval, key: xKey,
        legal: xLegalFlat, attacked: xAttacked, kingSq: xKingSq, placement: xPlacement
      }
    }
  };
})();

if (typeof globalThis !== "undefined") globalThis.MiniArcadeAI = MiniArcadeAI;
