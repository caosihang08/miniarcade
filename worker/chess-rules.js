// 中国象棋规则引擎：纯函数、无副作用、不依赖 Durable Object / D1 / 任何全局状态。
// 服务端（ChessRoom）、复盘、挑战书、AI 评估都只读复用这一份实现，不另写一套判定。
//
// 棋盘：10 行 × 9 列。行 0 是黑方底线（屏幕上方），行 9 是红方底线（屏幕下方）；列 0 在左。
// 棋子：{ type: "K"|"A"|"B"|"N"|"R"|"C"|"P", side: "r"|"b" }；空位是 null。棋子对象视为不可变值。
// FEN：红方大写、黑方小写；轮走方 w = 红（先手）、b = 黑。
//
// 导出签名（阶段 D / C 直接复用）：
//   INIT_FEN                                            初始局面 FEN 字符串
//   RED / BLACK / ROWS / COLS                           常量
//   other(side)                                         换边
//   fenToBoard(fen)                                     → board（10×9）
//   parseFen(fen)                                       → { board, turn, halfmove, fullmove }
//   boardToFen(board, turn = RED)                       → 完整 FEN（"… w - - 0 1"）
//   positionKey(board, turn = RED)                      → 局面哈希键（摆法 + 轮走方），重复局面判定用
//   positionEntry(board, turn)                          → { key, turn, inCheck }，直接喂给 repetitionVerdict
//   pseudoMoves(board, side, from = null)               → 不考虑自己被将的全部走法
//   legalMoves(board, side, from = null)                → 合法走法（走完后自己不被将、白脸将不成立）
//   legalMovesFrom(board, r, c)                         → 某格的合法走法
//   findLegalMove(board, side, from, to)                → 服务端校验单步走法：合法返回 move，否则 null
//   inCheck(board, side)                                → side 是否正被将军（含白脸将；缺将按"不合法"返回 true）
//   isCheckmate(board, side)                            → 被将死
//   isStalemate(board, side)                            → 困毙（没被将但无子可动；象棋规则里困毙判负）
//   outcome(board, turn)                                → { over, winner, reason: "checkmate"|"stalemate"|"" }
//   applyMove(board, move)                              → 新棋盘（不改入参）
//   notation(board, move)                               → 中文记谱（board 必须是走这步之前的局面）
//   repetitionVerdict(history, opts)                    → 三次重复 / 长将判定
//
// move 结构：{ from: {r, c}, to: {r, c}, piece, captured }（captured 为 null 表示不吃子）。

export const INIT_FEN = "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1";
export const RED = "r";
export const BLACK = "b";
export const ROWS = 10;
export const COLS = 9;

const TYPES = new Set(["K", "A", "B", "N", "R", "C", "P"]);
const DIRS = [[-1, 0], [1, 0], [0, -1], [0, 1]];

// 马：从「目标格」反推可能的马位与其马腿（相对目标格的偏移）
const KNIGHT_FROM = [
  [-2, -1, -1, -1], [-2, 1, -1, 1],
  [2, -1, 1, -1], [2, 1, 1, 1],
  [-1, -2, -1, -1], [-1, 2, -1, 1],
  [1, -2, 1, -1], [1, 2, 1, 1]
];
// 马：从「马位」出发的 8 个落点与其马腿（相对马位的偏移）
const KNIGHT_STEPS = [
  [-2, -1, -1, 0], [-2, 1, -1, 0],
  [2, -1, 1, 0], [2, 1, 1, 0],
  [-1, -2, 0, -1], [1, -2, 0, -1],
  [-1, 2, 0, 1], [1, 2, 0, 1]
];

// 记谱用字：红黑按传统区分
const RED_NAMES = { K: "帅", A: "仕", B: "相", N: "傌", R: "俥", C: "炮", P: "兵" };
const BLACK_NAMES = { K: "将", A: "士", B: "象", N: "馬", R: "車", C: "砲", P: "卒" };
const RED_NUM = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

export function other(side) {
  return side === BLACK ? RED : BLACK;
}

function inside(r, c) {
  return r >= 0 && r < ROWS && c >= 0 && c < COLS;
}

