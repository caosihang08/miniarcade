// 秘石连消 / 宝石对决（Match-3 Cascade Battle · 2–4 人 8×8 实时三消连锁 + 封印攻防）
// worker/match3-rules.js 与 web/match3-core.js 保持逐字节一致，零外部依赖。

export const SIZE = 8;
export const GEM_TYPES = 6;   // 1..6 对应六种高区分度秘石形态与色系
export const SPEC_NONE = 0;
export const SPEC_ROW = 1;    // 横向光束：清除整行
export const SPEC_COL = 2;    // 纵向光束：清除整列
export const SPEC_BOMB = 3;   // 星爆秘石：清除 3×3
export const SPEC_PRISM = 4;  // 棱镜秘石：消除全场同色

export const MAX_SEALS_ON_BOARD = 6;
export const IDLE_MS = 10 * 60 * 1000;

export const GEM_META = [
  null,
  { id: 1, key: "ruby",     name: "绯红菱晶" },
  { id: 2, key: "sapphire", name: "沧蓝水滴" },
  { id: 3, key: "emerald",  name: "翠玉六棱" },
  { id: 4, key: "amber",    name: "琥珀三角" },
  { id: 5, key: "amethyst", name: "紫罗八面" },
  { id: 6, key: "pearl",    name: "银月秘珠" }
];

export const DEFAULT_RULES = {
  durationSec: 90
};

export function normalizeRules(input) {
  const src = input && typeof input === "object" ? input : {};
  const d = Number(src.durationSec);
  const durationSec = d === 60 || d === 90 || d === 120 ? d : DEFAULT_RULES.durationSec;
  return { durationSec };
}

