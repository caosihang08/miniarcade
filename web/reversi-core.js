// 黑白棋 / 奥赛罗（Reversi / Othello）权威规则与三档 AI 内核
// worker/reversi-rules.js 与 web/reversi-core.js 保持逐字节一致，零外部依赖。

export const SIZE = 8;
export const EMPTY = 0;
export const BLACK = 1;
export const WHITE = 2;
export const IDLE_MS = 10 * 60 * 1000;

const DIRS = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1],           [0, 1],
  [1, -1],  [1, 0],  [1, 1]
];

const CORNERS = [[0, 0], [0, 7], [7, 0], [7, 7]];

// 经典位置估值表（角位最高，邻角 X/C 位在角位为空时风险极高）
const WEIGHTS = [
  [100, -20,  12,   6,   6,  12, -20, 100],
  [-20, -40,  -4,  -2,  -2,  -4, -40, -20],
  [ 12,  -4,   4,   2,   2,   4,  -4,  12],
  [  6,  -2,   2,   1,   1,   2,  -2,   6],
  [  6,  -2,   2,   1,   1,   2,  -2,   6],
  [ 12,  -4,   4,   2,   2,   4,  -4,  12],
  [-20, -40,  -4,  -2,  -2,  -4, -40, -20],
  [100, -20,  12,   6,   6,  12, -20, 100]
];

const ADJ_CORNER = [
  { corner: [0, 0], cells: [[0, 1], [1, 0], [1, 1]] },
  { corner: [0, 7], cells: [[0, 6], [1, 7], [1, 6]] },
  { corner: [7, 0], cells: [[7, 1], [6, 0], [6, 1]] },
  { corner: [7, 7], cells: [[7, 6], [6, 7], [6, 6]] }
];

export function opponentOf(player) {
  return player === BLACK ? WHITE : BLACK;
}

export function createBoard() {
  const b = Array.from({ length: SIZE }, () => new Array(SIZE).fill(EMPTY));
  b[3][3] = WHITE;
  b[3][4] = BLACK;
  b[4][3] = BLACK;
  b[4][4] = WHITE;
  return b;
}

export function cloneBoard(board) {
  return board.map((row) => row.slice());
}

export function inBounds(r, c) {
  return Number.isInteger(r) && Number.isInteger(c) && r >= 0 && r < SIZE && c >= 0 && c < SIZE;
}

export function flipsFor(board, r, c, player) {
  if (!inBounds(r, c) || (player !== BLACK && player !== WHITE)) return [];
  if (board[r][c] !== EMPTY) return [];
  const opp = opponentOf(player);
  const flips = [];
  for (let d = 0; d < DIRS.length; d++) {
    const dr = DIRS[d][0];
    const dc = DIRS[d][1];
    let nr = r + dr;
    let nc = c + dc;
    const line = [];
    while (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && board[nr][nc] === opp) {
      line.push([nr, nc]);
      nr += dr;
      nc += dc;
    }
    if (line.length > 0 && nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && board[nr][nc] === player) {
      for (let i = 0; i < line.length; i++) flips.push(line[i]);
    }
  }
  return flips;
}

export function legalMoves(board, player) {
  const out = [];
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (board[r][c] !== EMPTY) continue;
      const flips = flipsFor(board, r, c, player);
      if (flips.length > 0) out.push({ r, c, flips });
    }
  }
  return out;
}

export function countDiscs(board) {
  let black = 0;
  let white = 0;
  let empty = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const v = board[r][c];
      if (v === BLACK) black++;
      else if (v === WHITE) white++;
      else empty++;
    }
  }
  return { black, white, empty };
}

export function cornersOwned(board, player) {
  let n = 0;
  for (let i = 0; i < CORNERS.length; i++) {
    if (board[CORNERS[i][0]][CORNERS[i][1]] === player) n++;
  }
  return n;
}

