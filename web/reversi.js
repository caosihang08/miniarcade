// MiniArcade 第十二款：黑白棋 / 奥赛罗（Reversi）前端交互
// 严格遵循服务端权威：客户端仅预览合法落点与翻子数，实际落子/翻子/结算全由 ReversiRoom 判定。
(() => {
  const el = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let roomId = params.get("room") || "";
  let ws = null;
  let me = null;
  let state = null;
  let leaving = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let feed = null;
  let cells = [];
  let legalMap = new Map();     // "r,c" -> [[fr, fc], ...]
  let prevBoardStr = "";
  let pendingCell = null;       // 触屏二次确认落点 { r, c }
  let resignArmed = false;
  let resignTimer = 0;
  let seatModal = null;

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = text || "";
    n.className = "notice" + (text ? (isErr ? " notice-error" : " notice-info") : " hidden");
  }

  function disarmResign() {
    resignArmed = false;
    if (resignTimer) { clearTimeout(resignTimer); resignTimer = 0; }
    const btn = el("rvResignBtn");
    if (btn) {
      btn.textContent = "认输";
      btn.classList.remove("is-armed");
    }
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  async function ensureLogin() {
    try {
      const r = await fetch("/api/me", { cache: "no-store" });
      const d = await r.json();
      if (!d.user) {
        location.href = "auth.html?next=" + encodeURIComponent(location.pathname + location.search);
        return false;
      }
      me = d.user;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function createRoom(isPrivate) {
    const pubBtn = el("rvCreatePub");
    const privBtn = el("rvCreatePriv");
    if (pubBtn) pubBtn.disabled = true;
    if (privBtn) privBtn.disabled = true;
    el("rvLobbyMsg").textContent = "正在创建黑白棋房间…";
    try {
      const r = await fetch("/api/room/new?game=reversi" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.room) {
        el("rvLobbyMsg").textContent = d.error || "创建失败，请重试";
        return;
      }
      roomId = d.room;
      history.replaceState(null, "", "reversi.html?room=" + encodeURIComponent(roomId));
      connectRoom();
    } catch (e) {
      el("rvLobbyMsg").textContent = "网络异常，创建失败";
    } finally {
      if (pubBtn) pubBtn.disabled = false;
      if (privBtn) privBtn.disabled = false;
    }
  }

  function buildBoardDom() {
    const grid = el("rvBoard");
    if (!grid || cells.length === 64) return;
    grid.textContent = "";
    cells = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rv-cell" + (((r === 0 || r === 7) && (c === 0 || c === 7)) ? " is-corner" : "");
        btn.dataset.r = String(r);
        btn.dataset.c = String(c);
        btn.setAttribute("aria-label", `${r + 1} 行 ${c + 1} 列`);

        const disc = document.createElement("span");
        disc.className = "rv-disc";
        const hint = document.createElement("span");
        hint.className = "rv-hint-dot";
        btn.append(disc, hint);

        btn.addEventListener("mouseenter", () => showFlipPreview(r, c));
        btn.addEventListener("mouseleave", clearFlipPreview);
        btn.addEventListener("focus", () => showFlipPreview(r, c));
        btn.addEventListener("blur", clearFlipPreview);
        btn.addEventListener("click", () => onCellClick(r, c));

        grid.appendChild(btn);
        cells.push(btn);
      }
    }
  }

  function clearFlipPreview() {
    for (let i = 0; i < cells.length; i++) {
      cells[i].classList.remove("is-will-flip");
    }
  }

  function showFlipPreview(r, c) {
    clearFlipPreview();
    const flips = legalMap.get(`${r},${c}`);
    if (!flips || !flips.length) return;
    for (let i = 0; i < flips.length; i++) {
      const idx = flips[i][0] * 8 + flips[i][1];
      if (cells[idx]) cells[idx].classList.add("is-will-flip");
    }
  }

  function onCellClick(r, c) {
    if (!state || state.phase !== "playing" || state.mySeat !== state.turn) return;
    if (!legalMap.has(`${r},${c}`)) return;
    const needConfirm = typeof IS_COARSE_POINTER !== "undefined" && IS_COARSE_POINTER
      && (!window.MiniArcadeSettings || MiniArcadeSettings.tapConfirm());
    if (needConfirm && !(pendingCell && pendingCell.r === r && pendingCell.c === c)) {
      pendingCell = { r, c };
      renderBoard();
      showFlipPreview(r, c);
      notice(`再次点击 (${r + 1},${c + 1}) 确认落子（翻转 ${legalMap.get(`${r},${c}`).length} 子）`, false);
      return;
    }
    pendingCell = null;
    clearFlipPreview();
    notice("");
    send({ type: "move", r, c });
  }

  function renderBoard() {
    buildBoardDom();
    const s = state;
    if (!s) return;
    const bStr = String(s.board || "");
    legalMap = new Map();
    if (s.phase === "playing" && s.mySeat === s.turn && Array.isArray(s.legalMoves)) {
      for (const m of s.legalMoves) {
        legalMap.set(`${m.r},${m.c}`, m.flips || []);
      }
    }
    const last = s.lastMove || null;
    const flipSet = new Set();
    if (last && Array.isArray(last.flips) && prevBoardStr && prevBoardStr !== bStr) {
      for (const [fr, fc] of last.flips) flipSet.add(fr * 8 + fc);
    }

    for (let i = 0; i < 64; i++) {
      const r = (i / 8) | 0;
      const c = i % 8;
      const cell = cells[i];
      const v = Number(bStr[i]) || 0;
      const disc = cell.firstElementChild;
      const hint = cell.lastElementChild;
      const flips = legalMap.get(`${r},${c}`);
      const isLegal = !!flips && v === 0;
      const isLast = !!(last && last.r === r && last.c === c);
      const isPending = !!(pendingCell && pendingCell.r === r && pendingCell.c === c && isLegal);

      cell.classList.toggle("is-legal", isLegal);
      cell.classList.toggle("is-last", isLast);
      cell.classList.toggle("is-pending", isPending);
      cell.disabled = !isLegal;

      disc.className = "rv-disc"
        + (v === 1 ? " is-black" : v === 2 ? " is-white" : " is-empty")
        + (flipSet.has(i) ? " is-flipping" : "");
      hint.textContent = isLegal ? `+${flips.length}` : "";
    }
    prevBoardStr = bStr;
  }

  function renderSeatGrid() {
    if (!state || !window.MiniArcadeRoomUI) return;
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    MiniArcadeRoomUI.seatGrid(el("rvSeatGrid"), {
      maxSeats: 2,
      players: state.players || [],
      mySeat: state.mySeat || 0,
      isHost,
      locked: state.phase === "playing",
      botLocked: state.phase === "playing",
      onSit: (seat) => send({ type: "sit", seat }),
      onSpectate: () => send({ type: "stand" }),
      onProfile: (uid) => { location.href = "profile.html?uid=" + encodeURIComponent(uid); },
      onAddBot: (seat, level) => send({ type: "addBot", seat, level }),
      onRemoveBot: (seat) => send({ type: "removeBot", seat })
    });
  }

  function renderResult() {
    const card = el("rvResultCard");
    if (!card) return;
    if (!state || state.phase !== "finished") {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    const c = state.counts || { black: 0, white: 0 };
    const reasonMap = {
      full: "棋盘落满",
      no_moves: "双方无子可下",
      wipeout: "全盘清场",
      resign: "对方认输",
      disconnect: "对手掉线超时",
      abort: "对局作废"
    };
    const wText = state.winner === 1 ? "黑方获胜" : state.winner === 2 ? "白方获胜" : state.winner === 3 ? "双方平局" : "本局作废";
    el("rvResultTitle").textContent = `${wText}（${c.black} : ${c.white}）`;
    el("rvResultSub").textContent = `${reasonMap[state.reason] || "终局"} · 共 ${state.moveCount || 0} 手`;
    const rowsEl = el("rvResultRows");
    rowsEl.textContent = "";
    for (const r of (state.scoreboard || [])) {
      const div = document.createElement("div");
      div.className = "rv-result-row" + (r.isWinner ? " is-win" : "");
      const left = document.createElement("span");
      left.textContent = `${r.seat === 1 ? "黑" : "白"} · ${r.name}${r.isBot ? "（电脑）" : ""}`;
      const right = document.createElement("b");
      const deltaStr = !r.isBot && r.delta ? ` · ${r.delta > 0 ? "+" : ""}${r.delta}` : "";
      right.textContent = `${r.score} 子${deltaStr}`;
      div.append(left, right);
      rowsEl.appendChild(div);
    }
  }

  function render() {
    if (!state) return;
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const p1 = (state.players || []).find((p) => p.player === 1);
    const p2 = (state.players || []).find((p) => p.player === 2);
    const counts = state.counts || { black: 2, white: 2, empty: 60 };

    el("rvBlackName").textContent = p1 ? `${p1.name}${p1.isBot ? " · 电脑" : ""}` : "黑方 · 空座";
    el("rvWhiteName").textContent = p2 ? `${p2.name}${p2.isBot ? " · 电脑" : ""}` : "白方 · 空座";
    el("rvBlackTag").textContent = state.mySeat === 1 ? "你 · 先手" : (p1 && p1.connected === false ? "掉线中" : "先手");
    el("rvWhiteTag").textContent = state.mySeat === 2 ? "你 · 后手" : (p2 && p2.connected === false ? "掉线中" : "后手");
    el("rvBlackCount").textContent = String(counts.black);
    el("rvWhiteCount").textContent = String(counts.white);

    const total = Math.max(1, counts.black + counts.white);
    el("rvDomBlack").style.width = `${Math.round((counts.black / total) * 100)}%`;
    el("rvBlackCard").classList.toggle("is-turn", state.phase === "playing" && state.turn === 1);
    el("rvWhiteCard").classList.toggle("is-turn", state.phase === "playing" && state.turn === 2);
    el("rvMoveMeta").textContent = `第 ${state.moveCount || 0} 手 · 剩余 ${counts.empty} 空位`;

    const turnEl = el("rvTurnText");
    if (state.phase === "waiting") {
      turnEl.textContent = p1 && p2 ? "双方已就绪，等待房主开局" : "等待玩家入座（可点「座位与电脑」补电脑）";
    } else if (state.phase === "playing") {
      const turnName = state.turn === 1 ? (p1?.name || "黑方") : (p2?.name || "白方");
      turnEl.textContent = state.mySeat === state.turn ? "轮到你落子" : `轮到 ${turnName}（${state.turn === 1 ? "黑" : "白"}）`;
    } else {
      turnEl.textContent = state.winner === 1 ? "黑方获胜" : state.winner === 2 ? "白方获胜" : state.winner === 3 ? "平局" : "本局作废";
      disarmResign();
    }

    el("rvStartBtn").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    el("rvStartBtn").disabled = !(p1 && p2);
    el("rvRematchBtn").classList.toggle("hidden", !(isHost && state.phase === "finished"));
    el("rvResignBtn").classList.toggle("hidden", !(state.phase === "playing" && state.mySeat > 0));

    renderBoard();
    renderSeatGrid();
    renderResult();
  }

  function scheduleReconnect() {
    if (leaving || reconnectTimer) return;
    reconnectAttempts += 1;
    const delay = Math.min(8000, 1000 * Math.pow(1.6, Math.min(reconnectAttempts - 1, 5)));
    notice(`连接已断开，${Math.round(delay / 1000)} 秒后自动重连…`, true);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!leaving) openSocket();
    }, delay);
  }

  function openSocket() {
    if (leaving) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(roomId)}`);
    ws = sock;
    if (window.MiniArcadeRoomUI) MiniArcadeRoomUI.trackRtt(sock, "reversi");
    if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);

    sock.addEventListener("open", () => {
      if (reconnectAttempts > 0) notice("已重新连接房间", false);
      reconnectAttempts = 0;
    });
    sock.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "state") {
        const prevCount = state ? (state.moveCount || 0) : 0;
        const prevPhase = state ? state.phase : "";
        state = msg;
        render();
        if (msg.moveCount > prevCount && msg.lastMove) {
          if (window.MiniArcadeSound) MiniArcadeSound.stone();
          if (window.MiniArcadeHaptics) MiniArcadeHaptics.tap();
          if (feed) {
            const who = msg.lastMove.player === 1 ? "黑方" : "白方";
            feed.push("reversi_flip", `${who} 落 (${msg.lastMove.r + 1},${msg.lastMove.c + 1})，翻转 ${msg.lastMove.flips.length} 枚`);
          }
        }
        if (prevPhase === "playing" && msg.phase === "finished") {
          if (window.MiniArcadeSound) {
            if (msg.winner === msg.mySeat) MiniArcadeSound.win();
            else if (msg.winner === 3) MiniArcadeSound.draw();
            else MiniArcadeSound.lose();
          }
          if (window.MiniArcadeHaptics) MiniArcadeHaptics.win();
        }
      } else if (msg.type === "pass") {
        if (window.MiniArcadeSound) MiniArcadeSound.pass();
        if (feed) feed.push("reversi_pass", `${msg.seat === 1 ? "黑方" : "白方"} 无子可下，自动跳过`);
      } else if (msg.type === "error") {
        notice(msg.text || "操作无效", true);
        if (window.MiniArcadeSound) MiniArcadeSound.penalty();
      } else if (msg.type === "system") {
        if (feed) feed.push("info", msg.text || "");
      } else if (msg.type === "dissolved" || msg.type === "roomClosed") {
        leaving = true;
        notice(msg.text || "房间已解散，正在返回首页…", true);
        setTimeout(() => location.replace("/?closed=1"), 1200);
      } else if (msg.type === "kicked") {
        leaving = true;
        notice(msg.text || "账号已在其他窗口加入本房间", true);
      } else if (msg.type === "left") {
        leaving = true;
        location.replace("index.html");
      } else if (msg.type === "cheer" && window.MiniArcadeCheer) {
        MiniArcadeCheer.onMessage(msg);
      } else if (msg.type === "cheerPrompt" && window.MiniArcadeCheer) {
        MiniArcadeCheer.onPrompt(msg);
      }
    });
    sock.addEventListener("close", () => {
      if (ws === sock) scheduleReconnect();
    });
    sock.addEventListener("error", () => {
      try { sock.close(); } catch (e) { /* 忽略 */ }
    });
  }

  function connectRoom() {
    el("rvLobby").classList.add("hidden");
    el("rvRoom").classList.remove("hidden");
    el("rvRoomHead").textContent = "房间号 " + roomId;
    if (!feed && window.MiniArcadeFeed) {
      feed = MiniArcadeFeed.create(el("feed"), {
        visible: 6,
        empty: "开局后，每次夹击翻子、占角与无子跳过会记录在这里"
      });
    }
    buildBoardDom();
    openSocket();
  }

  seatModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
    ? MiniArcadeA11y.bindModal(el("rvSeatPanel"))
    : { open: () => el("rvSeatPanel").classList.remove("hidden"), close: () => el("rvSeatPanel").classList.add("hidden") };

  el("rvCreatePub").addEventListener("click", () => createRoom(false));
  el("rvCreatePriv").addEventListener("click", () => createRoom(true));
  el("rvJoinBtn").addEventListener("click", () => {
    const code = el("rvJoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("rvLobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "reversi.html?room=" + encodeURIComponent(code);
  });
  el("rvStartBtn").addEventListener("click", () => send({ type: "start" }));
  el("rvRematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("rvSeatBtn").addEventListener("click", () => { renderSeatGrid(); seatModal.open(el("rvSeatBtn")); });
  el("rvCloseSeatBtn").addEventListener("click", () => seatModal.close(true));
  el("rvResignBtn").addEventListener("click", () => {
    if (!state || state.phase !== "playing" || state.mySeat <= 0) return;
    if (!resignArmed) {
      resignArmed = true;
      el("rvResignBtn").textContent = "再点一次确认认输";
      el("rvResignBtn").classList.add("is-armed");
      resignTimer = setTimeout(disarmResign, 3500);
      return;
    }
    disarmResign();
    send({ type: "resign" });
  });
  el("rvCopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制房间邀请链接：" + roomId, false);
  });
  el("rvLeaveBtn").addEventListener("click", () => {
    leaving = true;
    send({ type: "leave" });
    setTimeout(() => location.replace("index.html"), 250);
  });

  window.__pageReady = "reversi";
  ensureLogin().then((ok) => {
    if (!ok) return;
    if (/^\d{6}$/.test(roomId)) connectRoom();
    else if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("reversiLobby", { delay: 700 });
  });
})();