// 确定性 Mulberry32 PRNG（支持状态快照持久化，确保全员同种子公平补珠）
export function nextRand(state) {
  let t = (state.s + 0x6D2B79F5) >>> 0;
  state.s = t;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function makeRngState(seed) {
  return { s: (Number(seed) >>> 0) || 0x1a2b3c4d };
}

function randGemType(rngState) {
  return 1 + Math.floor(nextRand(rngState) * GEM_TYPES);
}

export function cloneGrid(grid) {
  return grid.map((row) => row.map((c) => (c ? { t: c.t, s: c.s || 0, seal: c.seal ? 1 : 0 } : null)));
}

export function inBounds(r, c) {
  return Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < SIZE && c >= 0 && c < SIZE;
}

// 查找所有连续 3+ 匹配段，并按同色连通块归类（识别 4 连 / 5 连 / L 或 T 交叉）
export function findMatchGroups(grid) {
  const hRuns = [];
  const vRuns = [];

  for (let r = 0; r < SIZE; r++) {
    let c = 0;
    while (c < SIZE) {
      const cell = grid[r][c];
      if (!cell || !cell.t) { c++; continue; }
      let end = c + 1;
      while (end < SIZE && grid[r][end] && grid[r][end].t === cell.t) end++;
      if (end - c >= 3) {
        const cells = [];
        for (let k = c; k < end; k++) cells.push([r, k]);
        hRuns.push({ type: cell.t, len: end - c, dir: "h", cells });
      }
      c = end;
    }
  }

  for (let c = 0; c < SIZE; c++) {
    let r = 0;
    while (r < SIZE) {
      const cell = grid[r][c];
      if (!cell || !cell.t) { r++; continue; }
      let end = r + 1;
      while (end < SIZE && grid[end][c] && grid[end][c].t === cell.t) end++;
      if (end - r >= 3) {
        const cells = [];
        for (let k = r; k < end; k++) cells.push([k, c]);
        vRuns.push({ type: cell.t, len: end - r, dir: "v", cells });
      }
      r = end;
    }
  }

  const allRuns = [...hRuns, ...vRuns];
  if (!allRuns.length) return [];

  // 把共享格子的同色匹配段合并为连通簇
  const used = new Array(allRuns.length).fill(false);
  const groups = [];
  const keyOf = (r, c) => r * SIZE + c;

  for (let i = 0; i < allRuns.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const cluster = [allRuns[i]];
    const cellSet = new Set(allRuns[i].cells.map(([r, c]) => keyOf(r, c)));
    let changed = true;
    while (changed) {
      changed = false;
      for (let j = 0; j < allRuns.length; j++) {
        if (used[j] || allRuns[j].type !== allRuns[i].type) continue;
        if (allRuns[j].cells.some(([r, c]) => cellSet.has(keyOf(r, c)))) {
          used[j] = true;
          cluster.push(allRuns[j]);
          for (const [r, c] of allRuns[j].cells) cellSet.add(keyOf(r, c));
          changed = true;
        }
      }
    }

    const maxH = cluster.filter((x) => x.dir === "h").reduce((m, x) => Math.max(m, x.len), 0);
    const maxV = cluster.filter((x) => x.dir === "v").reduce((m, x) => Math.max(m, x.len), 0);
    let special = SPEC_NONE;
    if (maxH >= 5 || maxV >= 5) special = SPEC_PRISM;
    else if (maxH >= 3 && maxV >= 3) special = SPEC_BOMB;
    else if (maxH === 4) special = SPEC_ROW;
    else if (maxV === 4) special = SPEC_COL;

    const cells = [...cellSet].map((k) => [Math.floor(k / SIZE), k % SIZE]);
    groups.push({ type: allRuns[i].type, cells, special, maxH, maxV });
  }
  return groups;
}

export function canSwapPair(grid, r1, c1, r2, c2) {
  if (!inBounds(r1, c1) || !inBounds(r2, c2)) return false;
  if (Math.abs(r1 - r2) + Math.abs(c1 - c2) !== 1) return false;
  const a = grid[r1][c1];
  const b = grid[r2][c2];
  if (!a || !b) return false;
  if (a.seal || b.seal) return false;
  if (a.s === SPEC_PRISM || b.s === SPEC_PRISM) return true;
  if (a.t === b.t) return false;

  // 原地试换再还原（零分配）
  grid[r1][c1] = b;
  grid[r2][c2] = a;
  const ok = hasMatchAt(grid, r1, c1) || hasMatchAt(grid, r2, c2);
  grid[r1][c1] = a;
  grid[r2][c2] = b;
  return ok;
}

function hasMatchAt(grid, r, c) {
  const cell = grid[r][c];
  if (!cell || !cell.t) return false;
  const t = cell.t;
  let hc = 1;
  for (let cc = c - 1; cc >= 0 && grid[r][cc] && grid[r][cc].t === t; cc--) hc++;
  for (let cc = c + 1; cc < SIZE && grid[r][cc] && grid[r][cc].t === t; cc++) hc++;
  if (hc >= 3) return true;
  let vc = 1;
  for (let rr = r - 1; rr >= 0 && grid[rr][c] && grid[rr][c].t === t; rr--) vc++;
  for (let rr = r + 1; rr < SIZE && grid[rr][c] && grid[rr][c].t === t; rr++) vc++;
  return vc >= 3;
}

export function findLegalSwaps(grid) {
  const swaps = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (c + 1 < SIZE && canSwapPair(grid, r, c, r, c + 1)) swaps.push({ r1: r, c1: c, r2: r, c2: c + 1 });
      if (r + 1 < SIZE && canSwapPair(grid, r, c, r + 1, c)) swaps.push({ r1: r, c1: c, r2: r + 1, c2: c });
    }
  }
  return swaps;
}

export function createBoard(seed) {
  const rngState = makeRngState(seed);
  const grid = Array.from({ length: SIZE }, () => Array(SIZE).fill(null));

  for (let attempt = 0; attempt < 20; attempt++) {
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        let t = randGemType(rngState);
        for (let tries = 0; tries < 12; tries++) {
          const left2 = c >= 2 && grid[r][c - 1].t === t && grid[r][c - 2].t === t;
          const up2 = r >= 2 && grid[r - 1][c].t === t && grid[r - 2][c].t === t;
          if (!left2 && !up2) break;
          t = (t % GEM_TYPES) + 1;
        }
        grid[r][c] = { t, s: SPEC_NONE, seal: 0 };
      }
    }
    if (findLegalSwaps(grid).length >= 2) return { grid, rngState };
  }
  return { grid, rngState };
}

