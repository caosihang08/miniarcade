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
    botConfig, setBotConfig, CONFIG_KEY: CFG_KEY,
    _internal: { fiveAt: fiveAt2D, colorCounts, dominantColor, followRisk }
  };
})();

if (typeof globalThis !== "undefined") globalThis.MiniArcadeAI = MiniArcadeAI;
