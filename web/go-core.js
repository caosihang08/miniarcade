// MiniArcade 围棋内核：规则引擎 + 人机（浏览器与 Worker 共用同一份实现，无 DOM 依赖）
// 浏览器用 <script src="go-core.js"> 加载；Worker 侧 import 本文件后从 globalThis 取。
//
// 规则（中国规则，子空皆地）：
//  · 提子：落子后先提掉无气的对方棋块，再看自己的棋块有没有气
//  · 禁入点：落子后自己无气且没有提子 → 非法（不能自杀）
//  · 劫：简单劫——单劫不能立即回提，必须先在别处落子
//  · 虚手：任何时候都可以；双方连续两次虚手即终局，自动数子
//  · 贴目：分先黑贴 7.5 目；让子局白贴 0.5 目（都不会出现和棋）
//  · 数子：先随机对局到终局估计死子（活率 < 50% 判死），再按「子 + 围空」统计
// 人机：UCT 蒙特卡洛树搜索 + 启发式候选点；难度只影响模拟次数、时间上限与随机性。
const MiniArcadeGo = (() => {
  "use strict";

  const EMPTY = 0, BLACK = 1, WHITE = 2;
  const SIZES = [9, 13, 19];
  const KOMI = 7.5;
  const KOMI_HANDICAP = 0.5;
  const SCORE_SEED = 20261204;
  const LETTERS = "ABCDEFGHJKLMNOPQRST";   // 围棋坐标习惯跳过 I

  // ===================================================================
  // 引擎：按路数缓存邻接表与草稿缓冲，热路径不分配内存
  // ===================================================================
  const engines = new Map();
  let stampSeq = 1;

  function engine(size) {
    let e = engines.get(size);
    if (e) return e;
    const N = size, NN = N * N;
    const ADJ = new Array(NN), DIAG = new Array(NN);
    for (let i = 0; i < NN; i++) {
      const r = (i / N) | 0, c = i % N;
      const a = [];
      if (r > 0) a.push(i - N);
      if (r < N - 1) a.push(i + N);
      if (c > 0) a.push(i - 1);
      if (c < N - 1) a.push(i + 1);
      ADJ[i] = a;
      const d = [];
      if (r > 0 && c > 0) d.push(i - N - 1);
      if (r > 0 && c < N - 1) d.push(i - N + 1);
      if (r < N - 1 && c > 0) d.push(i + N - 1);
      if (r < N - 1 && c < N - 1) d.push(i + N + 1);
      DIAG[i] = d;
    }
    e = {
      N, NN, ADJ, DIAG,
      mark: new Int32Array(NN), libMark: new Int32Array(NN),
      buf: new Int32Array(NN), stack: new Int32Array(NN),
      removed: new Int32Array(NN), removedCount: 0,
      seen: new Uint8Array(NN), terr: new Int8Array(NN),
      libs: 0, size: 0, ko: -1, captured: 0, ownLibs: 0, ownSize: 0
    };
    engines.set(size, e);
    return e;
  }

  // 收集 start 所在的整块棋：石子在 e.buf[0..返回值)，气数与块大小写在 e.libs / e.size
  function collect(e, board, start) {
    const color = board[start];
    const stamp = stampSeq++;
    const buf = e.buf, stack = e.stack, mark = e.mark, libMark = e.libMark, ADJ = e.ADJ;
    let n = 0, sp = 0, libs = 0;
    stack[sp++] = start;
    mark[start] = stamp;
    while (sp > 0) {
      const i = stack[--sp];
      buf[n++] = i;
      const a = ADJ[i];
      for (let k = 0; k < a.length; k++) {
        const j = a[k];
        const v = board[j];
        if (v === 0) {
          if (libMark[j] !== stamp) { libMark[j] = stamp; libs++; }
        } else if (v === color && mark[j] !== stamp) {
          mark[j] = stamp;
          stack[sp++] = j;
        }
      }
    }
    e.libs = libs;
    e.size = n;
    return n;
  }

  // 尝试落子：合法则已经落子并返回 true（提子数/新劫点等写在 e 上），非法则棋盘不变返回 false
  function tryPlay(e, board, color, at, ko) {
    if (at < 0 || at >= e.NN || board[at] !== 0) return false;
    if (ko >= 0 && at === ko) return false;
    const opp = 3 - color;
    board[at] = color;
    const removed = e.removed;
    let removedCount = 0;
    const a = e.ADJ[at];
    for (let k = 0; k < a.length; k++) {
      const j = a[k];
      if (board[j] !== opp) continue;
      const n = collect(e, board, j);
      if (e.libs === 0) {
        for (let q = 0; q < n; q++) {
          const s = e.buf[q];
          board[s] = 0;
          removed[removedCount++] = s;
        }
      }
    }
    collect(e, board, at);
    if (e.libs === 0) {
      // 自杀：还原刚才提掉的子，判非法
      board[at] = 0;
      for (let q = 0; q < removedCount; q++) board[removed[q]] = opp;
      return false;
    }
    e.removedCount = removedCount;
    e.captured = removedCount;
    e.ownLibs = e.libs;
    e.ownSize = e.size;
    // 单劫：提一子、自己是一颗子且只剩一口气 → 对方不能立刻回提
    e.ko = (removedCount === 1 && e.size === 1 && e.libs === 1) ? removed[0] : -1;
    return true;
  }

  // 撤销上一次 tryPlay（必须紧接着调用，中间不能再有 tryPlay）
  function undoPlay(e, board, color, at) {
    board[at] = 0;
    const opp = 3 - color;
    for (let q = 0; q < e.removedCount; q++) board[e.removed[q]] = opp;
  }

  // 这个空点是不是 color 的"真眼"：模拟时不能填，填了等于自毁
  function isOwnEye(e, board, at, color) {
    const a = e.ADJ[at];
    for (let k = 0; k < a.length; k++) if (board[a[k]] !== color) return false;
    const d = e.DIAG[at];
    const opp = 3 - color;
    let oppDiag = 0;
    for (let k = 0; k < d.length; k++) if (board[d[k]] === opp) oppDiag++;
    if (d.length < 4) return oppDiag === 0;   // 边角上对角线少，必须一个对方子都没有
    return oppDiag < 2;
  }

  // 落子点四周全是己方棋子：属于"填自己的空"，终局阶段应当避免
  function isTerritoryFill(e, board, color, at) {
    const a = e.ADJ[at];
    for (let k = 0; k < a.length; k++) if (board[a[k]] !== color) return false;
    return true;
  }

  // 每个点归谁：0 无主 / 1 黑 / 2 白（只被单一颜色包围的空点才算领地）
  function territoryMap(e, board) {
    const NN = e.NN;
    const out = e.terr;
    const seen = e.seen;
    const stack = e.stack;
    const region = e.buf;
    out.fill(0);
    seen.fill(0);
    for (let i = 0; i < NN; i++) {
      if (board[i] !== 0 || seen[i]) continue;
      let sp = 0, n = 0, touchB = false, touchW = false;
      stack[sp++] = i;
      seen[i] = 1;
      while (sp > 0) {
        const p = stack[--sp];
        region[n++] = p;
        const a = e.ADJ[p];
        for (let k = 0; k < a.length; k++) {
          const j = a[k];
          const w = board[j];
          if (w === 0) {
            if (!seen[j]) { seen[j] = 1; stack[sp++] = j; }
          } else if (w === BLACK) touchB = true;
          else touchW = true;
        }
      }
      const owner = touchB && !touchW ? BLACK : touchW && !touchB ? WHITE : 0;
      if (owner) for (let q = 0; q < n; q++) out[region[q]] = owner;
    }
    return out;
  }

  // 中国规则数子：子 + 围空（结果写在返回对象里，territoryMap 的缓冲会被下一次调用覆盖）
  function areaScore(e, board) {
    const t = territoryMap(e, board);
    let bs = 0, ws = 0, bt = 0, wt = 0, neutral = 0;
    for (let i = 0; i < e.NN; i++) {
      const v = board[i];
      if (v === BLACK) bs++;
      else if (v === WHITE) ws++;
      else if (t[i] === BLACK) bt++;
      else if (t[i] === WHITE) wt++;
      else neutral++;
    }
    return {
      blackStones: bs, whiteStones: ws, blackTerritory: bt, whiteTerritory: wt, neutral,
      black: bs + bt, white: ws + wt
    };
  }

  function makeRng(seed) {
    let s = (Number(seed) >>> 0) || 0x9e3779b9;
    return () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ===================================================================
  // 随机对局（模拟）：用来判断死子，也给 MCTS 提供胜负估计
  // ===================================================================
  function playoutMove(e, board, color, ko, last, rng) {
    const N = e.N;
    // 先在上一手附近找（局部优先），找不到再全局随机
    for (let attempt = 0; attempt < 12; attempt++) {
      let at;
      if (last >= 0 && attempt < 8) {
        const lr = (last / N) | 0, lc = last % N;
        const r = lr + ((rng() * 5) | 0) - 2;
        const c = lc + ((rng() * 5) | 0) - 2;
        if (r < 0 || r >= N || c < 0 || c >= N) continue;
        at = r * N + c;
      } else {
        at = (rng() * e.NN) | 0;
      }
      if (board[at] !== 0) continue;
      if (isOwnEye(e, board, at, color)) continue;
      if (!tryPlay(e, board, color, at, ko)) continue;
      if (e.captured === 0 && e.ownLibs === 1) { undoPlay(e, board, color, at); continue; }  // 不送吃
      return at;
    }
    // 随机没找到：完整扫一遍，确认是真的无棋可下
    for (let at = 0; at < e.NN; at++) {
      if (board[at] !== 0) continue;
      if (isOwnEye(e, board, at, color)) continue;
      if (!tryPlay(e, board, color, at, ko)) continue;
      if (e.captured === 0 && e.ownLibs === 1) { undoPlay(e, board, color, at); continue; }
      return at;
    }
    return -1;
  }

  function playoutToEnd(e, board, color, ko, rng, last) {
    let passes = 0, cur = color, lastAt = last === undefined ? -1 : last;
    let guard = e.NN * 3 + 40;
    while (passes < 2 && guard-- > 0) {
      const at = playoutMove(e, board, cur, ko, lastAt, rng);
      if (at < 0) { passes++; ko = -1; lastAt = -1; }
      else { ko = e.ko; passes = 0; lastAt = at; }
      cur = 3 - cur;
    }
  }

  // 估计死子：对当前局面反复随机对局到终局，统计每块棋的存活率
  function estimateDead(e, board, opts = {}) {
    const NN = e.NN;
    const gid = new Int32Array(NN).fill(-1);
    const groups = [];
    for (let i = 0; i < NN; i++) {
      if (board[i] === 0 || gid[i] >= 0) continue;
      const n = collect(e, board, i);
      const stones = Array.from(e.buf.subarray(0, n));
      const id = groups.length;
      groups.push({ color: board[i], stones, alive: 0 });
      for (const s of stones) gid[s] = id;
    }
    const K = opts.playouts || 48;
    const rng = makeRng(opts.seed === undefined ? SCORE_SEED : opts.seed);
    const work = new Int8Array(NN);
    for (let k = 0; k < K; k++) {
      work.set(board);
      playoutToEnd(e, work, BLACK, -1, rng, -1);
      for (const g of groups) {
        let remain = 0;
        for (const s of g.stones) if (work[s] === g.color) remain++;
        if (remain * 2 >= g.stones.length) g.alive++;
      }
    }
    const dead = [];
    for (const g of groups) {
      if (g.alive * 2 < K) for (const s of g.stones) dead.push(s);
    }
    dead.sort((a, b) => a - b);
    return { dead, groups };
  }

  // ===================================================================
  // 对局状态（纯数据，可直接 JSON 存取）
  // ===================================================================
  const HANDICAP_POINTS = {
    19: [[3, 15], [15, 3], [15, 15], [3, 3], [9, 9], [3, 9], [9, 3], [15, 9], [9, 15]],
    13: [[3, 9], [9, 3], [9, 9], [3, 3], [6, 6], [3, 6], [6, 3], [9, 6], [6, 9]],
    9: [[2, 6], [6, 2], [6, 6], [2, 2], [4, 4], [2, 4], [4, 2], [6, 4], [4, 6]]
  };
  const STAR_POINTS = {
    19: [[3, 3], [3, 9], [3, 15], [9, 3], [9, 9], [9, 15], [15, 3], [15, 9], [15, 15]],
    13: [[3, 3], [3, 9], [9, 3], [9, 9], [6, 6]],
    9: [[2, 2], [2, 6], [6, 2], [6, 6], [4, 4]]
  };

  function handicapPoints(size) { return (HANDICAP_POINTS[size] || HANDICAP_POINTS[19]).map((p) => p.slice()); }
  function starPoints(size) { return (STAR_POINTS[size] || STAR_POINTS[19]).map((p) => p.slice()); }

  function newState(size = 19, handicap = 0) {
    const N = SIZES.includes(Number(size)) ? Number(size) : 19;
    const h = Math.max(0, Math.min(9, Number(handicap) | 0));
    const board = new Array(N * N).fill(0);
    const pts = handicapPoints(N);
    for (let i = 0; i < h && i < pts.length; i++) board[pts[i][0] * N + pts[i][1]] = BLACK;
    return {
      size: N,
      board,
      current: h > 0 ? WHITE : BLACK,   // 让子局白棋先行
      ko: -1,
      captures: { 1: 0, 2: 0 },
      passes: 0,
      moveCount: h,
      moves: [],                        // [row, col, player] 或 ["pass", player]
      lastMove: null,
      handicap: h,
      komi: h > 0 ? KOMI_HANDICAP : KOMI,
      over: false,
      winner: 0,                        // 0 未分胜负 / 1 黑 / 2 白
      resultReason: "",                 // count | resign
      score: null
    };
  }

  function applyMove(state, r, c) {
    const N = state.size;
    const e = engine(N);
    const at = r * N + c;
    const color = state.current;
    tryPlay(e, state.board, color, at, state.ko);
    const captured = [];
    for (let q = 0; q < e.removedCount; q++) captured.push(e.removed[q]);
    state.captures[color] = (state.captures[color] || 0) + captured.length;
    state.ko = e.ko;
    state.passes = 0;
    state.moveCount = (state.moveCount || 0) + 1;
    state.moves.push([r, c, color]);
    state.lastMove = { r, c, color };
    state.current = 3 - color;
    return { captured, color, ko: state.ko };
  }

  function applyPass(state) {
    const color = state.current;
    state.passes = (state.passes || 0) + 1;
    state.moveCount = (state.moveCount || 0) + 1;
    state.moves.push(["pass", color]);
    state.lastMove = null;
    state.ko = -1;
    state.current = 3 - color;
    return { color, passes: state.passes };
  }

  // 落子前的合法性说明：合法返回空串
  function moveError(state, r, c) {
    if (!state || state.over) return "对局已结束";
    const N = state.size;
    if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= N || c < 0 || c >= N) {
      return "落子位置无效";
    }
    const at = r * N + c;
    if (state.board[at] !== 0) return "这里已经有棋子了";
    if (state.ko >= 0 && at === state.ko) return "打劫：不能立即回提，请先在别处落子";
    const e = engine(N);
    const probe = Int8Array.from(state.board);
    if (!tryPlay(e, probe, state.current, at, state.ko)) return "禁入点：这里没有气，不能自杀";
    return "";
  }

  function play(state, r, c) {
    const reason = moveError(state, r, c);
    if (reason) return { ok: false, reason };
    const res = applyMove(state, r, c);
    return { ok: true, captured: res.captured, color: res.color, ko: res.ko };
  }

  function pass(state) {
    if (!state || state.over) return { ok: false, reason: "对局已结束" };
    const res = applyPass(state);
    if (state.passes >= 2) {
      finishByScore(state);
      return { ok: true, color: res.color, passes: res.passes, ended: true };
    }
    return { ok: true, color: res.color, passes: res.passes, ended: false };
  }

  function finishByScore(state, opts) {
    const detail = scoreState(state, opts);
    state.over = true;
    state.winner = detail.winner;
    state.resultReason = "count";
    state.score = detail;
    return detail;
  }

  // 悔棋：丢掉最后一手后从头重放（围棋有提子与劫，重放比"反向撤销"更稳）
  function undo(state) {
    if (!state || !state.moves || !state.moves.length) return false;
    const moves = state.moves.slice(0, -1);
    const fresh = newState(state.size, state.handicap);
    for (const mv of moves) {
      if (mv[0] === "pass") applyPass(fresh);
      else applyMove(fresh, mv[0], mv[1]);
    }
    state.board = fresh.board;
    state.current = fresh.current;
    state.ko = fresh.ko;
    state.captures = fresh.captures;
    state.passes = fresh.passes;
    state.moveCount = fresh.moveCount;
    state.moves = fresh.moves;
    state.lastMove = fresh.lastMove;
    state.over = false;
    state.winner = 0;
    state.resultReason = "";
    state.score = null;
    return true;
  }

  // 终局数子：自动判死子 → 去掉死子 → 子空皆地
  function scoreState(state, opts = {}) {
    const e = engine(state.size);
    const board = Int8Array.from(state.board);
    const dead = Array.isArray(opts.dead) ? opts.dead.slice() : estimateDead(e, board, opts).dead;
    const clean = Int8Array.from(board);
    for (const s of dead) clean[s] = 0;
    const area = areaScore(e, clean);
    const komi = Number(state.komi) || 0;
    const diff = area.black - area.white - komi;
    const winner = diff > 0 ? BLACK : diff < 0 ? WHITE : 0;
    const territory = Array.from(territoryMap(e, clean));
    return {
      size: state.size,
      handicap: state.handicap || 0,
      komi,
      blackStones: area.blackStones,
      blackTerritory: area.blackTerritory,
      black: area.black,
      whiteStones: area.whiteStones,
      whiteTerritory: area.whiteTerritory,
      white: area.white,
      neutral: area.neutral,
      diff,
      winner,
      dead: dead.slice().sort((a, b) => a - b),
      territory
    };
  }

  // 认输：直接判负
  function resign(state, color) {
    if (!state || state.over) return false;
    state.over = true;
    state.winner = 3 - color;
    state.resultReason = "resign";
    state.score = null;
    return true;
  }

  // 传一份可直接 JSON 化的快照（重连、广播、回放都用它）
  function snapshot(state) {
    if (!state) return null;
    return {
      size: state.size,
      board: state.board.slice(),
      current: state.current,
      ko: state.ko,
      captures: { 1: state.captures[1] || 0, 2: state.captures[2] || 0 },
      passes: state.passes || 0,
      moveCount: state.moveCount || 0,
      moves: (state.moves || []).map((m) => m.slice()),
      lastMove: state.lastMove ? { r: state.lastMove.r, c: state.lastMove.c, color: state.lastMove.color } : null,
      handicap: state.handicap || 0,
      komi: state.komi,
      over: !!state.over,
      winner: state.winner || 0,
      resultReason: state.resultReason || "",
      score: state.score || null
    };
  }

  // 按棋谱重放（回放页用）：返回每一步之后的局面快照
  function replayStates(size, handicap, moves) {
    const state = newState(size, handicap);
    const out = [snapshot(state)];
    for (const mv of moves || []) {
      if (mv[0] === "pass") applyPass(state);
      else applyMove(state, mv[0], mv[1]);
      out.push(snapshot(state));
    }
    return out;
  }

  function coordLabel(r, c, size) {
    return LETTERS[c] + (size - r);
  }

  // ===================================================================
  // 人机：UCT 蒙特卡洛树搜索
  // ===================================================================
  const GO_LEVELS = {
    easy: { key: "easy", playouts: 80, timeMs: 130, c: 1.1, bias: 2.0, random: 0.2, topK: 3, rootLimit: 8, innerLimit: 6 },
    normal: { key: "normal", playouts: 500, timeMs: 460, c: 0.8, bias: 2.4, random: 0, topK: 1, rootLimit: 12, innerLimit: 8 },
    hard: { key: "hard", playouts: 2000, timeMs: 1100, c: 0.6, bias: 2.2, random: 0, topK: 1, rootLimit: 16, innerLimit: 10 }
  };

  // prior：启发式先验（0~1），用于渐进偏置——访问少时听先验的，访问多了听胜率的
  function makeNode(at, color, parent, prior) {
    return { at, color, parent, prior: prior || 0, visits: 0, wins: 0, children: [], untried: [] };
  }

  // 根节点候选：全盘扫描，按提子/救子/局部/金角银边打分（返回按分数降序的 { at, s }）
  function rootCandidates(e, board, color, ko, last) {
    const N = e.N, NN = e.NN, opp = 3 - color;
    const out = [];
    const seen = e.seen;
    for (let at = 0; at < NN; at++) {
      if (board[at] !== 0) continue;
      if (ko >= 0 && at === ko) continue;
      if (isOwnEye(e, board, at, color)) continue;
      const a = e.ADJ[at];
      let ownAdj = 0, oppAdj = 0;
      for (let k = 0; k < a.length; k++) {
        const v = board[a[k]];
        if (v === color) ownAdj++;
        else if (v === opp) oppAdj++;
      }
      let s = oppAdj * 1.1 + ownAdj * 0.9;
      // 邻块的气：能提子 / 能救子最优先
      seen.fill(0);
      for (let k = 0; k < a.length; k++) {
        const j = a[k];
        const v = board[j];
        if (v === 0 || seen[j]) continue;
        const n = collect(e, board, j);
        for (let q = 0; q < n; q++) seen[e.buf[q]] = 1;
        if (v === opp) {
          if (e.libs === 1) s += 8 + n * 1.5;
          else if (e.libs === 2) s += 2.5 + n * 0.3;
        } else {
          if (e.libs === 1) s += 7 + n * 1.4;
          else if (e.libs === 2) s += 1.5 + n * 0.2;
        }
      }
      const r = (at / N) | 0, c = at % N;
      if (last >= 0) {
        const lr = (last / N) | 0, lc = last % N;
        const d = Math.max(Math.abs(r - lr), Math.abs(c - lc));
        if (d === 1) s += 2.2;
        else if (d === 2) s += 1.6;
        else if (d === 3) s += 0.6;
      }
      const edge = Math.min(r, c, N - 1 - r, N - 1 - c);
      if (edge === 0) s -= 1.2;
      else if (edge === 1) s -= 0.2;
      else if (edge === 2 || edge === 3) s += 0.8;
      if (ownAdj === a.length) s -= 6;   // 填自己的空
      out.push({ at, s });
    }
    out.sort((x, y) => y.s - x.s);
    return out;
  }

  // 内部节点候选：只看贴着棋子的空点（纯函数，不改棋盘）；虚手永远排在最后
  function innerCandidates(e, board, color, ko, last, limit) {
    const N = e.N, NN = e.NN, opp = 3 - color;
    const out = [];
    for (let at = 0; at < NN; at++) {
      if (board[at] !== 0) continue;
      if (ko >= 0 && at === ko) continue;
      if (isOwnEye(e, board, at, color)) continue;
      const a = e.ADJ[at];
      let own = 0, op = 0;
      for (let k = 0; k < a.length; k++) {
        const v = board[a[k]];
        if (v === color) own++;
        else if (v === opp) op++;
      }
      if (own === 0 && op === 0) continue;
      let s = own * 0.9 + op * 1.1;
      if (last >= 0) {
        const lr = (last / N) | 0, lc = last % N;
        const r = (at / N) | 0, c = at % N;
        const d = Math.max(Math.abs(r - lr), Math.abs(c - lc));
        if (d === 1) s += 2;
        else if (d === 2) s += 1.2;
      }
      out.push({ at, s });
    }
    out.sort((x, y) => y.s - x.s);
    const list = out.slice(0, limit);
    list.push({ at: -1, s: -1 });
    return list;
  }

  // 把候选列表的分数归一化成 0~1 的先验
  function withPriors(list) {
    let max = 0;
    for (const c of list) if (c.s > max) max = c.s;
    const span = max > 0 ? max : 1;
    return list.map((c) => ({ at: c.at, prior: Math.max(0, c.s) / span }));
  }

  // 返回 { row, col } 或 { pass: true }
  function aiMove(state, levelKey, opts = {}) {
    if (!state || state.over) return { pass: true };
    const N = state.size;
    const e = engine(N);
    const me = state.current;
    const cfg = GO_LEVELS[levelKey] || GO_LEVELS.normal;
    const rng = makeRng(opts.seed === undefined ? Date.now() : opts.seed);
    const board = Int8Array.from(state.board);
    const ko = state.ko;
    const last = state.lastMove ? state.lastMove.r * N + state.lastMove.c : -1;

    // 开局：棋盘还很空时直接走星位，避免随机开局难看
    let stones = 0;
    for (let i = 0; i < e.NN; i++) if (board[i]) stones++;
    if (stones < 3) {
      const stars = starPoints(N).map((p) => p[0] * N + p[1]).filter((at) => !board[at]);
      if (stars.length) {
        const at = stars[(rng() * stars.length) | 0];
        return { row: (at / N) | 0, col: at % N };
      }
    }

    const rootCands = rootCandidates(e, board, me, ko, last);
    // 只剩"填自己的空"可下：这一手没有价值，直接虚手
    const useful = rootCands.filter((c) => !isTerritoryFill(e, board, me, c.at));
    if (!useful.length) return { pass: true };
    // 对手已经虚手时，本手才允许考虑跟着虚手（否则容易过早结束）
    const allowPass = (state.passes || 0) >= 1;

    const root = makeNode(-1, me, null, 0);
    root.untried = withPriors(useful.slice(0, cfg.rootLimit));
    if (allowPass) root.untried.push({ at: -1, prior: 0 });

    const deadline = Date.now() + (opts.timeMs || cfg.timeMs);
    const maxPlayouts = opts.playouts || cfg.playouts;
    let playouts = 0;
    while (playouts < maxPlayouts) {
      if ((playouts & 15) === 0 && Date.now() > deadline) break;
      const b = Int8Array.from(board);
      let node = root, color = me, curKo = ko, lastAt = last;
      const path = [root];

      // 选择：UCT + 渐进偏置（访问少时先验占优，访问多了听胜率）
      while (node.untried.length === 0 && node.children.length > 0) {
        let best = null, bestU = -Infinity;
        const logN = Math.log(node.visits + 1);
        for (const c of node.children) {
          const u = c.visits > 0
            ? c.wins / c.visits
              + cfg.c * Math.sqrt(logN / c.visits)
              + cfg.bias * c.prior / (c.visits + 1)
            : 1e6 + c.prior;
          if (u > bestU) { bestU = u; best = c; }
        }
        node = best;
        path.push(node);
        if (node.at >= 0) {
          if (!tryPlay(e, b, color, node.at, curKo)) break;
          curKo = e.ko;
          lastAt = node.at;
        } else {
          curKo = -1;
          lastAt = -1;
        }
        color = 3 - color;
      }

      // 扩展：取出先验最高的候选点
      if (node.untried.length) {
        const cand = node.untried.shift();
        const at = cand.at;
        if (at < 0) {
          const child = makeNode(-1, color, node, cand.prior);
          child.untried = withPriors(innerCandidates(e, b, 3 - color, -1, -1, cfg.innerLimit));
          node.children.push(child);
          path.push(child);
          curKo = -1;
          lastAt = -1;
          color = 3 - color;
          node = child;
        } else if (tryPlay(e, b, color, at, curKo)) {
          if (e.captured > 0 || e.ownLibs > 1) {
            const child = makeNode(at, color, node, cand.prior);
            child.untried = withPriors(innerCandidates(e, b, 3 - color, e.ko, at, cfg.innerLimit));
            node.children.push(child);
            path.push(child);
            curKo = e.ko;
            lastAt = at;
            color = 3 - color;
            node = child;
          } else {
            undoPlay(e, b, color, at);   // 送吃：扩展阶段直接丢掉
          }
        }
      }

      // 模拟 + 回传：奖励用"净胜目数"的 sigmoid，比单纯胜负更能区分好坏
      playoutToEnd(e, b, color, curKo, rng, lastAt);
      const sc = areaScore(e, b);
      const diff = sc.black - sc.white - (Number(state.komi) || 0);
      const reward = 1 / (1 + Math.exp(-diff / 12));   // 黑方视角的"胜率"
      for (const nd of path) {
        nd.visits++;
        nd.wins += nd.color === BLACK ? reward : 1 - reward;
      }
      playouts++;
    }

    if (!root.children.length) return { pass: true };
    const ranked = root.children.slice().sort((x, y) => {
      if (y.visits !== x.visits) return y.visits - x.visits;
      if (y.prior !== x.prior) return y.prior - x.prior;
      return y.wins / (y.visits || 1) - x.wins / (x.visits || 1);
    });
    let pick = ranked[0];
    const visited = ranked.filter((c) => c.visits > 0);
    if (cfg.topK > 1 && visited.length > 1) {
      const pool = visited.slice(0, cfg.topK);
      pick = pool[(rng() * pool.length) | 0];
    }
    if (cfg.random && rng() < cfg.random) {
      const pool = visited.filter((c) => c.at >= 0);
      if (pool.length) pick = pool[(rng() * pool.length) | 0];
    }
    if (pick.at < 0) return { pass: true };
    // 对手虚手后，自己最好的一手如果只是填自己的空：跟着虚手
    if (allowPass && isTerritoryFill(e, board, me, pick.at)) return { pass: true };
    return { row: (pick.at / N) | 0, col: pick.at % N };
  }

  return {
    EMPTY, BLACK, WHITE, SIZES, KOMI, KOMI_HANDICAP, GO_LEVELS,
    newState, play, pass, undo, resign, moveError,
    applyMove, applyPass, scoreState, snapshot, replayStates,
    handicapPoints, starPoints, coordLabel, makeRng,
    aiMove,
    // 内部工具：测试与回放校验会用到
    _internal: { engine, tryPlay, undoPlay, areaScore, territoryMap, estimateDead, isOwnEye, collect, playoutToEnd }
  };
})();

if (typeof globalThis !== "undefined") globalThis.MiniArcadeGo = MiniArcadeGo;
