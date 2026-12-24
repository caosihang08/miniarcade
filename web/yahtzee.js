// MiniArcade 第十五款：庄园十三骰 / 快艇骰子（Yahtzee）前端交互
// 严格遵循服务端权威：五颗象牙骰的随机点与最终落分均由 YahtzeeRoom 权威计算。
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
  let diceEls = [];
  let lastDiceStr = "";

  const coreReady = import("/yahtzee-core.js?v=20261224c").then((m) => { core = m; return m; });

  // 标准 3×3 骰面点数布局
  const PIP_MAP = {
    1: [4],
    2: [0, 8],
    3: [0, 4, 8],
    4: [0, 2, 6, 8],
    5: [0, 2, 4, 6, 8],
    6: [0, 2, 3, 5, 6, 8]
  };

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = text || "";
    n.className = "notice" + (text ? (isErr ? " notice-error" : " notice-info") : " hidden");
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function buildDiceDom() {
    const row = el("yzDiceRow");
    row.textContent = "";
    diceEls = [];
    for (let i = 0; i < 5; i++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "yz-die is-blank";
      btn.setAttribute("aria-label", `第 ${i + 1} 颗骰子`);
      const grid = document.createElement("div");
      grid.className = "yz-pips";
      for (let p = 0; p < 9; p++) {
        const dot = document.createElement("span");
        dot.className = "yz-pip";
        grid.appendChild(dot);
      }
      const badge = document.createElement("span");
      badge.className = "yz-lock-tag";
      badge.textContent = "锁";
      btn.append(grid, badge);
      btn.addEventListener("click", () => {
        if (!state || state.phase !== "playing") return;
        if (state.mySeat !== state.currentSeat) return;
        if (state.rollsLeft >= 3 || state.rollsLeft <= 0) return;
        if (window.MiniArcadeSound) MiniArcadeSound.seat();
        send({ type: "hold", index: i });
      });
      row.appendChild(btn);
      diceEls.push({ btn, pips: [...grid.children] });
    }
  }

  function renderDice(rolling) {
    if (!state || !diceEls.length) return;
    const dice = state.dice || [0, 0, 0, 0, 0];
    const holds = state.holds || [false, false, false, false, false];
    const isMyTurn = state.phase === "playing" && state.mySeat === state.currentSeat;
    const canHold = isMyTurn && state.rollsLeft < 3 && state.rollsLeft > 0;

    for (let i = 0; i < 5; i++) {
      const val = Number(dice[i]) || 0;
      const held = !!holds[i];
      const { btn, pips } = diceEls[i];
      btn.className = "yz-die"
        + (val === 0 ? " is-blank" : "")
        + (held ? " is-held" : "")
        + (canHold ? " is-holdable" : "")
        + (rolling && !held && val > 0 ? " is-rolling" : "");
      btn.setAttribute("aria-pressed", held ? "true" : "false");
      const active = PIP_MAP[val] || [];
      for (let p = 0; p < 9; p++) {
        pips[p].classList.toggle("on", active.includes(p));
      }
    }

    const rollBtn = el("yzRollBtn");
    const canRoll = isMyTurn && state.rollsLeft > 0;
    rollBtn.disabled = !canRoll;
    if (state.phase !== "playing") {
      rollBtn.textContent = state.phase === "finished" ? "本局已结束" : "等待开局";
    } else if (!isMyTurn) {
      const curP = (state.players || []).find((p) => p.player === state.currentSeat);
      rollBtn.textContent = `等待 ${curP ? curP.name : "对手"} 行动…`;
    } else if (state.rollsLeft === 3) {
      rollBtn.textContent = "掷出本轮骰子（3 次机会）";
    } else if (state.rollsLeft > 0) {
      rollBtn.textContent = `重掷未锁骰子（剩 ${state.rollsLeft} 次）`;
    } else {
      rollBtn.textContent = "掷骰次数已满 · 请点击下方计分栏落分";
    }

    el("yzTrayHint").textContent = canHold
      ? "点击任意骰子可「锁定 / 解锁」，也可以直接点击下方高亮栏目提前落分"
      : (isMyTurn && state.rollsLeft === 0 ? "请在下方计分表中选择一处空白栏填入本轮得分" : "关注对手的锁骰策略与上区奖励进度");
  }

  function renderSheet() {
    if (!state || !core) return;
    const mode = (state.rules && state.rules.mode) || "classic";
    const cats = core.categoriesForMode(mode);
    const meta = core.upperBonusMeta(mode);
    const order = (state.order && state.order.length)
      ? state.order
      : (state.players || []).filter((p) => p.player > 0).map((p) => p.player);

    const head = el("yzSheetHead");
    const body = el("yzSheetBody");
    head.textContent = "";
    body.textContent = "";

    const htr = document.createElement("tr");
    const thCat = document.createElement("th");
    thCat.textContent = "计分栏目";
    htr.appendChild(thCat);
    for (const seat of order) {
      const p = (state.players || []).find((x) => x.player === seat);
      const th = document.createElement("th");
      th.className = (state.phase === "playing" && state.currentSeat === seat ? "is-turn" : "")
        + (state.mySeat === seat ? " is-me" : "");
      th.textContent = p ? p.name : `${seat} 号位`;
      htr.appendChild(th);
    }
    head.appendChild(htr);

    const isMyTurn = state.phase === "playing" && state.mySeat === state.currentSeat;
    const canScore = isMyTurn && state.rollsLeft < 3;
    const preview = state.preview || {};

    const addCategoryRow = (cat) => {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.className = "yz-cat-cell";
      const nm = document.createElement("strong");
      nm.textContent = cat.name;
      const ht = document.createElement("small");
      ht.textContent = cat.hint;
      tdName.append(nm, ht);
      tr.appendChild(tdName);

      for (const seat of order) {
        const td = document.createElement("td");
        const card = state.cards && state.cards[String(seat)];
        const val = card ? card[cat.key] : null;
        const isTurnCol = state.phase === "playing" && state.currentSeat === seat;
        if (val !== null && val !== undefined) {
          td.className = "yz-val-filled" + (val === 0 ? " is-zero" : val >= 30 ? " is-high" : "");
          td.textContent = String(val);
        } else if (canScore && seat === state.mySeat) {
          const pv = preview[cat.key] ?? 0;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "yz-pick-btn" + (pv === 0 ? " is-zero" : pv >= 25 ? " is-hot" : "");
          btn.textContent = `+${pv}`;
          btn.title = `将本轮得分 ${pv} 填入「${cat.name}」`;
          btn.addEventListener("click", () => {
            if (window.MiniArcadeSound) MiniArcadeSound.stone(1);
            send({ type: "score", category: cat.key });
          });
          td.appendChild(btn);
        } else if (isTurnCol && state.rollsLeft < 3 && preview[cat.key] !== undefined) {
          td.className = "yz-val-preview";
          td.textContent = `(${preview[cat.key]})`;
        } else {
          td.className = "yz-val-empty";
          td.textContent = "—";
        }
        tr.appendChild(td);
      }
      body.appendChild(tr);
    };

    const upperCats = cats.filter((c) => c.section === "upper");
    const lowerCats = cats.filter((c) => c.section === "lower");
    for (const c of upperCats) addCategoryRow(c);

    // 上区奖励行
    const bonusTr = document.createElement("tr");
    bonusTr.className = "yz-summary-row";
    const bLabel = document.createElement("td");
    bLabel.textContent = `上区奖励（满 ${meta.upperTarget} 赠 +${meta.upperBonus}）`;
    bonusTr.appendChild(bLabel);
    for (const seat of order) {
      const t = state.totals?.[String(seat)] || { upperSum: 0, upperBonus: 0 };
      const td = document.createElement("td");
      td.className = t.upperBonus > 0 ? "is-bonus-hit" : "";
      td.textContent = t.upperBonus > 0 ? `${t.upperSum} (+${t.upperBonus})` : `${t.upperSum}/${meta.upperTarget}`;
      bonusTr.appendChild(td);
    }
    body.appendChild(bonusTr);

    for (const c of lowerCats) addCategoryRow(c);

    // 总分行
    const totTr = document.createElement("tr");
    totTr.className = "yz-total-row";
    const tLabel = document.createElement("td");
    tLabel.textContent = "当前总分";
    totTr.appendChild(tLabel);
    for (const seat of order) {
      const t = state.totals?.[String(seat)] || { total: 0 };
      const td = document.createElement("td");
      td.textContent = String(t.total || 0);
      totTr.appendChild(td);
    }
    body.appendChild(totTr);
  }

  function updateClock() {
    if (!state) return;
    if (state.phase === "playing" && state.turnDeadline) {
      const rem = Math.max(0, Math.ceil((state.turnDeadline - (Date.now() + serverOffset)) / 1000));
      el("yzClockVal").textContent = `${rem}s`;
    } else {
      el("yzClockVal").textContent = "--";
    }
  }

  function renderHud() {
    if (!state) return;
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const curP = (state.players || []).find((p) => p.player === state.currentSeat);

    el("yzRoundVal").textContent = `${state.round || 1} / ${state.totalRounds || 13}`;
    el("yzTurnName").textContent = state.phase === "playing"
      ? (curP ? curP.name : `${state.currentSeat} 号位`)
      : (state.phase === "finished" ? "已完赛" : "等待开局");
    el("yzRollsVal").textContent = state.phase === "playing" ? `${state.rollsLeft} 次` : "3 次";

    el("yzModeSelect").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    if (state.rules && state.rules.mode) el("yzModeSelect").value = state.rules.mode;
    el("yzStartBtn").classList.toggle("hidden", !(isHost && state.phase === "waiting"));
    el("yzRematchBtn").classList.toggle("hidden", !(isHost && state.phase === "finished"));

    const resCard = el("yzResultCard");
    if (state.phase === "finished" && Array.isArray(state.scoreboard) && state.scoreboard.length) {
      resCard.classList.remove("hidden");
      const top = state.scoreboard[0];
      el("yzResultTitle").textContent = top ? `${top.name} 夺冠（${top.total} 分）！` : "终局排名";
      el("yzResultSub").textContent = "按总分排序，上区达标者获额外奖励";
      const rows = el("yzResultRows");
      rows.textContent = "";
      for (const r of state.scoreboard) {
        const div = document.createElement("div");
        div.className = "rv-result-row" + (r.isWinner ? " is-winner" : "");
        const left = document.createElement("span");
        left.textContent = `#${r.rank} ${r.name} · ${r.total} 分${r.upperBonus > 0 ? "（含上区奖）" : ""}`;
        const right = document.createElement("b");
        const d = Number(r.delta) || 0;
        right.textContent = r.isBot ? "电脑" : (d >= 0 ? `+${d}` : String(d));
        div.append(left, right);
        rows.appendChild(div);
      }
    } else {
      resCard.classList.add("hidden");
    }

    if (el("yzRoomHead")) el("yzRoomHead").textContent = "房间号 " + (state.roomId || roomId);
    updateClock();
  }

  function renderSeatGrid() {
    const grid = el("yzSeatGrid");
    if (!grid || !state) return;
    grid.textContent = "";
    const isHost = !!(me && state.hostUid && me.uid === state.hostUid);
    const players = state.players || [];
    for (const num of [1, 2, 3, 4, 5, 6]) {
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
    const nextDiceStr = (next.dice || []).join(",") + "|" + next.rollsLeft;
    const rolled = nextDiceStr !== lastDiceStr && next.rollsLeft < 3;
    lastDiceStr = nextDiceStr;

    state = next;
    if (next.serverNow) serverOffset = next.serverNow - Date.now();
    if (rolled && window.MiniArcadeSound) MiniArcadeSound.dice();
    if (next.phase === "finished" && prevPhase !== "finished") {
      if (window.MiniArcadeSound) {
        if (next.winner && next.winner === next.mySeat) MiniArcadeSound.win();
        else if (next.mySeat > 0 && next.winner) MiniArcadeSound.lose();
      }
    }

    renderHud();
    renderDice(rolled);
    renderSheet();
    if (!el("yzSeatPanel").classList.contains("hidden")) renderSeatGrid();
  }

  function openSocket() {
    if (ws) { try { ws.close(); } catch (e) {} }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(roomId)}`);
    if (window.MiniArcadeRoomUI) MiniArcadeRoomUI.trackRtt(ws, "yahtzee");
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
    el("yzLobbyMsg").textContent = "正在创建十三骰房间…";
    try {
      const r = await fetch("/api/room/new?game=yahtzee" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.room) { el("yzLobbyMsg").textContent = d.error || "创建失败"; return; }
      roomId = d.room;
      history.replaceState(null, "", "yahtzee.html?room=" + encodeURIComponent(roomId));
      connectRoom();
    } catch (e) {
      el("yzLobbyMsg").textContent = "网络异常，请稍后重试";
    }
  }

  async function connectRoom() {
    await coreReady;
    el("yzLobby").classList.add("hidden");
    el("yzRoom").classList.remove("hidden");
    el("yzRoomHead").textContent = "房间号 " + roomId;
    if (!feed && window.MiniArcadeFeed && el("feed")) {
      feed = MiniArcadeFeed.create(el("feed"), {
        visible: 6,
        empty: "开局后，每次五连星、大顺与关键落分会记录在这里"
      });
    }
    buildDiceDom();
    if (!tickTimer) tickTimer = setInterval(updateClock, 500);
    openSocket();
  }

  seatModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
    ? MiniArcadeA11y.bindModal(el("yzSeatPanel"))
    : { open: () => el("yzSeatPanel").classList.remove("hidden"), close: () => el("yzSeatPanel").classList.add("hidden") };

  el("yzCreatePub").addEventListener("click", () => createRoom(false));
  el("yzCreatePriv").addEventListener("click", () => createRoom(true));
  el("yzJoinBtn").addEventListener("click", () => {
    const code = el("yzJoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("yzLobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "yahtzee.html?room=" + encodeURIComponent(code);
  });
  el("yzModeSelect").addEventListener("change", () => {
    send({ type: "setRules", rules: { mode: el("yzModeSelect").value } });
  });
  el("yzStartBtn").addEventListener("click", () => send({ type: "start" }));
  el("yzRematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("yzRollBtn").addEventListener("click", () => {
    if (!state || state.phase !== "playing" || state.mySeat !== state.currentSeat || state.rollsLeft <= 0) return;
    send({ type: "roll", holds: state.holds });
  });
  el("yzSeatBtn").addEventListener("click", () => { renderSeatGrid(); seatModal.open(el("yzSeatBtn")); });
  el("yzCloseSeatBtn").addEventListener("click", () => seatModal.close(true));
  el("yzCopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制十三骰邀请链接：" + roomId, false);
  });
  el("yzLeaveBtn").addEventListener("click", () => {
    leaving = true;
    send({ type: "leave" });
    setTimeout(() => location.replace("index.html"), 250);
  });

  window.__pageReady = "yahtzee";
  ensureLogin().then((ok) => {
    if (!ok) return;
    if (/^\d{6}$/.test(roomId)) connectRoom();
    else if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("yahtzeeLobby", { delay: 700 });
  });
})();
