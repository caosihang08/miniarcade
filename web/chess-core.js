// 中国象棋：浏览器端规则门面（单机页 / 联机页 / 回放页 / 挑战书页共用）
//
// 走法生成与"是否被将军"只读复用 web/ai-core.js 里的象棋内核（MiniArcadeAI._internal.chess），
// 这份内核在 tests/suite-chess.mjs 里与 worker/chess-rules.js 逐局面交叉校验过（同一份规则）。
// 这里只做三件事：
//   1) 把内核的扁平编码（from*90+to）翻译成 { from:{r,c}, to:{r,c}, piece, captured } 结构；
//   2) 落子（纯搬运，不含规则）、终局判定（由同一份走法生成 + 将军判定推出）；
//   3) 中文记谱与三次重复 / 长将判定（与 worker/chess-rules.js 同口径，并在测试里逐条比对）。
// 联机对局时胜负一律由服务端判定，这里只用于"点选棋子时显示合法落点"与单机 / 回放展示。
const MiniArcadeChess = (() => {
  const INIT_FEN = "rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1";
  const RED = "r";
  const BLACK = "b";
  const ROWS = 10;
  const COLS = 9;
  const CELLS = ROWS * COLS;
  const RED_NAMES = { K: "帅", A: "仕", B: "相", N: "傌", R: "俥", C: "炮", P: "兵" };
  const BLACK_NAMES = { K: "将", A: "士", B: "象", N: "馬", R: "車", C: "砲", P: "卒" };
  const RED_NUM = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

  // ai-core.js 的象棋内核（走法生成 / 将军判定 / 局面键）
  function kernel() {
    const ai = window.MiniArcadeAI;
    return ai && ai._internal && ai._internal.chess ? ai._internal.chess : null;
  }

  const sideSign = (side) => (side === BLACK ? -1 : 1);
  const other = (side) => (side === BLACK ? RED : BLACK);

  function pieceName(piece) {
    if (!piece) return "";
    return (piece.side === BLACK ? BLACK_NAMES : RED_NAMES)[piece.type] || "";
  }

  function sideName(side) {
    return side === BLACK ? "黑方" : "红方";
  }

  // ===== FEN =====
  function parseFen(fen) {
    const parts = String(fen || "").trim().split(/\s+/);
    const rows = (parts[0] || "").split("/");
    if (rows.length !== ROWS) throw new Error("FEN 行数不是 " + ROWS);
    const board = [];
    for (const row of rows) {
      const line = [];
      for (const ch of row) {
        if (ch >= "1" && ch <= "9") {
          for (let i = 0; i < Number(ch); i++) line.push(null);
          continue;
        }
        line.push({ type: ch.toUpperCase(), side: ch === ch.toUpperCase() ? RED : BLACK });
      }
      if (line.length !== COLS) throw new Error("FEN 列数不是 " + COLS);
      board.push(line);
    }
    return {
      board,
      turn: parts[1] === "b" ? BLACK : RED,
      halfmove: Number(parts[4]) || 0,
      fullmove: Number(parts[5]) || 1
    };
  }

  function fenToBoard(fen) {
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

  function boardToFen(board, turn = RED) {
    return `${placement(board)} ${turn === BLACK ? "b" : "w"} - - 0 1`;
  }

  function positionKey(board, turn = RED) {
    return `${placement(board)} ${turn === BLACK ? "b" : "w"}`;
  }

  // ===== 走法 / 将军（只读复用 ai-core.js 内核）=====
  function inCheck(board, side) {
    const k = kernel();
    if (!k) return false;
    return !!k.inCheck(k.toFlat(board), sideSign(side));
  }

  function legalMoves(board, side, from = null) {
    const k = kernel();
    if (!k || !Array.isArray(board)) return [];
    const flat = k.toFlat(board);
    const list = k.legal(flat, sideSign(side));
    const out = [];
    for (const mv of list) {
      const f = (mv / CELLS) | 0;
      const t = mv % CELLS;
      const fr = (f / COLS) | 0;
      const fc = f % COLS;
      const tr = (t / COLS) | 0;
      const tc = t % COLS;
      if (from && (from.r !== fr || from.c !== fc)) continue;
      out.push({
        from: { r: fr, c: fc },
        to: { r: tr, c: tc },
        piece: board[fr][fc],
        captured: board[tr][tc] || null
      });
    }
    return out;
  }

  function legalMovesFrom(board, r, c) {
    const p = board && board[r] && board[r][c];
    if (!p) return [];
    return legalMoves(board, p.side, { r, c });
  }

  function findLegalMove(board, side, from, to) {
    if (!from || !to) return null;
    for (const m of legalMoves(board, side, { r: from.r, c: from.c })) {
      if (m.to.r === to.r && m.to.c === to.c) return m;
    }
    return null;
  }

  // ===== 落子（纯搬运，不含规则）=====
  function applyMove(board, move) {
    const from = move && move.from;
    const to = move && move.to;
    if (!from || !to) throw new Error("走法不完整");
    if (!board[from.r] || !board[from.r][from.c]) throw new Error("起点没有棋子");
    const next = board.map((row) => row.slice());
    next[to.r][to.c] = next[from.r][from.c];
    next[from.r][from.c] = null;
    return next;
  }

  function outcome(board, turn) {
    if (legalMoves(board, turn).length) return { over: false, winner: null, reason: "" };
    return {
      over: true,
      winner: other(turn),
      reason: inCheck(board, turn) ? "checkmate" : "stalemate"
    };
  }

  // ===== 中文记谱（与 worker/chess-rules.js 同口径）=====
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

  function notation(board, move) {
    const from = move && move.from;
    const to = move && move.to;
    if (!from || !to) return "";
    const piece = board[from.r] && board[from.r][from.c];
    if (!piece) return "";
    const side = piece.side;
    const nm = (side === RED ? RED_NAMES : BLACK_NAMES)[piece.type];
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
    const head = prefix ? `${prefix}${nm}` : `${nm}${num(fileOf(from.c))}`;
    return `${head}${action}${target}`;
  }

  // ===== 三次重复局面 + 长将判负（与 worker/chess-rules.js 同口径）=====
  // history：按时间顺序排列的局面记录 [{ key, turn, inCheck }]（含初始局面，最后一项是当前局面）
  function positionEntry(board, turn) {
    return { key: positionKey(board, turn), turn, inCheck: inCheck(board, turn) };
  }

  function repetitionVerdict(history, opts = {}) {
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

  return {
    INIT_FEN, RED, BLACK, ROWS, COLS,
    other, pieceName, sideName,
    parseFen, fenToBoard, boardToFen, positionKey, positionEntry,
    inCheck, legalMoves, legalMovesFrom, findLegalMove, applyMove, outcome,
    notation, repetitionVerdict
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供各页面脚本使用
window.MiniArcadeChess = MiniArcadeChess;
