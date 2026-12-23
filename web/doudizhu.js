// 斗地主（doudizhu）前端
//
// 服务端权威：发牌、叫分、牌型判定、比大小、轮转、胜负与积分全部由 worker/doudizhu-room.js 判定。
// 这里只把快照画出来、把「我要叫几分 / 出哪几张」发出去。
// 牌型判定用动态 import 的 /doudizhu-core.js（与 worker/doudizhu-rules.js 逐字节相同），
// 前端只用它做「出牌前的合法性提示」，最终以服务端为准。
const el = (id) => document.getElementById(id);
let D = null;   // 规则引擎（boot 里动态 import 拿到）

if (window.MiniArcadeOdds) MiniArcadeOdds.setLabels({ 1: "地主方", 2: "农民方" });

const lobby = el("lobby");
const gameRoom = el("gameRoom");
const nameInput = el("nameInput");
const roomInput = el("roomInput");
const createBtn = el("createBtn");
const joinBtn = el("joinBtn");
const lobbyMsg = el("lobbyMsg");
const roomLabel = el("roomLabel");
const copyRoomBtn = el("copyRoomBtn");
const copyLinkBtn = el("copyLinkBtn");
const statusEl = el("status");
const noticeEl = el("notice");
const playersBar = el("playersBar");
const handEl = el("hand");
const playBtn = el("playBtn");
const passBtn = el("passBtn");
const hintBtn = el("hintBtn");
const bidPanel = el("bidPanel");
const bidTitle = el("bidTitle");
const bidHint = el("bidHint");
const startBtn = el("startBtn");
const restartBtn = el("restart");
const resignBtn = el("resignBtn");
const requestBar = el("requestBar");
const requestText = el("requestText");
const acceptRequestBtn = el("acceptRequestBtn");
const declineRequestBtn = el("declineRequestBtn");
const spectatorBar = el("spectatorBar");
const spectatorText = el("spectatorText");
const takeSeatBtn = el("takeSeatBtn");
const resultBanner = el("resultBanner");
const resultTitle = el("resultTitle");
const resultSub = el("resultSub");
const replayLink = el("replayLink");
const soundToggleBtn = el("soundToggle");
const leaveBtn = el("leaveBtn");
const spectatorsBtn = el("spectatorsBtn");
const spectatorsLabel = el("spectatorsLabel");
const peoplePanel = el("peoplePanel");
const peopleList = el("peopleList");
const closePeopleBtn = el("closePeopleBtn");
const chatBtn = el("chatBtn");
const chatPanel = el("chatPanel");
const chatGrid = el("chatGrid");
const closeChatBtn = el("closeChatBtn");
const bubbleLayer = el("bubbleLayer");
const seatBtn = el("seatBtn");
const seatPanel = el("seatPanel");
const seatGrid = el("seatGrid");
const seatHint = el("seatHint");
const spectateBtn = el("spectateBtn");
const closeSeatBtn = el("closeSeatBtn");
const hostLeavePanel = el("hostLeavePanel");
const hostCandidates = el("hostCandidates");
const hostLeaveHint = el("hostLeaveHint");
const confirmHostLeaveBtn = el("confirmHostLeaveBtn");
const cancelHostLeaveBtn = el("cancelHostLeaveBtn");

// ===== 身份：由服务端会话 Cookie 决定 =====
let currentUser = null;
async function requireLogin() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch("/api/me", { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    const data = await res.json();
    if (!data.user) {
      lobbyMsg.textContent = "尚未登录，正在跳转登录页…";
      location.replace("auth.html?next=" + encodeURIComponent("doudizhu.html" + location.search));
      return false;
    }
    currentUser = data.user;
    nameInput.value = data.user.displayName;
    nameInput.disabled = true;
    return true;
  } catch (e) {
    lobbyMsg.textContent = "读取登录状态失败（" + (e.message || "网络异常") + "），请强制刷新重试";
    return false;
  }
}

// ===== 对局状态（全部来自服务端快照）=====
let feed = null;
let myPlayer = 0;
let phase = "waiting";
let actSeq = 0;
let turn = 0;
let landlord = 0;
let bottom = [];
let remain = { 1: 0, 2: 0, 3: 0 };
let bid = null;
let lastPlay = null;
let freePlay = true;
let winner = 0;
let landlordWon = false;
let spring = false;
let antiSpring = false;
let resultReason = "";
let eloDeltas = {};
let rematchBy = 0;
let gameId = "";
let playersList = [];
let myHand = [];            // 只有自己的手牌（服务端单发）
const selected = new Set(); // 选中的牌 id
let lastPlays = { 1: null, 2: null, 3: null };
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true;
let ws = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;
let resignArmed = false;
let resignTimer = null;

let currentRoom = "";
let currentName = "";
let hostUid = "";
let intentMode = "play";
let seatAutoShown = false;
let pendingLeave = false;
let manualLeave = false;
let wasKicked = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// ===== 连接房间 =====
let joinedRoomId = "";

