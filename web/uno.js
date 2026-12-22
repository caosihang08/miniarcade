// ===== 联机 UNO 前端 =====
const el = (id) => document.getElementById(id);

// 脚本一旦出错，直接把原因显示在页面上，避免"静默卡在加载中"
window.addEventListener("error", (e) => {
  const box = document.getElementById("lobbyMsg");
  if (box && !box.textContent) {
    box.textContent = "页面脚本出错：" + (e.message || "未知错误") + "，请强制刷新（Ctrl+Shift+R）";
  }
});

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
const opponentsEl = el("opponents");
const handEl = el("hand");
const drawPileEl = el("drawPile");
const discardEl = el("discardPile");
const colorDot = el("colorDot");
const deckCountEl = el("deckCount");
const turnHint = el("turnHint");
const myNameEl = el("myName");
const myCountEl = el("myCount");
const mySeatEl = el("mySeat");
const startBtn = el("startBtn");
const drawBtn = el("drawBtn");
const passBtn = el("passBtn");
const unoBtn = el("unoBtn");
const catchBtn = el("catchBtn");
const leaveBtn = el("leaveBtn");
const spectatorsBtn = el("spectatorsBtn");
const spectatorsLabel = el("spectatorsLabel");
const peoplePanel = el("peoplePanel");
const peopleList = el("peopleList");
const closePeopleBtn = el("closePeopleBtn");
const scorePanel = el("scorePanel");
const scoreRows = el("scoreRows");
const scoreSummary = el("scoreSummary");
const closeScoreBtn = el("closeScoreBtn");
const scoreBtn = el("scoreBtn");
const rematchBar = el("rematchBar");
const rematchText = el("rematchText");
const rematchAcceptBtn = el("rematchAcceptBtn");
const rematchDeclineBtn = el("rematchDeclineBtn");
const rematchBtn = el("rematchBtn");
const rematchHint = el("rematchHint");
const colorPanel = el("colorPanel");
const cancelColorBtn = el("cancelColorBtn");
const chatBtn = el("chatBtn");
const chatPanel = el("chatPanel");
const chatGrid = el("chatGrid");
const closeChatBtn = el("closeChatBtn");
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
const peekPanel = el("peekPanel");
const peekTitle = el("peekTitle");
const peekHand = el("peekHand");
const closePeekBtn = el("closePeekBtn");

const COLOR_NAME = { r: "红", y: "黄", g: "绿", b: "蓝", w: "万能" };
const VALUE_FACE = { skip: "⊘", rev: "⇄", d2: "+2", wild: "W", w4: "+4" };
const COLOR_ORDER = { r: 0, y: 1, g: 2, b: 3, w: 4 };
const VALUE_ORDER = {
  "0": 0, "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9,
  skip: 10, rev: 11, d2: 12, wild: 13, w4: 14
};

// 每张牌的功能说明：用于悬停提示与「为什么出不了」
const CARD_HELP = {
  skip: "跳过：下家停一轮",
  rev: "反转：改变出牌方向；两人局等于跳过",
  d2: "+2：下家摸 2 张并停一轮",
  wild: "万能：任何时候可出，并指定新颜色",
  w4: "+4 万能：手上没有当前颜色时才能出，下家摸 4 张并停一轮"
};
function cardHelp(card) {
  if (!card) return "";
  if (card.c !== "w" && /^[0-9]$/.test(String(card.v))) {
    return `数字牌 ${card.v}：同色或同数字都能出`;
  }
  return CARD_HELP[card.v] || "";
}
function canPlayLocal(card) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === currentColor) return true;
  return !!topCard && card.v === topCard.v;
}

// 手牌排序：先按颜色，再按点数/功能
function compareCards(a, b) {
  const ca = COLOR_ORDER[a.c] === undefined ? 9 : COLOR_ORDER[a.c];
  const cb = COLOR_ORDER[b.c] === undefined ? 9 : COLOR_ORDER[b.c];
  if (ca !== cb) return ca - cb;
  const va = VALUE_ORDER[a.v] === undefined ? 99 : VALUE_ORDER[a.v];
  const vb = VALUE_ORDER[b.v] === undefined ? 99 : VALUE_ORDER[b.v];
  if (va !== vb) return va - vb;
  return String(a.i).localeCompare(String(b.i));
}

