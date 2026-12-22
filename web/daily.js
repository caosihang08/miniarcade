// M3.1 每日一题与每日任务前端交互
(() => {
  const el = (id) => document.getElementById(id);

  const TYPE_LABEL = {
    chess: "中国象棋 · 一步绝杀",
    go: "9 路围棋 · 吃子死活",
    tetris: "俄罗斯方块 · 精准消行"
  };

  // 与 worker/tetris-rules.js 一致的 7 种方块形状（4 朝向 [dy, dx]）
  const SHAPES = {
    I: [
      [[0, 1], [1, 1], [2, 1], [3, 1]],
      [[2, 0], [2, 1], [2, 2], [2, 3]],
      [[0, 2], [1, 2], [2, 2], [3, 2]],
      [[1, 0], [1, 1], [1, 2], [1, 3]]
    ],
    O: [
      [[0, 0], [0, 1], [1, 0], [1, 1]],
      [[0, 0], [0, 1], [1, 0], [1, 1]],
      [[0, 0], [0, 1], [1, 0], [1, 1]],
      [[0, 0], [0, 1], [1, 0], [1, 1]]
    ],
    T: [
      [[0, 1], [1, 0], [1, 1], [1, 2]],
      [[0, 1], [1, 1], [1, 2], [2, 1]],
      [[1, 0], [1, 1], [1, 2], [2, 1]],
      [[0, 1], [1, 0], [1, 1], [2, 1]]
    ],
    S: [
      [[0, 1], [0, 2], [1, 0], [1, 1]],
      [[0, 1], [1, 1], [1, 2], [2, 2]],
      [[1, 1], [1, 2], [2, 0], [2, 1]],
      [[0, 0], [1, 0], [1, 1], [2, 1]]
    ],
    Z: [
      [[0, 0], [0, 1], [1, 1], [1, 2]],
      [[0, 2], [1, 1], [1, 2], [2, 1]],
      [[1, 0], [1, 1], [2, 1], [2, 2]],
      [[0, 1], [1, 0], [1, 1], [2, 0]]
    ],
    J: [
      [[0, 0], [1, 0], [1, 1], [1, 2]],
      [[0, 1], [0, 2], [1, 1], [2, 1]],
      [[1, 0], [1, 1], [1, 2], [2, 2]],
      [[0, 1], [1, 1], [2, 0], [2, 1]]
    ],
    L: [
      [[0, 2], [1, 0], [1, 1], [1, 2]],
      [[0, 1], [1, 1], [2, 1], [2, 2]],
      [[1, 0], [1, 1], [1, 2], [2, 0]],
      [[0, 0], [0, 1], [1, 1], [2, 1]]
    ]
  };
  const TETRIS_COLORS = {
    1: "#38bdf8", 2: "#fbbf24", 3: "#c084fc", 4: "#4ade80",
    5: "#f87171", 6: "#60a5fa", 7: "#fb923c"
  };
  const PIECE_ID = { I: 1, O: 2, T: 3, S: 4, Z: 5, J: 6, L: 7 };

  let state = null;
  let puzzle = null;
  let solved = false;
  let submitting = false;
  let startAt = 0;
  let timerHandle = null;

  // 象棋状态
  let chessApi = null;
  let chessBoard = null;
  let chessSelected = null;
  let chessTargets = [];
  let chessLastMove = null;

  // 围棋状态
  let goApi = null;
  let goGrid = [];

  // 方块状态
  let tGrid = [];
  let tRot = 0;
  let tX = 3;

  function fmtDur(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    return String(m).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  }

  function startTimer() {
    clearInterval(timerHandle);
    startAt = Date.now();
    el("puzzleTimer").textContent = "00:00";
    timerHandle = setInterval(() => {
      if (solved) return;
      el("puzzleTimer").textContent = fmtDur(Date.now() - startAt);
    }, 500);
  }

  function showFeedback(ok, title, detail) {
    const box = el("puzzleFeedback");
    box.textContent = "";
    box.className = "daily-feedback " + (ok ? "is-ok" : "is-warn");
    const b = document.createElement("b");
    b.textContent = title;
    box.appendChild(b);
    if (detail) {
      const p = document.createElement("p");
      p.textContent = detail;
      box.appendChild(p);
    }
    box.classList.remove("hidden");
  }

  function clearFeedback() {
    el("puzzleFeedback").classList.add("hidden");
    el("puzzleFeedback").textContent = "";
  }

  function renderQuests(quests, streak, loggedIn) {
    el("dailyStreakNum").textContent = String(streak || 0);
    const list = el("dailyQuestList");
    list.textContent = "";
    const arr = Array.isArray(quests) ? quests : [];
    const doneCount = arr.filter((q) => q.progress >= q.target).length;
    el("dailyQuestSummary").textContent = `${doneCount} / ${arr.length}`;
    el("dailyLoginTip").classList.toggle("hidden", !!loggedIn);
    for (const q of arr) {
      const done = q.progress >= q.target;
      const item = document.createElement("div");
      item.className = "daily-quest-item" + (done ? " is-done" : "");
      const top = document.createElement("div");
      top.className = "daily-quest-top";
      const t = document.createElement("b");
      t.textContent = q.title;
      const pct = document.createElement("span");
      pct.className = "daily-quest-pct";
      pct.textContent = done ? "已完成" : `${q.progress} / ${q.target}`;
      top.append(t, pct);

      const desc = document.createElement("p");
      desc.className = "daily-quest-desc";
      desc.textContent = q.desc;

      const bar = document.createElement("div");
      bar.className = "daily-quest-bar";
      const fill = document.createElement("div");
      fill.className = "daily-quest-fill";
      fill.style.width = Math.round(Math.min(1, q.progress / Math.max(1, q.target)) * 100) + "%";
      bar.appendChild(fill);

      item.append(top, desc, bar);
      list.appendChild(item);
    }
  }

  async function submitMove(move, onApplied) {
    if (submitting || solved || !puzzle) return;
    const targetId = puzzle.id;
    submitting = true;
    try {
      const res = await fetch("/api/daily/puzzle/solve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          puzzleId: targetId,
          move,
          elapsedMs: Date.now() - startAt,
          startedToken: (state && state.startedToken) || ""
        })
      });
      const data = await res.json();
      if (!puzzle || puzzle.id !== targetId) return;
      if (data.correct) {
        solved = true;
        clearInterval(timerHandle);
        if (onApplied) onApplied(data);
        showFeedback(true, data.message || "挑战成功！", data.explanation || "");
        if (window.MiniArcadeSound) MiniArcadeSound.win();
        if (window.MiniArcadeHaptics) MiniArcadeHaptics.win();
        if (data.quests) renderQuests(data.quests, data.streak, state.loggedIn);
      } else {
        showFeedback(false, data.message || "这步不太对，再想想！");
        if (window.MiniArcadeSound) MiniArcadeSound.penalty();
        if (window.MiniArcadeHaptics) MiniArcadeHaptics.impact();
      }
    } catch (e) {
      showFeedback(false, "网络异常，请稍后再试");
    } finally {
      submitting = false;
    }
  }

  // ===== 象棋题 =====
  function setupChess() {
    el("dailyChessWrap").classList.remove("hidden");
    const parsed = MiniArcadeChess.parseFen(puzzle.fen);
    chessBoard = parsed.board;
    chessSelected = null;
    chessTargets = [];
    chessLastMove = null;
    if (!chessApi) chessApi = MiniArcadeChessBoard.mount(el("dailyChessBoard"));
    const draw = () => {
      chessApi.render({
        board: chessBoard,
        flipped: false,
        selected: chessSelected,
        targets: chessTargets,
        lastMove: chessLastMove,
        inCheck: MiniArcadeChess.inCheck(chessBoard, "b") ? "b" : ""
      });
    };
    chessApi.onCellClick = (r, c) => {
      if (solved || submitting) return;
      const cell = chessBoard[r] && chessBoard[r][c];
      if (chessSelected) {
        const match = chessTargets.find((t) => t.r === r && t.c === c);
        if (match) {
          const from = { r: chessSelected.r, c: chessSelected.c };
          const to = { r, c };
          const legal = MiniArcadeChess.findLegalMove(chessBoard, "r", from, to);
          if (legal) {
            const nextBoard = MiniArcadeChess.applyMove(chessBoard, legal);
            chessSelected = null;
            chessTargets = [];
            submitMove({ from, to }, () => {
              chessBoard = nextBoard;
              chessLastMove = { from, to };
              draw();
            });
            return;
          }
        }
      }
      if (cell && cell.side === "r") {
        chessSelected = { r, c };
        const moves = MiniArcadeChess.legalMoves(chessBoard, "r", { r, c });
        chessTargets = moves.map((m) => ({ r: m.to.r, c: m.to.c }));
        if (window.MiniArcadeSound) MiniArcadeSound.seat();
      } else {
        chessSelected = null;
        chessTargets = [];
      }
      draw();
    };
    draw();
  }

  // ===== 围棋题 =====
  function setupGo() {
    el("dailyGoWrap").classList.remove("hidden");
    const N = puzzle.size || 9;
    goGrid = new Array(N * N).fill(0);
    for (const [r, c, col] of puzzle.stones || []) {
      goGrid[r * N + c] = col;
    }
    if (!goApi || goApi.size !== N) {
      goApi = MiniArcadeGoBoard.mount(el("dailyGoBoard"), N, { hover: true });
    }
    const draw = (last) => {
      goApi.render({ board: goGrid, lastMove: last || null, interactive: !solved, current: 1 });
    };
    goApi.onCellClick = (r, c) => {
      if (solved || submitting) return;
      if (goGrid[r * N + c] !== 0) return;
      submitMove({ r, c }, (data) => {
        goGrid[r * N + c] = 1;
        if (Array.isArray(data.capturedCells)) {
          for (const idx of data.capturedCells) goGrid[idx] = 0;
          goApi.fadeCaptured(data.capturedCells, 2);
        }
        draw({ r, c });
      });
    };
    draw(null);
  }

  // ===== 俄罗斯方块题 =====
  const TVIS_ROWS = 12; // 4 行顶部操作区 + 8 行残局区
  const TCOLS = 10;

  function tCollide(rot, x, y) {
    const cells = SHAPES[puzzle.piece][rot];
    for (const [dy, dx] of cells) {
      const rr = y + dy;
      const cc = x + dx;
      if (cc < 0 || cc >= TCOLS || rr >= TVIS_ROWS) return true;
      if (rr >= 0 && tGrid[rr][cc] !== 0) return true;
    }
    return false;
  }

  function tDropY(rot, x) {
    let y = 0;
    if (tCollide(rot, x, y)) return -1;
    while (!tCollide(rot, x, y + 1)) y++;
    return y;
  }

  let tetrisDpr = 0;
  function tetrisThemePalette() {
    const theme = document.documentElement.dataset.theme || "dark";
    if (theme === "light") return { bg: "#ede7dc", grid: "rgba(0,0,0,0.08)" };
    if (theme === "emerald") return { bg: "#101e1a", grid: "rgba(216,238,228,0.08)" };
    if (theme === "crimson") return { bg: "#1d1114", grid: "rgba(244,218,220,0.08)" };
    return { bg: "#171614", grid: "rgba(255,255,255,0.06)" };
  }

  function drawTetris(clearedFlash) {
    const cv = el("dailyTetrisCanvas");
    if (!cv) return;
    const cssW = 280, cssH = 336;
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (tetrisDpr !== dpr || cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
      tetrisDpr = dpr;
      cv.style.width = cssW + "px";
      cv.style.height = cssH + "px";
      cv.width = Math.round(cssW * dpr);
      cv.height = Math.round(cssH * dpr);
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cw = cssW / TCOLS;
    const ch = cssH / TVIS_ROWS;
    const pal = tetrisThemePalette();
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, cssW, cssH);

    // 网格线
    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    for (let r = 0; r <= TVIS_ROWS; r++) {
      ctx.beginPath(); ctx.moveTo(0, r * ch); ctx.lineTo(cssW, r * ch); ctx.stroke();
    }
    for (let c = 0; c <= TCOLS; c++) {
      ctx.beginPath(); ctx.moveTo(c * cw, 0); ctx.lineTo(c * cw, cssH); ctx.stroke();
    }

    // 已有盘面
    for (let r = 0; r < TVIS_ROWS; r++) {
      for (let c = 0; c < TCOLS; c++) {
        const v = tGrid[r][c];
        if (!v) continue;
        ctx.fillStyle = TETRIS_COLORS[v] || "#888";
        ctx.fillRect(c * cw + 1, r * ch + 1, cw - 2, ch - 2);
      }
    }

    if (!solved && !clearedFlash) {
      const cells = SHAPES[puzzle.piece][tRot];
      const gy = tDropY(tRot, tX);
      const col = TETRIS_COLORS[PIECE_ID[puzzle.piece]] || "#e06d3b";
      // 落点虚影
      if (gy >= 0) {
        ctx.fillStyle = col;
        ctx.globalAlpha = 0.25;
        for (const [dy, dx] of cells) {
          ctx.fillRect((tX + dx) * cw + 2, (gy + dy) * ch + 2, cw - 4, ch - 4);
        }
        ctx.globalAlpha = 1;
      }
      // 顶部当前方块
      ctx.fillStyle = col;
      for (const [dy, dx] of cells) {
        ctx.fillRect((tX + dx) * cw + 1, dy * ch + 1, cw - 2, ch - 2);
      }
    }
  }

  function setupTetris() {
    el("dailyTetrisWrap").classList.remove("hidden");
    const rows = puzzle.rows || [];
    tGrid = Array.from({ length: TVIS_ROWS }, () => new Array(TCOLS).fill(0));
    const offset = TVIS_ROWS - rows.length;
    for (let r = 0; r < rows.length; r++) {
      for (let c = 0; c < TCOLS; c++) {
        tGrid[offset + r][c] = Number(rows[r][c]) || 0;
      }
    }
    tRot = 0;
    tX = 3;
    drawTetris(false);
  }

  function moveTetris(dx) {
    if (!puzzle || puzzle.type !== "tetris" || solved) return;
    if (!tCollide(tRot, tX + dx, 0)) {
      tX += dx;
      drawTetris(false);
    }
  }

  function rotTetris() {
    if (!puzzle || puzzle.type !== "tetris" || solved) return;
    const next = (tRot + 1) % 4;
    for (const kick of [0, -1, 1, -2, 2]) {
      if (!tCollide(next, tX + kick, 0)) {
        tRot = next;
        tX += kick;
        drawTetris(false);
        return;
      }
    }
  }

  function dropTetris() {
    if (!puzzle || puzzle.type !== "tetris" || solved || submitting) return;
    const gy = tDropY(tRot, tX);
    if (gy < 0) return;
    submitMove({ rot: tRot, x: tX }, () => {
      const cells = SHAPES[puzzle.piece][tRot];
      const id = PIECE_ID[puzzle.piece];
      for (const [dy, dx] of cells) tGrid[gy + dy][tX + dx] = id;
      tGrid = tGrid.filter((row) => !row.every((v) => v !== 0));
      while (tGrid.length < TVIS_ROWS) tGrid.unshift(new Array(TCOLS).fill(0));
      drawTetris(true);
    });
  }

  function mountPuzzle(opts = {}) {
    solved = false;
    clearFeedback();
    el("puzzleHintText").classList.add("hidden");
    el("puzzleHintText").textContent = "";
    el("dailyChessWrap").classList.add("hidden");
    el("dailyGoWrap").classList.add("hidden");
    el("dailyTetrisWrap").classList.add("hidden");

    el("puzzleBadge").textContent = (TYPE_LABEL[puzzle.type] || puzzle.type) + ` · #${puzzle.index + 1}/${puzzle.total}`;
    const solvedBadge = (puzzle.isToday && state && state.solvedToday) ? " · 已通关" : "";
    el("puzzleTitle").textContent = puzzle.title + (puzzle.isToday ? "（今日精选）" : "（练习题）") + solvedBadge;
    el("puzzleTodayBtn").classList.toggle("hidden", !!puzzle.isToday);

    if (puzzle.type === "chess") {
      el("puzzleGoal").textContent = "红方先行，走一步直接将死黑方！点击红子选择落点。";
      setupChess();
    } else if (puzzle.type === "go") {
      el("puzzleGoal").textContent = `黑先，落一子提吃至少 ${puzzle.minCaptures} 枚白子！`;
      setupGo();
    } else if (puzzle.type === "tetris") {
      el("puzzleGoal").textContent = `调整当前 ${puzzle.piece} 块的方向与列位，落块一次消除 ${puzzle.goalLines} 行！（支持键盘 ←/→/↑/空格）`;
      setupTetris();
    }
    if (puzzle.isToday && state && state.solvedToday && !opts.preserveTimer) {
      const sec = state.myElapsedMs ? Math.max(1, Math.round(state.myElapsedMs / 1000)) : 0;
      showFeedback(true, "今日挑战已通关！", sec ? `你的通关用时：${sec} 秒，仍可自由重练或切换其他题目。` : "仍可自由重练或切换其他题目。");
    }
    if (!opts.preserveTimer) startTimer();
  }

  async function loadDaily(index) {
    const q = typeof index === "number" ? "?index=" + index : "";
    try {
      const res = await fetch("/api/daily" + q);
      if (!res.ok) throw new Error("load failed");
      state = await res.json();
      puzzle = state.puzzle;
      el("dailyDateLine").textContent = `北京时间 ${state.dayKey} · 每天一道残局，三类轮换`;
      const st = state.solveStats || {};
      el("puzzleStats").textContent = st.totalSolves > 0
        ? `今日已有 ${st.totalSolves} 人通关${st.avgElapsedMs ? " · 均时 " + Math.max(1, Math.round(st.avgElapsedMs / 1000)) + "s" : ""}`
        : "今日首通虚位以待";
      renderQuests(state.quests, state.streak, state.loggedIn);
      mountPuzzle();
    } catch (e) {
      el("puzzleTitle").textContent = "题目加载失败，请刷新重试";
    }
  }

  el("puzzleHintBtn").addEventListener("click", () => {
    if (!puzzle) return;
    el("puzzleHintText").textContent = "提示：" + (puzzle.hint || "仔细观察关键点位。");
    el("puzzleHintText").classList.remove("hidden");
  });
  el("puzzleResetBtn").addEventListener("click", () => {
    if (puzzle) mountPuzzle({ preserveTimer: true });
  });
  el("puzzlePrevBtn").addEventListener("click", () => {
    if (!puzzle) return;
    loadDaily((puzzle.index - 1 + puzzle.total) % puzzle.total);
  });
  el("puzzleNextBtn").addEventListener("click", () => {
    if (!puzzle) return;
    loadDaily((puzzle.index + 1) % puzzle.total);
  });
  el("puzzleTodayBtn").addEventListener("click", () => loadDaily());

  el("dtLeft").addEventListener("click", () => moveTetris(-1));
  el("dtRight").addEventListener("click", () => moveTetris(1));
  el("dtRot").addEventListener("click", () => rotTetris());
  el("dtDrop").addEventListener("click", () => dropTetris());

  document.addEventListener("keydown", (e) => {
    if (!puzzle || puzzle.type !== "tetris" || solved) return;
    if (e.target && e.target.closest && e.target.closest("input, textarea, select, button, a")) return;
    if (e.key === "ArrowLeft" || e.key === "a" || e.key === "A") { e.preventDefault(); moveTetris(-1); }
    else if (e.key === "ArrowRight" || e.key === "d" || e.key === "D") { e.preventDefault(); moveTetris(1); }
    else if (e.key === "ArrowUp" || e.key === "w" || e.key === "W" || e.key === "r" || e.key === "R") { e.preventDefault(); rotTetris(); }
    else if (e.key === " " || e.key === "Enter" || e.key === "ArrowDown") { e.preventDefault(); dropTetris(); }
  });

  if (window.MiniArcadeSettings && typeof MiniArcadeSettings.subscribe === "function") {
    MiniArcadeSettings.subscribe((key) => {
      if ((key === "theme" || key === "*") && puzzle && puzzle.type === "tetris") drawTetris(false);
    });
  }

  loadDaily();
})();