// 九宫：红方行 7..9、黑方行 0..2，列 3..5
function inPalace(side, r, c) {
  if (c < 3 || c > 5) return false;
  return side === RED ? r >= 7 && r <= 9 : r >= 0 && r <= 2;
}

// 己方半场（象不能过河）
function ownHalf(side, r) {
  return side === RED ? r >= 5 : r <= 4;
}

// 是否已过河（过河兵才能横走）
function crossedRiver(side, r) {
  return side === RED ? r <= 4 : r >= 5;
}

// ===== FEN =====
export function parseFen(fen) {
  const parts = String(fen || "").trim().split(/\s+/);
  const rows = String(parts[0] || "").split("/");
  if (rows.length !== ROWS) throw new Error("FEN 行数不是 " + ROWS);
  const board = [];
  for (const row of rows) {
    const line = [];
    for (const ch of row) {
      if (ch >= "1" && ch <= "9") {
        const n = Number(ch);
        for (let i = 0; i < n; i++) line.push(null);
        continue;
      }
      const type = ch.toUpperCase();
      if (!TYPES.has(type)) throw new Error("FEN 含未知棋子：" + ch);
      line.push({ type, side: ch === type ? RED : BLACK });
    }
    if (line.length !== COLS) throw new Error("FEN 列数不是 " + COLS + "：" + row);
    board.push(line);
  }
  return {
    board,
    turn: parts[1] === "b" ? BLACK : RED,
    halfmove: Number(parts[4]) || 0,
    fullmove: Number(parts[5]) || 1
  };
}

export function fenToBoard(fen) {
  return parseFen(fen).board;
}

function placement(board) {
  return board.map((row) => {
    let out = "";
    let gap = 0;
    for (const cell of row) {
      if (!cell) { gap++; continue; }
      if (gap) { out += String(gap); gap = 0; }
      out += cell.side === RED ? cell.type : cell.type.toLowerCase();
    }
    if (gap) out += String(gap);
    return out;
  }).join("/");
}

export function boardToFen(board, turn = RED) {
  return `${placement(board)} ${turn === BLACK ? "b" : "w"} - - 0 1`;
}

// 局面哈希键：摆法 + 轮走方（重复局面只看这两项，不看步数）
export function positionKey(board, turn = RED) {
  return `${placement(board)} ${turn === BLACK ? "b" : "w"}`;
}

export function positionEntry(board, turn) {
  return { key: positionKey(board, turn), turn, inCheck: inCheck(board, turn) };
}

// ===== 走法生成 =====
function mkMove(board, r, c, tr, tc) {
  return {
    from: { r, c },
    to: { r: tr, c: tc },
    piece: board[r][c],
    captured: board[tr][tc] || null
  };
}

// 落点可走（不是己方子）才加入；返回落点是否为空（供直线滑行判断是否继续）
function tryPush(board, r, c, tr, tc, out) {
  const target = board[tr][tc];
  if (target && target.side === board[r][c].side) return false;
  out.push(mkMove(board, r, c, tr, tc));
  return !target;
}

function genKing(board, r, c, out) {
  const side = board[r][c].side;
  for (const [dr, dc] of DIRS) {
    const tr = r + dr;
    const tc = c + dc;
    if (!inside(tr, tc) || !inPalace(side, tr, tc)) continue;
    tryPush(board, r, c, tr, tc, out);
  }
}

function genAdvisor(board, r, c, out) {
  const side = board[r][c].side;
  for (const [dr, dc] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    const tr = r + dr;
    const tc = c + dc;
    if (!inside(tr, tc) || !inPalace(side, tr, tc)) continue;
    tryPush(board, r, c, tr, tc, out);
  }
}

function genBishop(board, r, c, out) {
  const side = board[r][c].side;
  for (const [dr, dc] of [[-2, -2], [-2, 2], [2, -2], [2, 2]]) {
    const tr = r + dr;
    const tc = c + dc;
    if (!inside(tr, tc) || !ownHalf(side, tr)) continue;   // 象不过河
    if (board[r + dr / 2][c + dc / 2]) continue;           // 塞象眼
    tryPush(board, r, c, tr, tc, out);
  }
}