let currentUser = null;
let ws = null;
let currentRoom = "";
let manualLeave = false;
let wasKicked = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// 游戏状态
let mySeat = 0;
let phase = "waiting";
let playersList = [];
let feed = null;
let feedSeeded = false;
let rematchBy = 0;
let hand = [];
let topCard = null;   // 注意：不能叫 top，它是 window.top
let currentColor = "r";
let turn = 0;
let deckCount = 0;
let unoPending = null;
let hasDrawn = false;
let canStart = false;
let pendingWildCard = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;
let scoreboard = [];
let maxSeats = 12;
let hostUid = "";
let intentMode = "play";
let seatAutoShown = false;
let pendingLeave = false;
let peekSeat = 0;
let peekTimer = null;

// ===== 登录检查 =====
async function requireLogin() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    // cache: "no-store" 与服务端响应头双保险，杜绝读到旧的登录状态
    const res = await fetch("/api/me", { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    const data = await res.json();
    if (!data.user) {
      lobbyMsg.textContent = "尚未登录，正在跳转登录页…";
      location.replace("auth.html?next=" + encodeURIComponent("uno.html" + location.search));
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

// ===== 连接 =====
function connect(roomId, mode) {
  if (connect._joinedRoom !== roomId) connect._joinedRoom = "";
  currentRoom = roomId;
  manualLeave = false;
  wasKicked = false;
  pendingLeave = false; // 上一次"离开房间"的标记必须清掉，否则之后掉线不会自动重连
  if (ws) { try { ws.close(); } catch (e) { /* 已关 */ } }

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(`${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`);
  ws = sock;
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "uno");

  sock.onopen = () => {
    if (sock !== ws) return;
    connect._joinedRoom = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (window.MiniArcadeGuide) {
      MiniArcadeGuide.maybeTour("unoRoom", { delay: 1000 });
      setTimeout(() => MiniArcadeGuide.hintOnce("uno", "match", "出牌要跟当前颜色，或跟当前牌的数字/功能；万能牌可以改颜色。"), 2800);
    }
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
    if (connect._joinedRoom !== roomId) {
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
    connect(currentRoom, intentMode);
  }, delay);
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// ===== 消息处理 =====
function handleMessage(data) {
  switch (data.type) {
    case "state":
      applyState(data);
      break;
    case "finished":
      if (mySeat !== 0) {
        if (data.winner === mySeat) MiniArcadeSound.win(); else MiniArcadeSound.lose();
      }
      showNotice(`${data.winnerName} 出完了手牌，本局结束`, "info");
      scoreboard = Array.isArray(data.scoreboard) ? data.scoreboard : [];
      if (scoreboard.length) {
        renderScoreboard();
        scoreBtn.classList.remove("hidden");
        scorePanel.classList.remove("hidden");
      }
      break;
    case "rematchRequested":
      rematchBy = data.by || 0;
      if (rematchBy && rematchBy !== mySeat) {
        rematchText.textContent = `${nameOf(rematchBy)} 邀请再来一局`;
        rematchBar.classList.remove("hidden");
        MiniArcadeSound.seat();
      } else {
        rematchBar.classList.add("hidden");
        if (rematchHint) rematchHint.textContent = data.bot ? "电脑接受了邀请，马上开始…" : "已发出邀请，等待对方…";
        if (rematchBtn) rematchBtn.disabled = true;
      }
      break;
    case "rematchDeclined":
      rematchBy = 0;
      rematchBar.classList.add("hidden");
      if (rematchHint) rematchHint.textContent = "对方拒绝了邀请";
      if (rematchBtn) rematchBtn.disabled = false;
      break;
    case "seat":
      mySeat = data.player;
      intentMode = data.player > 0 ? "play" : "spectate";
      if (data.player > 0) { showNotice(`你已入座 ${data.player} 号位`, "info"); closeSeatPanel(); }
      render();
      break;
    case "seatChanged":
      MiniArcadeSound.seat();
      break;
    case "started":
      MiniArcadeSound.start();
      MiniArcadeSound.deal();
      rematchBy = 0;
      rematchBar.classList.add("hidden");
      scorePanel.classList.add("hidden");
      if (rematchHint) rematchHint.textContent = "";
      if (rematchBtn) rematchBtn.disabled = false;
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      // 服务端保证 started 在"新一局的 state"之后到达，这里无条件清空并写开局
      if (feed) {
        feed.clear();
        feed.push("start", "牌局开始，每人 7 张");
        feedSeeded = true;
      }
      break;
    case "presence":
      if (data.name && data.name !== (currentUser && currentUser.displayName)) {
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
      closePeek();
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
      closePeek();
      break;
    case "played": {
      const optMatched = optimisticUno && Number(data.seat) === Number(mySeat);
      if (!optMatched) MiniArcadeSound.flip();
      const who = nameOf(data.seat);
      const v = data.card && data.card.v;
      if (v === "skip") MiniArcadeSound.skip();
      else if (v === "rev") MiniArcadeSound.reverse();
      else if (v === "d2" || v === "w4") MiniArcadeSound.penalty();
      if (feed) {
        if (v === "d2") feed.push("penalty", `${who} 打出 +2，下家摸两张`);
        else if (v === "w4") feed.push("penalty", `${who} 打出 +4，下家摸四张并换色`);
        else if (v === "skip") feed.push("info", `${who} 打出跳过，下家轮空`);
        else if (v === "rev") feed.push("info", `${who} 打出反转`);
        if (data.win) feed.push("win", `${who} 出完手牌，本局结束`);
      }
      break;
    }
    case "drew":
      MiniArcadeSound.draw();
      break;
    case "passed":
      MiniArcadeSound.seat();
      break;
    case "unoCalled":
      MiniArcadeSound.uno();
      if (feed) feed.push("call", `${nameOf(data.seat)} 喊了 UNO！只剩一张`, { tag: "UNO" });
      break;
    case "caught":
      MiniArcadeSound.catch();
      if (feed) feed.push("penalty", `${nameOf(data.actor)} 抓到 ${nameOf(data.victim)} 没喊 UNO，罚摸两张`);
      break;
    case "shuffled":
      MiniArcadeSound.shuffle();
      break;
    case "peek":
      if (data.seat === peekSeat) {
        peekTitle.textContent = data.name + " 的手牌";
        MiniArcadeRoomUI.hand(peekHand, data.hand, "没有手牌");
      }
      break;
    case "kicked":
      wasKicked = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      closePeek(); // 看牌面板的轮询定时器也要停掉
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = data.text + "（如需继续，请重新加入房间）";
      break;
    case "opponentLeft":
    case "system":
      showNotice(data.text, "info");
      break;
    case "say":
      showBubble(data);
      break;
    case "cheer":
      // T4：观战应援条（观战者用快捷语面板发言也会落到这里），只做展示
      if (window.MiniArcadeCheer) MiniArcadeCheer.onMessage(data);
      break;
    case "cheerPrompt":
      // T4：T0 大事件触发的应援按钮，服务端只发给观战者
      if (window.MiniArcadeCheer) MiniArcadeCheer.onPrompt(data);
      break;
    case "odds":
      // T6：服务端算完这一步的胜率后推来的轻量消息，只做展示
      if (window.MiniArcadeOdds) MiniArcadeOdds.onMessage(data);
      break;
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "error":
      rollbackOptimisticUno();
      showNotice(data.text, "error");
      break;
  }
}

function applyState(s) {
  clearOptimisticUno();
  mySeat = s.you;
  if (s.hostUid !== undefined) hostUid = s.hostUid || "";
  phase = s.phase;
  playersList = s.players || [];
  rematchBy = s.rematchBy || 0;
  if (s.phase !== "playing") feedSeeded = false;
  if (feed && !feedSeeded && s.phase === "playing") {
    feedSeeded = true;
    feed.push("info", "牌局进行中，从这一刻开始记录战报");
  }
  hand = s.hand || [];
  topCard = s.top;
  currentColor = s.currentColor || "r";
  turn = s.turn;
  deckCount = s.deckCount || 0;
  unoPending = s.unoPending;
  hasDrawn = !!s.hasDrawn;
  canStart = !!s.canStart;
  maxSeats = s.maxSeats || 12;
  scoreboard = Array.isArray(s.scoreboard) ? s.scoreboard : [];
  // 重连 / 后进来的人也能在终局后查看上一局的结算
  scoreBtn.classList.toggle("hidden", !(phase === "finished" && scoreboard.length));
  if (phase === "playing") scorePanel.classList.add("hidden");
  if (phase === "finished" && scoreboard.length) renderScoreboard();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
  if (peekSeat && phase !== "playing") closePeek();
  // 想入座但房间满了：自动打开座位面板
  if (mySeat === 0 && intentMode === "play" && phase !== "playing" && !seatAutoShown) {
    seatAutoShown = true;
    openSeatPanel();
  }
  if (phase === "playing" && window.MiniArcadeGuide) {
    // 只在第一次遇到时提示，设置里可整体关闭
    if (hand.some((c) => c && c.v === "w4")) {
      MiniArcadeGuide.hintOnce("uno", "w4", "万能 +4：手上没有当前颜色时才能出；下家摸 4 张并停一轮。");
    }
    if (hand.length === 1) {
      MiniArcadeGuide.hintOnce("uno", "uno", "只剩 1 张了：出牌前记得点「喊 UNO」，否则会被抓，罚摸 2 张。");
    }
  }
  render();
}

// ===== 渲染 =====
function render() {
  renderOpponents();
  renderCenter();
  renderHand();
  renderActions();
  renderPlayersBar();
  renderStatus();
}

function mePlayer() {
  return playersList.find((p) => p.player === mySeat);
}

function renderOpponents() {
  opponentsEl.innerHTML = "";
  const others = playersList.filter((p) => p.player !== 0 && p.player !== mySeat);
  for (const p of others) {
    const seat = document.createElement("div");
    seat.className = "seat" + (p.player === turn && phase === "playing" ? " active" : "");
    if (p.connected === false) seat.classList.add("offline");

    const av = document.createElement("div");
    av.className = "seat-avatar";
    av.textContent = (p.name || "?").slice(0, 1);
    const nm = document.createElement("div");
    nm.className = "seat-name";
    nm.textContent = p.name + (p.connected === false ? "（掉线）" : "");
    const cards = document.createElement("div");
    cards.className = "seat-cards";
    cards.innerHTML = "";
    for (let i = 0; i < Math.min(p.cards, 12); i++) {
      const c = document.createElement("span");
      c.className = "mini-card";
      cards.appendChild(c);
    }
    const cnt = document.createElement("span");
    cnt.className = "seat-count";
    cnt.textContent = `${p.cards} 张`;
    cards.appendChild(cnt);
    if (mySeat === 0 && p.connected !== false) {
      cards.classList.add("peekable");
      cards.title = "点击查看 " + p.name + " 的手牌";
      cards.addEventListener("click", (e) => {
        e.stopPropagation();
        openPeek(p.player);
      });
    }

    seat.append(av, nm, cards);
    if (p.isHost) {
      const host = document.createElement("span");
      host.className = "seat-host-tag";
      host.textContent = "房主";
      seat.appendChild(host);
    }
    if (mySeat === 0 && p.connected !== false) {
      const peek = document.createElement("button");
      peek.type = "button";
      peek.className = "peek-btn";
      peek.textContent = "看手牌";
      peek.addEventListener("click", (e) => {
        e.stopPropagation();
        openPeek(p.player);
      });
      seat.appendChild(peek);
    }
    if (p.uid) {
      seat.classList.add("clickable");
      seat.title = "查看 " + p.name + " 的主页";
      seat.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(p.uid); });
    }
    if (p.player === unoPending?.seat && !unoPending.called) {
      const warn = document.createElement("span");
      warn.className = "uno-warn";
      warn.textContent = "UNO?";
      seat.appendChild(warn);
    }
    opponentsEl.appendChild(seat);
  }
  if (!others.length) {
    const empty = document.createElement("p");
    empty.className = "uno-empty";
    empty.textContent = phase === "playing" ? "" : "等待其他玩家加入…";
    opponentsEl.appendChild(empty);
  }
}

function renderCenter() {
  // 弃牌堆
  discardEl.innerHTML = "";
  if (topCard) {
    discardEl.appendChild(cardEl(topCard, { small: false }));
  } else {
    const placeholder = document.createElement("span");
    placeholder.className = "pile-empty";
    placeholder.textContent = "—";
    discardEl.appendChild(placeholder);
  }
  colorDot.className = "color-dot color-" + (currentColor || "r");
  colorDot.title = "当前颜色：" + (COLOR_NAME[currentColor] || "");
  deckCountEl.textContent = deckCount;

  const me = mePlayer();
  const myTurn = phase === "playing" && turn === mySeat && mySeat !== 0;
  if (phase === "waiting") turnHint.textContent = canStart ? "人齐了，点「开始游戏」" : "等待至少 2 人加入…";
  else if (phase === "finished") turnHint.textContent = "本局结束，可重新开局";
  else if (myTurn) turnHint.textContent = hasDrawn ? "摸到可以出的牌就出，或点「过牌」" : "轮到你出牌";
  else turnHint.textContent = `等待 ${nameOf(turn)} 出牌…`;

  myNameEl.textContent = me ? `你（${me.name}）` : "你";
  myCountEl.textContent = `${hand.length} 张`;
  mySeatEl.classList.toggle("active", !!myTurn);
}

function renderHand() {
  handEl.innerHTML = "";
  // 设置里的「自动整理手牌」只影响显示顺序，出牌仍按 cardId 校验
  const sorted = (window.MiniArcadeSettings && MiniArcadeSettings.get("unoSort"))
    ? [...hand].sort(compareCards)
    : hand;
  for (const card of sorted) {
    const c = cardEl(card, { clickable: phase === "playing" && turn === mySeat && mySeat !== 0 });
    c.title = cardHelp(card);
    c.addEventListener("click", () => onCardClick(card));
    handEl.appendChild(c);
  }
  if (!hand.length) {
    const tip = document.createElement("p");
    tip.className = "uno-empty";
    tip.textContent = phase === "waiting" ? "开局后发牌" : "手里没有牌了";
    handEl.appendChild(tip);
  }
}

function renderActions() {
  const playing = phase === "playing";
  const myTurn = playing && turn === mySeat && mySeat !== 0;

  startBtn.classList.toggle("hidden", !(canStart && mySeat !== 0 && isHost()));
  drawBtn.classList.toggle("hidden", !myTurn || hasDrawn);
  passBtn.classList.toggle("hidden", !myTurn || !hasDrawn);

  const iHaveOne = hand.length === 1;
  const pendingMe = unoPending && unoPending.seat === mySeat && !unoPending.called;
  unoBtn.classList.toggle("hidden", !(playing && iHaveOne && pendingMe));

  const canCatch = playing && unoPending && unoPending.seat !== mySeat && !unoPending.called && mySeat !== 0;
  catchBtn.classList.toggle("hidden", !canCatch);
  if (canCatch) catchBtn.textContent = `抓 ${nameOf(unoPending.seat)} 没喊 UNO`;
}

let lastPlayersSig = "";
function renderPlayersBar() {
  const seated = playersList.filter((x) => x.player !== 0);
  const specs = playersList.length - seated.length;
  const sig = `${phase}|${turn}|${mySeat}|${specs}|` + seated.map((p) => `${p.player}:${p.name}:${p.connected === false ? 0 : 1}:${p.isHost ? 1 : 0}:${p.uid || ""}`).join(",");
  if (sig !== lastPlayersSig) {
    lastPlayersSig = sig;
    playersBar.innerHTML = "";
    for (const p of seated) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "player-chip" + (p.player === turn && phase === "playing" ? " active-turn" : "");
      const role = document.createElement("span");
      role.className = "chip-role spec";
      role.textContent = p.player;
      const nm = document.createElement("span");
      nm.className = "chip-name";
      nm.textContent = p.name + (p.connected === false ? "（掉线）" : "") + (p.player === mySeat ? "（你）" : "");
      chip.append(role, nm);
      if (p.isHost) {
        const host = document.createElement("i");
        host.className = "chip-host";
        host.textContent = "房主";
        chip.appendChild(host);
      }
      if (p.uid) chip.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(p.uid); });
      playersBar.appendChild(chip);
    }
    spectatorsBtn.classList.toggle("hidden", specs === 0);
    spectatorsLabel.textContent = `观战 ${specs} 人`;
  }
  renderPeopleList();
}

