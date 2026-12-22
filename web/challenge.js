// T5 挑战书前端：只展示服务端给的状态，只把"我想走哪一步 / 我要认输 / 我要发起"发给服务端。
// 不判定胜负、不产生任何结果、不上报成绩；同源脚本、无框架、无内联脚本，所有文本都走 textContent。
// 支持两款：五子棋（点格子落子）与中国象棋（先点棋子看落点，再点落点走子）。
(function () {
  const el = (id) => document.getElementById(id);
  const listEl = el("challengeList");
  if (!listEl) return;

  const listHintEl = el("challengeListHint");
  const statusEl = el("challengeStatus");
  const metaEl = el("challengeMeta");
  const boardEl = el("challengeBoard");
  const chessEl = el("challengeChessBoard");
  const hintEl = el("challengeHint");
  const resignBtn = el("challengeResign");
  const refreshBtn = el("challengeRefresh");
  const uidInput = el("challengeUid");
  const gameSelect = el("challengeGame");
  const createBtn = el("challengeCreate");
  const createHintEl = el("challengeCreateHint");

  let current = null;      // 正在看的挑战书（服务端返回的完整状态）
  let currentId = "";
  let cells = [];          // 五子棋 15×15 的格子按钮，只建一次
  let chessApi = null;     // 象棋棋盘渲染器
  let selected = null;     // 象棋：已选中的棋子 { r, c }
  let targets = [];        // 象棋：选中棋子的合法落点（仅提示，服务端才判定）
  let pollTimer = 0;
  let reqSeq = 0;
  let busy = false;        // 防止连续双击重复发送落子/认输
  let pendingCell = null;  // 触屏二次确认落子预览 { row, col }
  let resignArmed = false;
  let resignTimer = 0;

  function disarmResign() {
    resignArmed = false;
    if (resignTimer) { clearTimeout(resignTimer); resignTimer = 0; }
    if (resignBtn) {
      resignBtn.textContent = "认输";
      resignBtn.classList.remove("is-armed");
    }
  }

  function setHint(text) {
    if (hintEl) hintEl.textContent = text || "";
  }

  function setCreateHint(text) {
    if (createHintEl) createHintEl.textContent = text || "";
  }

  function leftText(ms) {
    if (!ms || ms <= 0) return "已到时限";
    const min = Math.floor(ms / 60000);
    const days = Math.floor(min / 1440);
    const hours = Math.floor((min % 1440) / 60);
    const mins = min % 60;
    if (days > 0) return `剩余 ${days} 天 ${hours} 小时`;
    if (hours > 0) return `剩余 ${hours} 小时 ${mins} 分`;
    return `剩余 ${mins} 分`;
  }

  function sideName(c, seat) {
    const side = seat === 1 ? c.challenger : c.opponent;
    const uid = side && side.uid ? `#${side.uid}` : "";
    return `${(side && side.name) || "玩家"}${uid}`;
  }

  function isChess(c) {
    return !!c && c.game === "chess";
  }

  function reasonText(c) {
    if (isChess(c)) {
      const map = {
        checkmate: "将死", stalemate: "困毙", perpetual_check: "长将判负",
        repetition: "三次重复和棋", resign: "对方认输", timeout: "对方超时"
      };
      return map[c.reason] || "终局";
    }
    return c.reason === "resign" ? "对方认输" : c.reason === "timeout" ? "对方超时" : "五子连珠";
  }

  function statusText(c) {
    if (c.status === "finished") {
      if (c.winner === 3 || c.reason === "draw" || c.reason === "repetition") {
        return isChess(c) ? "和棋（三次重复）" : "平局（棋盘已满）";
      }
      return `${sideName(c, c.winner)} 获胜 · ${reasonText(c)}`;
    }
    return c.me.is_turn ? "轮到你走" : `等 ${sideName(c, c.turn)} 走`;
  }

  function renderList(data) {
    const list = (data && data.challenges) || [];
    listEl.replaceChildren();
    if (!list.length) {
      if (listHintEl) listHintEl.textContent = "还没有挑战书：填上面的 UID 发一封吧";
      return;
    }
    if (listHintEl) listHintEl.textContent = `共 ${list.length} 封 · 每 ${Math.round((data.turn_ms || 0) / 3600000)} 小时一步`;
    for (const c of list) {
      const li = document.createElement("li");
      li.className = "challenge-row" + (c.id === currentId ? " is-current" : "");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "challenge-row-btn";
      const other = c.me.seat === 1 ? c.opponent : c.challenger;
      btn.textContent = `${c.gameLabel} · 对 ${(other && other.name) || "玩家"} · 第 ${c.move_count} 手 · ${statusText(c)}`;
      btn.addEventListener("click", () => select(c.id));
      li.appendChild(btn);
      listEl.appendChild(li);
    }
  }

  // ===== 五子棋棋盘 =====
  function buildBoard(size) {
    boardEl.replaceChildren();
    cells = [];
    for (let r = 0; r < size; r++) {
      const rowCells = [];
      for (let c = 0; c < size; c++) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "challenge-cell";
        b.setAttribute("aria-label", `${r + 1} 行 ${c + 1} 列`);
        b.addEventListener("click", () => onCell(r, c));
        boardEl.appendChild(b);
        rowCells.push(b);
      }
      cells.push(rowCells);
    }
  }

  function renderGomokuBoard(c) {
    const board = c.board || [];
    const size = board.length || 15;
    if (cells.length !== size) buildBoard(size);
    const win = new Set((c.win_line || []).map((p) => `${p[0]},${p[1]}`));
    const canMove = c.status === "active" && c.me.is_turn;
    for (let r = 0; r < size; r++) {
      for (let col = 0; col < size; col++) {
        const v = board[r][col];
        const b = cells[r][col];
        const isPending = !!pendingCell && pendingCell.row === r && pendingCell.col === col && v === 0;
        b.className = "challenge-cell"
          + (v === 1 ? " is-black" : v === 2 ? " is-white" : "")
          + (c.last_move && c.last_move.row === r && c.last_move.col === col ? " is-last" : "")
          + (win.has(`${r},${col}`) ? " is-win" : "")
          + (isPending ? " is-pending" : "");
        b.disabled = !(canMove && v === 0);
      }
    }
  }

  // ===== 象棋棋盘 =====
  function renderChessBoard() {
    const c = current;
    if (!c || !chessEl) return;
    if (!chessApi) {
      chessApi = MiniArcadeChessBoard.mount(chessEl);
      chessApi.onCellClick = onChessCell;
    }
    const Chess = window.MiniArcadeChess;
    const board = c.board || [];
    const turnSide = Chess ? (c.turn === 1 ? Chess.RED : Chess.BLACK) : "";
    const inCheck = (Chess && c.status === "active" && turnSide && Chess.inCheck(board, turnSide)) ? turnSide : "";
    chessApi.render({
      board,
      flipped: c.me.seat === 2,          // 执黑时翻转：自己始终在下方
      lastMove: c.last_move && c.last_move.from ? { from: c.last_move.from, to: c.last_move.to } : null,
      selected,
      targets,
      inCheck
    });
  }

  function onChessCell(r, col) {
    const c = current;
    if (!c || c.status !== "active" || !c.me.is_turn) return;
    const Chess = window.MiniArcadeChess;
    if (!Chess) return;
    const board = c.board || [];
    const mySide = c.me.seat === 1 ? Chess.RED : Chess.BLACK;
    if (selected && targets.some((t) => t.r === r && t.c === col)) {
      const from = selected;
      selected = null;
      targets = [];
      act(`/api/challenges/${encodeURIComponent(c.id)}/move`, { from, to: { r, c: col } });
      return;
    }
    const p = board[r] && board[r][col];
    if (p && p.side === mySide) {
      if (selected && selected.r === r && selected.c === col) {
        selected = null;
        targets = [];
      } else {
        selected = { r, c: col };
        targets = Chess.legalMovesFrom(board, r, col).map((m) => ({ r: m.to.r, c: m.to.c }));
        if (!targets.length) setHint("这个子现在没有能走的地方");
      }
      renderChessBoard();
      return;
    }
    if (selected) {
      selected = null;
      targets = [];
      renderChessBoard();
    }
  }

  function renderDetail() {
    const c = current;
    if (!c) {
      if (statusEl) statusEl.textContent = "从左边选一封挑战书";
      if (metaEl) metaEl.textContent = "";
      if (resignBtn) resignBtn.disabled = true;
      return;
    }
    if (statusEl) statusEl.textContent = statusText(c);
    if (metaEl) {
      const parts = isChess(c)
        ? [`红：${sideName(c, 1)}`, `黑：${sideName(c, 2)}`, `第 ${c.move_count} 手`]
        : [`黑：${sideName(c, 1)}`, `白：${sideName(c, 2)}`, `第 ${c.move_count} 手`];
      if (c.status === "active") parts.push(leftText(c.remaining_ms));
      metaEl.textContent = parts.join(" · ");
    }
    const chess = isChess(c);
    if (boardEl) boardEl.classList.toggle("hidden", chess);
    if (chessEl) chessEl.classList.toggle("hidden", !chess);
    if (chess) renderChessBoard();
    else renderGomokuBoard(c);
    if (resignBtn) resignBtn.disabled = c.status !== "active";
  }

  async function loadList() {
    try {
      const res = await fetch("/api/challenges", { cache: "no-store" });
      if (res.status === 401) {
        if (listHintEl) listHintEl.textContent = "请先登录后再看挑战书";
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      renderList(await res.json());
    } catch (e) {
      if (listHintEl) listHintEl.textContent = "挑战书列表读取失败，请稍后再试";
    }
  }

  async function loadDetail(id) {
    const reqId = ++reqSeq;
    try {
      const res = await fetch(`/api/challenges/${encodeURIComponent(id)}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (reqId !== reqSeq) return;
      if (!res.ok) {
        setHint(data.error || "这封挑战书读不到");
        return;
      }
      current = data.challenge;
      selected = null;
      targets = [];
      pendingCell = null;
      disarmResign();
      renderDetail();
      setHint("");
    } catch (e) {
      if (reqId === reqSeq) setHint("网络异常，请稍后再试");
    }
  }

  function select(id) {
    currentId = id;
    pendingCell = null;
    disarmResign();
    renderDetail();
    loadDetail(id);
    loadList();
  }

  async function act(path, body) {
    if (busy) return;
    busy = true;
    disarmResign();
    setHint("处理中…");
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {})
      });
      const data = await res.json().catch(() => ({}));
      if (data.challenge) {
        current = data.challenge;
        selected = null;
        targets = [];
        pendingCell = null;
        renderDetail();
      }
      setHint(res.ok ? "" : (data.error || `操作失败（HTTP ${res.status}）`));
      await loadList();
    } catch (e) {
      setHint("网络异常，请稍后再试");
    } finally {
      busy = false;
    }
  }

  function onCell(row, col) {
    if (busy || !current || current.status !== "active" || !current.me.is_turn) return;
    const needConfirm = typeof IS_COARSE_POINTER !== "undefined" && IS_COARSE_POINTER
      && (!window.MiniArcadeSettings || MiniArcadeSettings.tapConfirm());
    if (needConfirm && !(pendingCell && pendingCell.row === row && pendingCell.col === col)) {
      pendingCell = { row, col };
      renderGomokuBoard(current);
      setHint("再次点击同一格确认落子");
      return;
    }
    pendingCell = null;
    act(`/api/challenges/${encodeURIComponent(current.id)}/move`, { row, col });
  }

  if (resignBtn) {
    resignBtn.addEventListener("click", () => {
      if (busy || !current || current.status !== "active") return;
      if (!resignArmed) {
        resignArmed = true;
        resignBtn.textContent = "再点一次确认认输";
        resignBtn.classList.add("is-armed");
        setHint("3.5 秒内再次点击「确认认输」即刻认负");
        resignTimer = setTimeout(disarmResign, 3500);
        return;
      }
      disarmResign();
      act(`/api/challenges/${encodeURIComponent(current.id)}/resign`, {});
    });
  }

  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      loadList();
      if (currentId) loadDetail(currentId);
    });
  }

  if (createBtn && uidInput) {
    createBtn.addEventListener("click", async () => {
      const opponentUid = (uidInput.value || "").trim();
      if (!opponentUid) {
        setCreateHint("先填对手的 UID");
        return;
      }
      if (createBtn.disabled) return;
      const game = gameSelect && gameSelect.value === "chess" ? "chess" : "gomoku";
      createBtn.disabled = true;
      setCreateHint("发送中…");
      try {
        const res = await fetch("/api/challenges", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ game, opponentUid })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setCreateHint(data.error || `发起失败（HTTP ${res.status}）`);
          return;
        }
        setCreateHint("挑战书已发出，等对方方便时走一步");
        uidInput.value = "";
        await loadList();
        if (data.challenge && data.challenge.id) select(data.challenge.id);
      } catch (e) {
        setCreateHint("网络异常，请稍后再试");
      } finally {
        createBtn.disabled = false;
      }
    });
  }

  // 页面可见时每 20 秒拉一次：超时判负与对手落子都不依赖客户端时钟，由服务端决定
  function startPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      loadList();
      if (currentId) loadDetail(currentId);
    }, 20000);
  }

  loadList();
  startPoll();
})();