function connect(roomId, name, mode) {
  if (currentRoom !== roomId) joinedRoomId = "";
  currentRoom = roomId;
  currentName = name;
  manualLeave = false;
  wasKicked = false;
  pendingLeave = false;
  if (ws) { try { ws.close(); } catch (e) { /* 已关 */ } }

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`;
  const sock = new WebSocket(url);
  ws = sock;
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "doudizhu");

  sock.onopen = () => {
    if (sock !== ws) return;
    joinedRoomId = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("doudizhuRoom", { delay: 1000 });
  };

  sock.onmessage = (event) => {
    if (sock !== ws) return;
    let data;
    try { data = JSON.parse(event.data); } catch (e) { return; }
    handleMessage(data);
  };

  sock.onclose = () => {
    if (sock !== ws) return;
    if (manualLeave || wasKicked || pendingLeave) return;
    if (joinedRoomId !== roomId) {
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = "进入房间失败：房间可能已被回收（空房间约 1 分钟后释放），请重新建房或让房主重发邀请链接";
      if (new URLSearchParams(location.search).get("room")) location.replace("/?gone=1");
      return;
    }
    statusEl.textContent = "连接断开，正在重连…";
    scheduleReconnect();
  };

  sock.onerror = () => {
    if (sock !== ws) return;
    if (!gameRoom.classList.contains("hidden")) return;
    lobbyMsg.textContent = "连接失败，请重试";
  };
}

function scheduleReconnect() {
  if (manualLeave || reconnectTimer) return;
  if (reconnectAttempts >= 10) {
    statusEl.textContent = "重连失败，请返回大厅重新加入";
    return;
  }
  const delay = Math.min(1000 * Math.pow(1.4, reconnectAttempts), 6000);
  reconnectAttempts++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect(currentRoom, currentName, intentMode);
  }, delay);
}

// ===== 处理服务器消息 =====
function handleMessage(data) {
  switch (data.type) {
    case "welcome":
      myPlayer = data.player;
      hostUid = data.hostUid || "";
      applySnapshot(data);
      if (data.player === 0 && intentMode === "play" && !seatAutoShown) {
        seatAutoShown = true;
        openSeatPanel();
      }
      break;
    case "state":
      if (data.hostUid !== undefined) hostUid = data.hostUid || "";
      applySnapshot(data);
      break;
    case "deal":
      // 手牌只发给本人
      myHand = (data.hand || []).slice();
      selected.clear();
      renderHand();
      break;
    case "seat":
      myPlayer = data.player;
      intentMode = data.player > 0 ? "play" : "spectate";
      if (data.player > 0) {
        showNotice(`你已入座 ${data.player} 号位`, "info");
        closeSeatPanel();
      }
      updateStatus();
      updateSpectatorUI();
      updateControlsUI();
      break;
    case "seatChanged":
      MiniArcadeSound.seat();
      break;
    case "started":
      MiniArcadeSound.start();
      myHand = [];
      selected.clear();
      lastPlays = { 1: null, 2: null, 3: null };
      eloDeltas = {};
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      if (feed) {
        feed.clear();
        feed.push("start", "新的一局开始：叫分最高者成为地主");
      }
      break;
    case "bid_state":
      if (feed) feed.push("doudizhu_bid", `${seatName(data.seat)} ${data.score > 0 ? `叫 ${data.score} 分` : "不叫"}`);
      break;
    case "landlord":
      landlord = Number(data.seat) || 0;
      bottom = data.bottom || [];
      if (feed) feed.push("doudizhu_landlord", `${seatName(landlord)} 成为地主（${data.score} 分）`);
      MiniArcadeSound.deal();
      renderTable();
      break;
    case "played":
      onPlayed(data);
      break;
    case "pass":
      if (Number(data.seat) === myPlayer) clearOptimisticDdz();
      lastPlays[Number(data.seat)] = { pass: true };
      if (feed) feed.push("doudizhu_play", `${seatName(data.seat)} 不出`);
      renderTable();
      break;
    case "turn":
      clearOptimisticDdz();
      turn = Number(data.seat) || 0;
      freePlay = !!data.mustPlay;
      if (freePlay) {
        lastPlays = { 1: null, 2: null, 3: null };
        renderTable();
      }
      updateStatus();
      updateControlsUI();
      break;
    case "result":
      applyResult(data);
      break;
    case "rematchRequest":
      rematchBy = data.by;
      showNotice(`${data.name || "有人"} 想再来一局`, "info");
      updateRequestUI();
      break;
    case "rematchDeclined":
      rematchBy = 0;
      showNotice("对方拒绝了再来一局", "info");
      updateRequestUI();
      break;
    case "presence":
      if (data.name && data.name !== currentName) {
        if (data.action === "join") MiniArcadeSound.join();
        else MiniArcadeSound.leave();
      }
      break;
    case "hostChanged":
      hostUid = data.hostUid || "";
      MiniArcadeSound.host();
      showNotice(`房主已转交给 ${data.hostName || "新玩家"}`, "info");
      break;
    case "roomClosed":
      manualLeave = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
      MiniArcadeSound.leave();
      location.replace("/?closed=1");
      break;
    case "left":
      manualLeave = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = "已离开房间";
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      break;
    case "kicked":
      wasKicked = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = data.text + "（如需继续，请重新加入房间）";
      break;
    case "opponentLeft":
      showNotice(data.text, "info");
      break;
    case "say":
      showBubble(data);
      break;
    case "cheer":
      if (window.MiniArcadeCheer) MiniArcadeCheer.onMessage(data);
      break;
    case "cheerPrompt":
      if (window.MiniArcadeCheer) MiniArcadeCheer.onPrompt(data);
      break;
    case "system":
      showNotice(data.text, "info");
      break;
    case "odds":
      if (window.MiniArcadeOdds) MiniArcadeOdds.onMessage(data);
      break;
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "hint":
      applyHint(data.cards || []);
      break;
    case "error":
      rollbackOptimisticDdz();
      showNotice(data.text, "error");
      break;
  }
}

function applySnapshot(data) {
  clearOptimisticDdz();
  phase = data.phase || phase;
  actSeq = Number(data.actSeq) || 0;
  turn = Number(data.turn) || 0;
  landlord = Number(data.landlord) || 0;
  bottom = data.bottom || [];
  remain = data.remain || { 1: 0, 2: 0, 3: 0 };
  bid = data.bid || null;
  const prevFree = freePlay;
  lastPlay = data.lastPlay || null;
  freePlay = !!data.freePlay;
  if ((freePlay && !prevFree) || (freePlay && !lastPlay)) {
    lastPlays = { 1: null, 2: null, 3: null };
  }
  winner = Number(data.winner) || 0;
  landlordWon = !!data.landlordWon;
  spring = !!data.spring;
  antiSpring = !!data.antiSpring;
  resultReason = data.reason || "";
  if (data.eloDeltas && typeof data.eloDeltas === "object") eloDeltas = data.eloDeltas;
  rematchBy = Number(data.rematchBy) || 0;
  if (data.gameId) gameId = data.gameId;
  if (Array.isArray(data.players)) playersList = data.players;
  updatePlayersBar();
  updateStatus();
  updateControlsUI();
  updateRequestUI();
  updateSpectatorUI();
  updateResultVisibility();
  renderTable();
  renderHand();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

function seatName(seat) {
  const p = playersList.find((x) => Number(x.player) === Number(seat));
  return (p && p.name) || `${seat} 号位`;
}

function onPlayed(data) {
  const seat = Number(data.seat) || 0;
  const optMatched = !!(optimisticDdz && seat === myPlayer);
  if (optMatched) clearOptimisticDdz();
  lastPlays[seat] = { cards: data.cards || [], typeLabel: data.typeLabel || "" };
  // 自己打出的牌从本地手牌里去掉
  if (seat === myPlayer) {
    const used = new Set((data.cards || []).map((c) => String(c.id)));
    myHand = myHand.filter((c) => !used.has(String(c.id)));
    selected.clear();
    renderHand();
  }
  if (data.playType === "rocket") {
    if (!optMatched) MiniArcadeSound.uno();
    if (feed) feed.push("doudizhu_rocket", `${seatName(seat)} 打出王炸！`);
  } else if (data.playType === "bomb") {
    if (!optMatched) MiniArcadeSound.penalty();
    if (feed) feed.push("doudizhu_bomb", `${seatName(seat)} 打出炸弹！`);
  } else {
    if (!optMatched) MiniArcadeSound.card();
    if (feed) feed.push("doudizhu_play", `${seatName(seat)} ${data.typeLabel || "出牌"}`);
  }
  renderTable();
}

// ===== 渲染 =====
function cardNode(card, opts = {}) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "ddz-card" + (opts.selected ? " is-selected" : "") + (card.rank >= 16 ? " is-joker" : "");
  if (opts.selectable) {
    b.dataset.id = String(card.id);
    b.addEventListener("click", () => {
      const id = String(card.id);
      const nextSel = !selected.has(id);
      if (nextSel) selected.add(id); else selected.delete(id);
      // 原地切换选中态，不再整排销毁重建 20 张手牌 DOM
      b.classList.toggle("is-selected", nextSel);
      updateControlsUI();
    });
  } else {
    b.disabled = true;
  }
  const rank = document.createElement("span");
  rank.className = "ddz-card-rank";
  rank.textContent = D.RANK_LABEL[card.rank] || String(card.rank);
  const suit = document.createElement("span");
  suit.className = "ddz-card-suit";
  suit.textContent = card.rank >= 16 ? "" : (card.suit || "");
  b.append(rank, suit);
  return b;
}

function renderHand() {
  if (!handEl) return;
  handEl.textContent = "";
  if (!D) return;
  const list = D.sortHand(myHand);
  for (const c of list) {
    handEl.appendChild(cardNode(c, { selectable: true, selected: selected.has(String(c.id)) }));
  }
  const mine = myHand.length;
  if (el("remainMe")) el("remainMe").textContent = String(mine);
  updateControlsUI();
}

function renderTable() {
  if (!D) return;
  const others = [1, 2, 3].filter((n) => n !== myPlayer);
  const left = others[0] || 2;
  const right = others[1] || 3;
  const fill = (side, seat) => {
    const badge = el(side === "left" ? "badgeLeft" : "badgeRight");
    const name = el(side === "left" ? "nameLeft" : "nameRight");
    const rem = el(side === "left" ? "remainLeft" : "remainRight");
    const played = el(side === "left" ? "playedLeft" : "playedRight");
    if (badge) badge.textContent = String(seat);
    if (name) name.textContent = seatName(seat) + (seat === landlord ? "（地主）" : "");
    if (rem) rem.textContent = String(remain[String(seat)] ?? 0);
    if (played) {
      played.textContent = "";
      const lp = lastPlays[seat];
      if (lp && lp.pass) {
        const s = document.createElement("span");
        s.className = "ddz-pass";
        s.textContent = "不出";
        played.appendChild(s);
      } else if (lp && lp.cards) {
        for (const c of lp.cards) played.appendChild(cardNode(c));
      }
    }
  };
  fill("left", left);
  fill("right", right);

  const bottomSeat = myPlayer > 0 ? myPlayer : 3;
  const badgeMe = el("badgeMe");
  const nameMe = el("nameMe");
  if (badgeMe) badgeMe.textContent = String(bottomSeat);
  if (nameMe) nameMe.textContent = seatName(bottomSeat) + (bottomSeat === landlord ? "（地主）" : "") + (myPlayer === 0 ? " · 观战视角" : "");
  const remMe = el("remainMe");
  if (remMe) remMe.textContent = String(remain[String(bottomSeat)] ?? 0);

  // 底牌：定地主前是牌背
  const bottomEl = el("bottomCards");
  if (bottomEl) {
    bottomEl.textContent = "";
    if (landlord && bottom.length) {
      for (const c of bottom) bottomEl.appendChild(cardNode(c));
    } else {
      for (let i = 0; i < 3; i++) {
        const back = document.createElement("span");
        back.className = "ddz-card is-back";
        bottomEl.appendChild(back);
      }
    }
  }

  // 上一手（含牌面，保证重连 / 中途观战也能看到当前桌面牌）
  const lastEl = el("lastPlayCards");
  const lastType = el("lastPlayType");
  if (lastEl) {
    lastEl.textContent = "";
    if (lastPlay && lastPlay.seat) {
      const who = document.createElement("span");
      who.className = "ddz-lastplay-who";
      who.textContent = seatName(lastPlay.seat);
      lastEl.appendChild(who);
      if (Array.isArray(lastPlay.cards) && lastPlay.cards.length) {
        for (const c of lastPlay.cards) lastEl.appendChild(cardNode(c));
      }
    }
  }
  if (lastType) {
    lastType.textContent = lastPlay && lastPlay.type
      ? (D.TYPE_LABEL[lastPlay.type] || lastPlay.type) + (freePlay ? "（自由出牌）" : "")
      : (freePlay ? "自由出牌" : "");
  }

  // 叫分面板
  if (bidPanel) {
    const show = phase === "bidding" && myPlayer > 0 && bid && Number(bid.turn) === myPlayer;
    bidPanel.classList.toggle("hidden", !show);
    if (show) {
      bidTitle.textContent = "轮到你叫分";
      bidHint.textContent = `当前最高分 ${bid.highest || 0}`;
      bidPanel.querySelectorAll("[data-bid]").forEach((b) => {
        const v = Number(b.dataset.bid);
        b.disabled = v !== 0 && v <= (bid.highest || 0);
      });
    }
  }
}

function updateStatus() {
  if (phase === "waiting") {
    const seated = playersList.filter((p) => Number(p.player) > 0).length;
    statusEl.textContent = seated < 3
      ? `还差 ${3 - seated} 人（房主可在「座位」里给空位补电脑）`
      : "三人到齐，房主点「开始游戏」";
  } else if (phase === "bidding") {
    statusEl.textContent = bid && Number(bid.turn) === myPlayer ? "轮到你叫分" : `等待 ${seatName(bid ? bid.turn : 0)} 叫分`;
  } else if (phase === "playing") {
    statusEl.textContent = myPlayer === 0 ? "对局进行中（你在观战）"
      : (turn === myPlayer ? "轮到你出牌" : `等待 ${seatName(turn)} 出牌`);
  } else {
    statusEl.textContent = "本局已结束";
  }
}

let lastPlayersSig = "";
function updatePlayersBar() {
  if (!playersBar) return;
  const seated = playersList.filter((x) => Number(x.player) > 0);
  const specs = playersList.length - seated.length;
  const sig = `${myPlayer}|${landlord}|${specs}|` + seated.map((p) => `${p.player}:${p.name}:${p.isBot ? 1 : 0}`).join(",");
  if (sig === lastPlayersSig) return;
  lastPlayersSig = sig;
  playersBar.textContent = "";
  for (const p of seated) {
    const chip = document.createElement("span");
    chip.className = "player-chip" + (Number(p.player) === Number(myPlayer) ? " mine" : "");
    chip.textContent = `${p.player} 号位 ${p.name}${p.isBot ? "（电脑）" : ""}${Number(p.player) === landlord ? " · 地主" : ""}`;
    playersBar.appendChild(chip);
  }
  if (spectatorsBtn) spectatorsBtn.classList.toggle("hidden", specs === 0);
  if (spectatorsLabel) spectatorsLabel.textContent = `观战 ${specs} 人`;
}

function isHost() {
  return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid);
}

function updateControlsUI() {
  const seated = playersList.filter((p) => Number(p.player) > 0).length;
  if (startBtn) startBtn.classList.toggle("hidden", !(phase === "waiting" && isHost() && seated >= 3));
  const myTurn = phase === "playing" && myPlayer > 0 && turn === myPlayer;
  if (playBtn) playBtn.disabled = !myTurn || selected.size === 0;
  if (passBtn) passBtn.disabled = !myTurn || freePlay;
  if (hintBtn) hintBtn.disabled = !myTurn;
  if (resignBtn) resignBtn.classList.toggle("hidden", !(phase === "playing" && myPlayer > 0));
  if (restartBtn) restartBtn.classList.toggle("hidden", !(phase === "finished" && myPlayer > 0));
}

function updateSpectatorUI() {
  if (!spectatorBar) return;
  const spectating = myPlayer === 0 && phase !== "waiting";
  spectatorBar.classList.toggle("hidden", !spectating);
  if (spectatorText) spectatorText.textContent = phase === "finished" ? "你正在观战" : "你正在观战（座位已满）";
  if (takeSeatBtn) takeSeatBtn.classList.toggle("hidden", phase === "bidding" || phase === "playing");
}

function updateRequestUI() {
  if (!requestBar) return;
  const needMe = phase === "finished" && rematchBy && rematchBy !== myPlayer && myPlayer > 0;
  requestBar.classList.toggle("hidden", !needMe);
  if (requestText) requestText.textContent = `${seatName(rematchBy)} 想再来一局`;
}

function updateResultVisibility() {
  if (!resultBanner) return;
  const show = phase === "finished";
  resultBanner.classList.toggle("hidden", !show);
  if (!show) return;
  if (resultReason === "abort") {
    resultTitle.textContent = "本局作废";
    resultSub.textContent = "有人离席，本局不结算";
  } else {
    const iWon = myPlayer > 0 && ((myPlayer === landlord) === landlordWon);
    resultTitle.textContent = myPlayer === 0
      ? (landlordWon ? "地主获胜" : "农民获胜")
      : (iWon ? "你赢了" : "你输了");
    const reasonText = resultReason === "resign"
      ? "有人认输"
      : (landlordWon ? "地主先出完" : "农民先出完");
    let tail = "";
    if (myPlayer > 0) {
      const pts = ((myPlayer === landlord) === landlordWon)
        ? (myPlayer === landlord ? "+30" : "+15")
        : (myPlayer === landlord ? "-30" : "-15");
      tail += ` · 牌局分 ${pts}`;
      const ed = eloDeltas && eloDeltas[String(myPlayer)];
      if (typeof ed === "number") tail += ` · 天梯 ${ed >= 0 ? "+" : ""}${ed}`;
    }
    resultSub.textContent = reasonText
      + (spring ? " · 春天" : "") + (antiSpring ? " · 反春天" : "") + tail;
  }
  if (replayLink) {
    replayLink.classList.toggle("hidden", !gameId);
    replayLink.href = "replay.html?id=" + encodeURIComponent(gameId);
  }
}

function applyResult(data) {
  winner = Number(data.winner) || 0;
  landlordWon = !!data.landlordWon;
  spring = !!data.spring;
  antiSpring = !!data.antiSpring;
  resultReason = data.reason || "";
  if (data.eloDeltas && typeof data.eloDeltas === "object") eloDeltas = data.eloDeltas;
  if (data.gameId) gameId = data.gameId;
  phase = "finished";
  if (resultReason === "abort") MiniArcadeSound.resign();
  else if (myPlayer > 0 && ((myPlayer === landlord) === landlordWon)) MiniArcadeSound.win();
  else MiniArcadeSound.lose();
  if (feed) {
    if (resultReason === "abort") feed.push("draw", "有人离席，本局作废");
    else if (resultReason === "resign") feed.push("resign", landlordWon ? "农民认输，地主获胜" : "地主认输，农民获胜");
    else {
      feed.push("doudizhu_win", landlordWon ? "地主先出完牌，地主获胜" : "农民先出完牌，农民获胜");
      if (spring) feed.push("doudizhu_spring", "春天：两个农民一张牌都没出过");
    }
  }
  updateStatus();
  updateControlsUI();
  updateResultVisibility();
}

// ===== 操作 =====
function selectedCards() {
  return myHand.filter((c) => selected.has(String(c.id)));
}

let optimisticDdz = null;
let optimisticDdzTimer = null;
function clearOptimisticDdz() {
  optimisticDdz = null;
  if (optimisticDdzTimer) { clearTimeout(optimisticDdzTimer); optimisticDdzTimer = null; }
}
function rollbackOptimisticDdz(silentTimeout = false) {
  if (!optimisticDdz) return;
  myHand = optimisticDdz.myHand;
  lastPlays = optimisticDdz.lastPlays;
  turn = optimisticDdz.turn;
  clearOptimisticDdz();
  renderHand();
  renderTable();
  if (silentTimeout) showNotice("操作过快，请重试", "info");
}
if (playBtn) {
  playBtn.addEventListener("click", () => {
    const cards = selectedCards();
    if (!cards.length) { showNotice("先点选要出的牌", "error"); return; }
    // 前端先做一次合法性提示（最终以服务端为准）
    let info = null;
    if (D) {
      const prev = freePlay ? null : (lastPlay ? { type: lastPlay.type, rank: lastPlay.rank, len: lastPlay.len, core: lastPlay.core || 0, wings: lastPlay.wings || "" } : null);
      const v = D.validatePlay(myHand, cards, prev);
      if (!v.ok) { showNotice(v.reason + "（服务端会再校验一次）", "error"); return; }
      info = v.info;
    }
    const ids = cards.map((c) => c.id);
    // 本地零延迟出牌：立刻离手进桌并播音效；服务端拒单或限频静默丢弃时 1.8s 内自动回滚
    clearOptimisticDdz();
    optimisticDdz = { myHand: myHand.slice(), lastPlays: { ...lastPlays }, turn };
    optimisticDdzTimer = setTimeout(() => rollbackOptimisticDdz(true), 1800);
    const used = new Set(ids.map(String));
    myHand = myHand.filter((c) => !used.has(String(c.id)));
    lastPlays[myPlayer] = { cards, typeLabel: "" };
    selected.clear();
    turn = 0;
    if (info && info.type === "rocket") MiniArcadeSound.uno();
    else if (info && info.type === "bomb") MiniArcadeSound.penalty();
    else MiniArcadeSound.card();
    renderHand();
    renderTable();
    send({ type: "play", cards: ids, seq: actSeq });
  });
}

if (passBtn) {
  passBtn.addEventListener("click", () => {
    if (freePlay) { showNotice("这一轮由你自由出牌，不能不出", "error"); return; }
    clearOptimisticDdz();
    optimisticDdz = { myHand: myHand.slice(), lastPlays: { ...lastPlays }, turn };
    optimisticDdzTimer = setTimeout(() => rollbackOptimisticDdz(true), 1800);
    lastPlays[myPlayer] = { pass: true };
    turn = 0;
    renderTable();
    updateControlsUI();
    send({ type: "pass", seq: actSeq });
  });
}

if (hintBtn) hintBtn.addEventListener("click", () => send({ type: "hint" }));

function applyHint(ids) {
  selected.clear();
  for (const id of ids) selected.add(String(id));
  renderHand();
  if (!ids.length) showNotice("没有能压过上一手的牌", "info");
}

if (bidPanel) {
  bidPanel.querySelectorAll("[data-bid]").forEach((b) => {
    b.addEventListener("click", () => send({ type: "bid", score: Number(b.dataset.bid) }));
  });
}

if (startBtn) startBtn.addEventListener("click", () => send({ type: "start" }));

restartBtn.addEventListener("click", () => {
  if (rematchBy) return;
  send({ type: "rematch" });
  showNotice("已发出邀请，等对方同意", "info");
});
acceptRequestBtn.addEventListener("click", () => send({ type: "rematchAccept" }));
declineRequestBtn.addEventListener("click", () => send({ type: "rematchDecline" }));

resignBtn.addEventListener("click", () => {
  if (!resignArmed) {
    resignArmed = true;
    resignBtn.textContent = "再点一次确认认输";
    clearTimeout(resignTimer);
    resignTimer = setTimeout(() => {
      resignArmed = false;
      resignBtn.textContent = "认输";
    }, 3000);
    return;
  }
  resignArmed = false;
  resignBtn.textContent = "认输";
  send({ type: "resign" });
});

function syncSoundBtn() {
  soundToggleBtn.textContent = soundOn ? "音效：开" : "音效：关";
}
soundToggleBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("sound", soundOn);
  syncSoundBtn();
});
if (window.MiniArcadeSettings) {
  MiniArcadeSettings.subscribe((key) => {
    if (key !== "sound" && key !== "*") return;
    soundOn = MiniArcadeSettings.get("sound");
    syncSoundBtn();
  });
}
syncSoundBtn();

// ===== 提示条 =====
let noticeTimer = null;
function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    noticeEl.classList.add("hidden");
  }, type === "error" ? 4000 : 3000);
}

// ===== 大厅 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const isPublic = !el("publicRoom") || el("publicRoom").checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new?game=doudizhu" + (isPublic ? "" : "&private=1"), { method: "POST" });
    const data = await res.json();
    if (!data.room) throw new Error(data.error || "分配失败");
    lobbyMsg.textContent = "";
    connect(data.room, currentUser.displayName, intentMode);
    if (!isPublic) setTimeout(() => showNotice("私密房间：不会出现在首页列表，把房间号或链接发给朋友", "info"), 900);
  } catch (e) {
    lobbyMsg.textContent = "创建房间失败：" + e.message;
  } finally {
    createBtn.disabled = false;
  }
});

async function joinRoom(room) {
  if (!currentUser) return;
  if (!/^\d{6}$/.test(room)) { lobbyMsg.textContent = "请输入 6 位房间号"; return; }
  joinBtn.disabled = true;
  lobbyMsg.textContent = "正在检查房间…";
  try {
    const res = await fetch("/api/room/check?room=" + encodeURIComponent(room));
    const data = await res.json();
    if (!data.exists) { lobbyMsg.textContent = "房间不存在，请检查房间号或邀请链接"; return; }
    if (data.game && data.game !== "doudizhu") {
      lobbyMsg.textContent = "这个房间不是斗地主，请到对应的游戏页进入";
      return;
    }
    lobbyMsg.textContent = "";
    connect(room, currentUser.displayName);
  } catch (e) {
    lobbyMsg.textContent = "检查房间失败：" + e.message;
  } finally {
    joinBtn.disabled = false;
  }
}

joinBtn.addEventListener("click", () => joinRoom(roomInput.value.trim()));

copyRoomBtn.addEventListener("click", async () => {
  const room = roomLabel.textContent;
  try {
    await navigator.clipboard.writeText(room);
    copyRoomBtn.textContent = "已复制 ✓";
    setTimeout(() => { copyRoomBtn.textContent = "复制房间号"; }, 1500);
  } catch (e) {
    showNotice("房间号: " + room, "info");
  }
});

function buildInviteLink(room) {
  let path = location.pathname.replace(/\/index\.html$/, "/");
  path = path.replace(/\.html$/, "");
  return location.origin + path + "?room=" + encodeURIComponent(room);
}

copyLinkBtn.addEventListener("click", async () => {
  const link = buildInviteLink(roomLabel.textContent);
  try {
    await navigator.clipboard.writeText(link);
    copyLinkBtn.textContent = "已复制 ✓";
    setTimeout(() => { copyLinkBtn.textContent = "复制邀请链接"; }, 1800);
    showNotice("链接已复制，发给朋友即可加入", "info");
  } catch (e) {
    showNotice(link, "info");
  }
});

// ===== 座位 / 房主面板 =====
function goProfile(uid) {
  if (uid) location.href = "profile.html?uid=" + encodeURIComponent(uid);
}

function renderSeatPanel() {
  if (!seatGrid) return;
  MiniArcadeRoomUI.seatGrid(seatGrid, {
    maxSeats: 3,
    players: playersList,
    mySeat: myPlayer,
    isHost: isHost(),
    locked: phase === "bidding" || phase === "playing",
    botLocked: phase === "finished",
    onSit: (seat) => { intentMode = "play"; send({ type: "sit", seat }); },
    onSpectate: () => { if (phase !== "bidding" && phase !== "playing") { intentMode = "spectate"; send({ type: "stand" }); } },
    onProfile: goProfile,
    onAddBot: (seat, level) => send({ type: "addBot", seat, level }),
    onRemoveBot: (seat) => send({ type: "removeBot", seat })
  });
  if (seatHint) {
    seatHint.textContent = phase === "bidding" || phase === "playing"
      ? "对局进行中，暂时不能换座位；可以留在观战席看完这局。"
      : "三个座位都要有人（含电脑）才能开局；空位点「＋电脑」可补人机，观战席不限人数。";
  }
  if (spectateBtn) {
    spectateBtn.textContent = myPlayer === 0 ? "留在观战席" : "转为观战";
    spectateBtn.disabled = myPlayer === 0 || phase === "bidding" || phase === "playing";
  }
  if (seatBtn) seatBtn.textContent = myPlayer === 0 ? "观战中" : `座位 ${myPlayer}`;
}

function openSeatPanel() {
  renderSeatPanel();
  seatPanel.classList.remove("hidden");
}
function closeSeatPanel() {
  seatPanel.classList.add("hidden");
}

function requestLeave(nextHostUid) {
  pendingLeave = true;
  send({ type: "leave", nextHostUid: nextHostUid || "" });
  setTimeout(() => {
    if (manualLeave) return;
    manualLeave = true;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
    gameRoom.classList.add("hidden");
    lobby.classList.remove("hidden");
    lobbyMsg.textContent = "已离开房间";
  }, 900);
}

function openHostLeave() {
  const count = MiniArcadeRoomUI.candidateList(hostCandidates, playersList, currentUser && currentUser.uid);
  hostLeaveHint.textContent = count
    ? "你可以指定一位新房主；不选则由系统转交给最早加入的玩家。"
    : "没有其他玩家，离开后房间会立即解散。";
  hostCandidates.classList.toggle("hidden", count === 0);
  hostLeavePanel.classList.remove("hidden");
}

seatBtn.addEventListener("click", openSeatPanel);
closeSeatBtn.addEventListener("click", closeSeatPanel);
seatPanel.addEventListener("click", (e) => { if (e.target === seatPanel) closeSeatPanel(); });
spectateBtn.addEventListener("click", () => {
  if (myPlayer !== 0 && phase !== "bidding" && phase !== "playing") {
    intentMode = "spectate";
    send({ type: "stand" });
  } else {
    closeSeatPanel();
  }
});
cancelHostLeaveBtn.addEventListener("click", () => hostLeavePanel.classList.add("hidden"));
hostLeavePanel.addEventListener("click", (e) => { if (e.target === hostLeavePanel) hostLeavePanel.classList.add("hidden"); });
confirmHostLeaveBtn.addEventListener("click", () => {
  hostLeavePanel.classList.add("hidden");
  requestLeave(MiniArcadeRoomUI.selectedCandidate(hostCandidates));
});
leaveBtn.addEventListener("click", () => {
  if (isHost()) { openHostLeave(); return; }
  requestLeave("");
});
takeSeatBtn.addEventListener("click", () => {
  intentMode = "play";
  send({ type: "sit" });
});

document.querySelectorAll("#roleChoice .role-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    intentMode = btn.dataset.role === "spectate" ? "spectate" : "play";
    document.querySelectorAll("#roleChoice .role-btn").forEach((b) => b.classList.toggle("active", b === btn));
  });
});

// ===== 观战列表 =====
function renderPeopleList() {
  if (!peopleList) return;
  peopleList.textContent = "";
  for (const p of playersList) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "people-row";
    row.textContent = (Number(p.player) > 0 ? `${p.player} 号位 ` : "观战 ") + p.name + (p.isBot ? "（电脑）" : "");
    if (p.uid) row.addEventListener("click", () => goProfile(p.uid));
    peopleList.appendChild(row);
  }
}
spectatorsBtn.addEventListener("click", () => {
  renderPeopleList();
  peoplePanel.classList.remove("hidden");
});
closePeopleBtn.addEventListener("click", () => peoplePanel.classList.add("hidden"));
peoplePanel.addEventListener("click", (e) => { if (e.target === peoplePanel) peoplePanel.classList.add("hidden"); });

// ===== 局内快捷发言 =====
async function loadChatOptions() {
  try {
    const res = await fetch("/api/chat/options");
    chatOptions = await res.json();
    renderChatGrid();
  } catch (e) { /* 拿不到就等下次 */ }
}

function renderChatGrid() {
  if (!chatOptions || !chatGrid) return;
  chatGrid.textContent = "";
  if (chatTab === "text") {
    for (const item of chatOptions.texts) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-item tone-" + (item.tone || "neutral");
      b.textContent = item.text;
      b.addEventListener("click", () => sendSay(item));
      chatGrid.appendChild(b);
    }
  } else {
    for (const emoji of chatOptions.emojis) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-item chat-emoji";
      b.textContent = emoji;
      b.addEventListener("click", () => sendSay(emoji));
      chatGrid.appendChild(b);
    }
  }
}

function sendSay(item) {
  const wait = sayCooldownUntil - Date.now();
  if (wait > 0) {
    showNotice(`说太快了，${Math.ceil(wait / 1000)} 秒后再试`, "error");
    return;
  }
  if (typeof item === "string") send({ type: "say", emoji: item });
  else send({ type: "say", id: item.id });
  sayCooldownUntil = Date.now() + ((chatOptions && chatOptions.minIntervalMs) || 1500);
  chatPanel.classList.add("hidden");
}

function showBubble(msg) {
  if (!bubbleLayer) return;
  if (window.MiniArcadeSettings && !MiniArcadeSettings.get("chatBubble")) return;
  const b = document.createElement("div");
  b.className = "bubble " + (msg.player === 1 ? "left" : msg.player === 2 ? "right" : "center");
  const who = document.createElement("span");
  who.className = "bubble-name";
  who.textContent = msg.name;
  const body = document.createElement("span");
  body.className = "bubble-body" + (msg.kind === "emoji" ? " bubble-emoji" : "");
  body.textContent = msg.kind === "emoji" ? msg.emoji : msg.text;
  b.append(who, body);
  if (msg.uid) {
    b.classList.add("clickable");
    b.title = "查看 " + msg.name + " 的主页";
    b.addEventListener("click", () => goProfile(msg.uid));
  }
  bubbleLayer.appendChild(b);
  setTimeout(() => {
    b.classList.add("fade-out");
    setTimeout(() => b.remove(), 420);
  }, 2600);
}

chatBtn.addEventListener("click", () => {
  const opening = chatPanel.classList.contains("hidden");
  chatPanel.classList.toggle("hidden", !opening);
  if (opening) {
    if (!chatOptions) loadChatOptions();
    else renderChatGrid();
  }
});
closeChatBtn.addEventListener("click", () => chatPanel.classList.add("hidden"));
document.querySelectorAll(".chat-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    chatTab = tab.dataset.tab;
    document.querySelectorAll(".chat-tab").forEach((t) => t.classList.toggle("active", t === tab));
    renderChatGrid();
  });
});

loadChatOptions();
if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);
if (window.MiniArcadeSettings && el("publicRoom")) {
  el("publicRoom").checked = MiniArcadeSettings.get("autoPublic");
}

if (window.MiniArcadeFeed) {
  feed = MiniArcadeFeed.create(el("feed"), {
    visible: 6,
    empty: "开局后，叫分、定地主、炸弹、王炸、春天这些关键时刻会记在这里"
  });
}

// 页面加载：先加载规则引擎，再确认登录；带邀请链接则自动加入
const params = new URLSearchParams(location.search);
const inviteRoom = params.get("room");

(async () => {
  try {
    D = await import("/doudizhu-core.js?v=20261224b");
  } catch (e) {
    lobbyMsg.textContent = "规则引擎加载失败，请强制刷新重试";
    return;
  }
  const ok = await requireLogin();
  if (!ok) return;
  if (inviteRoom) {
    roomInput.value = inviteRoom;
    lobbyMsg.textContent = "正在通过邀请链接加入房间…";
    await joinRoom(inviteRoom);
  } else if (window.MiniArcadeGuide) {
    MiniArcadeGuide.maybeTour("doudizhuLobby", { delay: 700 });
  }
  window.__pageReady = "doudizhu";
})();