let lastPeopleSig = "";
function renderPeopleList() {
  const sig = `${mySeat}|` + playersList.map((p) => `${p.player}:${p.name}:${p.connected === false ? 0 : 1}:${p.cards ?? ""}:${p.uid || ""}`).join(",");
  if (sig === lastPeopleSig) return;
  lastPeopleSig = sig;
  peopleList.innerHTML = "";
  const order = (p) => (p.player === 0 ? 99 : p.player);
  for (const p of [...playersList].sort((a, b) => order(a) - order(b))) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "people-row";
    const role = document.createElement("span");
    role.className = "chip-role spec";
    role.textContent = p.player === 0 ? "观" : p.player;
    const nm = document.createElement("span");
    nm.className = "people-name";
    nm.textContent = p.name + (p.player === mySeat ? "（你）" : "");
    const tag = document.createElement("span");
    tag.className = "people-tag";
    tag.textContent = p.connected === false ? "掉线" : p.player === 0 ? "观战中" : `${p.cards} 张牌`;
    row.append(role, nm, tag);
    if (p.uid) row.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(p.uid); });
    peopleList.appendChild(row);
  }
}

function renderStatus() {
  if (phase === "playing") {
    const me = turn === mySeat;
    statusEl.textContent = me ? "轮到你出牌" : `等待 ${nameOf(turn)} 出牌…`;
  } else if (phase === "finished") {
    statusEl.textContent = "本局已结束";
  } else {
    statusEl.textContent = `等待玩家加入（${playersList.filter((p) => p.player !== 0).length}/${maxSeats}）`;
  }
}