function genKnight(board, r, c, out) {
  for (const [dr, dc, lr, lc] of KNIGHT_STEPS) {
    const tr = r + dr;
    const tc = c + dc;
    if (!inside(tr, tc)) continue;
    if (board[r + lr][c + lc]) continue;                   // 蹩马腿
    tryPush(board, r, c, tr, tc, out);
  }
}

function genRook(board, r, c, out) {
  for (const [dr, dc] of DIRS) {
    let tr = r + dr;
    let tc = c + dc;
    while (inside(tr, tc)) {
      if (!tryPush(board, r, c, tr, tc, out)) break;       // 遇子即止（敌子可吃）
      tr += dr;
      tc += dc;
    }
  }
}

function genCannon(board, r, c, out) {
  const side = board[r][c].side;
  for (const [dr, dc] of DIRS) {
    let tr = r + dr;
    let tc = c + dc;
    // 不吃子：与车一样滑行，遇到第一个子就停
    while (inside(tr, tc) && !board[tr][tc]) {
      out.push(mkMove(board, r, c, tr, tc));
      tr += dr;
      tc += dc;
    }
    if (!inside(tr, tc)) continue;
    // 翻山吃子：越过炮架，恰好隔一个子才能吃
    tr += dr;
    tc += dc;
    while (inside(tr, tc) && !board[tr][tc]) { tr += dr; tc += dc; }
    if (!inside(tr, tc)) continue;
    const target = board[tr][tc];
    if (target.side !== side) out.push(mkMove(board, r, c, tr, tc));
  }
}

function genPawn(board, r, c, out) {
  const side = board[r][c].side;
  const fwd = side === RED ? -1 : 1;
  const tr = r + fwd;
  if (inside(tr, c)) tryPush(board, r, c, tr, c, out);
  if (!crossedRiver(side, r)) return;                     // 未过河只能前进
  for (const dc of [-1, 1]) {
    const tc = c + dc;
    if (!inside(r, tc)) continue;
    tryPush(board, r, c, r, tc, out);
  }
}

const GEN = { K: genKing, A: genAdvisor, B: genBishop, N: genKnight, R: genRook, C: genCannon, P: genPawn };

// 不考虑"自己被将"的全部走法；from 传入 {r, c} 时只生成该格的走法
export function pseudoMoves(board, side, from = null) {
  const out = [];
  if (from) {
    const p = board[from.r] && board[from.r][from.c];
    if (!p || p.side !== side) return out;
    GEN[p.type](board, from.r, from.c, out);
    return out;
  }
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const p = board[r][c];
      if (p && p.side === side) GEN[p.type](board, r, c, out);
    }
  }
  return out;
}

// ===== 将军判定 =====
function findKing(board, side) {
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const p = board[r][c];
      if (p && p.type === "K" && p.side === side) return { r, c };
    }
  }
  return null;
}

// 白脸将：将帅同列且中间无任何子
function kingsFacing(board) {
  const rk = findKing(board, RED);
  const bk = findKing(board, BLACK);
  if (!rk || !bk || rk.c !== bk.c) return false;
  for (let r = Math.min(rk.r, bk.r) + 1; r < Math.max(rk.r, bk.r); r++) {
    if (board[r][rk.c]) return false;
  }
  return true;
}

function pawnAttacks(side, pr, pc, r, c) {
  const fwd = side === RED ? -1 : 1;
  if (pr + fwd === r && pc === c) return true;
  return crossedRiver(side, pr) && pr === r && Math.abs(pc - c) === 1;
}

