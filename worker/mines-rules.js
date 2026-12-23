// 庄园排雷 / 联机扫雷竞速（Minesweeper Race）权威规则与逻辑推导 AI 内核
// worker/mines-rules.js 与 web/mines-core.js 保持逐字节一致，零外部依赖。

export const DIFFICULTIES = {
  quick:    { key: "quick",    label: "极速 9×9",  rows: 9,  cols: 9,  mines: 10 },
  standard: { key: "standard", label: "标准 12×12", rows: 12, cols: 12, mines: 22 },
  master:   { key: "master",   label: "大师 14×14", rows: 14, cols: 14, mines: 36 }
};

export const MAX_SHIELDS = 3;
export const STUN_MS = 2000;
export const MATCH_MS = 4 * 60 * 1000;

const DIRS = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1],           [0, 1],
  [1, -1],  [1, 0],  [1, 1]
];

export function normalizeDifficulty(key) {
  const k = String(key || "standard").toLowerCase();
  return DIFFICULTIES[k] ? k : "standard";
}

export function difficultyConfig(key) {
  return DIFFICULTIES[normalizeDifficulty(key)];
}

// 确定性 Mulberry32 PRNG（同种子生成完全一致的共享雷盘）
export function makeRng(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function neighbors(rows, cols, r, c) {
  const out = [];
  for (let i = 0; i < DIRS.length; i++) {
    const nr = r + DIRS[i][0];
    const nc = c + DIRS[i][1];
    if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) out.push([nr, nc]);
  }
  return out;
}

// 生成同图公平雷盘：围绕随机中心安全区布雷，确保开局零盲猜洪泛展开
export function generateMinefield(diffKey = "standard", seed = 1) {
  const cfg = difficultyConfig(diffKey);
  const { rows, cols, mines: mineTarget } = cfg;
  const rng = makeRng(seed);
  const totalCells = rows * cols;

  // 在棋盘内部挑一个起手安全中心（避开最外圈以保证首片安全区够舒展）
  const startR = 1 + Math.floor(rng() * Math.max(1, rows - 2));
  const startC = 1 + Math.floor(rng() * Math.max(1, cols - 2));
  const safeSet = new Set();
  safeSet.add(startR * cols + startC);
  for (const [nr, nc] of neighbors(rows, cols, startR, startC)) {
    safeSet.add(nr * cols + nc);
  }

  const pool = [];
  for (let idx = 0; idx < totalCells; idx++) {
    if (!safeSet.has(idx)) pool.push(idx);
  }
  // Fisher-Yates 洗牌取前 mineTarget 个雷位
  const mineCount = Math.min(mineTarget, pool.length);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }

  const mines = new Array(totalCells).fill(0);
  for (let i = 0; i < mineCount; i++) mines[pool[i]] = 1;

  const nums = new Array(totalCells).fill(0);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (mines[idx]) { nums[idx] = -1; continue; }
      let cnt = 0;
      const nb = neighbors(rows, cols, r, c);
      for (let i = 0; i < nb.length; i++) {
        if (mines[nb[i][0] * cols + nb[i][1]]) cnt++;
      }
      nums[idx] = cnt;
    }
  }

  // 预计算开局共享的 0-洪泛安全区
  const startReveal = [];
  const seen = new Uint8Array(totalCells);
  const q = [startR * cols + startC];
  seen[startR * cols + startC] = 1;
  while (q.length) {
    const cur = q.shift();
    startReveal.push(cur);
    if (nums[cur] === 0) {
      const cr = (cur / cols) | 0;
      const cc = cur % cols;
      const nb = neighbors(rows, cols, cr, cc);
      for (let i = 0; i < nb.length; i++) {
        const nIdx = nb[i][0] * cols + nb[i][1];
        if (!seen[nIdx] && !mines[nIdx]) {
          seen[nIdx] = 1;
          q.push(nIdx);
        }
      }
    }
  }

  return {
    difficulty: cfg.key,
    rows,
    cols,
    mineCount,
    totalSafe: totalCells - mineCount,
    startR,
    startC,
    startReveal,
    mines,
    nums
  };
}

