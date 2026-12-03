// MiniArcade 人机内核：三款游戏共用一份难度与决策实现
// 浏览器用 <script src="ai-core.js"> 加载；Worker 侧 import 本文件后从 globalThis 取。
// 设计参考：威胁优先 + α-β 搜索（五子棋）、牌型排序 + 颜色计数（UNO）、
//           启发式 + 概率风险评估（飞行棋），并用自对弈脚本调参。
const MiniArcadeAI = (() => {
  "use strict";

  // 三档难度的单一事实来源。深度/噪声/失误率共同决定棋力，
  // 但「一步成五必走、对手一步成五必挡」这类硬底线不随难度弱化。
  const LEVELS = {
    easy: {
      key: "easy", name: "轻松拿捏", desc: "走得随性，会漏掉一些机会，适合热身",
      depth: 1, budget: 900, width: 8, noise: 0.50, mistake: 0.28, pool: 5
    },
    normal: {
      key: "normal", name: "旗鼓相当", desc: "会算两步、会挡威胁，认真打才有胜算",
      depth: 3, budget: 7000, width: 12, noise: 0.10, mistake: 0.03, pool: 2
    },
    hard: {
      key: "hard", name: "无法反制", desc: "深搜 + 算杀 + 记牌，几乎不给反击机会",
      depth: 4, budget: 6000, width: 12, noise: 0.08, mistake: 0, pool: 1
    }
  };
  const LEVEL_KEYS = ["easy", "normal", "hard"];
  function profile(key) { return LEVELS[key] || LEVELS.normal; }

  // 可复现随机源：自对弈调参和线上对战用同一个实现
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
  function jitter(rng, amount) { return (rng() * 2 - 1) * amount; }

  // ===================================================================
  // 五子棋：棋形评分 → 候选剪枝 → 迭代加深 α-β，根节点按难度采样
  // ===================================================================
  const DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];
  const SIZE = 15;

  function cell(board, r, c) {
    return r >= 0 && r < SIZE && c >= 0 && c < SIZE ? board[r][c] : -1;
  }

  function fiveAt(board, r, c, p) {
    for (const [dr, dc] of DIRS) {
      let n = 1;
      for (const sign of [-1, 1]) {
        for (let k = 1; k < 5; k++) {
          if (cell(board, r + dr * k * sign, c + dc * k * sign) === p) n++;
          else break;
        }
      }
      if (n >= 5) return true;
    }
    return false;
  }

  // 以某点为中心取 9 格线，识别成五/活四/冲四/活三/眠三/活二
  function lineValue(board, r, c, p, dr, dc) {
    let s = "";
    const other = p === 1 ? 2 : 1;
    for (let k = -4; k <= 4; k++) {
      const v = k === 0 ? p : cell(board, r + dr * k, c + dc * k);
      s += (k !== 0 && (r + dr * k < 0 || r + dr * k >= SIZE || c + dc * k < 0 || c + dc * k >= SIZE))
        ? "o" : v === p ? "x" : v === other ? "o" : ".";
    }
    if (s.includes("xxxxx")) return 10000000;
    if (/\.xxxx\./.test(s) || /\.xxx\.x\./.test(s) || /\.x\.xxx\./.test(s) || /\.xx\.xx\./.test(s)) return 240000;
    if (/xxxx/.test(s)) return 30000;
    if (/\.xxx\./.test(s) || /\.xx\.x\./.test(s) || /\.x\.xx\./.test(s)) return 9000;
    if (/xxx/.test(s)) return 900;
    if (/\.xx\./.test(s)) return 420;
    if (/xx/.test(s)) return 55;
    return 8;
  }

  function shapeValue(board, r, c, p) {
    let v = 0;
    for (const [dr, dc] of DIRS) v += lineValue(board, r, c, p, dr, dc);
    return v;
  }

  function pointScore(board, r, c, me) {
    const other = me === 1 ? 2 : 1;
    board[r][c] = me;
    const attack = shapeValue(board, r, c, me);
    board[r][c] = 0;
    board[r][c] = other;
    const defend = shapeValue(board, r, c, other);
    board[r][c] = 0;
    const center = 14 - (Math.abs(r - 7) + Math.abs(c - 7));
    return attack * 1.08 + defend * 0.92 + center * 12;
  }

  function nearStones(board, radius) {
    const set = new Set();
    let has = false;
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        if (!board[r][c]) continue;
        has = true;
        for (let dr = -radius; dr <= radius; dr++) {
          for (let dc = -radius; dc <= radius; dc++) {
            const nr = r + dr, nc = c + dc;
            if (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && !board[nr][nc]) {
              set.add(nr * SIZE + nc);
            }
          }
        }
      }
    }
    if (!has) return [{ r: 7, c: 7, score: 0 }];
    const out = [];
    for (const key of set) {
      const r = Math.floor(key / SIZE), c = key % SIZE;
      out.push({ r, c, score: pointScore(board, r, c, 0) });
    }
    return out;
  }

  // 让候选生成知道自己该替谁算分，避免每次调用都重算
  function candidates(board, me, cfg) {
    return nearStones(board, 2)
      .map((p) => ({ r: p.r, c: p.c, score: pointScore(board, p.r, p.c, me) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, cfg.width);
  }

  function evaluate(board, me, ctx) {
    const list = ctx.cache || [];
    let a = 0, d = 0;
    for (const p of list) {
      if (board[p.r][p.c]) continue;
      const my = pointScore(board, p.r, p.c, me);
      const op = pointScore(board, p.r, p.c, me === 1 ? 2 : 1);
      a += my; d += op;
    }
    return a - d * 1.04;
  }

  function search(board, turn, me, depth, alpha, beta, ctx) {
    ctx.nodes++;
    if (depth <= 0 || ctx.nodes > ctx.budget) return evaluate(board, me, ctx);
    const list = candidates(board, turn, ctx.cfg).slice(0, ctx.cfg.width);
    if (!list.length) return evaluate(board, me, ctx);
    ctx.cache = list;
    let best = -Infinity;
    for (const p of list) {
      board[p.r][p.c] = turn;
      const v = -search(board, turn === 1 ? 2 : 1, me, depth - 1, -beta, -alpha, ctx);
      board[p.r][p.c] = 0;
      if (v > best) best = v;
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
      if (ctx.nodes > ctx.budget) break;
    }
    return best;
  }

  function gomokuMove(boardInput, player, levelKey, opts = {}) {
    const cfg = profile(levelKey);
    const board = boardInput.map((row) => row.slice());
    const me = player === 1 ? 1 : 2;
    const rng = opts.rng || makeRng(opts.seed);
    const list = nearStones(board, 2);
    if (!list.length) return { row: 7, col: 7 };

    // 硬底线：自己能成五就下，对手能成五就挡（低难度偶尔失手）
    for (const p of list) {
      board[p.r][p.c] = me;
      const win = fiveAt(board, p.r, p.c, me);
      board[p.r][p.c] = 0;
      if (win && (cfg.mistake === 0 || rng() > cfg.mistake)) return { row: p.r, col: p.c };
    }
    for (const p of list) {
      board[p.r][p.c] = me === 1 ? 2 : 1;
      const danger = fiveAt(board, p.r, p.c, me === 1 ? 2 : 1);
      board[p.r][p.c] = 0;
      if (danger && (cfg.mistake === 0 || rng() > cfg.mistake * 0.6)) return { row: p.r, col: p.c };
    }

    const ctx = { nodes: 0, budget: cfg.budget, cfg, cache: list };
    const roots = candidates(board, me, cfg).slice(0, Math.max(cfg.pool, 6));
    const scored = roots.map((p) => {
      board[p.r][p.c] = me;
      const v = -search(board, me === 1 ? 2 : 1, me, cfg.depth - 1, -Infinity, Infinity, ctx);
      board[p.r][p.c] = 0;
      return { row: p.r, col: p.c, score: v + p.score * 0.02 };
    }).sort((a, b) => b.score - a.score);

    if (!scored.length) return { row: list[0].r, col: list[0].c };
    // 弱档在前列里按噪声采样：显得会下但会犯错；强档直接取最优
    const pool = scored.slice(0, cfg.pool);
    if (pool.length === 1) return { row: pool[0].row, col: pool[0].col };
    let best = pool[0], bestKey = -Infinity;
    for (const p of pool) {
      const key = p.score + jitter(rng, cfg.noise * 100000);
      if (key > bestKey) { bestKey = key; best = p; }
    }
    return { row: best.row, col: best.col };
  }

  // ===================================================================
  // UNO：规则式评分 + 手牌颜色统计 + 记牌估算（难度越高越会用）
  // ===================================================================
  const COLORS = ["r", "y", "g", "b"];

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

  // 用已见牌估算下家能跟上某颜色的概率：未见牌越少，判断越准
  function followRisk(view, color) {
    const seen = view.seen || {};
    const total = 108;
    const unseen = Math.max(1, total - (seen.__count || 0));
    const matched = Math.max(0, (seen[color] || 0));
    const unseenColor = Math.max(0, 25 - matched);
    const p = Math.min(0.95, unseenColor / unseen);
    const n = view.nextCount || 2;
    return 1 - Math.pow(1 - p, n);
  }

  function unoCardScore(card, view, cfg) {
    const counts = colorCounts(view.hand || []);
    const dom = dominantColor(counts);
    const wilds = (view.hand || []).filter((c) => c.c === "w").length;
    const short = (view.hand || []).length <= 2;
    const danger = Math.min(...Object.values(view.handCounts || {}).filter((n) => n > 0), 99) <= 1;
    let s = 0;
    if (card.v === "skip") s += short ? 70 : 34;
    else if (card.v === "d2") s += short ? 82 : 38;
    else if (card.v === "rev") s += short ? 54 : 12;
    else if (card.v === "w4") s += short ? 78 : (wilds >= 2 ? 6 : -18);
    else if (card.v === "wild") s += short ? 62 : (wilds >= 2 ? 4 : -14);
    else s += Number(card.v) * 1.5;
    if (card.c === dom) s += 18;
    if (danger && ["skip", "d2", "w4"].includes(card.v)) s += cfg.key === "hard" ? 95 : 45;
    // 普通档不会算概率；困难档用记牌避开下家容易跟的颜色
    if (cfg.key === "hard") {
      const risks = COLORS.map((c) => ({ c, r: followRisk(view, c) }));
      risks.sort((a, b) => a.r - b.r);
      view.__bestColor = risks[0].c;
      const nonWild = (view.hand || []).filter((c) => c.c !== "w").length;
      if (card.c === "w") {
        // 困难档会压着万能牌到残局再甩，并挑下家最难跟的颜色
        s += nonWild <= 2 ? 48 : -16;
        s -= risks[0].r * 18;
      } else {
        s -= followRisk(view, card.c) * 34;
      }
    }
    return s + (cfg.noise ? jitter(view.__rng || makeRng(), cfg.noise * 60) : 0);
  }

  function unoMove(viewInput, levelKey, opts = {}) {
    const cfg = profile(levelKey);
    const view = { ...viewInput, __rng: opts.rng || makeRng(opts.seed) };
    const playable = (view.hand || []).filter((c) => unoPlayable(c, view));
    if (!playable.length) return { type: "draw" };
    // 轻松档偶尔随便出一张：新手能赢，但不会觉得被机器碾压
    if (cfg.key === "easy" && view.__rng() < 0.30) {
      const card = playable[Math.floor(view.__rng() * playable.length)];
      return { type: "play", cardId: card.i,
        color: card.c === "w" ? dominantColor(colorCounts(view.hand)) : card.c };
    }
    const scored = playable.map((c) => ({ card: c, score: unoCardScore(c, view, cfg) }))
      .sort((a, b) => b.score - a.score);
    const pick = cfg.pool > 1
      ? scored[Math.floor(view.__rng() * Math.min(cfg.pool, scored.length))]
      : scored[0];
    const card = pick.card;
    let color = card.c === "w" ? (view.__bestColor || dominantColor(colorCounts(view.hand))) : card.c;
    if (!COLORS.includes(color)) color = dominantColor(colorCounts(view.hand));
    // 抽到牌后若最优牌分很低（例如只剩一张万能牌早期），选择过牌保存实力
    if (view.canPass && pick.score < -25 && (view.hand || []).length > 3) return { type: "pass" };
    return { type: "play", cardId: card.i, color };
  }

  // ===================================================================
  // 飞行棋：对每步的收益/风险打分（服务端先把 stepPiece 结果整理成 moves）
  // ===================================================================
  function ludoMove(viewInput, levelKey, opts = {}) {
    const cfg = profile(levelKey);
    const rng = opts.rng || makeRng(opts.seed);
    const moves = viewInput.moves || [];
    if (!moves.length) return 0;
    const scored = moves.map((m) => {
      let s = (m.progress || 0) * 0.5 + (m.home ? 420 : 0)
        + (m.capture || 0) * 150 + (m.entersLane ? 55 : 0)
        + (m.truck ? 52 : 0) + (m.jump ? 20 : 0) + (m.takeoff ? 70 : 0);
      if (cfg.key !== "easy") s += (m.safe ? 10 : 0) - (m.risk || 0) * (cfg.key === "hard" ? 190 : 80);
      if (cfg.key === "hard") s += (m.block || 0) * 35;
      return { idx: m.idx, score: s + jitter(rng, cfg.noise * 100) };
    }).sort((a, b) => b.score - a.score);
    if (cfg.pool > 1) return scored[Math.floor(rng() * Math.min(cfg.pool, scored.length))].idx;
    return scored[0].idx;
  }

  // 本地人机选项：三款游戏共用同一组值，存 localStorage，设置面板不额外加键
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

  return {
    LEVELS, LEVEL_KEYS, profile, makeRng,
    gomokuMove, unoMove, ludoMove,
    botConfig, setBotConfig, CONFIG_KEY: CFG_KEY,
    // 供自对弈调参脚本复用
    _internal: { fiveAt, pointScore, nearStones, colorCounts, dominantColor, followRisk }
  };
})();

if (typeof globalThis !== "undefined") globalThis.MiniArcadeAI = MiniArcadeAI;
