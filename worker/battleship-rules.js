// 海战奇谋 / 庄园舰队（Battleship · 2 人 8×8 隐藏布阵与贝叶斯猎杀）
// worker/battleship-rules.js 与 web/battleship-core.js 保持逐字节一致，零外部依赖。

export const SIZE = 8;
export const SHOT_NONE = 0;
export const SHOT_MISS = 1;
export const SHOT_HIT = 2;
export const SHOT_SUNK = 3;

export const SETUP_MS = 45 * 1000;
export const TURN_MS = 35 * 1000;
export const IDLE_MS = 10 * 60 * 1000;

export const FLEET = [
  { id: "flagship", name: "旗舰", len: 4 },
  { id: "cruiser", name: "巡洋舰", len: 3 },
  { id: "submarine", name: "潜艇", len: 3 },
  { id: "destroyer", name: "驱逐舰", len: 2 },
  { id: "patrol", name: "哨艇", len: 2 }
];

export const TOTAL_HULL = FLEET.reduce((s, f) => s + f.len, 0); // 14

export const DEFAULT_RULES = {
  bonusShot: true
};

export function normalizeRules(input) {
  const src = input && typeof input === "object" ? input : {};
  const bonusShot = src.bonusShot === undefined ? DEFAULT_RULES.bonusShot : Boolean(src.bonusShot);
  return { bonusShot };
}

export function inBounds(r, c) {
  return Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < SIZE && c >= 0 && c < SIZE;
}

export function createShotGrid() {
  return Array.from({ length: SIZE }, () => Array(SIZE).fill(SHOT_NONE));
}

export function cloneShotGrid(grid) {
  return grid.map((row) => row.slice());
}

export function shipCells(ship) {
  const cells = [];
  const dr = ship.dir === "v" ? 1 : 0;
  const dc = ship.dir === "v" ? 0 : 1;
  for (let i = 0; i < ship.len; i++) {
    cells.push([ship.r + dr * i, ship.c + dc * i]);
  }
  return cells;
}

export function validateFleet(ships) {
  if (!Array.isArray(ships) || ships.length !== FLEET.length) {
    return { ok: false, error: `必须部署全部 ${FLEET.length} 艘舰船` };
  }
  const byId = new Map();
  for (const s of ships) {
    if (!s || typeof s !== "object") return { ok: false, error: "舰船数据格式无效" };
    const id = String(s.id || "");
    if (byId.has(id)) return { ok: false, error: "存在重复的舰船编号" };
    byId.set(id, s);
  }
  const occ = Array.from({ length: SIZE }, () => Array(SIZE).fill(""));
  const normalized = [];
  for (const def of FLEET) {
    const raw = byId.get(def.id);
    if (!raw) return { ok: false, error: `缺少舰船：${def.name}` };
    const r = Number(raw.r);
    const c = Number(raw.c);
    const dir = raw.dir === "v" ? "v" : raw.dir === "h" ? "h" : "";
    if (!Number.isInteger(r) || !Number.isInteger(c) || !dir) {
      return { ok: false, error: `${def.name} 坐标或朝向无效` };
    }
    const ship = { id: def.id, name: def.name, len: def.len, r, c, dir };
    const cells = shipCells(ship);
    for (const [cr, cc] of cells) {
      if (!inBounds(cr, cc)) return { ok: false, error: `${def.name} 超出 8×8 海图范围` };
      if (occ[cr][cc]) return { ok: false, error: `${def.name} 与其他舰船重叠` };
      occ[cr][cc] = def.id;
    }
    normalized.push(ship);
  }
  return { ok: true, ships: normalized, grid: occ };
}

export function randomFleet(rng = Math.random) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const occ = Array.from({ length: SIZE }, () => Array(SIZE).fill(false));
    const placed = [];
    let ok = true;
    for (const def of FLEET) {
      const candidates = [];
      for (let r = 0; r < SIZE; r++) {
        for (let c = 0; c < SIZE; c++) {
          for (const dir of ["h", "v"]) {
            const dr = dir === "v" ? 1 : 0;
            const dc = dir === "v" ? 0 : 1;
            const er = r + dr * (def.len - 1);
            const ec = c + dc * (def.len - 1);
            if (er >= SIZE || ec >= SIZE) continue;
            let free = true;
            for (let k = 0; k < def.len; k++) {
              if (occ[r + dr * k][c + dc * k]) { free = false; break; }
            }
            if (free) candidates.push({ id: def.id, name: def.name, len: def.len, r, c, dir });
          }
        }
      }
      if (!candidates.length) { ok = false; break; }
      const pick = candidates[Math.floor(rng() * candidates.length)];
      for (const [cr, cc] of shipCells(pick)) occ[cr][cc] = true;
      placed.push(pick);
    }
    if (ok && placed.length === FLEET.length) return placed;
  }
  // 确定性兜底排阵
  return FLEET.map((def, idx) => ({ id: def.id, name: def.name, len: def.len, r: idx, c: 0, dir: "h" }));
}