function nameOf(seat) {
  const p = playersList.find((x) => x.player === seat);
  return p ? p.name : "对手";
}

// ===== 卡牌元素 =====
function cardEl(card, opts = {}) {
  const div = document.createElement("div");
  div.className = "uno-card card-" + (card.c === "w" ? "w" : card.c) + (opts.small ? " small" : "");
  const val = document.createElement("span");
  val.className = "card-value";
  val.textContent = VALUE_FACE[card.v] || card.v;
  const corner = document.createElement("span");
  corner.className = "card-corner";
  corner.textContent = VALUE_FACE[card.v] || card.v;
  div.append(val, corner);
  if (opts.clickable) div.classList.add("playable");
  return div;
}

// ===== 交互 =====
function onCardClick(card) {
  if (phase !== "playing" || turn !== mySeat || mySeat === 0) return;
  // 出不了时直接解释原因，比等服务端报错友好
  if (!canPlayLocal(card)) {
    const need = topCard ? (VALUE_FACE[topCard.v] || topCard.v) : "上一张牌";
    showNotice(`${cardHelp(card)}。现在要跟「${COLOR_NAME[currentColor] || "当前颜色"}」或「${need}」，这张先留着。`, "info");
    return;
  }
  if (card.v === "w4" && hand.some((c) => c && c.c === currentColor)) {
    showNotice("+4 万能：手上还有当前颜色的牌，不能出这张。", "error");
    return;
  }
  if (card.c === "w") {
    pendingWildCard = card;
    colorPanel.classList.remove("hidden");
    return;
  }
  playOptimisticUno(card, card.c);
  send({ type: "play", cardId: card.i });
}

