// MiniArcade 第十三款：庄园排雷 / 联机扫雷竞速前端交互
// 严格遵循服务端权威：客户端永不持有未翻开的雷图；点击翻开/插旗/一键展开均由 MinesRoom 校验并下发增量。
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
  let gridCells = [];
  let gridRows = 0;
  let gridCols = 0;
  let inputMode = "dig";       // "dig" | "flag"
  let clockTimer = null;
  let clockOffset = 0;         // serverNow - Date.now()
  let giveUpArmed = false;
  let giveUpTimer = 0;
  let seatModal = null;

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = text || "";
    n.className = "notice" + (text ? (isErr ? " notice-error" : " notice-info") : " hidden");
  }

  function disarmGiveUp() {
    giveUpArmed = false;
    if (giveUpTimer) { clearTimeout(giveUpTimer); giveUpTimer = 0; }
    const btn = el("mnGiveUpBtn");
    if (btn) {
      btn.textContent = "放弃本局";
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
    const pubBtn = el("mnCreatePub");
    const privBtn = el("mnCreatePriv");
    if (pubBtn) pubBtn.disabled = true;
    if (privBtn) privBtn.disabled = true;
    el("mnLobbyMsg").textContent = "正在创建庄园排雷房间…";
    try {
      const r = await fetch("/api/room/new?game=mines" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.room) {
        el("mnLobbyMsg").textContent = d.error || "创建失败，请重试";
        return;
      }
      roomId = d.room;
      history.replaceState(null, "", "mines.html?room=" + encodeURIComponent(roomId));
      connectRoom();
    } catch (e) {
      el("mnLobbyMsg").textContent = "网络异常，创建失败";
    } finally {
      if (pubBtn) pubBtn.disabled = false;
      if (privBtn) privBtn.disabled = false;
    }
  }

  function setMode(mode) {
    inputMode = mode === "flag" ? "flag" : "dig";
    el("mnModeDig").classList.toggle("is-active", inputMode === "dig");
    el("mnModeFlag").classList.toggle("is-active", inputMode === "flag");
  }

  function buildGrid(rows, cols) {
    const grid = el("mnGrid");
    if (!grid) return;
    if (gridRows === rows && gridCols === cols && gridCells.length === rows * cols) return;
    gridRows = rows;
    gridCols = cols;
    grid.style.setProperty("--mn-cols", String(cols));
    grid.textContent = "";
    gridCells = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "mn-cell is-hidden";
        b.dataset.r = String(r);
        b.dataset.c = String(c);
        b.setAttribute("aria-label", `${r + 1} 行 ${c + 1} 列`);
        b.addEventListener("click", (e) => onCellPrimary(r, c, e));
        b.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          onCellFlag(r, c);
        });
        grid.appendChild(b);
        gridCells.push(b);
      }
    }
  }

  function canOperate() {
    if (!state || state.phase !== "playing" || !state.board) return false;
    if ((state.mySeat || 0) <= 0) return false;
    if (!state.board.alive || state.board.finished) return false;
    const nowSrv = Date.now() + clockOffset;
    if (state.board.stunUntil && nowSrv < state.board.stunUntil) return false;
    return true;
  }

  function onCellPrimary(r, c, e) {
    if (!canOperate()) return;
    const idx = r * gridCols + c;
    const v = state.board.cells[idx];
    if (v > 0) {
      send({ type: "chord", r, c });
      return;
    }
    if (e && e.shiftKey) {
      send({ type: "flag", r, c });
      return;
    }
    if (inputMode === "flag") {
      if (v === -2 || v === -3) send({ type: "flag", r, c });
    } else {
      if (v === -2) send({ type: "reveal", r, c });
    }
  }

  function onCellFlag(r, c) {
    if (!canOperate()) return;
    const idx = r * gridCols + c;
    const v = state.board.cells[idx];
    if (v === -2 || v === -3) send({ type: "flag", r, c });
  }

  function paintCell(idx, v, revealedMine) {
    const b = gridCells[idx];
    if (!b) return;
    b.className = "mn-cell";
    b.textContent = "";
    if (v >= 0) {
      b.classList.add("is-open");
      if (v > 0) {
        b.classList.add("n-" + v);
        b.textContent = String(v);
      }
    } else if (v === -1) {
      b.classList.add("is-mine-hit");
      b.textContent = "✸";
    } else if (v === -3) {
      b.classList.add("is-hidden", "is-flag");
      b.textContent = "⚑";
    } else if (revealedMine) {
      b.classList.add("is-mine-reveal");
      b.textContent = "●";
    } else {
      b.classList.add("is-hidden");
    }
  }

  function renderBoard() {
    const b = state && state.board;
    const rules = state && state.rules;
    const rows = b ? b.rows : (rules ? rules.rows : 12);
    const cols = b ? b.cols : (rules ? rules.cols : 12);
    buildGrid(rows, cols);

    if (!b) {
      for (let i = 0; i < gridCells.length; i++) paintCell(i, -2, false);
      el("mnMinesLeft").textContent = String(rules ? rules.mines : 22);
      el("mnShields").textContent = "♥♥♥";
      el("mnPct").textContent = "0%";
      el("mnStunBanner").classList.add("hidden");
      return;
    }

    const revealMines = Array.isArray(b.revealMines) ? b.revealMines : null;
    for (let i = 0; i < b.cells.length; i++) {
      paintCell(i, b.cells[i], !!(revealMines && revealMines[i]));
    }
    const left = Math.max(0, b.mineCount - (b.flagsCount || 0) - (b.detonatedCount || 0));
    el("mnMinesLeft").textContent = String(left);
    const sh = Math.max(0, Number(b.shields) || 0);
    el("mnShields").textContent = "♥".repeat(sh) + "♡".repeat(Math.max(0, 3 - sh));
    const pct = b.totalSafe > 0 ? Math.min(100, Math.round((b.safeRevealed / b.totalSafe) * 100)) : 0;
    el("mnPct").textContent = `${pct}%`;
    updateStunUI();
  }

  function updateStunUI() {
    const banner = el("mnStunBanner");
    if (!banner || !state || !state.board) return;
    const nowSrv = Date.now() + clockOffset;
    const rem = state.phase === "playing" && state.board.alive && state.board.stunUntil
      ? Math.max(0, state.board.stunUntil - nowSrv) : 0;
    if (rem > 0) {
      banner.textContent = `护盾震荡冷却中（${(rem / 1000).toFixed(1)}s）…`;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }
  }

  function updateClock() {
    const tEl = el("mnTimer");
    if (!tEl || !state) return;
    if (state.phase === "waiting" || !state.startedAt) {
      tEl.textContent = "00:00";
      return;
    }
    const nowSrv = state.phase === "playing" ? (Date.now() + clockOffset) : (state.board?.finishMs ? state.startedAt + state.board.finishMs : Date.now() + clockOffset);
    const elapsed = Math.max(0, Math.floor((nowSrv - state.startedAt) / 1000));
    const m = String(Math.floor(elapsed / 60)).padStart(2, "0");
    const s = String(elapsed % 60).padStart(2, "0");
    tEl.textContent = `${m}:${s}`;
    updateStunUI();
  }

  function renderRacers(racers) {
    const box = el("mnRacers");
    if (!box) return;
    box.textContent = "";
    const isSpec = state && state.mySeat === 0;
    const viewSeat = state && state.board ? state.board.viewSeat : 0;
    for (let i = 0; i < (racers || []).length; i++) {
      const r = racers[i];
      const item = document.createElement(isSpec ? "button" : "div");
      if (isSpec) item.type = "button";
      item.className = "mn-racer"
        + (r.seat === (state && state.mySeat) ? " is-me" : "")
        + (!r.alive ? " is-out" : "")
        + (r.finished ? " is-done" : "")
        + (isSpec && r.seat === viewSeat ? " is-watching" : "");
      if (isSpec) {
        item.title = "点击切换到该选手雷盘视角";
        item.addEventListener("click", () => send({ type: "watch", seat: r.seat }));
      }

      const top = document.createElement("div");
      top.className = "mn-racer-top";
      const nm = document.createElement("span");
      nm.textContent = `#${i + 1} ${r.name}${r.isBot ? " · AI" : ""}`;
      const stat = document.createElement("b");
      stat.textContent = r.finished
        ? `完赛 ${(r.finishMs / 1000).toFixed(1)}s`
        : (!r.alive ? `出局 ${r.pct}%` : `${r.pct}% · ${"♥".repeat(Math.max(0, r.shields))}`);
      top.append(nm, stat);

      const bar = document.createElement("div");
      bar.className = "mn-racer-bar";
      const fill = document.createElement("div");
      fill.className = "mn-racer-fill";
      fill.style.width = `${r.pct || 0}%`;
      bar.appendChild(fill);

      item.append(top, bar);
      box.appendChild(item);
    }
  }

  function renderSeatGrid() {
    if (!state || !window.MiniArcadeRoomUI) return;
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    MiniArcadeRoomUI.seatGrid(el("mnSeatGrid"), {
      maxSeats: 8,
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
    const card = el("mnResultCard");
    if (!card) return;
    if (!state || state.phase !== "finished") {
      card.classList.add("hidden");
      return;
    }
    card.classList.remove("hidden");
    const sc = state.scoreboard || [];
    const top = sc[0];
    el("mnResultTitle").textContent = top ? `${top.name} 夺得本局第一！` : "竞速结束";
    const reasonMap = { cleared: "安全区全部清空", timeout: "4 分钟到时按进度结算", all_eliminated: "全员出局按进度结算", last_alive: "对手离席" };
    el("mnResultSub").textContent = `${state.rules ? state.rules.label : "标准"} · ${reasonMap[state.reason] || "终局"}`;
    const rowsEl = el("mnResultRows");
    rowsEl.textContent = "";
    for (const r of sc) {
      const div = document.createElement("div");
      div.className = "rv-result-row" + (r.isWinner ? " is-win" : "");
      const left = document.createElement("span");
      left.textContent = `#${r.rank} ${r.name}${r.isBot ? "（电脑）" : ""}`;
      const right = document.createElement("b");
      const timeStr = r.finishMs > 0 ? `${(r.finishMs / 1000).toFixed(1)}s` : `${r.pct}%`;
      const deltaStr = !r.isBot && r.delta ? ` · ${r.delta > 0 ? "+" : ""}${r.delta}` : "";
      right.textContent = `${timeStr} · ${"♥".repeat(Math.max(0, r.shields))}${deltaStr}`;
      div.append(left, right);
      rowsEl.appendChild(div);
    }
  }

  function render() {
    if (!state) return;
    if (state.serverNow) clockOffset = state.serverNow - Date.now();
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const seatedCount = (state.players || []).filter((p) => p.player > 0).length;

    const diffEl = el("mnDiffSelect");
    if (diffEl) {
      diffEl.classList.toggle("hidden", !(isHost && state.phase === "waiting"));
      if (state.rules && state.rules.difficulty) diffEl.value = state.rules.difficulty;
    }
    el("mnStartBtn").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    el("mnStartBtn").disabled = seatedCount < 2;
    el("mnRematchBtn").classList.toggle("hidden", !(isHost && state.phase === "finished"));
    const canGiveUp = state.phase === "playing" && state.mySeat > 0 && state.board && state.board.alive;
    el("mnGiveUpBtn").classList.toggle("hidden", !canGiveUp);
    if (!canGiveUp) disarmGiveUp();

    renderRacers(state.racers || []);
    renderBoard();
    renderSeatGrid();
    renderResult();
    updateClock();
  }

  function applyDelta(msg) {
    if (!state || !state.board || msg.seat !== state.board.viewSeat) return;
    if (msg.serverNow) clockOffset = msg.serverNow - Date.now();
    for (const [idx, val] of (msg.changed || [])) {
      state.board.cells[idx] = val;
      paintCell(idx, val, false);
    }
    state.board.safeRevealed = msg.safeRevealed;
    state.board.flagsCount = msg.flagsCount;
    state.board.detonatedCount = msg.detonatedCount;
    state.board.shields = msg.shields;
    state.board.stunUntil = msg.stunUntil;
    state.board.alive = msg.alive;
    state.board.finished = msg.finished;
    state.board.finishMs = msg.finishMs;

    const left = Math.max(0, state.board.mineCount - (msg.flagsCount || 0) - (msg.detonatedCount || 0));
    el("mnMinesLeft").textContent = String(left);
    const sh = Math.max(0, Number(msg.shields) || 0);
    el("mnShields").textContent = "♥".repeat(sh) + "♡".repeat(Math.max(0, 3 - sh));
    const pct = state.board.totalSafe > 0 ? Math.min(100, Math.round((msg.safeRevealed / state.board.totalSafe) * 100)) : 0;
    el("mnPct").textContent = `${pct}%`;
    updateStunUI();

    if (msg.hitMine) {
      if (window.MiniArcadeSound) MiniArcadeSound.penalty();
      if (window.MiniArcadeHaptics) MiniArcadeHaptics.impact();
      notice(msg.eliminated ? "护盾耗尽，你已出局！" : `踩到地雷！护盾 -1（震荡冷却 2 秒）`, true);
      if (feed) feed.push("mines_boom", msg.eliminated ? "你护盾耗尽出局" : `你触雷损失 1 枚护盾`);
    } else if ((msg.changed || []).length > 0) {
      if (window.MiniArcadeSound) MiniArcadeSound.stone();
      if (window.MiniArcadeHaptics) MiniArcadeHaptics.tap();
      if (msg.finished && feed) feed.push("mines_clear", `成功清空全部安全区！用时 ${(msg.finishMs / 1000).toFixed(1)}s`);
    }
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
    if (window.MiniArcadeRoomUI) MiniArcadeRoomUI.trackRtt(sock, "mines");
    if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);

    sock.addEventListener("open", () => {
      if (reconnectAttempts > 0) notice("已重新连接房间", false);
      reconnectAttempts = 0;
    });
    sock.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "state") {
        const prevPhase = state ? state.phase : "";
        state = msg;
        render();
        if (prevPhase === "playing" && msg.phase === "finished") {
          if (window.MiniArcadeSound) {
            if (msg.winner === msg.mySeat) MiniArcadeSound.win();
            else MiniArcadeSound.lose();
          }
          if (window.MiniArcadeHaptics) MiniArcadeHaptics.win();
        }
      } else if (msg.type === "cellDelta") {
        applyDelta(msg);
      } else if (msg.type === "racers") {
        if (state) state.racers = msg.racers || [];
        if (msg.serverNow) clockOffset = msg.serverNow - Date.now();
        renderRacers(msg.racers || []);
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
    el("mnLobby").classList.add("hidden");
    el("mnRoom").classList.remove("hidden");
    el("mnRoomHead").textContent = "房间号 " + roomId;
    if (!feed && window.MiniArcadeFeed) {
      feed = MiniArcadeFeed.create(el("feed"), {
        visible: 6,
        empty: "开赛后，触雷震荡、出局与清场完赛播报会记录在这里"
      });
    }
    if (!clockTimer) clockTimer = setInterval(updateClock, 250);
    openSocket();
  }

  seatModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
    ? MiniArcadeA11y.bindModal(el("mnSeatPanel"))
    : { open: () => el("mnSeatPanel").classList.remove("hidden"), close: () => el("mnSeatPanel").classList.add("hidden") };

  el("mnCreatePub").addEventListener("click", () => createRoom(false));
  el("mnCreatePriv").addEventListener("click", () => createRoom(true));
  el("mnJoinBtn").addEventListener("click", () => {
    const code = el("mnJoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("mnLobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "mines.html?room=" + encodeURIComponent(code);
  });
  el("mnDiffSelect").addEventListener("change", () => {
    send({ type: "setRules", difficulty: el("mnDiffSelect").value });
  });
  el("mnStartBtn").addEventListener("click", () => send({ type: "start" }));
  el("mnRematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("mnSeatBtn").addEventListener("click", () => { renderSeatGrid(); seatModal.open(el("mnSeatBtn")); });
  el("mnCloseSeatBtn").addEventListener("click", () => seatModal.close(true));
  el("mnModeDig").addEventListener("click", () => setMode("dig"));
  el("mnModeFlag").addEventListener("click", () => setMode("flag"));
  el("mnGiveUpBtn").addEventListener("click", () => {
    if (!state || state.phase !== "playing" || state.mySeat <= 0) return;
    if (!giveUpArmed) {
      giveUpArmed = true;
      el("mnGiveUpBtn").textContent = "再点一次确认放弃";
      el("mnGiveUpBtn").classList.add("is-armed");
      giveUpTimer = setTimeout(disarmGiveUp, 3500);
      return;
    }
    disarmGiveUp();
    send({ type: "resign" });
  });
  el("mnCopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制房间邀请链接：" + roomId, false);
  });
  el("mnLeaveBtn").addEventListener("click", () => {
    leaving = true;
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
    send({ type: "leave" });
    setTimeout(() => location.replace("index.html"), 250);
  });

  window.__pageReady = "mines";
  ensureLogin().then(async (ok) => {
    if (!ok) return;
    try { window.__mnRules = await import("/mines-core.js?v=20261223b"); } catch (e) { /* 降级 */ }
    if (/^\d{6}$/.test(roomId)) connectRoom();
    else if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("minesLobby", { delay: 700 });
  });
})();
