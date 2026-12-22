// M4.3 行动代号（Codenames）前端逻辑：全 textContent / DOM 构建，零 innerHTML
(() => {
  const el = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let roomId = (params.get("room") || "").trim();
  let ws = null;
  let me = null;
  let state = null;
  let mySeat = 0;
  let leaving = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;

  const TEAM_LABEL = { red: "红队", blue: "蓝队" };
  const ROLE_LABEL = { spymaster: "队长", operative: "队员" };

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = String(text || "");
    n.classList.toggle("hidden", !text);
    n.classList.toggle("is-error", !!isErr);
  }

  function send(msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  function addFeed(text) {
    const box = el("feed");
    if (!box) return;
    const row = document.createElement("div");
    row.className = "feed-item";
    row.textContent = String(text || "");
    box.prepend(row);
    while (box.children.length > 24) box.lastChild.remove();
  }

  async function ensureLogin() {
    try {
      const r = await fetch("/api/me");
      const d = await r.json();
      me = d.user || null;
    } catch (e) { me = null; }
    if (!me) {
      location.replace("auth.html?next=" + encodeURIComponent(location.pathname.replace(/^\//, "") + location.search));
      return false;
    }
    return true;
  }

  async function createRoom(isPrivate) {
    const pubBtn = el("cnCreatePub"), privBtn = el("cnCreatePriv");
    if (pubBtn) pubBtn.disabled = true;
    if (privBtn) privBtn.disabled = true;
    el("cnLobbyMsg").textContent = "正在创建房间…";
    try {
      const r = await fetch("/api/room/new?game=codenames" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json();
      if (r.ok && d.room) {
        location.href = "codenames.html?room=" + encodeURIComponent(d.room);
      } else {
        el("cnLobbyMsg").textContent = d.error || "创建房间失败";
      }
    } catch (e) {
      el("cnLobbyMsg").textContent = "网络异常，请重试";
    } finally {
      if (pubBtn) pubBtn.disabled = false;
      if (privBtn) privBtn.disabled = false;
    }
  }

  function render() {
    if (!state) return;
    const isHost = !!(me && state.hostUid && String(me.uid) === String(state.hostUid))
      || !!(state.players || []).some((p) => p.player === mySeat && p.isHost);
    const waiting = state.phase === "waiting";
    const playing = state.phase === "playing";
    const finished = state.phase === "finished";
    const board = state.board || null;
    const myRole = state.myRole || null;

    el("cnAddBotBtn").classList.toggle("hidden", !isHost || playing);
    el("cnStartBtn").classList.toggle("hidden", !isHost || !waiting);
    el("cnRematchBtn").classList.toggle("hidden", !isHost || !finished);
    el("cnWaitingBar").querySelectorAll("[data-team]").forEach((b) => {
      b.disabled = playing || mySeat <= 0;
      const active = myRole && b.dataset.team === myRole.team && b.dataset.role === myRole.role;
      b.classList.toggle("is-selected", !!active);
    });

    // 顶部比分与回合提示
    el("cnRedLeft").textContent = board ? String(board.remaining.red) : "9";
    el("cnBlueLeft").textContent = board ? String(board.remaining.blue) : "8";
    const clueEl = el("cnClueBanner");
    if (!board) {
      el("cnTurnText").textContent = "等待房主开始对局（可切换阵营或补电脑）";
      clueEl.classList.add("hidden");
    } else if (finished) {
      if (board.reason === "abort" || !board.winner) {
        el("cnTurnText").textContent = "本局作废 · 可由房主重新开局";
      } else {
        const wName = TEAM_LABEL[board.winner] || "";
        const why = board.reason === "assassin" ? "对方误触黑衣杀手！" : "全部特工身份已破译！";
        el("cnTurnText").textContent = `${wName}获胜 · ${why}`;
      }
      clueEl.classList.add("hidden");
    } else if (board.step === "clue") {
      el("cnTurnText").textContent = `轮到 ${TEAM_LABEL[board.turn]}队长 思考并发布线索…`;
      clueEl.classList.add("hidden");
    } else {
      el("cnTurnText").textContent = `轮到 ${TEAM_LABEL[board.turn]}队员 猜词（还可猜 ${board.guessesLeft > 20 ? "不限" : board.guessesLeft} 次）`;
      if (board.clue) {
        clueEl.textContent = `当前线索：「${board.clue.word}」 × ${board.clue.count}`;
        clueEl.classList.remove("hidden");
      }
    }

    // 队长出词条 / 队员结束回合条
    const canClue = playing && board && board.step === "clue" && myRole && myRole.team === board.turn && myRole.role === "spymaster";
    const canGuess = playing && board && board.step === "guess" && myRole && myRole.team === board.turn && myRole.role === "operative";
    el("cnClueForm").classList.toggle("hidden", !canClue);
    el("cnGuessBar").classList.toggle("hidden", !canGuess);
    if (canGuess) {
      el("cnEndTurnBtn").disabled = !(board.guessesMade >= 1);
    }

    // 5×5 词盘
    const grid = el("cnGrid");
    grid.textContent = "";
    const cards = board ? board.cards : [];
    for (const c of cards) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cn-card";
      if (c.revealed) btn.classList.add("is-revealed", "cn-" + c.color);
      else if (c.color) btn.classList.add("is-spy-key", "cn-key-" + c.color);
      btn.disabled = !canGuess || c.revealed;
      const w = document.createElement("span");
      w.className = "cn-card-word";
      w.textContent = c.word;
      btn.appendChild(w);
      if (c.revealed) {
        const tag = document.createElement("small");
        tag.className = "cn-card-tag";
        tag.textContent = c.color === "red" ? "红方" : c.color === "blue" ? "蓝方" : c.color === "assassin" ? "杀手" : "路人";
        btn.appendChild(tag);
      }
      btn.addEventListener("click", () => {
        if (!canGuess || c.revealed) return;
        send({ type: "guess", index: c.idx });
      });
      grid.appendChild(btn);
    }

    // 玩家列表
    const pBox = el("cnPlayers");
    pBox.textContent = "";
    for (const p of (state.players || [])) {
      const row = document.createElement("div");
      row.className = "cn-player-row" + (p.team ? " is-" + p.team : "");
      const label = p.player === 0
        ? `${p.name}（观战）`
        : `${p.name}${p.isHost ? " ★" : ""}${p.isBot ? " [电脑]" : ""} · ${TEAM_LABEL[p.team] || ""}${ROLE_LABEL[p.role] || ""}`;
      const span = document.createElement("span");
      span.textContent = label;
      row.appendChild(span);
      if (isHost && p.isBot && !playing) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "link-btn";
        rm.textContent = "移除";
        rm.onclick = () => send({ type: "removeBot", seat: p.player });
        row.appendChild(rm);
      }
      pBox.appendChild(row);
    }

    // 历史日志
    if (board && Array.isArray(board.history)) {
      const box = el("feed");
      box.textContent = "";
      for (const h of board.history.slice().reverse()) {
        const div = document.createElement("div");
        div.className = "feed-item";
        if (h.type === "clue") div.textContent = `[${TEAM_LABEL[h.team]}队长] ${h.by} 发布线索：「${h.word}」× ${h.count}`;
        else if (h.type === "pass") div.textContent = `[${TEAM_LABEL[h.team]}] ${h.by} 结束了本轮猜词`;
        else div.textContent = `[${TEAM_LABEL[h.team]}] ${h.by} 翻开「${h.word}」（${h.color === "red" ? "红方" : h.color === "blue" ? "蓝方" : h.color === "assassin" ? "黑衣杀手！" : "路人"}）`;
        box.appendChild(div);
      }
    }
  }

  function scheduleReconnect() {
    if (leaving || reconnectTimer) return;
    reconnectAttempts += 1;
    const delay = Math.min(8000, 1000 * Math.pow(1.6, Math.min(reconnectAttempts - 1, 5)));
    notice(`连接断开，${Math.round(delay / 1000)} 秒后自动重连…`, true);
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
    if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) {
      MiniArcadeRoomUI.trackRtt(sock, "codenames");
    }
    if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);
    sock.addEventListener("open", () => {
      reconnectAttempts = 0;
      notice("");
    });
    sock.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "welcome" || msg.type === "state") {
        if (typeof msg.player === "number") mySeat = msg.player;
        if (typeof msg.mySeat === "number") mySeat = msg.mySeat;
        state = msg;
        render();
      } else if (msg.type === "error") {
        notice(msg.text, true);
      } else if (msg.type === "system") {
        notice(msg.text, false);
        addFeed(msg.text);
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
    el("cnLobby").classList.add("hidden");
    el("cnRoom").classList.remove("hidden");
    el("cnRoomHead").textContent = "房间号 " + roomId;
    openSocket();
  }

  el("cnCreatePub").addEventListener("click", () => createRoom(false));
  el("cnCreatePriv").addEventListener("click", () => createRoom(true));
  el("cnJoinBtn").addEventListener("click", () => {
    const code = el("cnJoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("cnLobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "codenames.html?room=" + encodeURIComponent(code);
  });
  el("cnWaitingBar").querySelectorAll("[data-team]").forEach((btn) => {
    btn.addEventListener("click", () => send({ type: "setTeam", team: btn.dataset.team, role: btn.dataset.role }));
  });
  el("cnAddBotBtn").addEventListener("click", () => send({ type: "addBot", level: "normal" }));
  el("cnStartBtn").addEventListener("click", () => send({ type: "start" }));
  el("cnRematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("cnEndTurnBtn").addEventListener("click", () => send({ type: "endTurn" }));
  el("cnSendClueBtn").addEventListener("click", () => {
    const word = el("cnClueWord").value.trim();
    const count = Number(el("cnClueCount").value);
    if (!word) { notice("请先输入提示词", true); return; }
    notice("");
    send({ type: "clue", word, count });
    el("cnClueWord").value = "";
  });
  el("cnCopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制房间邀请链接：" + roomId, false);
  });
  el("cnLeaveBtn").addEventListener("click", () => {
    leaving = true;
    send({ type: "leave" });
    setTimeout(() => location.href = "index.html", 200);
  });

  window.__pageReady = true;
  ensureLogin().then((ok) => {
    if (!ok) return;
    if (/^\d{6}$/.test(roomId)) connectRoom();
    else if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("codenamesLobby", { delay: 700 });
  });
})();