let optimisticUno = null;
let optimisticUnoTimer = null;
function clearOptimisticUno() {
  optimisticUno = null;
  if (optimisticUnoTimer) { clearTimeout(optimisticUnoTimer); optimisticUnoTimer = null; }
}
function rollbackOptimisticUno() {
  if (!optimisticUno) return;
  hand = optimisticUno.hand;
  topCard = optimisticUno.topCard;
  currentColor = optimisticUno.currentColor;
  turn = optimisticUno.turn;
  clearOptimisticUno();
  render();
}
function playOptimisticUno(card, chosenColor) {
  clearOptimisticUno();
  optimisticUno = { hand: hand.slice(), topCard, currentColor, turn };
  optimisticUnoTimer = setTimeout(rollbackOptimisticUno, 2000);
  hand = hand.filter((c) => c && c.i !== card.i);
  topCard = card;
  currentColor = chosenColor || card.c || currentColor;
  turn = 0;   // 等待服务端确认轮转，防止手快连点两张
  MiniArcadeSound.flip();
  render();
}

document.querySelectorAll(".color-choice").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (!pendingWildCard) return;
    const card = pendingWildCard;
    const color = btn.dataset.color;
    pendingWildCard = null;
    colorPanel.classList.add("hidden");
    playOptimisticUno(card, color);
    send({ type: "play", cardId: card.i, color });
  });
});
cancelColorBtn.addEventListener("click", () => {
  pendingWildCard = null;
  colorPanel.classList.add("hidden");
});

