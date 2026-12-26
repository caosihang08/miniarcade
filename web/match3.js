// MiniArcade 第十六款：秘石连消 / 宝石对决（Match-3 Cascade Battle）前端交互
// 严格遵循服务端权威：本地仅用于实时合法交换校验与提示高亮，所有连锁、得分与石化封印均由 Match3Room 裁定。
(() => {
  const el = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let roomId = params.get("room") || "";
  let core = null;
  let ws = null;
  let me = null;
  let state = null;
  let leaving = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let pingTimer = null;
  let tickTimer = null;
  let feed = null;
  let seatModal = null;
  let serverOffset = 0;
  let cellEls = [];
  let selected = null;
  let hintPair = null;
  let dragStart = null;
  let bannerTimer = 0;

  const coreReady = import("/match3-core.js?v=20261226a").then((m) => { core = m; return m; });

  // 六种高对比度几何秘石符印（色彩 + 形状双编码，色弱友好，无 emoji 杂音）
  const GEM_GLYPH = ["", "◆", "▼", "⬡", "▲", "✦", "☾"];
  const SPEC_BADGE = ["", "↔", "↕", "✸", "◈"];

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = text || "";
    n.className = "notice" + (text ? (isErr ? " notice-error" : " notice-info") : " hidden");
  }

  function showComboBanner(text, tone) {
    const b = el("m3ComboBanner");
    if (!b) return;
    b.textContent = text;
    b.className = "m3-combo-banner" + (tone ? " " + tone : "");
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => b.classList.add("hidden"), 1500);
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function buildGrid() {
    const box = el("m3Grid");
    box.textContent = "";
    cellEls = [];
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "m3-cell";
        btn.dataset.r = String(r);
        btn.dataset.c = String(c);
        btn.setAttribute("aria-label", `第 ${r + 1} 行第 ${c + 1} 列`);
        btn.addEventListener("pointerdown", (e) => onPointerDown(e, r, c));
        btn.addEventListener("pointerup", (e) => onPointerUp(e, r, c));
        btn.addEventListener("click", () => onCellClick(r, c));
        box.appendChild(btn);
        cellEls.push(btn);
      }
    }
  }

  function trySwap(r1, c1, r2, c2) {
    if (!state || state.phase !== "playing" || state.mySeat <= 0) return;
    if (!state.board || !state.board.grid) return;
    if (core && !core.canSwapPair(state.board.grid, r1, c1, r2, c2)) {
      if (window.MiniArcadeSound) MiniArcadeSound.penalty();
      const idx1 = r1 * 8 + c1;
      const idx2 = r2 * 8 + c2;
      if (cellEls[idx1]) cellEls[idx1].classList.add("is-shake");
      if (cellEls[idx2]) cellEls[idx2].classList.add("is-shake");
      setTimeout(() => {
        if (cellEls[idx1]) cellEls[idx1].classList.remove("is-shake");
        if (cellEls[idx2]) cellEls[idx2].classList.remove("is-shake");
      }, 260);
      return;
    }
    selected = null;
    hintPair = null;
    renderBoard();
    send({ type: "swap", r1, c1, r2, c2 });
  }

  function onPointerDown(e, r, c) {
    if (!state || state.phase !== "playing" || state.mySeat <= 0) return;
    dragStart = { r, c, x: e.clientX, y: e.clientY };
  }

  function onPointerUp(e, r, c) {
    if (!dragStart) return;
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    const start = dragStart;
    dragStart = null;
    if (Math.hypot(dx, dy) < 22) return;
    let tr = start.r, tc = start.c;
    if (Math.abs(dx) > Math.abs(dy)) tc += dx > 0 ? 1 : -1;
    else tr += dy > 0 ? 1 : -1;
    if (tr >= 0 && tr < 8 && tc >= 0 && tc < 8) {
      trySwap(start.r, start.c, tr, tc);
    }
  }

  function onCellClick(r, c) {
    if (!state || state.phase !== "playing" || state.mySeat <= 0) return;
    const cell = state.board?.grid?.[r]?.[c];
    if (!cell || cell.seal) {
      if (cell && cell.seal && window.MiniArcadeSound) MiniArcadeSound.penalty();
      return;
    }
    if (!selected) {
      selected = { r, c };
      if (window.MiniArcadeSound) MiniArcadeSound.seat();
      renderBoard();
      return;
    }
    if (selected.r === r && selected.c === c) {
      selected = null;
      renderBoard();
      return;
    }
    if (Math.abs(selected.r - r) + Math.abs(selected.c - c) === 1) {
      trySwap(selected.r, selected.c, r, c);
    } else {
      selected = { r, c };
      if (window.MiniArcadeSound) MiniArcadeSound.seat();
      renderBoard();
    }
  }

  function renderBoard(flashCells) {
    if (!cellEls.length) return;
    const grid = state && state.board && state.board.grid;
    const flashSet = new Set((flashCells || []).map(([r, c]) => r * 8 + c));

    for (let i = 0; i < 64; i++) {
      const r = Math.floor(i / 8), c = i % 8;
      const btn = cellEls[i];
      const cell = grid && grid[r] ? grid[r][c] : null;
      if (!cell) {
        btn.className = "m3-cell is-empty";
        btn.textContent = "";
        continue;
      }
      const isSel = !!(selected && selected.r === r && selected.c === c);
      const isHint = !!(hintPair && ((hintPair.r1 === r && hintPair.c1 === c) || (hintPair.r2 === r && hintPair.c2 === c)));
      const specCls = cell.s === 4 ? " spec-prism" : cell.s === 3 ? " spec-bomb" : (cell.s === 1 || cell.s === 2) ? " spec-line" : "";
      btn.className = `m3-cell gem-t${cell.t}${specCls}`
        + (cell.seal ? " is-sealed" : "")
        + (isSel ? " is-selected" : "")
        + (isHint ? " is-hint" : "")
        + (flashSet.has(i) ? " is-pop" : "");
      btn.textContent = cell.s ? SPEC_BADGE[cell.s] : (GEM_GLYPH[cell.t] || "◆");
    }
  }

  function renderRacers(racers) {
    const box = el("m3Racers");
    if (!box) return;
    box.textContent = "";
    const list = Array.isArray(racers) ? racers : [];
    const maxScore = Math.max(500, ...list.map((r) => Number(r.score) || 0));
    const isSpec = state && state.mySeat === 0;

    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      const card = document.createElement("button");
      card.type = "button";
      card.className = "mn-racer"
        + (state && state.viewSeat === r.seat ? " is-viewing" : "")
        + (r.left ? " is-dead" : "");
      if (isSpec) {
        card.title = `点击观战 ${r.name} 的秘石盘`;
        card.addEventListener("click", () => send({ type: "watch", seat: r.seat }));
      }
      const head = document.createElement("div");
      head.className = "mn-racer-head";
      const nm = document.createElement("span");
      nm.textContent = `#${i + 1} ${r.name}${r.isBot ? " [电脑]" : ""}`;
      const sc = document.createElement("b");
      sc.textContent = `${r.score} 分`;
      head.append(nm, sc);

      const bar = document.createElement("div");
      bar.className = "mn-racer-bar";
      const fill = document.createElement("div");
      fill.className = "mn-racer-fill";
      fill.style.width = `${Math.min(100, Math.round(((r.score || 0) / maxScore) * 100))}%`;
      bar.appendChild(fill);

      const sub = document.createElement("small");
      sub.className = "mn-racer-sub";
      sub.textContent = `最高 ${r.maxChain || 0}× 连锁 · 封印 ${r.seals || 0}`;
      card.append(head, bar, sub);
      box.appendChild(card);
    }
  }

  function updateClock() {
    if (!state) return;
    if (state.phase === "playing" && state.matchEndAt) {
      const rem = Math.max(0, Math.ceil((state.matchEndAt - (Date.now() + serverOffset)) / 1000));
      const mm = String(Math.floor(rem / 60)).padStart(2, "0");
      const ss = String(rem % 60).padStart(2, "0");
      el("m3TimerVal").textContent = `${mm}:${ss}`;
    } else {
      const sec = (state.rules && state.rules.durationSec) || 90;
      const mm = String(Math.floor(sec / 60)).padStart(2, "0");
      const ss = String(sec % 60).padStart(2, "0");
      el("m3TimerVal").textContent = state.phase === "finished" ? "00:00" : `${mm}:${ss}`;
    }
  }

  function renderHud() {
    if (!state) return;
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const b = state.board;
    el("m3ScoreVal").textContent = String(b ? (b.score || 0) : 0);
    el("m3ChainVal").textContent = `${b ? (b.maxChain || 0) : 0}×`;
    el("m3SealsVal").textContent = String(b ? (b.seals || 0) : 0);

    el("m3DurSelect").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    if (state.rules && state.rules.durationSec) el("m3DurSelect").value = String(state.rules.durationSec);
    el("m3StartBtn").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    el("m3RematchBtn").classList.toggle("hidden", !(isHost && state.phase === "finished"));
    el("m3HintBtn").classList.toggle("hidden", !(state.phase === "playing" && state.mySeat > 0));
    el("m3GiveUpBtn").classList.toggle("hidden", !(state.phase === "playing" && state.mySeat > 0));

    const resCard = el("m3ResultCard");
    if (state.phase === "finished" && Array.isArray(state.scoreboard) && state.scoreboard.length) {
      resCard.classList.remove("hidden");
      const top = state.scoreboard[0];
      el("m3ResultTitle").textContent = top ? `${top.name} 夺得秘石之冠！` : "秘石结算";
      el("m3ResultSub").textContent = "按最终积分与最高连锁排定名次";
      const rows = el("m3ResultRows");
      rows.textContent = "";
      for (const r of state.scoreboard) {
        const div = document.createElement("div");
        div.className = "rv-result-row" + (r.isWinner ? " is-winner" : "");
        const left = document.createElement("span");
        left.textContent = `#${r.rank} ${r.name} · ${r.score} 分（${r.maxChain}× 连锁）`;
        const right = document.createElement("b");
        const d = Number(r.delta) || 0;
        right.textContent = r.isBot ? "电脑" : (d >= 0 ? `+${d}` : String(d));
        div.append(left, right);
        rows.appendChild(div);
      }
    } else {
      resCard.classList.add("hidden");
    }

    if (el("m3RoomHead")) el("m3RoomHead").textContent = "房间号 " + (state.roomId || roomId);
    updateClock();
  }

  function renderSeatGrid() {
    const grid = el("m3SeatGrid");
    if (!grid || !state) return;
    grid.textContent = "";
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const players = state.players || [];
    for (const num of [1, 2, 3, 4]) {
      const p = players.find((x) => x.player === num);
      const card = document.createElement("div");
      card.className = "seat-slot";
      const title = document.createElement("strong");
      title.textContent = `${num} 号位`;
      const who = document.createElement("div");
      who.className = "seat-who";
      who.textContent = p ? `${p.name}${p.isBot ? ` · 电脑(${p.botLevel || "normal"})` : ""}` : "空座";
      const act = document.createElement("div");
      act.className = "seat-actions";
      if (!p && state.phase === "waiting") {
        if (state.mySeat !== num) {
          const sit = document.createElement("button");
          sit.type = "button";
          sit.className = "btn btn-small";
          sit.textContent = "入座";
          sit.addEventListener("click", () => send({ type: "sit", seat: num }));
          act.appendChild(sit);
        }
        if (isHost) {
          for (const [lv, lbl] of [["easy", "新手"], ["normal", "普通"], ["hard", "困难"]]) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "btn btn-ghost btn-small";
            b.textContent = `补${lbl}电脑`;
            b.addEventListener("click", () => send({ type: "addBot", seat: num, level: lv }));
            act.appendChild(b);
          }
        }
      } else if (p && p.isBot && isHost && state.phase !== "playing") {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "btn btn-ghost btn-small";
        rm.textContent = "移除电脑";
        rm.addEventListener("click", () => send({ type: "removeBot", seat: num }));
        act.appendChild(rm);
      } else if (p && state.mySeat === num && state.phase === "waiting") {
        const st = document.createElement("button");
        st.type = "button";
        st.className = "btn btn-ghost btn-small";
        st.textContent = "离座观战";
        st.addEventListener("click", () => send({ type: "stand" }));
        act.appendChild(st);
      }
      card.append(title, who, act);
      grid.appendChild(card);
    }
  }

  function applyState(next) {
    const prevPhase = state ? state.phase : "";
    state = next;
    if (next.serverNow) serverOffset = next.serverNow - Date.now();
    if (next.phase === "playing" && prevPhase !== "playing") {
      selected = null;
      hintPair = null;
      if (window.MiniArcadeSound) MiniArcadeSound.start();
    }
    if (next.phase === "finished" && prevPhase !== "finished") {
      selected = null;
      hintPair = null;
      if (window.MiniArcadeSound) {
        if (next.winner && next.winner === next.mySeat) MiniArcadeSound.win();
        else if (next.mySeat > 0 && next.winner) MiniArcadeSound.lose();
      }
    }
    renderHud();
    renderRacers(next.racers);
    renderBoard();
    if (!el("m3SeatPanel").classList.contains("hidden")) renderSeatGrid();
  }

  function applySwapResult(msg) {
    if (!state || !state.board) return;
    state.board.grid = msg.grid;
    state.board.score = msg.score;
    state.board.cleared = msg.cleared;
    state.board.seals = msg.seals;
    if (msg.maxChain > (state.board.maxChain || 0)) state.board.maxChain = msg.maxChain;

    const clearedAll = [];
    for (const st of (msg.steps || [])) {
      for (const cell of (st.cleared || [])) clearedAll.push(cell);
    }
    if (window.MiniArcadeSound) {
      if (msg.maxChain >= 3) MiniArcadeSound.capture();
      else if (msg.maxChain >= 2) MiniArcadeSound.take();
      else MiniArcadeSound.flip();
    }
    if (msg.maxChain >= 2) {
      if (window.MiniArcadeHaptics) MiniArcadeHaptics.tap();
      showComboBanner(`${msg.maxChain}× 连锁！+${msg.totalScore} 分${msg.attackSeals ? ` · 发出 ${msg.attackSeals} 封印` : ""}`, "is-combo");
    } else if (msg.shuffled) {
      showComboBanner("盘面无解已自动重洗秘石", "is-info");
    }
    renderHud();
    renderBoard(clearedAll);
  }

  function openSocket() {
    if (ws) { try { ws.close(); } catch (e) {} }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(roomId)}`);
    if (window.MiniArcadeRoomUI) MiniArcadeRoomUI.trackRtt(ws, "match3");
    if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);
    ws.onopen = () => {
      reconnectAttempts = 0;
      notice("");
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ type: "ping", t: Date.now() }), 18000);
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "pong") return;
      if (msg.type === "state") { coreReady.then(() => applyState(msg)); return; }
      if (msg.type === "racers") {
        if (state) {
          state.racers = msg.racers;
          if (msg.serverNow) serverOffset = msg.serverNow - Date.now();
          renderRacers(msg.racers);
        }
        return;
      }
      if (msg.type === "swapResult") { applySwapResult(msg); return; }
      if (msg.type === "sealed") {
        if (state && state.board) {
          state.board.grid = msg.grid;
          state.board.seals = msg.seals;
          renderHud();
          renderBoard(msg.cells || []);
          showComboBanner(`${msg.fromName} 施加了 ${(msg.cells || []).length} 枚石化封印！`, "is-warn");
          if (window.MiniArcadeSound) MiniArcadeSound.penalty();
          if (window.MiniArcadeHaptics) MiniArcadeHaptics.impact();
        }
        return;
      }
      if (msg.type === "system") {
        if (feed) feed.push("info", msg.text || "");
        return;
      }
      if (msg.type === "error") {
        notice(msg.text || msg.message || "操作无效", true);
        return;
      }
      if (msg.type === "dissolved" || msg.type === "roomClosed") {
        leaving = true;
        notice(msg.text || msg.reason || "房间已解散，正在返回首页…", true);
        setTimeout(() => location.replace("/?closed=1"), 1200);
        return;
      }
      if (msg.type === "kicked") {
        leaving = true;
        notice(msg.text || "账号已在其他窗口加入本房间", true);
        return;
      }
      if (msg.type === "left") {
        leaving = true;
        location.replace("index.html");
        return;
      }
      if (msg.type === "cheer" && window.MiniArcadeCheer) MiniArcadeCheer.onMessage(msg);
      if (msg.type === "cheerPrompt" && window.MiniArcadeCheer) MiniArcadeCheer.onPrompt(msg);
    };
    ws.onclose = () => {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (leaving) return;
      reconnectAttempts++;
      if (reconnectAttempts > 8) { notice("连接已断开，请刷新页面重连", true); return; }
      notice("连接波动，正在尝试重连…", false);
      reconnectTimer = setTimeout(openSocket, Math.min(5000, 800 * reconnectAttempts));
    };
  }

  async function ensureLogin() {
    try {
      const r = await fetch("/api/me", { cache: "no-store" });
      const d = await r.json();
      if (d && d.user) { me = d.user; return true; }
    } catch (e) {}
    location.href = "auth.html?next=" + encodeURIComponent(location.pathname + location.search);
    return false;
  }

  async function createRoom(isPrivate) {
    el("m3LobbyMsg").textContent = "正在创建秘石对决房间…";
    try {
      const r = await fetch("/api/room/new?game=match3" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.room) { el("m3LobbyMsg").textContent = d.error || "创建失败"; return; }
      roomId = d.room;
      history.replaceState(null, "", "match3.html?room=" + encodeURIComponent(roomId));
      connectRoom();
    } catch (e) {
      el("m3LobbyMsg").textContent = "网络异常，请稍后重试";
    }
  }

  async function connectRoom() {
    await coreReady;
    el("m3Lobby").classList.add("hidden");
    el("m3Room").classList.remove("hidden");
    el("m3RoomHead").textContent = "房间号 " + roomId;
    if (!feed && window.MiniArcadeFeed && el("feed")) {
      feed = MiniArcadeFeed.create(el("feed"), {
        visible: 6,
        empty: "开局后，每次 3× 以上高阶连锁与石化封印攻防将记录在这里"
      });
    }
    buildGrid();
    if (!tickTimer) tickTimer = setInterval(updateClock, 400);
    openSocket();
  }

  seatModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
    ? MiniArcadeA11y.bindModal(el("m3SeatPanel"))
    : { open: () => el("m3SeatPanel").classList.remove("hidden"), close: () => el("m3SeatPanel").classList.add("hidden") };

  el("m3CreatePub").addEventListener("click", () => createRoom(false));
  el("m3CreatePriv").addEventListener("click", () => createRoom(true));
  el("m3JoinBtn").addEventListener("click", () => {
    const code = el("m3JoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("m3LobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "match3.html?room=" + encodeURIComponent(code);
  });
  el("m3DurSelect").addEventListener("change", () => {
    send({ type: "setRules", rules: { durationSec: Number(el("m3DurSelect").value) } });
  });
  el("m3StartBtn").addEventListener("click", () => send({ type: "start" }));
  el("m3RematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("m3HintBtn").addEventListener("click", () => {
    if (!core || !state?.board?.grid) return;
    const swaps = core.findLegalSwaps(state.board.grid);
    if (!swaps.length) { notice("当前暂无可用交换", false); return; }
    hintPair = swaps[0];
    renderBoard();
  });
  el("m3GiveUpBtn").addEventListener("click", () => send({ type: "resign" }));
  el("m3SeatBtn").addEventListener("click", () => { renderSeatGrid(); seatModal.open(el("m3SeatBtn")); });
  el("m3CloseSeatBtn").addEventListener("click", () => seatModal.close(true));
  el("m3CopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制秘石连消邀请链接：" + roomId, false);
  });
  el("m3LeaveBtn").addEventListener("click", () => {
    leaving = true;
    send({ type: "leave" });
    setTimeout(() => location.replace("index.html"), 250);
  });

  window.__pageReady = "match3";
  ensureLogin().then((ok) => {
    if (!ok) return;
    if (/^\d{6}$/.test(roomId)) connectRoom();
    else if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("match3Lobby", { delay: 700 });
  });
})();