// (r, c) 是否被 bySide 攻击（只读扫描，不生成走法，AI 搜索里够快）
function isAttacked(board, r, c, bySide) {
  for (const [dr, dc] of DIRS) {
    let tr = r + dr;
    let tc = c + dc;
    let screen = 0;
    while (inside(tr, tc)) {
      const p = board[tr][tc];
      if (p) {
        if (screen === 0) {
          if (p.side === bySide) {
            if (p.type === "R") return true;
            if (p.type === "K" && Math.abs(tr - r) + Math.abs(tc - c) === 1) return true;
            if (p.type === "P" && pawnAttacks(bySide, tr, tc, r, c)) return true;
          }
          screen = 1;
        } else {
          if (p.side === bySide && p.type === "C") return true;   // 炮：隔恰好一子
          break;
        }
      }
      tr += dr;
      tc += dc;
    }
  }
  for (const [sr, sc, lr, lc] of KNIGHT_FROM) {
    const nr = r + sr;
    const nc = c + sc;
    if (!inside(nr, nc)) continue;
    const p = board[nr][nc];
    if (!p || p.side !== bySide || p.type !== "N") continue;
    if (board[r + lr][c + lc]) continue;                   // 蹩马腿
    return true;
  }
  for (const [dr, dc] of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    const nr = r + dr;
    const nc = c + dc;
    if (!inside(nr, nc) || !inPalace(bySide, nr, nc) || !inPalace(bySide, r, c)) continue;
    const p = board[nr][nc];
    if (p && p.side === bySide && p.type === "A") return true;
  }
  for (const [dr, dc] of [[-2, -2], [-2, 2], [2, -2], [2, 2]]) {
    const nr = r + dr;
    const nc = c + dc;
    if (!inside(nr, nc) || !ownHalf(bySide, nr) || !ownHalf(bySide, r)) continue;
    if (board[r + dr / 2][c + dc / 2]) continue;           // 塞象眼
    const p = board[nr][nc];
    if (p && p.side === bySide && p.type === "B") return true;
  }
  return false;
}

// side 是否正被将军（含白脸将）。缺将的局面本身不合法，一律返回 true。
export function inCheck(board, side) {
  const king = findKing(board, side);
  if (!king) return true;
  if (kingsFacing(board)) return true;
  return isAttacked(board, king.r, king.c, other(side));
}

// ===== 走子 =====
export function applyMove(board, move) {
  const from = move && move.from;
  const to = move && move.to;
  if (!from || !to || !inside(from.r, from.c) || !inside(to.r, to.c)) {
    throw new Error("走法越界");
  }
  if (!board[from.r][from.c]) throw new Error("起点没有棋子");
  const next = board.map((row) => row.slice());
  next[to.r][to.c] = next[from.r][from.c];
  next[from.r][from.c] = null;
  return next;
}

// 合法走法：走完之后自己不被将（白脸将也算被将）
export function legalMoves(board, side, from = null) {
  const out = [];
  for (const m of pseudoMoves(board, side, from)) {
    if (!inCheck(applyMove(board, m), side)) out.push(m);
  }
  return out;
}

export function legalMovesFrom(board, r, c) {
  const p = board[r] && board[r][c];
  if (!p) return [];
  return legalMoves(board, p.side, { r, c });
}

// 服务端校验单步走法：合法返回完整 move（含 captured），否则 null
export function findLegalMove(board, side, from, to) {
  if (!from || !to || !inside(from.r, from.c) || !inside(to.r, to.c)) return null;
  for (const m of legalMoves(board, side, { r: from.r, c: from.c })) {
    if (m.to.r === to.r && m.to.c === to.c) return m;
  }
  return null;
}

// ===== 终局 =====
export function isCheckmate(board, side) {
  return inCheck(board, side) && legalMoves(board, side).length === 0;
}

// 困毙：没被将军但无子可动。象棋规则里困毙判负（不是和棋）。
export function isStalemate(board, side) {
  return !inCheck(board, side) && legalMoves(board, side).length === 0;
}

export function outcome(board, turn) {
  if (legalMoves(board, turn).length) return { over: false, winner: null, reason: "" };
  return {
    over: true,
    winner: other(turn),
    reason: inCheck(board, turn) ? "checkmate" : "stalemate"
  };
}