// 为单个玩家创建独立进度视图（服务端存全量，下发客户端绝不含 field.mines）
export function createPlayerProgress(field) {
  const n = field.rows * field.cols;
  const cells = new Array(n).fill(-2); // -2=未翻开, -3=插旗, -1=踩爆的雷, 0..8=已翻开安全数字
  for (let i = 0; i < field.startReveal.length; i++) {
    const idx = field.startReveal[i];
    cells[idx] = field.nums[idx];
  }
  return {
    cells,
    safeRevealed: field.startReveal.length,
    totalSafe: field.totalSafe,
    flagsCount: 0,
    detonatedCount: 0,
    shields: MAX_SHIELDS,
    stunUntil: 0,
    alive: true,
    finished: field.startReveal.length >= field.totalSafe,
    finishMs: 0,
    lastProgressAt: 0
  };
}

function floodReveal(field, prog, startIdx) {
  const { rows, cols, mines, nums } = field;
  const changed = [];
  const q = [startIdx];
  while (q.length) {
    const idx = q.shift();
    if (prog.cells[idx] >= 0 || prog.cells[idx] === -1) continue;
    if (mines[idx]) continue;
    if (prog.cells[idx] === -3) prog.flagsCount = Math.max(0, prog.flagsCount - 1);
    prog.cells[idx] = nums[idx];
    prog.safeRevealed++;
    changed.push([idx, nums[idx]]);
    if (nums[idx] === 0) {
      const r = (idx / cols) | 0;
      const c = idx % cols;
      const nb = neighbors(rows, cols, r, c);
      for (let i = 0; i < nb.length; i++) {
        const nIdx = nb[i][0] * cols + nb[i][1];
        if (prog.cells[nIdx] === -2 || prog.cells[nIdx] === -3) {
          if (!mines[nIdx]) q.push(nIdx);
        }
      }
    }
  }
  return changed;
}

export function applyReveal(field, prog, r, c, now = Date.now(), startedAt = 0) {
  if (!prog || !prog.alive || prog.finished) return { ok: false, error: "当前无法操作" };
  if (prog.stunUntil && now < prog.stunUntil) return { ok: false, error: "护盾震荡冷却中，请稍候" };
  if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= field.rows || c < 0 || c >= field.cols) {
    return { ok: false, error: "坐标越界" };
  }
  const idx = r * field.cols + c;
  const cur = prog.cells[idx];
  if (cur === -3) return { ok: false, error: "已插旗的格子请先取消旗帜" };
  if (cur !== -2) return { ok: false, error: "该格已翻开" };

  if (field.mines[idx]) {
    prog.cells[idx] = -1;
    prog.detonatedCount++;
    prog.shields = Math.max(0, prog.shields - 1);
    if (prog.shields <= 0) {
      prog.alive = false;
      prog.stunUntil = 0;
    } else {
      prog.stunUntil = now + STUN_MS;
    }
    return {
      ok: true,
      hitMine: true,
      eliminated: !prog.alive,
      shields: prog.shields,
      stunUntil: prog.stunUntil,
      changed: [[idx, -1]],
      finished: false
    };
  }

  const changed = floodReveal(field, prog, idx);
  if (changed.length > 0) prog.lastProgressAt = now;
  const justFinished = prog.safeRevealed >= prog.totalSafe;
  if (justFinished) {
    prog.finished = true;
    prog.finishMs = startedAt > 0 ? Math.max(1, now - startedAt) : 1;
  }
  return {
    ok: true,
    hitMine: false,
    eliminated: false,
    shields: prog.shields,
    stunUntil: prog.stunUntil,
    changed,
    finished: justFinished
  };
}

export function applyToggleFlag(field, prog, r, c, now = Date.now()) {
  if (!prog || !prog.alive || prog.finished) return { ok: false, error: "当前无法操作" };
  if (prog.stunUntil && now < prog.stunUntil) return { ok: false, error: "护盾震荡冷却中，请稍候" };
  if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= field.rows || c < 0 || c >= field.cols) {
    return { ok: false, error: "坐标越界" };
  }
  const idx = r * field.cols + c;
  const cur = prog.cells[idx];
  if (cur === -2) {
    prog.cells[idx] = -3;
    prog.flagsCount++;
    return { ok: true, flagged: true, changed: [[idx, -3]] };
  }
  if (cur === -3) {
    prog.cells[idx] = -2;
    prog.flagsCount = Math.max(0, prog.flagsCount - 1);
    return { ok: true, flagged: false, changed: [[idx, -2]] };
  }
  return { ok: false, error: "只能对未翻开的格子插旗" };
}