drawBtn.addEventListener("click", () => send({ type: "draw" }));
passBtn.addEventListener("click", () => send({ type: "pass" }));
startBtn.addEventListener("click", () => send({ type: "start" }));
unoBtn.addEventListener("click", () => send({ type: "uno" }));
catchBtn.addEventListener("click", () => send({ type: "catch" }));
drawPileEl.addEventListener("click", () => {
  if (phase === "playing" && turn === mySeat && mySeat !== 0 && !hasDrawn) {
    send({ type: "draw" });
  }
});

// ===== 座位 / 房主 / 观战看牌 =====
function isHost() {
  return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid);
}

function renderSeatPanel() {
  if (!seatGrid) return;
  MiniArcadeRoomUI.seatGrid(seatGrid, {
    maxSeats,
    players: playersList,
    mySeat,
    isHost: isHost(),
    locked: phase === "playing",
    botLocked: phase === "finished",
    onSit: (seat) => { intentMode = "play"; send({ type: "sit", seat }); },
    onSpectate: () => { if (phase !== "playing") { intentMode = "spectate"; send({ type: "stand" }); } },
    onProfile: (uid) => { location.href = "profile.html?uid=" + encodeURIComponent(uid); },
    onPeek: (seat) => openPeek(seat),
    onAddBot: (seat, level) => send({ type: "addBot", seat, level }),
    onRemoveBot: (seat) => send({ type: "removeBot", seat })
  });
  if (seatHint) {
    seatHint.textContent = phase === "playing"
      ? "对局进行中，暂时不能换座位；可以留在观战席看完这局。"
      : "入座参与对局；空位点「＋电脑」可补人机，观战席不限人数。";
  }
  if (spectateBtn) {
    spectateBtn.textContent = mySeat === 0 ? "留在观战席" : "转为观战";
    spectateBtn.disabled = mySeat === 0 || phase === "playing";
  }
  if (seatBtn) seatBtn.textContent = mySeat === 0 ? "观战中" : `座位 ${mySeat}`;
}