export function ensurePlayable(grid, rngState) {
  if (findLegalSwaps(grid).length > 0) return false;
  // 保留封印位置，仅洗牌未封印的普通宝石并确保无初始三连且存在合法步
  for (let attempt = 0; attempt < 30; attempt++) {
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        if (grid[r][c] && grid[r][c].seal) continue;
        let t = randGemType(rngState);
        for (let tries = 0; tries < 12; tries++) {
          const left2 = c >= 2 && grid[r][c - 1] && grid[r][c - 2] && grid[r][c - 1].t === t && grid[r][c - 2].t === t;
          const up2 = r >= 2 && grid[r - 1][c] && grid[r - 2][c] && grid[r - 1][c].t === t && grid[r - 2][c].t === t;
          if (!left2 && !up2) break;
          t = (t % GEM_TYPES) + 1;
        }
        const prevSpec = grid[r][c] ? grid[r][c].s : SPEC_NONE;
        grid[r][c] = { t, s: prevSpec, seal: 0 };
      }
    }
    if (findMatchGroups(grid).length === 0 && findLegalSwaps(grid).length > 0) return true;
  }
  // 极端情况：强制解除全部封印并重建一行可交换组合
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (grid[r][c]) grid[r][c].seal = 0;
    }
  }
  grid[0][0] = { t: 1, s: SPEC_NONE, seal: 0 };
  grid[0][1] = { t: 2, s: SPEC_NONE, seal: 0 };
  grid[0][2] = { t: 1, s: SPEC_NONE, seal: 0 };
  grid[1][1] = { t: 1, s: SPEC_NONE, seal: 0 };
  return true;
}

// 将特殊秘石的爆炸范围传递展开
function expandSpecials(grid, initialKeys) {
  const clearSet = new Set(initialKeys);
  const queue = [...initialKeys];
  const triggered = new Set();

  while (queue.length) {
    const k = queue.shift();
    if (triggered.has(k)) continue;
    const r = Math.floor(k / SIZE);
    const c = k % SIZE;
    const cell = grid[r][c];
    if (!cell || !cell.s) continue;
    triggered.add(k);

    const add = (rr, cc) => {
      if (!inBounds(rr, cc) || !grid[rr][cc]) return;
      const nk = rr * SIZE + cc;
      if (!clearSet.has(nk)) {
        clearSet.add(nk);
        queue.push(nk);
      }
    };

    if (cell.s === SPEC_ROW) {
      for (let cc = 0; cc < SIZE; cc++) add(r, cc);
    } else if (cell.s === SPEC_COL) {
      for (let rr = 0; rr < SIZE; rr++) add(rr, c);
    } else if (cell.s === SPEC_BOMB) {
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) add(r + dr, c + dc);
      }
    } else if (cell.s === SPEC_PRISM) {
      // 连锁炸到棱镜：清除全场出现次数最多的同色秘石
      const cnt = [0, 0, 0, 0, 0, 0, 0];
      for (let rr = 0; rr < SIZE; rr++) {
        for (let cc = 0; cc < SIZE; cc++) {
          if (grid[rr][cc]) cnt[grid[rr][cc].t]++;
        }
      }
      let bestT = 1;
      for (let t = 2; t <= GEM_TYPES; t++) if (cnt[t] > cnt[bestT]) bestT = t;
      for (let rr = 0; rr < SIZE; rr++) {
        for (let cc = 0; cc < SIZE; cc++) {
          if (grid[rr][cc] && grid[rr][cc].t === bestT) add(rr, cc);
        }
      }
    }
  }
  return { clearSet, specialsTriggered: triggered.size };
}