// 经典 Chord（双击数字）：周围「旗帜 + 已爆雷」总数恰好等于该数字时，一键展开剩余未插旗邻格
export function applyChord(field, prog, r, c, now = Date.now(), startedAt = 0) {
  if (!prog || !prog.alive || prog.finished) return { ok: false, error: "当前无法操作" };
  if (prog.stunUntil && now < prog.stunUntil) return { ok: false, error: "护盾震荡冷却中，请稍候" };
  if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= field.rows || c < 0 || c >= field.cols) {
    return { ok: false, error: "坐标越界" };
  }
  const idx = r * field.cols + c;
  const num = prog.cells[idx];
  if (num <= 0) return { ok: false, error: "只能对已翻开的数字格执行一键展开" };

  const nb = neighbors(field.rows, field.cols, r, c);
  let marked = 0;
  const hidden = [];
  for (let i = 0; i < nb.length; i++) {
    const nIdx = nb[i][0] * field.cols + nb[i][1];
    const v = prog.cells[nIdx];
    if (v === -3 || v === -1) marked++;
    else if (v === -2) hidden.push(nb[i]);
  }
  if (marked !== num) return { ok: false, error: `周围已标 ${marked} 枚，与数字 ${num} 不符` };
  if (!hidden.length) return { ok: false, error: "周围已无可展开格子" };

  const allChanged = [];
  let hitMine = false;
  let eliminated = false;
  let finished = false;
  for (let i = 0; i < hidden.length; i++) {
    const [hr, hc] = hidden[i];
    const hIdx = hr * field.cols + hc;
    if (prog.cells[hIdx] !== -2) continue;
    const res = applyReveal(field, prog, hr, hc, now, startedAt);
    if (res.ok && res.changed) {
      for (let k = 0; k < res.changed.length; k++) allChanged.push(res.changed[k]);
    }
    if (res.hitMine) {
      hitMine = true;
      if (res.eliminated) { eliminated = true; break; }
      break; // 踩雷即刻进入震荡冷却，停止继续展开
    }
    if (res.finished) { finished = true; break; }
  }
  return {
    ok: true,
    hitMine,
    eliminated,
    shields: prog.shields,
    stunUntil: prog.stunUntil,
    changed: allChanged,
    finished
  };
}

export function progressPct(prog) {
  if (!prog || !prog.totalSafe) return 0;
  return Math.min(100, Math.round((prog.safeRevealed / prog.totalSafe) * 100));
}

// 排名口径：先完赛（耗时越短越前）> 仍存活（已翻安全格越多 > 剩余护盾越多 > 达成越早）> 已出局（已翻安全格越多 > 达成越早）
export function rankRacers(entries) {
  return entries.slice().sort((a, b) => {
    if (a.finished !== b.finished) return a.finished ? -1 : 1;
    if (a.finished && b.finished) {
      if ((a.finishMs || 0) !== (b.finishMs || 0)) return (a.finishMs || 0) - (b.finishMs || 0);
    }
    if (a.alive !== b.alive) return a.alive ? -1 : 1;
    if ((b.safeRevealed || 0) !== (a.safeRevealed || 0)) return (b.safeRevealed || 0) - (a.safeRevealed || 0);
    if ((b.shields || 0) !== (a.shields || 0)) return (b.shields || 0) - (a.shields || 0);
    if ((a.lastProgressAt || 0) !== (b.lastProgressAt || 0)) return (a.lastProgressAt || 0) - (b.lastProgressAt || 0);
    return (a.seat || 0) - (b.seat || 0);
  });
}