function openSeatPanel() {
  renderSeatPanel();
  seatPanel.classList.remove("hidden");
}
function closeSeatPanel() {
  seatPanel.classList.add("hidden");
}

function openPeek(seat) {
  peekSeat = seat;
  peekTitle.textContent = nameOf(seat) + " 的手牌";
  peekHand.textContent = "";
  send({ type: "peek", seat });
  peekPanel.classList.remove("hidden");
  clearInterval(peekTimer);
  peekTimer = setInterval(() => {
    if (!document.hidden && peekSeat && ws && ws.readyState === WebSocket.OPEN) send({ type: "peek", seat: peekSeat });
  }, 1500);
}

function closePeek() {
  peekSeat = 0;
  clearInterval(peekTimer);
  peekTimer = null;
  if (peekPanel) peekPanel.classList.add("hidden");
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
    scorePanel.classList.add("hidden");
    scoreboard = [];
    closePeek();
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
  if (mySeat !== 0 && phase !== "playing") {
    intentMode = "spectate";
    send({ type: "stand" });
  } else {
    closeSeatPanel();
  }
});
closePeekBtn.addEventListener("click", closePeek);
peekPanel.addEventListener("click", (e) => { if (e.target === peekPanel) closePeek(); });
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

document.querySelectorAll("#roleChoice .role-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    intentMode = btn.dataset.role === "spectate" ? "spectate" : "play";
    document.querySelectorAll("#roleChoice .role-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
  });
});

// ===== 大厅操作 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const isPublic = !el("publicRoom") || el("publicRoom").checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new?game=uno" + (isPublic ? "" : "&private=1"), { method: "POST" });
    const data = await res.json();
    if (!data.room) throw new Error(data.error || "分配失败");
    lobbyMsg.textContent = "";
    connect(data.room, intentMode);
    if (!isPublic) setTimeout(() => showNotice("私密房间：不会出现在首页列表，把房间号或链接发给朋友", "info"), 900);
    history.replaceState(null, "", "uno.html?room=" + encodeURIComponent(data.room));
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
    if (!data.exists) { lobbyMsg.textContent = "房间不存在，请检查房间号"; return; }
    if (data.game && data.game !== "uno") {
      lobbyMsg.textContent = "这个房间号不是 UNO 房间";
      return;
    }
    lobbyMsg.textContent = "";
    connect(room, intentMode);
  } catch (e) {
    lobbyMsg.textContent = "检查房间失败：" + e.message;
  } finally {
    joinBtn.disabled = false;
  }
}
joinBtn.addEventListener("click", () => joinRoom(roomInput.value.trim()));

copyRoomBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(roomLabel.textContent);
    copyRoomBtn.textContent = "已复制 ✓";
    setTimeout(() => { copyRoomBtn.textContent = "复制房间号"; }, 1500);
  } catch (e) { showNotice("房间号: " + roomLabel.textContent, "info"); }
});

copyLinkBtn.addEventListener("click", async () => {
  const link = location.origin + "/uno?room=" + encodeURIComponent(roomLabel.textContent);
  try {
    await navigator.clipboard.writeText(link);
    copyLinkBtn.textContent = "已复制 ✓";
    setTimeout(() => { copyLinkBtn.textContent = "复制邀请链接"; }, 1800);
    showNotice("链接已复制，发给朋友即可加入", "info");
  } catch (e) {
    showNotice(link, "info");
  }
});

spectatorsBtn.addEventListener("click", () => {
  renderPeopleList();
  peoplePanel.classList.remove("hidden");
});
closePeopleBtn.addEventListener("click", () => peoplePanel.classList.add("hidden"));