function applyGravityAndRefill(grid, rngState) {
  for (let c = 0; c < SIZE; c++) {
    let writeR = SIZE - 1;
    for (let r = SIZE - 1; r >= 0; r--) {
      if (grid[r][c] !== null) {
        if (writeR !== r) {
          grid[writeR][c] = grid[r][c];
          grid[r][c] = null;
        }
        writeR--;
      }
    }
    for (let r = writeR; r >= 0; r--) {
      grid[r][c] = { t: randGemType(rngState), s: SPEC_NONE, seal: 0 };
    }
  }
}

export function applySwap(inputGrid, r1, c1, r2, c2, rngState) {
  if (!inBounds(r1, c1) || !inBounds(r2, c2)) return { ok: false, error: "坐标超出 8×8 秘石盘" };
  if (Math.abs(r1 - r2) + Math.abs(c1 - c2) !== 1) return { ok: false, error: "只能交换相邻的两枚秘石" };
  const grid = cloneGrid(inputGrid);
  const a = grid[r1][c1];
  const b = grid[r2][c2];
  if (!a || !b) return { ok: false, error: "目标位置为空" };
  if (a.seal || b.seal) return { ok: false, error: "被封印的秘石无法直接交换，请在相邻格触发消除破除封印" };

  const isPrismSwap = a.s === SPEC_PRISM || b.s === SPEC_PRISM;
  // 执行交换
  grid[r1][c1] = b;
  grid[r2][c2] = a;

  if (!isPrismSwap && !hasMatchAt(grid, r1, c1) && !hasMatchAt(grid, r2, c2)) {
    return { ok: false, error: "此交换无法凑成三连消除" };
  }

  const steps = [];
  let totalScore = 0;
  let totalCleared = 0;
  let maxChain = 0;
  let specialsCreated = 0;
  let prismsTriggered = 0;
  let sealsBroken = 0;
  let chain = 0;
  let firstStep = true;
  const orth = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  while (chain < 20) {
    let seedKeys = [];
    const spawns = []; // { r, c, t, s }

    if (firstStep && isPrismSwap) {
      firstStep = false;
      prismsTriggered++;
      if (a.s === SPEC_PRISM && b.s === SPEC_PRISM) {
        // 双棱镜共鸣：全盘清空！
        for (let rr = 0; rr < SIZE; rr++) {
          for (let cc = 0; cc < SIZE; cc++) seedKeys.push(rr * SIZE + cc);
        }
      } else {
        const targetType = a.s === SPEC_PRISM ? b.t : a.t;
        seedKeys.push(r1 * SIZE + c1, r2 * SIZE + c2);
        for (let rr = 0; rr < SIZE; rr++) {
          for (let cc = 0; cc < SIZE; cc++) {
            if (grid[rr][cc] && grid[rr][cc].t === targetType) seedKeys.push(rr * SIZE + cc);
          }
        }
      }
    } else {
      firstStep = false;
      const groups = findMatchGroups(grid);
      if (!groups.length) break;
      for (const g of groups) {
        for (const [mr, mc] of g.cells) seedKeys.push(mr * SIZE + mc);
        if (g.special !== SPEC_NONE) {
          // 优先在玩家刚交换落点处生成特殊秘石
          let anchor = g.cells[Math.floor(g.cells.length / 2)];
          for (const [mr, mc] of g.cells) {
            if ((mr === r1 && mc === c1) || (mr === r2 && mc === c2)) { anchor = [mr, mc]; break; }
          }
          spawns.push({ r: anchor[0], c: anchor[1], t: g.type, s: g.special });
          specialsCreated++;
        }
      }
    }

    chain++;
    maxChain = chain;

    const { clearSet, specialsTriggered } = expandSpecials(grid, seedKeys);
    const spawnMap = new Map(spawns.map((sp) => [sp.r * SIZE + sp.c, sp]));

    // 破除与消除格相邻（或被特殊波及）的封印格
    const brokenList = [];
    for (const k of clearSet) {
      const cr = Math.floor(k / SIZE);
      const cc = k % SIZE;
      if (grid[cr][cc] && grid[cr][cc].seal) {
        grid[cr][cc].seal = 0;
        sealsBroken++;
        brokenList.push([cr, cc]);
      }
      for (const [dr, dc] of orth) {
        const nr = cr + dr, nc = cc + dc;
        if (inBounds(nr, nc) && grid[nr][nc] && grid[nr][nc].seal) {
          grid[nr][nc].seal = 0;
          sealsBroken++;
          brokenList.push([nr, nc]);
        }
      }
    }

    const clearedCells = [];
    for (const k of clearSet) {
      const cr = Math.floor(k / SIZE);
      const cc = k % SIZE;
      clearedCells.push([cr, cc]);
      if (spawnMap.has(k)) {
        const sp = spawnMap.get(k);
        grid[cr][cc] = { t: sp.t, s: sp.s, seal: 0 };
      } else {
        grid[cr][cc] = null;
      }
    }

    const stepScore = clearedCells.length * 25 * chain + specialsTriggered * 80 + brokenList.length * 40;
    totalScore += stepScore;
    totalCleared += clearedCells.length;

    applyGravityAndRefill(grid, rngState);
    steps.push({
      chain,
      cleared: clearedCells,
      spawns,
      brokenSeals: brokenList,
      score: stepScore
    });
  }

  const shuffled = ensurePlayable(grid, rngState);
  const attackSeals = Math.min(3, Math.max(0, maxChain - 1) + (prismsTriggered > 0 ? 1 : 0));

  return {
    ok: true,
    grid,
    steps,
    totalScore,
    cleared: totalCleared,
    maxChain,
    specialsCreated,
    prismsTriggered,
    sealsBroken,
    attackSeals,
    shuffled
  };
}