export function sunkShipList(fleet, shotGrid) {
  const sunk = [];
  for (const ship of fleet || []) {
    const cells = shipCells(ship);
    if (cells.every(([r, c]) => shotGrid[r][c] === SHOT_HIT || shotGrid[r][c] === SHOT_SUNK)) {
      sunk.push({ ...ship, cells });
    }
  }
  return sunk;
}

export function remainingFleetDefs(fleet, shotGrid) {
  const sunkIds = new Set(sunkShipList(fleet, shotGrid).map((s) => s.id));
  return FLEET.filter((f) => !sunkIds.has(f.id));
}

export function applyShot(targetFleet, shotGrid, r, c) {
  if (!inBounds(r, c)) return { ok: false, error: "炮击坐标超出海图范围" };
  if (shotGrid[r][c] !== SHOT_NONE) return { ok: false, error: "该海域已经炮击过了" };

  let hitShip = null;
  for (const ship of targetFleet) {
    const cells = shipCells(ship);
    if (cells.some(([sr, sc]) => sr === r && sc === c)) {
      hitShip = { ...ship, cells };
      break;
    }
  }

  if (!hitShip) {
    shotGrid[r][c] = SHOT_MISS;
    return {
      ok: true,
      hit: false,
      sunkShip: null,
      allSunk: false,
      cellState: SHOT_MISS
    };
  }

  shotGrid[r][c] = SHOT_HIT;
  const nowSunk = hitShip.cells.every(([sr, sc]) => shotGrid[sr][sc] === SHOT_HIT || shotGrid[sr][sc] === SHOT_SUNK);
  if (nowSunk) {
    for (const [sr, sc] of hitShip.cells) shotGrid[sr][sc] = SHOT_SUNK;
  }

  let totalHit = 0;
  for (let rr = 0; rr < SIZE; rr++) {
    for (let cc = 0; cc < SIZE; cc++) {
      if (shotGrid[rr][cc] === SHOT_HIT || shotGrid[rr][cc] === SHOT_SUNK) totalHit++;
    }
  }
  const allSunk = totalHit >= TOTAL_HULL;

  return {
    ok: true,
    hit: true,
    sunkShip: nowSunk ? hitShip : null,
    allSunk,
    cellState: nowSunk ? SHOT_SUNK : SHOT_HIT
  };
}

// 严格信息隔离：对局进行中绝不泄露对方未沉没舰船的坐标
export function publicTargetView(targetFleet, shotGrid, revealAll = false) {
  const sunk = sunkShipList(targetFleet, shotGrid);
  const sunkIds = new Set(sunk.map((s) => s.id));
  const remainingDefs = FLEET.filter((f) => !sunkIds.has(f.id));
  return {
    shots: cloneShotGrid(shotGrid),
    sunkShips: sunk,
    remainingIds: remainingDefs.map((f) => f.id),
    remainingCount: remainingDefs.length,
    fleet: revealAll ? (targetFleet || []).map((s) => ({ ...s, cells: shipCells(s) })) : null
  };
}

// ===== 三档零偷看 AI（仅读取可见炮击格 shotGrid 与未沉没船型列表）=====

function activeHitCells(shotGrid) {
  const hits = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (shotGrid[r][c] === SHOT_HIT) hits.push([r, c]);
    }
  }
  return hits;
}

function unshotCells(shotGrid) {
  const out = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (shotGrid[r][c] === SHOT_NONE) out.push([r, c]);
    }
  }
  return out;
}

function bayesianHeatmap(shotGrid, remDefs) {
  const weights = Array.from({ length: SIZE }, () => Array(SIZE).fill(0));
  const hits = activeHitCells(shotGrid);
  const hasHits = hits.length > 0;
  const defs = remDefs && remDefs.length ? remDefs : FLEET;

  for (const def of defs) {
    const len = def.len;
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        for (const dir of ["h", "v"]) {
          const dr = dir === "v" ? 1 : 0;
          const dc = dir === "v" ? 0 : 1;
          const er = r + dr * (len - 1);
          const ec = c + dc * (len - 1);
          if (er >= SIZE || ec >= SIZE) continue;
          let blocked = false;
          let overlapHits = 0;
          for (let k = 0; k < len; k++) {
            const v = shotGrid[r + dr * k][c + dc * k];
            if (v === SHOT_MISS || v === SHOT_SUNK) { blocked = true; break; }
            if (v === SHOT_HIT) overlapHits++;
          }
          if (blocked) continue;
          if (hasHits && overlapHits === 0) continue;
          const bonus = hasHits ? (1 + overlapHits * overlapHits * 18) : 1;
          for (let k = 0; k < len; k++) {
            const rr = r + dr * k;
            const cc = c + dc * k;
            if (shotGrid[rr][cc] === SHOT_NONE) weights[rr][cc] += bonus;
          }
        }
      }
    }
  }
  return weights;
}