// ===== 中文记谱 =====
// 红方：帅仕相傌俥炮兵 + 中文数字（一…九），从红方右手数起（列 8 = 一）
// 黑方：将士象馬車砲卒 + 阿拉伯数字（1…9），从黑方右手数起（列 0 = 1）
function disambiguate(board, piece, from) {
  const rows = [];
  for (let r = 0; r < ROWS; r++) {
    const p = board[r][from.c];
    if (p && p.side === piece.side && p.type === piece.type) rows.push(r);
  }
  if (rows.length < 2) return "";
  rows.sort((a, b) => (piece.side === RED ? a - b : b - a));   // 前 = 更靠近对方底线
  const idx = rows.indexOf(from.r);
  if (rows.length === 2) return idx === 0 ? "前" : "后";
  if (rows.length === 3) return ["前", "中", "后"][idx];
  return ["一", "二", "三", "四", "五"][idx] || "";
}

export function notation(board, move) {
  const from = move && move.from;
  const to = move && move.to;
  if (!from || !to) return "";
  const piece = board[from.r] && board[from.r][from.c];
  if (!piece) return "";
  const side = piece.side;
  const name = (side === RED ? RED_NAMES : BLACK_NAMES)[piece.type];
  const num = (n) => (side === RED ? RED_NUM[n] : String(n));
  const fileOf = (c) => (side === RED ? COLS - c : c + 1);
  const prefix = disambiguate(board, piece, from);

  // 马 / 象 / 士 斜走：只有进 / 退，第四字是落点的纵线
  // 车 / 炮 / 兵 / 将 直走：同列是进 / 退（第四字是步数），换列是平（第四字是落点纵线）
  const diagonal = piece.type === "N" || piece.type === "B" || piece.type === "A";
  let action = "平";
  let target = num(fileOf(to.c));
  if (diagonal || to.c === from.c) {
    const forward = side === RED ? to.r < from.r : to.r > from.r;
    action = forward ? "进" : "退";
    target = diagonal ? num(fileOf(to.c)) : num(Math.abs(to.r - from.r));
  }
  // 同一纵线有多个同种棋子时，前 / 中 / 后（或一二三四五）顶替原来的纵线序号
  const head = prefix ? `${prefix}${name}` : `${name}${num(fileOf(from.c))}`;
  return `${head}${action}${target}`;
}

// ===== 三次重复局面 + 长将判负 =====
// history：按时间顺序排列的局面记录 [{ key, turn, inCheck }]（含初始局面，最后一项是当前局面）。
//   key     = positionKey(board, turn)
//   turn    = 该局面轮到谁走
//   inCheck = 该局面里轮走方是否正被将军
// 当前局面第 threshold（默认 3）次出现时回看 [首次出现, 当前] 之间的每一步：
//   走子方是 history[j].turn，这一步是否照将看 history[j+1].inCheck。
//   只有一方"每一步都照将"（长将）→ 判长将方负；双方都长将或都没长将 → 判和。
export function repetitionVerdict(history, opts = {}) {
  const threshold = Number(opts && opts.threshold) || 3;
  const list = Array.isArray(history) ? history : [];
  const result = { repeated: false, count: 0, verdict: "", loser: null, reason: "" };
  if (!list.length) return result;

  const key = String(list[list.length - 1].key || "");
  let first = -1;
  let count = 0;
  for (let i = 0; i < list.length; i++) {
    if (String(list[i].key || "") !== key) continue;
    if (first < 0) first = i;
    count++;
  }
  result.count = count;
  if (count < threshold || first < 0) return result;

  result.repeated = true;
  const last = list.length - 1;
  const allCheck = { [RED]: true, [BLACK]: true };
  const moved = { [RED]: false, [BLACK]: false };
  for (let j = first; j < last; j++) {
    const mover = list[j].turn === BLACK ? BLACK : RED;
    moved[mover] = true;
    if (!list[j + 1].inCheck) allCheck[mover] = false;
  }
  const redPerpetual = moved[RED] && allCheck[RED];
  const blackPerpetual = moved[BLACK] && allCheck[BLACK];
  if (redPerpetual && !blackPerpetual) {
    result.verdict = "loss";
    result.loser = RED;
    result.reason = "perpetual_check";
  } else if (blackPerpetual && !redPerpetual) {
    result.verdict = "loss";
    result.loser = BLACK;
    result.reason = "perpetual_check";
  } else {
    result.verdict = "draw";
    result.reason = "repetition";
  }
  return result;
}