export function applyMove(board, r, c, player) {
  const flips = flipsFor(board, r, c, player);
  if (!flips.length) return { ok: false, error: "此处无法夹击翻子" };
  const next = cloneBoard(board);
  next[r][c] = player;
  for (let i = 0; i < flips.length; i++) {
    next[flips[i][0]][flips[i][1]] = player;
  }
  const opp = opponentOf(player);
  const oppMoves = legalMoves(next, opp);
  const counts = countDiscs(next);
  let nextTurn = opp;
  let passed = 0;
  let finished = false;
  let winner = 0;
  let reason = "";

  if (counts.empty === 0 || counts.black === 0 || counts.white === 0) {
    finished = true;
    reason = counts.black === 0 || counts.white === 0 ? "wipeout" : "full";
  } else if (oppMoves.length > 0) {
    nextTurn = opp;
  } else {
    const myMoves = legalMoves(next, player);
    if (myMoves.length > 0) {
      nextTurn = player;
      passed = opp;
    } else {
      finished = true;
      reason = "no_moves";
    }
  }

  if (finished) {
    nextTurn = 0;
    winner = counts.black > counts.white ? BLACK : counts.white > counts.black ? WHITE : 3;
  }

  return {
    ok: true,
    board: next,
    flips,
    counts,
    nextTurn,
    passed,
    finished,
    winner,
    reason
  };
}

export function packBoard(board) {
  let s = "";
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) s += String(board[r][c] || 0);
  }
  return s;
}

export function unpackBoard(str) {
  const b = Array.from({ length: SIZE }, () => new Array(SIZE).fill(EMPTY));
  const raw = String(str || "");
  if (raw.length !== SIZE * SIZE) return createBoard();
  for (let i = 0; i < SIZE * SIZE; i++) {
    const v = Number(raw[i]);
    b[(i / SIZE) | 0][i % SIZE] = v === BLACK || v === WHITE ? v : EMPTY;
  }
  return b;
}

// ===== 三档 AI 估值与 α-β 剪枝搜索 =====
function evaluate(board, me) {
  const opp = opponentOf(me);
  const counts = countDiscs(board);
  const myTotal = me === BLACK ? counts.black : counts.white;
  const oppTotal = me === BLACK ? counts.white : counts.black;
  if (counts.empty === 0 || myTotal === 0 || oppTotal === 0) {
    return (myTotal - oppTotal) * 500;
  }

  // 动态位置分：当某角已被我方占据时，该角相邻 C/X 位从负分转为正分
  let posScore = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const v = board[r][c];
      if (!v) continue;
      const w = WEIGHTS[r][c];
      posScore += v === me ? w : -w;
    }
  }
  for (let i = 0; i < ADJ_CORNER.length; i++) {
    const { corner, cells } = ADJ_CORNER[i];
    const owner = board[corner[0]][corner[1]];
    if (!owner) continue;
    for (let j = 0; j < cells.length; j++) {
      const [cr, cc] = cells[j];
      const v = board[cr][cc];
      if (!v) continue;
      // 抵消原负权重并给予占角方稳固加成
      const fix = -WEIGHTS[cr][cc] + 14;
      if (v === owner) posScore += owner === me ? fix : -fix;
    }
  }

  // 行动力与前沿子（前期少翻子、保行动力更优；终盘子数权重上升）
  const myMob = legalMoves(board, me).length;
  const oppMob = legalMoves(board, opp).length;
  const mobScore = (myMob - oppMob) * (counts.empty > 16 ? 14 : 7);

  let myFrontier = 0;
  let oppFrontier = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const v = board[r][c];
      if (!v) continue;
      let isFront = false;
      for (let d = 0; d < DIRS.length; d++) {
        const nr = r + DIRS[d][0];
        const nc = c + DIRS[d][1];
        if (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE && board[nr][nc] === EMPTY) {
          isFront = true;
          break;
        }
      }
      if (isFront) {
        if (v === me) myFrontier++;
        else oppFrontier++;
      }
    }
  }
  const frontScore = (oppFrontier - myFrontier) * (counts.empty > 14 ? 5 : 1);
  const discWeight = counts.empty <= 12 ? 12 : counts.empty <= 24 ? 2 : -1;
  return posScore + mobScore + frontScore + (myTotal - oppTotal) * discWeight;
}

