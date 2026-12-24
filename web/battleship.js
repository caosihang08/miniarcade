// MiniArcade 第十四款：海战奇谋 / 庄园舰队（Battleship）前端交互
// 严格遵循服务端权威：客户端仅在本地辅助布阵预览，对手舰船坐标与炮击判定全由 BattleshipRoom 掌控。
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
  let resignArmed = false;
  let resignTimer = 0;
  let serverOffset = 0;

  // 本地布阵草稿
  let draftFleet = [];
  let selectedShipId = "flagship";
  let placeDir = "h";
  let hoverAnchor = null;
  let setupInitForStart = 0;

  let targetCells = [];
  let ownCells = [];

  const coreReady = import("/battleship-core.js?v=20261224c").then((m) => { core = m; return m; });

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = text || "";
    n.className = "notice" + (text ? (isErr ? " notice-error" : " notice-info") : " hidden");
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function disarmResign() {
    resignArmed = false;
    if (resignTimer) { clearTimeout(resignTimer); resignTimer = 0; }
    const btn = el("bsResignBtn");
    if (btn) { btn.textContent = "认输"; btn.classList.remove("is-armed"); }
  }

  function buildGrids() {
    const tBox = el("bsTargetGrid");
    const oBox = el("bsOwnGrid");
    tBox.textContent = "";
    oBox.textContent = "";
    targetCells = [];
    ownCells = [];

    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const tb = document.createElement("button");
        tb.type = "button";
        tb.className = "bs-cell";
        tb.dataset.r = String(r);
        tb.dataset.c = String(c);
        tb.setAttribute("aria-label", `敌方海域 ${String.fromCharCode(65 + c)}${r + 1}`);
        tb.addEventListener("click", () => onTargetClick(r, c));
        tBox.appendChild(tb);
        targetCells.push(tb);

        const ob = document.createElement("button");
        ob.type = "button";
        ob.className = "bs-cell";
        ob.dataset.r = String(r);
        ob.dataset.c = String(c);
        ob.setAttribute("aria-label", `我方海域 ${String.fromCharCode(65 + c)}${r + 1}`);
        ob.addEventListener("mouseenter", () => { hoverAnchor = { r, c }; renderOwnGrid(); });
        ob.addEventListener("mouseleave", () => { hoverAnchor = null; renderOwnGrid(); });
        ob.addEventListener("click", () => onOwnClick(r, c));
        oBox.appendChild(ob);
        ownCells.push(ob);
      }
    }
  }

  function ensureDraftFleet() {
    if (!core) return;
    if (!draftFleet.length) draftFleet = core.randomFleet();
  }

  function tryPlaceDraftShip(shipId, r, c, dir) {
    if (!core) return false;
    const def = core.FLEET.find((f) => f.id === shipId);
    if (!def) return false;
    const candidate = { id: def.id, name: def.name, len: def.len, r, c, dir };
    const next = draftFleet.filter((s) => s.id !== shipId).concat([candidate]);
    const check = core.validateFleet(next);
    if (!check.ok) return false;
    draftFleet = check.ships;
    return true;
  }

  function onOwnClick(r, c) {
    if (!state || state.phase !== "setup" || state.mySeat <= 0) return;
    if (state.ready && state.ready[state.mySeat]) return;
    ensureDraftFleet();
    if (!tryPlaceDraftShip(selectedShipId, r, c, placeDir)) {
      if (window.MiniArcadeSound) MiniArcadeSound.penalty();
      notice("该位置超出海图或与其他舰船重叠，按 R 键可旋转方向", true);
      return;
    }
    if (window.MiniArcadeSound) MiniArcadeSound.seat();
    notice("");
    // 自动切到下一艘方便连续布阵
    const idx = core.FLEET.findIndex((f) => f.id === selectedShipId);
    selectedShipId = core.FLEET[(idx + 1) % core.FLEET.length].id;
    renderSetupBar();
    renderOwnGrid();
  }

  function onTargetClick(r, c) {
    if (!state || state.phase !== "playing") return;
    if (state.mySeat <= 0) return;
    if (state.turn !== state.mySeat) {
      notice("当前为对手回合，请稍候", false);
      return;
    }
    const shots = state.target && state.target.shots;
    if (shots && shots[r][c] !== 0) return;
    if (window.MiniArcadeSound) MiniArcadeSound.stone(state.mySeat);
    send({ type: "fire", r, c });
  }

  function renderSetupBar() {
    const bar = el("bsSetupBar");
    const show = !!(state && state.phase === "setup" && state.mySeat > 0);
    bar.classList.toggle("hidden", !show);
    if (!show || !core) return;
    const locked = !!(state.ready && state.ready[state.mySeat]);
    const def = core.FLEET.find((f) => f.id === selectedShipId) || core.FLEET[0];
    el("bsSelectedShipLabel").textContent = locked
      ? "我方舰队已确认就绪，等待对手完成布阵…"
      : `当前舰船：${def.name}（${def.len} 格）— 点击右侧我方海图调整位置`;
    el("bsDirLabel").textContent = placeDir === "h" ? "横向" : "纵向";

    const pal = el("bsShipPalette");
    pal.textContent = "";
    for (const f of core.FLEET) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bs-ship-chip" + (f.id === selectedShipId ? " is-active" : "");
      btn.disabled = locked;
      btn.textContent = `${f.name} (${f.len})`;
      btn.addEventListener("click", () => {
        selectedShipId = f.id;
        renderSetupBar();
        renderOwnGrid();
      });
      pal.appendChild(btn);
    }
    el("bsRotateBtn").disabled = locked;
    el("bsRandomBtn").disabled = locked;
    el("bsReadyBtn").disabled = locked;
    el("bsReadyBtn").textContent = locked ? "已就绪" : "确认出征";
  }

  function renderShipPills(containerId, sunkShips, remainingIds) {
    const box = el(containerId);
    if (!box || !core) return;
    box.textContent = "";
    const sunkSet = new Set((sunkShips || []).map((s) => s.id));
    for (const def of core.FLEET) {
      const tag = document.createElement("span");
      const isSunk = sunkSet.has(def.id) || (Array.isArray(remainingIds) && !remainingIds.includes(def.id));
      tag.className = "bs-ship-pill" + (isSunk ? " is-sunk" : "");
      tag.textContent = `${def.name}·${def.len}`;
      box.appendChild(tag);
    }
  }

  function renderTargetGrid() {
    if (!state || !targetCells.length) return;
    const isPlayer = state.mySeat === 1 || state.mySeat === 2;
    const view = isPlayer ? state.target : (state.spectatorViews && state.spectatorViews[1]);
    const shots = view && view.shots;
    const revealedFleet = view && view.fleet;
    const shipMap = new Set();
    if (Array.isArray(revealedFleet)) {
      for (const s of revealedFleet) {
        for (const [sr, sc] of (s.cells || [])) shipMap.add(sr * 8 + sc);
      }
    }
    const last = state.lastShot;
    const canFire = isPlayer && state.phase === "playing" && state.turn === state.mySeat;

    for (let i = 0; i < 64; i++) {
      const r = Math.floor(i / 8);
      const c = i % 8;
      const cell = targetCells[i];
      const v = shots ? shots[r][c] : 0;
      const hasReveal = shipMap.has(i);
      const isLast = last && last.by === (isPlayer ? state.mySeat : 1) && last.r === r && last.c === c;
      cell.className = "bs-cell"
        + (v === 1 ? " is-miss" : v === 2 ? " is-hit" : v === 3 ? " is-sunk" : "")
        + (hasReveal && v === 0 ? " is-reveal-ship" : "")
        + (canFire && v === 0 ? " is-aimable" : "")
        + (isLast ? " is-last" : "");
      cell.textContent = v === 1 ? "•" : v === 2 ? "✕" : v === 3 ? "☠" : "";
    }
    renderShipPills("bsEnemyShips", view && view.sunkShips, view && view.remainingIds);
  }

  function renderOwnGrid() {
    if (!state || !ownCells.length) return;
    const isPlayer = state.mySeat === 1 || state.mySeat === 2;
    if (!isPlayer) {
      // 观战视角：右侧展示 2 号舰长炮击 1 号海域
      const view = state.spectatorViews && state.spectatorViews[2];
      const shots = view && view.shots;
      const revealedFleet = view && view.fleet;
      const shipMap = new Set();
      if (Array.isArray(revealedFleet)) {
        for (const s of revealedFleet) {
          for (const [sr, sc] of (s.cells || [])) shipMap.add(sr * 8 + sc);
        }
      }
      for (let i = 0; i < 64; i++) {
        const r = Math.floor(i / 8), c = i % 8;
        const v = shots ? shots[r][c] : 0;
        const cell = ownCells[i];
        cell.className = "bs-cell"
          + (v === 1 ? " is-miss" : v === 2 ? " is-hit" : v === 3 ? " is-sunk" : "")
          + (shipMap.has(i) && v === 0 ? " is-reveal-ship" : "");
        cell.textContent = v === 1 ? "•" : v === 2 ? "✕" : v === 3 ? "☠" : "";
      }
      renderShipPills("bsOwnShips", view && view.sunkShips, view && view.remainingIds);
      return;
    }

    const fleet = state.phase === "setup" && !(state.ready && state.ready[state.mySeat])
      ? draftFleet
      : (state.myFleet || draftFleet);
    const shipMap = new Set();
    if (core && Array.isArray(fleet)) {
      for (const s of fleet) {
        const cells = s.cells || core.shipCells(s);
        for (const [sr, sc] of cells) shipMap.add(sr * 8 + sc);
      }
    }

    const previewSet = new Set();
    let previewValid = true;
    if (state.phase === "setup" && !(state.ready && state.ready[state.mySeat]) && hoverAnchor && core) {
      const def = core.FLEET.find((f) => f.id === selectedShipId);
      if (def) {
        const cand = { id: def.id, name: def.name, len: def.len, r: hoverAnchor.r, c: hoverAnchor.c, dir: placeDir };
        const pCells = core.shipCells(cand);
        const test = core.validateFleet(draftFleet.filter((s) => s.id !== def.id).concat([cand]));
        previewValid = test.ok;
        for (const [pr, pc] of pCells) {
          if (pr >= 0 && pr < 8 && pc >= 0 && pc < 8) previewSet.add(pr * 8 + pc);
        }
      }
    }

    const incoming = state.incomingShots;
    const opp = state.mySeat === 1 ? 2 : 1;
    const last = state.lastShot;

    for (let i = 0; i < 64; i++) {
      const r = Math.floor(i / 8), c = i % 8;
      const cell = ownCells[i];
      const v = incoming ? incoming[r][c] : 0;
      const isShip = shipMap.has(i);
      const isPrev = previewSet.has(i);
      const isLast = last && last.by === opp && last.r === r && last.c === c;
      cell.className = "bs-cell"
        + (isShip ? " is-own-ship" : "")
        + (v === 1 ? " is-miss" : v === 2 ? " is-hit" : v === 3 ? " is-sunk" : "")
        + (isPrev ? (previewValid ? " is-preview-ok" : " is-preview-bad") : "")
        + (isLast ? " is-last" : "");
      cell.textContent = v === 1 ? "•" : v === 2 ? "✕" : v === 3 ? "☠" : "";
    }
    const sunkOwn = (core && incoming && fleet) ? core.sunkShipList(fleet, incoming) : [];
    renderShipPills("bsOwnShips", sunkOwn, null);
  }

  function updateClock() {
    if (!state) return;
    const now = Date.now() + serverOffset;
    const elTimer = el("bsTimerText");
    if (state.phase === "setup" && state.setupDeadline) {
      const rem = Math.max(0, Math.ceil((state.setupDeadline - now) / 1000));
      elTimer.textContent = `布阵倒计时 ${rem} 秒（超时自动随机布阵）`;
    } else if (state.phase === "playing" && state.turnDeadline) {
      const rem = Math.max(0, Math.ceil((state.turnDeadline - now) / 1000));
      const bonus = state.rules && state.rules.bonusShot ? "命中连射开启" : "交替回合";
      elTimer.textContent = `本轮剩余 ${rem} 秒 · ${bonus}`;
    } else if (state.phase === "finished") {
      elTimer.textContent = "双方全部舰队海图已揭晓";
    } else {
      elTimer.textContent = "双方入座后房主点击「开始海战」";
    }
  }

  function renderHud() {
    if (!state) return;
    const players = state.players || [];
    const p1 = players.find((p) => p.player === 1);
    const p2 = players.find((p) => p.player === 2);
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);

    el("bsP1Name").textContent = p1 ? `${p1.name}${p1.isBot ? " [电脑]" : ""}` : "1 号舰长 · 空座";
    el("bsP2Name").textContent = p2 ? `${p2.name}${p2.isBot ? " [电脑]" : ""}` : "2 号舰长 · 空座";
    el("bsP1Shots").textContent = `${state.shotCountBy?.[1] || 0} 炮`;
    el("bsP2Shots").textContent = `${state.shotCountBy?.[2] || 0} 炮`;

    el("bsP1Card").classList.toggle("is-active", state.phase === "playing" && state.turn === 1);
    el("bsP2Card").classList.toggle("is-active", state.phase === "playing" && state.turn === 2);

    if (state.phase === "waiting") {
      el("bsPhaseText").textContent = "等待舰长入座";
      el("bsP1Sub").textContent = p1 ? "已就座" : "空位";
      el("bsP2Sub").textContent = p2 ? "已就座" : "空位";
    } else if (state.phase === "setup") {
      el("bsPhaseText").textContent = "隐蔽布阵阶段";
      el("bsP1Sub").textContent = state.ready?.[1] ? "已就绪" : "部署中…";
      el("bsP2Sub").textContent = state.ready?.[2] ? "已就绪" : "部署中…";
    } else if (state.phase === "playing") {
      const turnName = state.turn === 1 ? (p1?.name || "1 号舰长") : (p2?.name || "2 号舰长");
      const mine = state.mySeat === state.turn;
      el("bsPhaseText").textContent = mine ? "轮到你开火！" : `轮到 ${turnName} 炮击`;
      const st1 = state.streakBy?.[1] || 0;
      const st2 = state.streakBy?.[2] || 0;
      el("bsP1Sub").textContent = st1 >= 2 ? `连中 ×${st1}` : "交战中";
      el("bsP2Sub").textContent = st2 >= 2 ? `连中 ×${st2}` : "交战中";
    } else {
      const wName = state.winner === 1 ? (p1?.name || "1 号舰长") : state.winner === 2 ? (p2?.name || "2 号舰长") : "本局作废";
      el("bsPhaseText").textContent = state.winner ? `${wName} 获胜！` : "对局中止";
    }

    const isPlayer = state.mySeat === 1 || state.mySeat === 2;
    el("bsLeftTitle").textContent = isPlayer ? "敌方海域（点击开火）" : "1 号舰长进攻海图";
    el("bsRightTitle").textContent = isPlayer ? "我方海域（舰队阵型）" : "2 号舰长进攻海图";

    el("bsRuleLabel").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    el("bsBonusChk").checked = !!(state.rules && state.rules.bonusShot);
    el("bsStartBtn").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    el("bsRematchBtn").classList.toggle("hidden", !(isHost && state.phase === "finished"));
    el("bsResignBtn").classList.toggle("hidden", !(isPlayer && (state.phase === "playing" || state.phase === "setup")));

    // 结算卡
    const resCard = el("bsResultCard");
    if (state.phase === "finished" && Array.isArray(state.scoreboard) && state.scoreboard.length) {
      resCard.classList.remove("hidden");
      const winRow = state.scoreboard.find((r) => r.isWinner);
      el("bsResultTitle").textContent = winRow ? `${winRow.name} 全歼敌舰获胜！` : "海战结束";
      el("bsResultSub").textContent = state.reason === "resign" ? "对手主动认输" : "双方完整海图已公开";
      const rows = el("bsResultRows");
      rows.textContent = "";
      for (const r of state.scoreboard) {
        const div = document.createElement("div");
        div.className = "rv-result-row" + (r.isWinner ? " is-winner" : "");
        const left = document.createElement("span");
        left.textContent = `${r.isWinner ? "★ " : ""}${r.name}（${r.shots} 炮 · 击沉 ${r.sunkOpp ?? 0} 舰）`;
        const right = document.createElement("b");
        const d = Number(r.delta) || 0;
        right.textContent = r.isBot ? "电脑" : (d >= 0 ? `+${d}` : String(d));
        div.append(left, right);
        rows.appendChild(div);
      }
    } else {
      resCard.classList.add("hidden");
    }

    if (el("bsRoomHead")) el("bsRoomHead").textContent = "房间号 " + (state.roomId || roomId);
    updateClock();
  }

  function renderSeatGrid() {
    const grid = el("bsSeatGrid");
    if (!grid || !state) return;
    grid.textContent = "";
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const players = state.players || [];
    for (const num of [1, 2]) {
      const p = players.find((x) => x.player === num);
      const card = document.createElement("div");
      card.className = "seat-slot";
      const title = document.createElement("strong");
      title.textContent = `${num} 号舰长${num === 1 ? "（先手）" : "（后手）"}`;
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
          for (const [lv, lbl] of [["easy", "新手电脑"], ["normal", "普通电脑"], ["hard", "贝叶斯困难"]]) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "btn btn-ghost btn-small";
            b.textContent = lbl;
            b.addEventListener("click", () => send({ type: "addBot", seat: num, level: lv }));
            act.appendChild(b);
          }
        }
      } else if (p && p.isBot && isHost && state.phase !== "playing" && state.phase !== "setup") {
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
    const prevShotKey = state && state.lastShot ? `${state.lastShot.by}:${state.lastShot.r}:${state.lastShot.c}` : "";
    state = next;
    if (next.serverNow) serverOffset = next.serverNow - Date.now();

    if (next.phase === "setup" && next.startedAt !== setupInitForStart) {
      setupInitForStart = next.startedAt || Date.now();
      draftFleet = core ? core.randomFleet() : [];
      selectedShipId = "flagship";
    }
    if (next.phase === "playing" && prevPhase !== "playing") {
      if (window.MiniArcadeSound) MiniArcadeSound.start();
    }
    const curShotKey = next.lastShot ? `${next.lastShot.by}:${next.lastShot.r}:${next.lastShot.c}` : "";
    if (curShotKey && curShotKey !== prevShotKey && next.lastShot) {
      if (next.lastShot.sunkShip) {
        if (window.MiniArcadeSound) MiniArcadeSound.capture();
        if (window.MiniArcadeHaptics) MiniArcadeHaptics.impact();
      } else if (next.lastShot.hit) {
        if (window.MiniArcadeSound) MiniArcadeSound.take();
      }
    }
    if (next.phase === "finished" && prevPhase !== "finished") {
      disarmResign();
      if (window.MiniArcadeSound) {
        if (next.winner && next.winner === next.mySeat) MiniArcadeSound.win();
        else if (next.mySeat > 0 && next.winner) MiniArcadeSound.lose();
      }
    }

    renderHud();
    renderSetupBar();
    renderTargetGrid();
    renderOwnGrid();
    if (!el("bsSeatPanel").classList.contains("hidden")) renderSeatGrid();
  }

  function openSocket() {
    if (ws) { try { ws.close(); } catch (e) {} }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(roomId)}`);
    if (window.MiniArcadeRoomUI) MiniArcadeRoomUI.trackRtt(ws, "battleship");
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
      if (msg.type === "system") {
        if (feed) feed.push("info", msg.text || "");
        return;
      }
      if (msg.type === "error") {
        notice(msg.text || msg.message || "操作失败", true);
        if (window.MiniArcadeSound) MiniArcadeSound.penalty();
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
      if (reconnectAttempts > 8) {
        notice("连接已断开，请刷新页面重连", true);
        return;
      }
      notice("连接波动，正在尝试重连…", false);
      reconnectTimer = setTimeout(openSocket, Math.min(5000, 800 * reconnectAttempts));
    };
  }

  async function ensureLogin() {
    try {
      const r = await fetch("/api/me", { cache: "no-store" });
      const d = await r.json();
      if (d && d.user) {
        me = d.user;
        return true;
      }
    } catch (e) {}
    location.href = "auth.html?next=" + encodeURIComponent(location.pathname + location.search);
    return false;
  }

  async function createRoom(isPrivate) {
    el("bsLobbyMsg").textContent = "正在创建海战房间…";
    try {
      const r = await fetch("/api/room/new?game=battleship" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.room) { el("bsLobbyMsg").textContent = d.error || "创建失败"; return; }
      roomId = d.room;
      history.replaceState(null, "", "battleship.html?room=" + encodeURIComponent(roomId));
      connectRoom();
    } catch (e) {
      el("bsLobbyMsg").textContent = "网络异常，请稍后重试";
    }
  }

  async function connectRoom() {
    await coreReady;
    el("bsLobby").classList.add("hidden");
    el("bsRoom").classList.remove("hidden");
    el("bsRoomHead").textContent = "房间号 " + roomId;
    if (!feed && window.MiniArcadeFeed && el("feed")) {
      feed = MiniArcadeFeed.create(el("feed"), {
        visible: 6,
        empty: "开战后，每次炮击命中、连射与击沉战报将记录在这里"
      });
    }
    buildGrids();
    if (!tickTimer) tickTimer = setInterval(updateClock, 500);
    openSocket();
  }

  seatModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
    ? MiniArcadeA11y.bindModal(el("bsSeatPanel"))
    : { open: () => el("bsSeatPanel").classList.remove("hidden"), close: () => el("bsSeatPanel").classList.add("hidden") };

  el("bsCreatePub").addEventListener("click", () => createRoom(false));
  el("bsCreatePriv").addEventListener("click", () => createRoom(true));
  el("bsJoinBtn").addEventListener("click", () => {
    const code = el("bsJoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("bsLobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "battleship.html?room=" + encodeURIComponent(code);
  });
  el("bsBonusChk").addEventListener("change", () => {
    send({ type: "setRules", rules: { bonusShot: el("bsBonusChk").checked } });
  });
  el("bsStartBtn").addEventListener("click", () => send({ type: "start" }));
  el("bsRematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("bsSeatBtn").addEventListener("click", () => { renderSeatGrid(); seatModal.open(el("bsSeatBtn")); });
  el("bsCloseSeatBtn").addEventListener("click", () => seatModal.close(true));
  el("bsRotateBtn").addEventListener("click", () => {
    placeDir = placeDir === "h" ? "v" : "h";
    renderSetupBar();
    renderOwnGrid();
  });
  el("bsRandomBtn").addEventListener("click", () => {
    if (!core) return;
    draftFleet = core.randomFleet();
    if (window.MiniArcadeSound) MiniArcadeSound.shuffle();
    renderOwnGrid();
  });
  el("bsReadyBtn").addEventListener("click", () => {
    ensureDraftFleet();
    send({ type: "placeFleet", ships: draftFleet });
  });
  el("bsResignBtn").addEventListener("click", () => {
    if (!state || (state.phase !== "playing" && state.phase !== "setup") || state.mySeat <= 0) return;
    if (!resignArmed) {
      resignArmed = true;
      el("bsResignBtn").textContent = "再点一次确认认输";
      el("bsResignBtn").classList.add("is-armed");
      resignTimer = setTimeout(disarmResign, 3500);
      return;
    }
    disarmResign();
    send({ type: "resign" });
  });
  el("bsCopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制海战邀请链接：" + roomId, false);
  });
  el("bsLeaveBtn").addEventListener("click", () => {
    leaving = true;
    send({ type: "leave" });
    setTimeout(() => location.replace("index.html"), 250);
  });
  window.addEventListener("keydown", (e) => {
    if ((e.key === "r" || e.key === "R") && state && state.phase === "setup" && state.mySeat > 0 && !(state.ready && state.ready[state.mySeat])) {
      placeDir = placeDir === "h" ? "v" : "h";
      renderSetupBar();
      renderOwnGrid();
    }
  });

  window.__pageReady = "battleship";
  ensureLogin().then((ok) => {
    if (!ok) return;
    if (/^\d{6}$/.test(roomId)) connectRoom();
    else if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("battleshipLobby", { delay: 700 });
  });
})();