export function aiChooseShot(shotGrid, remDefs, level = "normal", rng = Math.random) {
  const open = unshotCells(shotGrid);
  if (!open.length) return null;
  const lv = String(level || "normal").toLowerCase();
  const hits = activeHitCells(shotGrid);
  const orth = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  // 新手档：偶尔追击相邻命中格，其余随机扫海
  if (lv === "easy") {
    if (hits.length && rng() < 0.5) {
      const adj = [];
      for (const [hr, hc] of hits) {
        for (const [dr, dc] of orth) {
          const nr = hr + dr, nc = hc + dc;
          if (inBounds(nr, nc) && shotGrid[nr][nc] === SHOT_NONE) adj.push([nr, nc]);
        }
      }
      if (adj.length) {
        const pick = adj[Math.floor(rng() * adj.length)];
        return { r: pick[0], c: pick[1] };
      }
    }
    const pick = open[Math.floor(rng() * open.length)];
    return { r: pick[0], c: pick[1] };
  }

  // 普通档：猎杀-追击状态机（连线追踪 + 棋盘奇偶搜海）
  if (lv === "normal") {
    if (hits.length) {
      // 若已有同行或同列连续命中，优先沿轴线两端补射
      const lineTargets = [];
      if (hits.length >= 2) {
        for (let i = 0; i < hits.length; i++) {
          for (let j = i + 1; j < hits.length; j++) {
            const [r1, c1] = hits[i], [r2, c2] = hits[j];
            if (r1 === r2 && Math.abs(c1 - c2) === 1) {
              const minC = Math.min(c1, c2), maxC = Math.max(c1, c2);
              if (inBounds(r1, minC - 1) && shotGrid[r1][minC - 1] === SHOT_NONE) lineTargets.push([r1, minC - 1]);
              if (inBounds(r1, maxC + 1) && shotGrid[r1][maxC + 1] === SHOT_NONE) lineTargets.push([r1, maxC + 1]);
            }
            if (c1 === c2 && Math.abs(r1 - r2) === 1) {
              const minR = Math.min(r1, r2), maxR = Math.max(r1, r2);
              if (inBounds(minR - 1, c1) && shotGrid[minR - 1][c1] === SHOT_NONE) lineTargets.push([minR - 1, c1]);
              if (inBounds(maxR + 1, c1) && shotGrid[maxR + 1][c1] === SHOT_NONE) lineTargets.push([maxR + 1, c1]);
            }
          }
        }
      }
      if (lineTargets.length) {
        const pick = lineTargets[Math.floor(rng() * lineTargets.length)];
        return { r: pick[0], c: pick[1] };
      }
      const adj = [];
      for (const [hr, hc] of hits) {
        for (const [dr, dc] of orth) {
          const nr = hr + dr, nc = hc + dc;
          if (inBounds(nr, nc) && shotGrid[nr][nc] === SHOT_NONE) adj.push([nr, nc]);
        }
      }
      if (adj.length) {
        const pick = adj[Math.floor(rng() * adj.length)];
        return { r: pick[0], c: pick[1] };
      }
    }
    const parity = open.filter(([r, c]) => (r + c) % 2 === 0);
    const pool = parity.length ? parity : open;
    const pick = pool[Math.floor(rng() * pool.length)];
    return { r: pick[0], c: pick[1] };
  }

  // 困难档：贝叶斯概率密度热力图（枚举所有合法剩余船型落位求和）
  const weights = bayesianHeatmap(shotGrid, remDefs);
  let bestVal = -1;
  let bestCells = [];
  for (const [r, c] of open) {
    const w = weights[r][c];
    if (w > bestVal) {
      bestVal = w;
      bestCells = [[r, c]];
    } else if (w === bestVal) {
      bestCells.push([r, c]);
    }
  }
  // 若局部命中导致热力图全 0（多艘粘连受损），退化为所有未沉没命中邻格
  if (bestVal <= 0 && hits.length) {
    const adj = [];
    for (const [hr, hc] of hits) {
      for (const [dr, dc] of orth) {
        const nr = hr + dr, nc = hc + dc;
        if (inBounds(nr, nc) && shotGrid[nr][nc] === SHOT_NONE) adj.push([nr, nc]);
      }
    }
    if (adj.length) bestCells = adj;
  }
  const pick = bestCells[Math.floor(rng() * bestCells.length)];
  return { r: pick[0], c: pick[1] };
}