function orderMoves(moves) {
  return moves.slice().sort((a, b) => (WEIGHTS[b.r][b.c] - WEIGHTS[a.r][a.c]) || (b.flips.length - a.flips.length));
}

function alphabeta(board, turn, me, depth, alpha, beta) {
  const counts = countDiscs(board);
  if (depth <= 0 || counts.empty === 0) return evaluate(board, me);
  const moves = legalMoves(board, turn);
  if (!moves.length) {
    const opp = opponentOf(turn);
    if (!legalMoves(board, opp).length) {
      const myT = me === BLACK ? counts.black : counts.white;
      const oppT = me === BLACK ? counts.white : counts.black;
      return (myT - oppT) * 500;
    }
    return alphabeta(board, opp, me, depth - 1, alpha, beta);
  }
  const ordered = orderMoves(moves);
  const maximizing = turn === me;
  if (maximizing) {
    let best = -Infinity;
    for (let i = 0; i < ordered.length; i++) {
      const m = ordered[i];
      const next = cloneBoard(board);
      next[m.r][m.c] = turn;
      for (let k = 0; k < m.flips.length; k++) next[m.flips[k][0]][m.flips[k][1]] = turn;
      const val = alphabeta(next, opponentOf(turn), me, depth - 1, alpha, beta);
      if (val > best) best = val;
      if (best > alpha) alpha = best;
      if (beta <= alpha) break;
    }
    return best;
  } else {
    let best = Infinity;
    for (let i = 0; i < ordered.length; i++) {
      const m = ordered[i];
      const next = cloneBoard(board);
      next[m.r][m.c] = turn;
      for (let k = 0; k < m.flips.length; k++) next[m.flips[k][0]][m.flips[k][1]] = turn;
      const val = alphabeta(next, opponentOf(turn), me, depth - 1, alpha, beta);
      if (val < best) best = val;
      if (best < beta) beta = best;
      if (beta <= alpha) break;
    }
    return best;
  }
}

export function aiMove(board, player, level = "normal", rng = Math.random) {
  const moves = legalMoves(board, player);
  if (!moves.length) return null;
  if (moves.length === 1) return { r: moves[0].r, c: moves[0].c };

  if (level === "easy") {
    const corner = moves.find((m) => (m.r === 0 || m.r === 7) && (m.c === 0 || m.c === 7));
    if (corner && rng() < 0.45) return { r: corner.r, c: corner.c };
    const pick = moves[Math.floor(rng() * moves.length) % moves.length];
    return { r: pick.r, c: pick.c };
  }

  const ordered = orderMoves(moves);
  const counts = countDiscs(board);
  const depth = level === "hard" ? (counts.empty <= 10 ? 5 : 3) : 1;

  let bestScore = -Infinity;
  let bestMoves = [];
  for (let i = 0; i < ordered.length; i++) {
    const m = ordered[i];
    const next = cloneBoard(board);
    next[m.r][m.c] = player;
    for (let k = 0; k < m.flips.length; k++) next[m.flips[k][0]][m.flips[k][1]] = player;
    const score = depth <= 1
      ? evaluate(next, player)
      : alphabeta(next, opponentOf(player), player, depth - 1, -Infinity, Infinity);
    if (score > bestScore + 1e-6) {
      bestScore = score;
      bestMoves = [m];
    } else if (Math.abs(score - bestScore) <= 1e-6) {
      bestMoves.push(m);
    }
  }
  const chosen = bestMoves[Math.floor(rng() * bestMoves.length) % bestMoves.length] || ordered[0];
  return { r: chosen.r, c: chosen.c };
}