// ===== 纯逻辑推导 AI（只读玩家可见盘面 prog.cells，绝不偷看 field.mines！）=====
export function aiStep(rows, cols, prog, level = "normal", rng = Math.random) {
  if (!prog || !prog.alive || prog.finished) return null;
  const cells = prog.cells;
  const constraints = []; // { hidden: Set<idx>, remMines: number }
  const safeDirect = [];
  const mineDirect = [];
  const chordCandidates = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const num = cells[idx];
      if (num <= 0) continue;
      const nb = neighbors(rows, cols, r, c);
      let marked = 0;
      const hidden = [];
      for (let i = 0; i < nb.length; i++) {
        const nIdx = nb[i][0] * cols + nb[i][1];
        const v = cells[nIdx];
        if (v === -3 || v === -1) marked++;
        else if (v === -2) hidden.push(nIdx);
      }
      if (!hidden.length) continue;
      const rem = num - marked;
      if (rem === 0) {
        chordCandidates.push([r, c]);
        for (let i = 0; i < hidden.length; i++) safeDirect.push(hidden[i]);
      } else if (rem === hidden.length) {
        for (let i = 0; i < hidden.length; i++) mineDirect.push(hidden[i]);
      } else if (rem > 0) {
        constraints.push({ hidden, set: new Set(hidden), rem });
      }
    }
  }

  // 入门档偶尔跳过一键展开、逐格试探，体验更像真人新手
  if (chordCandidates.length && (level !== "easy" || rng() < 0.45)) {
    const pick = chordCandidates[Math.floor(rng() * chordCandidates.length) % chordCandidates.length];
    return { op: "chord", r: pick[0], c: pick[1] };
  }
  if (safeDirect.length) {
    const idx = safeDirect[Math.floor(rng() * safeDirect.length) % safeDirect.length];
    return { op: "reveal", r: (idx / cols) | 0, c: idx % cols };
  }
  if (mineDirect.length) {
    const idx = mineDirect[Math.floor(rng() * mineDirect.length) % mineDirect.length];
    return { op: "flag", r: (idx / cols) | 0, c: idx % cols };
  }

  // 高手档子集推导（解决 1-2-1、1-2-2-1 等经典高级模式）
  if (level === "hard" && constraints.length > 1) {
    for (let i = 0; i < constraints.length; i++) {
      const a = constraints[i];
      for (let j = 0; j < constraints.length; j++) {
        if (i === j) continue;
        const b = constraints[j];
        if (a.hidden.length >= b.hidden.length) continue;
        let subset = true;
        for (let k = 0; k < a.hidden.length; k++) {
          if (!b.set.has(a.hidden[k])) { subset = false; break; }
        }
        if (!subset) continue;
        const diff = b.hidden.filter((x) => !a.set.has(x));
        const diffRem = b.rem - a.rem;
        if (diffRem === 0 && diff.length > 0) {
          const idx = diff[0];
          return { op: "reveal", r: (idx / cols) | 0, c: idx % cols };
        }
        if (diffRem === diff.length && diff.length > 0) {
          const idx = diff[0];
          return { op: "flag", r: (idx / cols) | 0, c: idx % cols };
        }
      }
    }
  }

  // 兜底概率选择：按局部雷密度挑选风险最低的前沿未翻开格（否则选任意未翻开格）
  const risk = new Map();
  for (let i = 0; i < constraints.length; i++) {
    const c = constraints[i];
    const p = c.rem / c.hidden.length;
    for (let k = 0; k < c.hidden.length; k++) {
      const idx = c.hidden[k];
      risk.set(idx, Math.max(risk.get(idx) || 0, p));
    }
  }
  const hiddenAll = [];
  for (let idx = 0; idx < cells.length; idx++) {
    if (cells[idx] === -2) hiddenAll.push(idx);
  }
  if (!hiddenAll.length) return null;

  if (level === "easy" && rng() < 0.35) {
    const idx = hiddenAll[Math.floor(rng() * hiddenAll.length) % hiddenAll.length];
    return { op: "reveal", r: (idx / cols) | 0, c: idx % cols };
  }

  let bestIdx = hiddenAll[0];
  let bestRisk = 2;
  for (let i = 0; i < hiddenAll.length; i++) {
    const idx = hiddenAll[i];
    const rScore = risk.has(idx) ? risk.get(idx) : 0.22;
    const jitter = rng() * 0.02;
    if (rScore + jitter < bestRisk) {
      bestRisk = rScore + jitter;
      bestIdx = idx;
    }
  }
  return { op: "reveal", r: (bestIdx / cols) | 0, c: bestIdx % cols };
}
