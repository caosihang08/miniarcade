// 中国象棋棋盘渲染（单机页 / 联机页 / 回放页 / 挑战书页共用）
// 只负责"画出来 + 把点击翻译成棋盘坐标"：9 列 10 行、楚河汉界、九宫斜线，
// 棋子是内联 SVG 圆形 + 中文汉字（红黑区分）。规则与判定都在 chess-core.js / 服务端，这里不复制任何规则。
// 支持执黑时翻转（玩家始终在下方）：view.flipped = true 时行 9 在上、列 8 在左。
const MiniArcadeChessBoard = (() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const ROWS = 10;
  const COLS = 9;
  const MARGIN = 0.55;                    // 棋盘四周留白（单位：格）
  const VB_W = COLS - 1 + MARGIN * 2;
  const VB_H = ROWS - 1 + MARGIN * 2;
  const RED = "r";
  const BLACK = "b";
  const NAMES = {
    r: { K: "帅", A: "仕", B: "相", N: "傌", R: "俥", C: "炮", P: "兵" },
    b: { K: "将", A: "士", B: "象", N: "馬", R: "車", C: "砲", P: "卒" }
  };

  function svgEl(tag, cls) {
    const node = document.createElementNS(SVG_NS, tag);
    if (cls) node.setAttribute("class", cls);
    return node;
  }

  function line(x1, y1, x2, y2, cls) {
    const n = svgEl("line", cls || "chess-line");
    n.setAttribute("x1", String(x1));
    n.setAttribute("y1", String(y1));
    n.setAttribute("x2", String(x2));
    n.setAttribute("y2", String(y2));
    return n;
  }

  // 兵 / 炮位置的"米"字标记（传统棋盘上的落子参考点）
  function mark(g, c, r) {
    const d = 0.09;
    const len = 0.22;
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const cx = c + sx * d;
        const cy = r + sy * d;
        if (sx < 0 && c === 0) continue;
        if (sx > 0 && c === COLS - 1) continue;
        g.appendChild(line(cx, cy, cx + sx * len, cy, "chess-mark"));
        g.appendChild(line(cx, cy, cx, cy + sy * len, "chess-mark"));
      }
    }
  }

  function mount(root, opts = {}) {
    if (!root) return null;
    root.textContent = "";
    root.classList.add("chess-board");

    const svg = svgEl("svg", "chess-svg");
    svg.setAttribute("viewBox", `${-MARGIN} ${-MARGIN} ${VB_W} ${VB_H}`);
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "中国象棋棋盘");

    // 1) 网格：外框 + 横线 + 竖线（中间 7 条竖线在楚河汉界处断开）+ 九宫斜线
    const grid = svgEl("g", "chess-grid");
    const frame = svgEl("rect", "chess-frame");
    frame.setAttribute("x", "-0.04");
    frame.setAttribute("y", "-0.04");
    frame.setAttribute("width", String(COLS - 1 + 0.08));
    frame.setAttribute("height", String(ROWS - 1 + 0.08));
    grid.appendChild(frame);
    for (let r = 0; r < ROWS; r++) grid.appendChild(line(0, r, COLS - 1, r));
    for (let c = 0; c < COLS; c++) {
      if (c === 0 || c === COLS - 1) {
        grid.appendChild(line(c, 0, c, ROWS - 1));
      } else {
        grid.appendChild(line(c, 0, c, 4));
        grid.appendChild(line(c, 5, c, ROWS - 1));
      }
    }
    // 九宫斜线（黑方 0..2 行、红方 7..9 行，列 3..5）
    grid.appendChild(line(3, 0, 5, 2));
    grid.appendChild(line(5, 0, 3, 2));
    grid.appendChild(line(3, 7, 5, 9));
    grid.appendChild(line(5, 7, 3, 9));
    // 炮位 / 兵位标记
    for (const [c, r] of [[1, 2], [7, 2], [1, 7], [7, 7]]) mark(grid, c, r);
    for (const c of [0, 2, 4, 6, 8]) { mark(grid, c, 3); mark(grid, c, 6); }
    // 楚河汉界
    const river = svgEl("text", "chess-river");
    river.setAttribute("x", "2");
    river.setAttribute("y", "4.5");
    river.setAttribute("text-anchor", "middle");
    river.setAttribute("dominant-baseline", "central");
    river.setAttribute("font-size", "0.46");
    river.textContent = "楚河";
    const river2 = svgEl("text", "chess-river");
    river2.setAttribute("x", "6");
    river2.setAttribute("y", "4.5");
    river2.setAttribute("text-anchor", "middle");
    river2.setAttribute("dominant-baseline", "central");
    river2.setAttribute("font-size", "0.46");
    river2.textContent = "汉界";
    grid.append(river, river2);
    svg.appendChild(grid);

    // 2) 标记层（最后一手 / 选中 / 合法落点 / 将军）与 3) 棋子层
    const marks = svgEl("g", "chess-marks");
    const pieces = svgEl("g", "chess-pieces");
    svg.append(marks, pieces);

    // 4) 点击热区：按"显示坐标"建一次，点击时按当前 flipped 换算回棋盘坐标
    const hits = svgEl("g", "chess-hits");
    for (let dr = 0; dr < ROWS; dr++) {
      for (let dc = 0; dc < COLS; dc++) {
        const hit = svgEl("rect", "chess-hit");
        hit.setAttribute("x", String(dc - 0.5));
        hit.setAttribute("y", String(dr - 0.5));
        hit.setAttribute("width", "1");
        hit.setAttribute("height", "1");
        hit.dataset.r = String(dr);
        hit.dataset.c = String(dc);
        hits.appendChild(hit);
      }
    }
    svg.appendChild(hits);
    root.appendChild(svg);

    let flipped = false;
    let onClick = null;

    svg.addEventListener("click", (e) => {
      const hit = e.target && e.target.closest ? e.target.closest(".chess-hit") : null;
      if (!hit || typeof onClick !== "function") return;
      const dr = Number(hit.dataset.r);
      const dc = Number(hit.dataset.c);
      const r = flipped ? ROWS - 1 - dr : dr;
      const c = flipped ? COLS - 1 - dc : dc;
      onClick(r, c);
    });

    // 显示坐标：翻转时行列都镜像
    const dx = (c) => (flipped ? COLS - 1 - c : c);
    const dy = (r) => (flipped ? ROWS - 1 - r : r);

    function ring(cls, r, c, radius) {
      const n = svgEl("circle", cls);
      n.setAttribute("cx", String(dx(c)));
      n.setAttribute("cy", String(dy(r)));
      n.setAttribute("r", String(radius));
      return n;
    }

    function cornerFrame(cls, r, c) {
      const n = svgEl("rect", cls);
      n.setAttribute("x", String(dx(c) - 0.47));
      n.setAttribute("y", String(dy(r) - 0.47));
      n.setAttribute("width", "0.94");
      n.setAttribute("height", "0.94");
      n.setAttribute("rx", "0.12");
      return n;
    }

    function pieceNode(p, r, c, moved) {
      const g = svgEl("g", "chess-piece " + (p.side === BLACK ? "black" : "red") + (moved ? " is-moved" : ""));
      g.setAttribute("transform", `translate(${dx(c)} ${dy(r)})`);
      const body = svgEl("g", "chess-piece-body");
      const face = svgEl("circle", "chess-piece-face");
      face.setAttribute("r", "0.44");
      const inner = svgEl("circle", "chess-piece-ring");
      inner.setAttribute("r", "0.35");
      const text = svgEl("text", "chess-piece-char");
      text.setAttribute("text-anchor", "middle");
      text.setAttribute("dominant-baseline", "central");
      text.setAttribute("font-size", "0.5");
      text.setAttribute("y", "0.02");
      text.textContent = (NAMES[p.side === BLACK ? BLACK : RED] || {})[p.type] || "";
      body.append(face, inner, text);
      g.appendChild(body);
      return g;
    }

    function findKing(board, side) {
      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const p = board[r] && board[r][c];
          if (p && p.type === "K" && p.side === side) return { r, c };
        }
      }
      return null;
    }

    // view: { board, flipped, lastMove:{from,to}, selected:{r,c}, targets:[{r,c,capture}],
    //         inCheck:"r"|"b"|"" }
    function render(view) {
      const v = view || {};
      const board = v.board || [];
      flipped = !!v.flipped;
      const last = v.lastMove || null;
      const sel = v.selected || null;
      const targets = v.targets || [];
      const checkSide = v.inCheck || "";

      marks.textContent = "";
      pieces.textContent = "";

      if (last && last.from) marks.appendChild(cornerFrame("chess-last", last.from.r, last.from.c));
      if (last && last.to) marks.appendChild(cornerFrame("chess-last", last.to.r, last.to.c));
      if (sel) marks.appendChild(ring("chess-selected", sel.r, sel.c, 0.48));

      for (const t of targets) {
        const occupied = !!(board[t.r] && board[t.r][t.c]);
        marks.appendChild(occupied
          ? ring("chess-target is-capture", t.r, t.c, 0.46)
          : ring("chess-target", t.r, t.c, 0.13));
      }

      if (checkSide) {
        const k = findKing(board, checkSide);
        if (k) marks.appendChild(ring("chess-check", k.r, k.c, 0.5));
      }

      for (let r = 0; r < ROWS; r++) {
        for (let c = 0; c < COLS; c++) {
          const p = board[r] && board[r][c];
          if (!p) continue;
          const moved = !!(last && last.to && last.to.r === r && last.to.c === c);
          pieces.appendChild(pieceNode(p, r, c, moved));
        }
      }
    }

    return {
      render,
      set onCellClick(fn) { onClick = fn; },
      get onCellClick() { return onClick; },
      get flipped() { return flipped; }
    };
  }

  return { mount, ROWS, COLS, NAMES };
})();

// 顶层 const 不会成为 window 属性，显式挂载供各页面脚本使用
window.MiniArcadeChessBoard = MiniArcadeChessBoard;