// ===== 综合评分结算 =====
function renderScoreboard() {
  MiniArcadeScoreboard.render(scoreRows, scoreSummary, scoreboard, {
    mySeat, myUid: currentUser && currentUser.uid, title: "本局"
  });
}
rematchBtn.addEventListener("click", () => {
  if (mySeat === 0 || phase !== "finished") return;
  send({ type: "rematch" });
  if (rematchHint) rematchHint.textContent = "已发出邀请，等待对方…";
  rematchBtn.disabled = true;
});
rematchAcceptBtn.addEventListener("click", () => {
  rematchBar.classList.add("hidden");
  send({ type: "rematchAccept" });
});
rematchDeclineBtn.addEventListener("click", () => {
  rematchBar.classList.add("hidden");
  send({ type: "rematchDecline" });
});

scoreBtn.addEventListener("click", () => {
  renderScoreboard();
  scorePanel.classList.remove("hidden");
});
closeScoreBtn.addEventListener("click", () => scorePanel.classList.add("hidden"));

// ===== 提示条 =====
let noticeTimer = null;
function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => noticeEl.classList.add("hidden"), type === "error" ? 4000 : 3000);
}

// ===== 快捷发言 =====
async function loadChatOptions() {
  try {
    const res = await fetch("/api/chat/options");
    chatOptions = await res.json();
    renderChatGrid();
  } catch (e) { /* 忽略 */ }
}

function renderChatGrid() {
  if (!chatOptions) return;
  chatGrid.innerHTML = "";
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
  if (wait > 0) { showNotice(`说太快了，${Math.ceil(wait / 1000)} 秒后再试`, "error"); return; }
  if (typeof item === "string") send({ type: "say", emoji: item });
  else send({ type: "say", id: item.id });
  sayCooldownUntil = Date.now() + ((chatOptions && chatOptions.minIntervalMs) || 1500);
  chatPanel.classList.add("hidden");
}

// 气泡贴在牌桌底部
function showBubble(msg) {
  const layer = document.querySelector(".uno-table");
  if (!layer) return;
  if (window.MiniArcadeSettings && !MiniArcadeSettings.get("chatBubble")) return;
  const b = document.createElement("div");
  b.className = "bubble " + (msg.player === mySeat ? "right" : "left");
  const who = document.createElement("span");
  who.className = "bubble-name";
  who.textContent = msg.name;
  const body = document.createElement("span");
  body.className = "bubble-body" + (msg.kind === "emoji" ? " bubble-emoji" : "");
  body.textContent = msg.kind === "emoji" ? msg.emoji : msg.text;
  b.append(who, body);
  if (msg.uid) {
    b.classList.add("clickable");
    b.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(msg.uid); });
  }
  layer.appendChild(b);
  setTimeout(() => {
    b.classList.add("fade-out");
    setTimeout(() => b.remove(), 420);
  }, 2600);
}

chatBtn.addEventListener("click", () => {
  const opening = chatPanel.classList.contains("hidden");
  chatPanel.classList.toggle("hidden", !opening);
  if (opening) { chatOptions ? renderChatGrid() : loadChatOptions(); }
});
closeChatBtn.addEventListener("click", () => chatPanel.classList.add("hidden"));
document.querySelectorAll(".chat-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    chatTab = tab.dataset.tab;
    document.querySelectorAll(".chat-tab").forEach((t) => t.classList.toggle("active", t === tab));
    renderChatGrid();
  });
});

// ===== 启动 =====
const params = new URLSearchParams(location.search);
const inviteRoom = params.get("room");
loadChatOptions();
if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);

// 建房默认公开与否跟设置走
if (window.MiniArcadeSettings && el("publicRoom")) {
  el("publicRoom").checked = MiniArcadeSettings.get("autoPublic");
}

(async () => {
  const ok = await requireLogin();
  if (!ok) return;
  if (inviteRoom) {
    roomInput.value = inviteRoom;
    lobbyMsg.textContent = "正在通过邀请链接加入房间…";
    await joinRoom(inviteRoom);
  } else if (window.MiniArcadeGuide) {
    MiniArcadeGuide.maybeTour("unoLobby", { delay: 700 });
  }
})();

if (window.MiniArcadeFeed) {
  feed = MiniArcadeFeed.create(el("feed"), {
    visible: 6,
    empty: "开局后，UNO、+2/+4、抓牌这些关键时刻会记在这里"
  });
}

window.__pageReady = "uno";