// 给对手施加石化封印（严格上限 MAX_SEALS_ON_BOARD，保证至少留 1 步合法交换防死局）
export function applyIncomingSeals(grid, count, rngState) {
  let existing = 0;
  const candidates = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const cell = grid[r][c];
      if (!cell) continue;
      if (cell.seal) existing++;
      else if (cell.s === SPEC_NONE) candidates.push([r, c]);
    }
  }
  const canAdd = Math.max(0, Math.min(Number(count) || 0, MAX_SEALS_ON_BOARD - existing));
  if (!canAdd || !candidates.length) return [];

  const added = [];
  for (let i = 0; i < canAdd && candidates.length; i++) {
    const idx = Math.floor(nextRand(rngState) * candidates.length);
    const [r, c] = candidates.splice(idx, 1)[0];
    grid[r][c].seal = 1;
    if (findLegalSwaps(grid).length === 0) {
      grid[r][c].seal = 0;
      continue;
    }
    added.push([r, c]);
  }
  return added;
}

export function countSeals(grid) {
  let n = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (grid[r][c] && grid[r][c].seal) n++;
    }
  }
  return n;
}

// ===== 三档人机选步 AI =====
export function aiChooseSwap(grid, level = "normal", rng = Math.random) {
  const swaps = findLegalSwaps(grid);
  if (!swaps.length) return null;
  const lv = String(level || "normal").toLowerCase();
  if (lv === "easy") {
    return swaps[Math.floor(rng() * swaps.length)];
  }
  let best = swaps[0];
  let bestVal = -1;
  for (let i = 0; i < swaps.length; i++) {
    const sw = swaps[i];
    const simRng = makeRngState(0x9e3779b9 ^ (i * 2654435761));
    const res = applySwap(grid, sw.r1, sw.c1, sw.r2, sw.c2, simRng);
    if (!res.ok) continue;
    let val = res.totalScore;
    if (lv === "hard") {
      val += res.specialsCreated * 140 + res.sealsBroken * 120 + (res.maxChain >= 2 ? 180 : 0) + res.prismsTriggered * 250;
    } else {
      val += rng() * 60;
    }
    if (val > bestVal) { bestVal = val; best = sw; }
  }
  return best;
}
