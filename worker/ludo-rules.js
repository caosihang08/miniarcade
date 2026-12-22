// 老北京飞行棋：纯规则与棋盘几何（无 Cloudflare 依赖，便于单测）
// 棋盘沿用传统飞行棋的 15×15 十字形：52 格外圈 + 4×5 格归家道 + 中央 3×3「地道」。
// 与原版的差别只有形式：飞机 → 大一大二大三四大运 chunks，远途飞行 → 大运重卡直达。

export const FACTIONS = [
  { key: "qinghua", name: "清华", color: "#7b3fb5", light: "#c9a6e8", dark: "#4a1d78", years: ["大一", "大二", "大三", "大四"] },
  { key: "beida", name: "北大", color: "#b51f2e", light: "#ef9aa2", dark: "#721018", years: ["大一", "大二", "大三", "大四"] },
  { key: "renda", name: "人大", color: "#1f5eb5", light: "#93bdf0", dark: "#123a73", years: ["大一", "大二", "大三", "大四"] },
  { key: "beili", name: "北理", color: "#1f8a5b", light: "#8bd7b4", dark: "#125437", years: ["大一", "大二", "大三", "大四"] }
];

// 外圈 52 格，顺序从清华起飞点顺时针
export const TRACK = [
  [6, 1], [6, 2], [6, 3], [6, 4], [6, 5],
  [5, 6], [4, 6], [3, 6], [2, 6], [1, 6], [0, 6],
  [0, 7], [0, 8],
  [1, 8], [2, 8], [3, 8], [4, 8], [5, 8],
  [6, 9], [6, 10], [6, 11], [6, 12], [6, 13], [6, 14],
  [7, 14], [8, 14],
  [8, 13], [8, 12], [8, 11], [8, 10], [8, 9],
  [9, 8], [10, 8], [11, 8], [12, 8], [13, 8], [14, 8],
  [14, 7], [14, 6],
  [13, 6], [12, 6], [11, 6], [10, 6], [9, 6],
  [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  [7, 0], [6, 0]
];

// 四家起飞点（外圈索引）、转入归家道的格子、归家道 5 格、营地 4 个位置
export const STARTS = [0, 13, 26, 39];
// 转入归家道的格子必须是"外圈臂端中点"（与归家道首格相邻，且距起飞点恰 50 步），
// 四家完全对称。清华是 [7,0] = TRACK[50]；写成 48 会让清华少走 2 步，
// 而且 48 恰好是清华本方色，停在上面会白跳 4 格直接进归家道。
export const ENTRIES = [50, 11, 24, 37];
export const LANES = [
  [[7, 1], [7, 2], [7, 3], [7, 4], [7, 5]],
  [[1, 7], [2, 7], [3, 7], [4, 7], [5, 7]],
  [[7, 13], [7, 12], [7, 11], [7, 10], [7, 9]],
  [[13, 7], [12, 7], [11, 7], [10, 7], [9, 7]]
];
export const BASES = [
  [[1, 1], [1, 4], [4, 1], [4, 4]],
  [[1, 10], [1, 13], [4, 10], [4, 13]],
  [[10, 10], [10, 13], [13, 10], [13, 13]],
  [[10, 1], [10, 4], [13, 1], [13, 4]]
];
export const CENTER = [7, 7];
export const LANE_LEN = 5;

// 外圈每 4 格换一种颜色，与四家起飞点（0/13/26/39 → 余数 0/1/2/3）对应
export const cellColor = (idx) => ((idx % 4) + 4) % 4;

// 大运站台：每家一个专属同色格，落上去直接开 12 格（替代传统飞行捷径）
export const TRUCK_CELLS = STARTS.map((s) => (s + 8) % TRACK.length);

// 校门口：营地与本方起飞点之间额外的一格，四家按 4 折旋转对称各有一个。
// 它不在外圈航路上，别家棋子既走不到这里，也吃不到停在这里的棋子；
// 掷 6 出动的大运先停在校门口（不会被"刚出门就撞回营地"），
// 下一次掷出任意点数都能上路，第 1 步落在本方起飞点。
export const GATES = [[5, 1], [1, 9], [9, 13], [13, 5]];

export const posKey = (pos) => (pos && pos.z) ? `${pos.z}:${pos.i === undefined ? "" : pos.i}` : "base:0";
export const sameCell = (a, b) => !!a && !!b && a.z === b.z && a.i === b.i;

export function clonePos(p) {
  if (!p) return { z: "base", i: 0 };
  return { z: p.z, i: p.i === undefined ? 0 : p.i };
}

// 单个棋子前进 steps 步，返回终点与途中事件。
// jump=true 时允许同色跳 4 / 大运直达 12；连锁触发的第二步不再重复跳，避免无限连跳。
export function stepPiece(pos, color, steps, jump = true) {
  let p = clonePos(pos);
  const events = [];
  let left = Math.max(0, Math.floor(steps));

  if (p.z === "base") return { pos: p, events };

  while (left > 0) {
    if (p.z === "gate") {
      // 出校门：第 1 步落在本方起飞点，之后沿外圈继续
      p = { z: "track", i: STARTS[color] };
      left--;
    } else if (p.z === "track") {
      if (p.i === ENTRIES[color]) {
        p = { z: "lane", i: 0 };
        events.push({ t: "lane", color });
      } else {
        p = { z: "track", i: (p.i + 1) % TRACK.length };
      }
      left--;
    } else if (p.z === "lane") {
      const need = LANE_LEN - p.i;           // 再走几步进地道
      if (left >= need) {
        p = { z: "home" };
        left -= need;
        events.push({ t: "home", color });
      } else {
        p = { z: "lane", i: p.i + left };
        left = 0;
      }
    } else {
      break;                                  // 已进地道，不再移动
    }
  }

  // 进地道必须是精确点数：超出部分按原路回弹
  if (events.some((e) => e.t === "home") && p.z === "home" && left > 0) {
    p = { z: "lane", i: Math.max(0, LANE_LEN - left) };
    events.push({ t: "bounce", color });
  }

  if (jump && p.z === "track") {
    if (p.i === TRUCK_CELLS[color]) {
      const from = p.i;
      const truck = stepPiece(p, color, 12, false);
      p = truck.pos;
      events.push({ t: "truck", color, from, to: p.i === undefined ? -1 : p.i });
    } else if (cellColor(p.i) === color) {
      // 距离自家归家道入口不足 4 格时不触发 +4 跳（否则会越过入口直接蹦进归家道）
      const distToEntry = (ENTRIES[color] - p.i + TRACK.length) % TRACK.length;
      if (distToEntry >= 4) {
        const hop = stepPiece(p, color, 4, false);
        p = hop.pos;
        events.push({ t: "jump", color });
      }
    }
  }
  return { pos: p, events };
}

// 归家道与营地坐标依赖阵营
export function coordFor(pos, color) {
  if (!pos) return null;
  if (pos.z === "track") return TRACK[pos.i] || null;
  if (pos.z === "lane") return LANES[color]?.[pos.i] || null;
  if (pos.z === "base") return BASES[color]?.[pos.i] || null;
  if (pos.z === "gate") return GATES[color] || null;
  if (pos.z === "home") return CENTER;
  return null;
}

// 排序进度：已进地道 > 归家道 > 外圈 > 校门口 > 营地
export function progressOf(piece, color) {
  if (!piece) return -1;
  if (piece.z === "home") return 1000;
  if (piece.z === "lane") return 100 + piece.i;
  if (piece.z === "track") return ((piece.i - STARTS[color] + TRACK.length) % TRACK.length) + 10;
  if (piece.z === "gate") return 5;
  return 0;
}

export function factionOfSeat(seat, seatedSeats) {
  const idx = seatedSeats.indexOf(seat);
  return idx < 0 ? 0 : idx;
}

// 进地道后在地道里展示几个回合，再收回营地（前端按这个值判断）
export const HOME_SHOW_TURNS = 1;

export function boardInfo() {
  return { track: TRACK, starts: STARTS, entries: ENTRIES, lanes: LANES, bases: BASES,
    center: CENTER, truckCells: TRUCK_CELLS, gates: GATES, factions: FACTIONS,
    laneLen: LANE_LEN, homeShowTurns: HOME_SHOW_TURNS };
}
