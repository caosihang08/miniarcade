// 围棋棋盘渲染（单机页 / 联机页 / 回放页共用）
// 只负责"画出来"：网格线用 SVG（等比缩放不糊），棋子与标记放在 N×N 的格子层里。
// 几何与规则都在 go-core.js / 服务端，这里不复制任何规则。
const MiniArcadeGoBoard = (() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const LETTERS = "ABCDEFGHJKLMNOPQRST";

  function mount(root, size, opts = {}) {
    const N = Math.max(5, Math.min(19, Number(size) || 19));
    root.textContent = "";
    root.classList.add("go-board");
    root.dataset.size = String(N);
    root.style.setProperty("--n", String(N));

    // 1) 网格线：viewBox 的 1 个单位 = 1 格，线落在格心（交叉点）
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "go-grid");
    svg.setAttribute("viewBox", `0 0 ${N} ${N}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    for (let i = 0; i < N; i++) {
      const p = i + 0.5;
      const v = document.createElementNS(SVG_NS, "line");
      v.setAttribute("x1", String(p)); v.setAttribute("y1", "0.5");
      v.setAttribute("x2", String(p)); v.setAttribute("y2", String(N - 0.5));
      const h = document.createElementNS(SVG_NS, "line");
      h.setAttribute("x1", "0.5"); h.setAttribute("y1", String(p));
      h.setAttribute("x2", String(N - 0.5)); h.setAttribute("y2", String(p));
      svg.append(v, h);
    }
    root.appendChild(svg);

    // 2) 坐标：上方字母、左侧数字（围棋习惯跳过 I）
    if (opts.coords !== false) {
      const top = document.createElement("div");
      top.className = "go-coords top";
      for (let c = 0; c < N; c++) {
        const s = document.createElement("span");
        s.textContent = LETTERS[c];
        top.appendChild(s);
      }
      const left = document.createElement("div");
      left.className = "go-coords left";
      for (let r = 0; r < N; r++) {
        const s = document.createElement("span");
        s.textContent = String(N - r);
        left.appendChild(s);
      }
      root.append(top, left);
    }

    // 3) 落子格：星位用 class 标记，棋子/标记作为子元素
    const cells = document.createElement("div");
    cells.className = "go-cells";
    const list = new Array(N * N);
    const starSet = new Set(
      (window.MiniArcadeGo ? MiniArcadeGo.starPoints(N) : []).map((p) => p[0] * N + p[1])
    );
    for (let r = 0; r < N; r++) {
      for (let c = 0; c < N; c++) {
        const d = document.createElement("div");
        d.className = "go-cell";
        if (starSet.has(r * N + c)) d.classList.add("is-star");
        d.dataset.r = String(r);
        d.dataset.c = String(c);
        cells.appendChild(d);
        list[r * N + c] = d;
      }
    }
    root.appendChild(cells);

    let hoverCell = null;
    let interactive = false;
    let hoverColor = 1;
    let onClick = null;

    function clearHover() {
      if (!hoverCell) return;
      const g = hoverCell.querySelector(".go-stone.ghost");
      if (g) g.remove();
      hoverCell = null;
    }

    cells.addEventListener("click", (e) => {
      const cell = e.target.closest(".go-cell");
      if (!cell || !onClick) return;
      onClick(Number(cell.dataset.r), Number(cell.dataset.c));
    });

    // 桌面鼠标悬停预览（触屏走"点两次确认"，不显示悬停子）
    cells.addEventListener("pointerover", (e) => {
      if (!interactive || !opts.hover) return;
      const cell = e.target.closest(".go-cell");
      if (!cell || cell === hoverCell) return;
      clearHover();
      if (cell.querySelector(".go-stone")) return;
      hoverCell = cell;
      const g = document.createElement("div");
      g.className = "go-stone ghost " + (hoverColor === 1 ? "black" : "white");
      cell.appendChild(g);
    });
    cells.addEventListener("pointerleave", clearHover);

    // view: { board, lastMove, ko, pending:{r,c,color}, territory, dead, current }
    function render(view) {
      const board = view.board || [];
      const dead = new Set(view.dead || []);
      const terr = view.territory || null;
      const last = view.lastMove || null;
      const ko = typeof view.ko === "number" ? view.ko : -1;
      const pending = view.pending || null;
      interactive = !!view.interactive;
      hoverColor = view.current === 2 ? 2 : 1;
      clearHover();
      for (let i = 0; i < list.length; i++) {
        const cell = list[i];
        const v = board[i] || 0;
        cell.textContent = "";
        cell.classList.toggle("is-last", !!last && last.r * N + last.c === i);
        cell.classList.toggle("is-ko", ko === i);
        if (v) {
          const stone = document.createElement("div");
          stone.className = "go-stone " + (v === 1 ? "black" : "white");
          if (dead.has(i)) stone.classList.add("is-dead");
          cell.appendChild(stone);
        } else if (terr && terr[i]) {
          const mark = document.createElement("div");
          mark.className = "go-mark " + (terr[i] === 1 ? "terr-black" : "terr-white");
          cell.appendChild(mark);
        }
        if (pending && pending.r * N + pending.c === i && !v) {
          const ghost = document.createElement("div");
          ghost.className = "go-stone ghost " + (pending.color === 2 ? "white" : "black");
          cell.appendChild(ghost);
        }
      }
    }

    // 提子消散动画：在被提掉的格子上留一个渐隐的影子
    function fadeCaptured(indices, color) {
      for (const idx of indices || []) {
        const cell = list[idx];
        if (!cell) continue;
        const ghost = document.createElement("div");
        ghost.className = "go-stone is-captured " + (color === 2 ? "white" : "black");
        cell.appendChild(ghost);
        setTimeout(() => ghost.remove(), 460);
      }
    }

    return {
      size: N,
      cells: list,
      cellAt: (r, c) => list[r * N + c] || null,
      render,
      fadeCaptured,
      set onCellClick(fn) { onClick = fn; },
      get onCellClick() { return onClick; }
    };
  }

  return { mount, LETTERS };
})();

window.MiniArcadeGoBoard = MiniArcadeGoBoard;
