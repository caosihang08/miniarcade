// ===== 联机中国象棋前端 =====
// 服务端权威：走子合法性、将军 / 将死 / 困毙 / 长将判定、胜负与计分都由 worker/chess-room.js 说了算，
// 这里只负责把快照画出来、把"我想走哪一步"发出去。点选棋子时显示的合法落点只用于提示，
// 真正的校验在服务端（非法走法与送将都会被拒绝，局面不变）。
const el = (id) => document.getElementById(id);
const Chess = window.MiniArcadeChess;
const RED = Chess.RED;
const BLACK = Chess.BLACK;

// T6：胜率提示里的座位名（象棋 1 号位执红、2 号位执黑）
if (window.MiniArcadeOdds) MiniArcadeOdds.setLabels({ 1: "红", 2: "黑" });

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
const boardEl = el("board");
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
const redNameEl = el("redName");
const blackNameEl = el("blackName");
const redCapturesEl = el("redCaptures");
const blackCapturesEl = el("blackCaptures");
const redTimeEl = el("redTime");
const blackTimeEl = el("blackTime");
const panelRed = el("panelRed");
const panelBlack = el("panelBlack");
const moveListEl = el("moveList");
const moveEmptyEl = el("moveEmpty");
const moveCountLabel = el("moveCountLabel");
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
const roleChoice = el("roleChoice");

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
      location.replace("auth.html?next=" + encodeURIComponent("chess.html" + location.search));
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
let boardApi = null;
let feed = null;
let feedSeeded = false;
let myPlayer = 0;
let phase = "waiting";
let turn = RED;
let board = [];
let moves = [];
let lastMove = null;
let inCheck = "";
let winner = 0;
let resultReason = "";
let gameId = "";
let restartRequestedBy = 0;
let playersList = [];
let selected = null;          // 已选中的棋子 { r, c }
let targets = [];             // 选中棋子的合法落点（仅提示）
let elapsed = { 1: 0, 2: 0 };
let turnStartedAt = 0;
let clockSkew = 0;
let resignArmed = false;
let resignTimer = null;
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true;
let ws = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;

// 连接上下文（重连要用）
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

const seatSide = (seat) => (Number(seat) === 1 ? RED : BLACK);
const sideSeat = (side) => (side === RED ? 1 : 2);
const sideLabel = (side) => (side === BLACK ? "黑方" : "红方");
const seatLabel = (seat) => (Number(seat) === 1 ? "红方" : "黑方");

// ===== 连接房间 =====
function connect(roomId, name, mode) {
  if (connect._joinedRoom !== roomId) connect._joinedRoom = "";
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
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "chess");

  sock.onopen = () => {
    if (sock !== ws) return;
    connect._joinedRoom = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (window.MiniArcadeGuide) {
      MiniArcadeGuide.maybeTour("chessRoom", { delay: 1000 });
      setTimeout(() => MiniArcadeGuide.hintOnce("chess", "grace", "掉线后有 60 秒宽限，刷新页面可以回到原座位。"), 2600);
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
    case "seat":
      myPlayer = data.player;
      intentMode = data.player > 0 ? "play" : "spectate";
      if (data.player > 0) {
        showNotice(`你已入座，执${data.player === 1 ? "红" : "黑"}（${data.player === 1 ? "先手" : "后手"}）`, "info");
        closeSeatPanel();
      }
      clearSelection();
      updateStatus();
      renderBoard();
      updateSpectatorUI();
      updateControlsUI();
      break;
    case "seatChanged":
      MiniArcadeSound.seat();
      break;
    case "started":
      MiniArcadeSound.start();
      clearSelection();
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      // 服务端保证 started 在"新一局的 state"之后到达，这里无条件重置战报
      if (feed) {
        feed.clear();
        feed.push("start", "新的一局开始，红方先行");
        feedSeeded = true;
      }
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
    case "chess_move":
      applyMoveMessage(data);
      break;
    case "result":
      applyResult(data);
      break;
    case "restartRequested":
      restartRequestedBy = data.by;
      showNotice(data.bot ? "电脑接受了邀请，新的一局马上开始" : data.text, "info");
      updateRequestUI();
      break;
    case "restartDeclined":
      restartRequestedBy = 0;
      showNotice(data.text, "info");
      updateRequestUI();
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
    case "players":
      updatePlayers(data.players);
      break;
    case "odds":
      if (window.MiniArcadeOdds) MiniArcadeOdds.onMessage(data);
      break;
    case "challengeUpdate":
      showNotice(data.text || "挑战书有更新", "info");
      break;
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "error":
      rollbackOptimisticChess();
      showNotice(data.text, "error");
      clearSelection();
      renderBoard();
      break;
  }
}

// 应用服务器下发的完整状态快照
function applySnapshot(data) {
  clearOptimisticChess();
  if (data.hostUid !== undefined) hostUid = data.hostUid || "";
  board = data.board || [];
  phase = data.phase;
  turn = data.turn;
  moves = data.moves || [];
  lastMove = data.lastMove || null;
  inCheck = data.inCheck || "";
  winner = data.winner || 0;
  resultReason = data.resultReason || "";
  restartRequestedBy = data.restartRequestedBy || 0;
  if (data.gameId) gameId = data.gameId;
  syncClock(data);
  clearSelection();
  if (data.players) updatePlayers(data.players);
  renderMoveList();
  updateStatus();
  renderBoard();
  updateRequestUI();
  updateControlsUI();
  updateSpectatorUI();
  updateResultVisibility();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

// 服务端广播的一步棋
function applyMoveMessage(data) {
  if (phase !== "playing") feedSeeded = false;
  if (feed && !feedSeeded && phase === "playing" && Array.isArray(data.board)) {
    feedSeeded = true;
    feed.push("info", "对局进行中，从这一刻开始记录战报");
  }
  const matchedOpt = optimisticChess
    && data.from && data.to
    && optimisticChess.from.r === data.from.r && optimisticChess.from.c === data.from.c
    && optimisticChess.to.r === data.to.r && optimisticChess.to.c === data.to.c;
  const optCaptured = !!(matchedOpt && optimisticChess.captured);
  const optPiece = matchedOpt ? optimisticChess.piece : null;
  clearOptimisticChess();
  const movedPiece = optPiece || (data.from && board[data.from.r] ? board[data.from.r][data.from.c] : null);
  board = data.board || board;
  turn = data.turn;
  lastMove = { from: data.from, to: data.to };
  inCheck = data.inCheck || "";
  if (Array.isArray(data.moves)) {
    moves = data.moves;
  } else if (data.from && data.to) {
    // 服务端只广播这一步：本地补一条记录，棋谱列表实时更新（下一次 state 广播会整体覆盖）
    moves = [...(Array.isArray(moves) ? moves : []), {
      from: data.from,
      to: data.to,
      piece: movedPiece,
      captured: data.captured || null,
      notation: data.notation || "",
      check: !!data.check
    }];
  }
  clearSelection();
  syncClock(data);
  const side = data.side || RED;
  if (!matchedOpt) MiniArcadeSound.stone(side === RED ? 1 : 2);
  if (data.captured) {
    if (!optCaptured) MiniArcadeSound.capture();
    if (feed) {
      feed.push("capture", `${sideLabel(side)} ${data.notation || "走子"}，吃掉${Chess.pieceName(data.captured) || "一子"}`);
    }
  }
  if (data.check) {
    MiniArcadeSound.take();
    if (feed) feed.push("check", `${sideLabel(side)} ${data.notation || ""}，将军！`);
  }
  renderMoveList();
  updateStatus();
  renderBoard();
  updateControlsUI();
}

// 终局广播
function applyResult(data) {
  winner = data.winner || 0;
  resultReason = data.reason || "";
  if (data.gameId) gameId = data.gameId;
  phase = "finished";
  clearSelection();
  if (feed) {
    const who = winner === 1 ? "红方" : winner === 2 ? "黑方" : "双方";
    if (winner === 3 || resultReason === "repetition") feed.push("info", "同一局面第三次出现，本局和棋");
    else if (resultReason === "checkmate") feed.push("mate", `将死！${who}获胜`);
    else if (resultReason === "stalemate") feed.push("win", `困毙（无子可动），${who}获胜`);
    else if (resultReason === "perpetual_check") feed.push("win", `长将判负，${who}获胜`);
    else if (resultReason === "resign") feed.push("resign", `${who}获胜 · 对方认输`);
    else feed.push("win", `${who}获胜`);
  }
  updateStatus();
  renderBoard();
  updateResultVisibility();
  if (myPlayer !== 0) {
    if (winner === 3 || winner === 0) MiniArcadeSound.resign();
    else if (winner === myPlayer) MiniArcadeSound.win();
    else MiniArcadeSound.lose();
  }
  updateRequestUI();
  updateControlsUI();
  updateSpectatorUI();
}

// ===== 计时：服务端只下发"累计用时 + 本步开始时间"，客户端只做展示性推算 =====
function syncClock(data) {
  if (data.elapsed) {
    elapsed = { 1: data.elapsed["1"] || 0, 2: data.elapsed["2"] || 0 };
  }
  if (typeof data.turnStartedAt === "number") turnStartedAt = data.turnStartedAt;
  if (data.serverNow) clockSkew = data.serverNow - Date.now();
  renderClocks();
}

function fmtTime(ms) {
  const total = Math.floor(Math.max(0, ms) / 1000);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function renderClocks() {
  if (gameRoom.classList.contains("hidden")) return;
  const now = Date.now() + clockSkew;
  const running = phase === "playing" && turnStartedAt > 0;
  const live = running ? Math.max(0, now - turnStartedAt) : 0;
  const cur = sideSeat(turn);
  redTimeEl.textContent = fmtTime(elapsed[1] + (cur === 1 ? live : 0));
  blackTimeEl.textContent = fmtTime(elapsed[2] + (cur === 2 ? live : 0));
}
setInterval(renderClocks, 1000);

// ===== 玩家列表 =====
function updatePlayers(players) {
  playersList = players || [];
  const red = playersList.find((p) => p.player === 1);
  const black = playersList.find((p) => p.player === 2);
  const spectators = playersList.filter((p) => p.player === 0);

  redNameEl.textContent = red ? red.name + (red.connected === false ? "（掉线）" : "") : "红方（等待）";
  blackNameEl.textContent = black ? black.name + (black.connected === false ? "（掉线）" : "") : "黑方（等待）";
  bindProfile(redNameEl, red);
  bindProfile(blackNameEl, black);

  playersBar.innerHTML = "";
  for (const p of [red, black]) {
    if (!p) continue;
    playersBar.appendChild(chipFor(p));
  }

  spectatorsBtn.classList.toggle("hidden", spectators.length === 0);
  spectatorsLabel.textContent = `观战 ${spectators.length} 人`;

  renderPeopleList();
  updateSpectatorUI();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

function chipFor(p) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = "player-chip" + (p.connected === false ? " offline" : "");
  const role = document.createElement("span");
  role.className = "chip-role " + (p.player === 1 ? "red" : p.player === 2 ? "black" : "spec");
  role.textContent = p.player === 1 ? "红" : p.player === 2 ? "黑" : "观";
  const nm = document.createElement("span");
  nm.className = "chip-name";
  nm.textContent = p.name + (p.connected === false ? "（掉线）" : "");
  node.append(role, nm);
  if (p.isHost) {
    const host = document.createElement("i");
    host.className = "chip-host";
    host.textContent = "房主";
    node.appendChild(host);
  }
  if (p.uid) {
    node.title = "查看 " + p.name + " 的主页";
    node.addEventListener("click", () => goProfile(p.uid));
  } else {
    node.disabled = true;
  }
  return node;
}

function goProfile(uid) {
  location.href = "profile.html?uid=" + encodeURIComponent(uid);
}

function bindProfile(node, p) {
  if (p && p.uid) {
    node.classList.add("clickable");
    node.title = "查看 " + p.name + " 的主页";
    node.onclick = () => goProfile(p.uid);
  } else {
    node.classList.remove("clickable");
    node.onclick = null;
    node.removeAttribute("title");
  }
}

function renderPeopleList() {
  if (!peopleList) return;
  peopleList.innerHTML = "";
  const order = [1, 2, 0];
  const sorted = [...playersList].sort((x, y) => order.indexOf(x.player) - order.indexOf(y.player));
  for (const p of sorted) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "people-row";
    const role = document.createElement("span");
    role.className = "chip-role " + (p.player === 1 ? "red" : p.player === 2 ? "black" : "spec");
    role.textContent = p.player === 1 ? "红" : p.player === 2 ? "黑" : "观";
    const nm = document.createElement("span");
    nm.className = "people-name";
    nm.textContent = p.name;
    const tag = document.createElement("span");
    tag.className = "people-tag";
    tag.textContent = p.connected === false ? "掉线" : p.player === 0 ? "观战中" : "对局中";
    row.append(role, nm, tag);
    if (p.uid) row.addEventListener("click", () => goProfile(p.uid));
    else row.disabled = true;
    peopleList.appendChild(row);
  }
  if (!playersList.length) {
    const empty = document.createElement("p");
    empty.className = "people-hint";
    empty.textContent = "房间里还没有其他人";
    peopleList.appendChild(empty);
  }
}

function freeSeatCount() {
  const seated = playersList.filter((p) => p.player === 1 || p.player === 2).length;
  return Math.max(0, 2 - seated);
}

function updateSpectatorUI() {
  const isSpectator = myPlayer === 0 && !gameRoom.classList.contains("hidden");
  spectatorBar.classList.toggle("hidden", !isSpectator);
  if (!isSpectator) return;

  const free = freeSeatCount();
  if (phase === "playing") {
    spectatorText.textContent = "你正在观战（对局进行中）";
    takeSeatBtn.classList.add("hidden");
  } else if (free > 0) {
    spectatorText.textContent = "你正在观战，有空位可以入座";
    takeSeatBtn.classList.remove("hidden");
    takeSeatBtn.disabled = false;
    takeSeatBtn.textContent = "入座";
  } else {
    spectatorText.textContent = "你正在观战（座位已满，等一局结束）";
    takeSeatBtn.classList.remove("hidden");
    takeSeatBtn.disabled = true;
    takeSeatBtn.textContent = "暂无空位";
  }
}

// ===== 状态栏 =====
function updateStatus() {
  if (phase === "finished") {
    if (winner === 3) statusEl.textContent = "本局和棋（同一局面第三次出现）";
    else if (winner === 1 || winner === 2) statusEl.textContent = (winner === 1 ? "红方" : "黑方") + " 获胜！";
    else statusEl.textContent = "对局结束";
    return;
  }
  if (phase === "waiting") {
    statusEl.textContent = "等待对手加入…（把房间号发给朋友，或在座位面板补一台电脑）";
    return;
  }
  if (myPlayer === 0) {
    statusEl.textContent = "观战中 · 棋盘只读";
  } else if (sideSeat(turn) === myPlayer) {
    statusEl.textContent = inCheck === seatSide(myPlayer)
      ? "你被将军了，必须应将"
      : `轮到你走子（你执${myPlayer === 1 ? "红" : "黑"}）`;
  } else {
    statusEl.textContent = `等待${sideLabel(turn)}落子…`;
  }
}

// ===== 终局遮罩 =====
function updateResultVisibility() {
  const show = phase === "finished" && winner !== 0;
  resultBanner.classList.toggle("hidden", !show);
  if (show) showResultBanner();
  else resultBanner.classList.remove("win", "lose", "draw");
}

function showResultBanner() {
  if (phase !== "finished" || winner === 0) return;
  resultBanner.classList.remove("hidden", "win", "lose", "draw");

  let title, sub, tone;
  const reasonText = {
    checkmate: "将死",
    stalemate: "困毙（无子可动）",
    perpetual_check: "长将判负",
    repetition: "同一局面第三次出现",
    resign: "认输"
  }[resultReason] || "";

  if (winner === 3) {
    title = "和棋";
    sub = "同一局面第三次出现";
    tone = "draw";
  } else if (myPlayer === 0) {
    title = (winner === 1 ? "红方" : "黑方") + "获胜";
    sub = reasonText;
    tone = "win";
  } else if (winner === myPlayer) {
    title = "你赢了";
    sub = reasonText;
    tone = "win";
  } else {
    title = "你输了";
    sub = reasonText;
    tone = "lose";
  }
  resultTitle.textContent = title;
  resultSub.textContent = sub;
  resultBanner.classList.add(tone);
  if (replayLink) {
    replayLink.classList.toggle("hidden", !gameId);
    if (gameId) replayLink.href = "replay.html?id=" + encodeURIComponent(gameId);
  }
}

// ===== 请求条（再来一局）=====
function pendingRequestKind() {
  if (myPlayer === 0) return null;
  if (phase === "finished" && restartRequestedBy && restartRequestedBy !== myPlayer) return "restart";
  return null;
}

function updateRequestUI() {
  const kind = pendingRequestKind();
  requestBar.classList.toggle("hidden", !kind);
  if (!kind) return;
  requestText.textContent = "对方请求再来一局";
}

function updateControlsUI() {
  const playing = phase === "playing";
  const seated = myPlayer !== 0;

  restartBtn.classList.toggle("hidden", phase !== "finished" || !seated);
  restartBtn.textContent = restartRequestedBy === myPlayer ? "已邀请，等待对方…" : "邀请再来一局";
  restartBtn.disabled = !!restartRequestedBy;

  resignBtn.classList.toggle("hidden", !playing || !seated);
  if (!resignArmed) resignBtn.textContent = "认输";
}

// ===== 棋谱（中文记谱）=====
function renderMoveList() {
  if (!moveListEl) return;
  moveListEl.textContent = "";
  const list = Array.isArray(moves) ? moves : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const side = m.piece && m.piece.side ? m.piece.side : (i % 2 === 0 ? RED : BLACK);
    const li = document.createElement("li");
    li.className = "chess-move " + (side === BLACK ? "black" : "red");
    const no = document.createElement("span");
    no.className = "chess-move-no";
    no.textContent = (i + 1) + ".";
    const tx = document.createElement("span");
    tx.className = "chess-move-text";
    tx.textContent = m.notation || "";
    li.append(no, tx);
    if (m.captured) {
      const tag = document.createElement("span");
      tag.className = "chess-move-tag is-capture";
      tag.textContent = "吃" + (Chess.pieceName(m.captured) || "子");
      li.appendChild(tag);
    }
    if (m.check) {
      const tag = document.createElement("span");
      tag.className = "chess-move-tag is-check";
      tag.textContent = "将军";
      li.appendChild(tag);
    }
    moveListEl.appendChild(li);
  }
  if (moveEmptyEl) moveEmptyEl.classList.toggle("hidden", list.length > 0);
  if (moveCountLabel) moveCountLabel.textContent = list.length + " 手";
  moveListEl.scrollTop = moveListEl.scrollHeight;

  // 吃子统计
  let redCaps = 0;
  let blackCaps = 0;
  for (const m of list) {
    if (!m.captured) continue;
    const side = m.piece && m.piece.side ? m.piece.side : RED;
    if (side === BLACK) blackCaps++; else redCaps++;
  }
  redCapturesEl.textContent = String(redCaps);
  blackCapturesEl.textContent = String(blackCaps);
}

// ===== 棋盘 =====
function clearSelection() {
  selected = null;
  targets = [];
}

function renderBoard() {
  if (!boardApi) {
    boardApi = MiniArcadeChessBoard.mount(boardEl);
    boardApi.onCellClick = onCell;
  }
  boardApi.render({
    board,
    flipped: myPlayer === 2,          // 执黑时翻转：玩家始终在下方
    lastMove,
    selected,
    targets,
    inCheck
  });
  panelRed.classList.toggle("active", phase === "playing" && turn === RED);
  panelBlack.classList.toggle("active", phase === "playing" && turn === BLACK);
  renderClocks();
}

function onCell(r, c) {
  if (phase !== "playing") {
    if (phase === "finished") showNotice("本局已结束，可以邀请再来一局", "info");
    return;
  }
  if (myPlayer === 0) { showNotice("观战模式下不能走子", "error"); return; }
  const mySide = seatSide(myPlayer);
  if (turn !== mySide) { showNotice("还没轮到你", "error"); return; }

  if (selected && targets.some((t) => t.r === r && t.c === c)) {
    sendMove(selected, { r, c });
    return;
  }
  const p = board[r] && board[r][c];
  if (p && p.side === mySide) {
    if (selected && selected.r === r && selected.c === c) {
      clearSelection();
    } else {
      selected = { r, c };
      targets = Chess.legalMovesFrom(board, r, c).map((m) => ({ r: m.to.r, c: m.to.c }));
      if (!targets.length) showNotice("这个子现在没有能走的地方", "info");
    }
    renderBoard();
    return;
  }
  if (selected) {
    clearSelection();
    renderBoard();
  }
}

// 走子：本地零延迟乐观走子（targets 已由同源 Chess.legalMovesFrom 校验）+ 服务端权威确认
let optimisticChess = null;
let optimisticChessTimer = null;
function clearOptimisticChess() {
  optimisticChess = null;
  if (optimisticChessTimer) { clearTimeout(optimisticChessTimer); optimisticChessTimer = null; }
}
function rollbackOptimisticChess() {
  if (!optimisticChess) return;
  board = optimisticChess.board;
  turn = optimisticChess.turn;
  lastMove = optimisticChess.lastMove;
  inCheck = optimisticChess.inCheck;
  clearOptimisticChess();
  updateStatus();
  renderBoard();
}
function sendMove(from, to) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const seq = Array.isArray(moves) ? moves.length : 0;
  const piece = board[from.r] && board[from.r][from.c];
  const captured = board[to.r] && board[to.r][to.c];
  if (piece) {
    clearOptimisticChess();
    optimisticChess = { board, turn, lastMove, inCheck, from, to, piece, captured };
    const nextBoard = board.map((row) => row.slice());
    nextBoard[to.r][to.c] = piece;
    nextBoard[from.r][from.c] = null;
    board = nextBoard;
    lastMove = { from, to };
    turn = turn === RED ? BLACK : RED;
    inCheck = "";
    MiniArcadeSound.stone(piece.side === RED ? 1 : 2);
    if (captured) MiniArcadeSound.capture();
    optimisticChessTimer = setTimeout(rollbackOptimisticChess, 2000);
  }
  clearSelection();
  ws.send(JSON.stringify({ type: "chess_move", from, to, seq }));
  updateStatus();
  renderBoard();
}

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

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// ===== 大厅 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const name = currentUser.displayName;
  const isPublic = !el("publicRoom") || el("publicRoom").checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new?game=chess" + (isPublic ? "" : "&private=1"), { method: "POST" });
    const data = await res.json();
    if (!data.room) throw new Error(data.error || "分配失败");
    lobbyMsg.textContent = "";
    connect(data.room, name, intentMode);
    if (!isPublic) setTimeout(() => showNotice("私密房间：不会出现在首页列表，把房间号或链接发给朋友", "info"), 900);
  } catch (e) {
    lobbyMsg.textContent = "创建房间失败：" + e.message;
  } finally {
    createBtn.disabled = false;
  }
});

async function joinRoom(room) {
  if (!currentUser) return;
  const name = currentUser.displayName;
  if (!/^\d{6}$/.test(room)) { lobbyMsg.textContent = "请输入 6 位房间号"; return; }
  joinBtn.disabled = true;
  lobbyMsg.textContent = "正在检查房间…";
  try {
    const res = await fetch("/api/room/check?room=" + encodeURIComponent(room));
    const data = await res.json();
    if (!data.exists) { lobbyMsg.textContent = "房间不存在，请检查房间号或邀请链接"; return; }
    if (data.game && data.game !== "chess") {
      lobbyMsg.textContent = "这个房间不是中国象棋，请到对应的游戏页进入";
      return;
    }
    lobbyMsg.textContent = "";
    connect(room, name);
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
  const room = roomLabel.textContent;
  const link = buildInviteLink(room);
  try {
    await navigator.clipboard.writeText(link);
    copyLinkBtn.textContent = "已复制 ✓";
    setTimeout(() => { copyLinkBtn.textContent = "复制邀请链接"; }, 1800);
    showNotice("链接已复制，发给朋友即可加入", "info");
  } catch (e) {
    showNotice(link, "info");
  }
});

// 再来一局：需对方同意（电脑会自动同意）
restartBtn.addEventListener("click", () => {
  if (restartRequestedBy) return;
  send({ type: "restartRequest" });
});

// 认输：两步确认，避免手机误触直接判负
resignBtn.addEventListener("click", () => {
  if (!resignArmed) {
    resignArmed = true;
    resignBtn.textContent = "确认认输";
    resignBtn.classList.add("armed");
    clearTimeout(resignTimer);
    resignTimer = setTimeout(() => {
      resignArmed = false;
      resignBtn.textContent = "认输";
      resignBtn.classList.remove("armed");
    }, 4000);
    return;
  }
  resignArmed = false;
  resignBtn.textContent = "认输";
  resignBtn.classList.remove("armed");
  clearTimeout(resignTimer);
  send({ type: "resign" });
});

acceptRequestBtn.addEventListener("click", () => {
  if (pendingRequestKind() === "restart") send({ type: "restartAccept" });
});
declineRequestBtn.addEventListener("click", () => {
  if (pendingRequestKind() === "restart") send({ type: "restartDecline" });
});

takeSeatBtn.addEventListener("click", () => {
  if (takeSeatBtn.disabled) return;
  intentMode = "play";
  send({ type: "sit" });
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

// ===== 座位 / 房主面板 =====
function isHost() {
  return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid);
}

function renderSeatPanel() {
  if (!seatGrid) return;
  MiniArcadeRoomUI.seatGrid(seatGrid, {
    maxSeats: 2,
    players: playersList,
    mySeat: myPlayer,
    isHost: isHost(),
    locked: phase === "playing",
    botLocked: phase === "finished",
    onSit: (seat) => { intentMode = "play"; send({ type: "sit", seat }); },
    onSpectate: () => { if (phase !== "playing") { intentMode = "spectate"; send({ type: "stand" }); } },
    onProfile: goProfile,
    onAddBot: (seat, level) => send({ type: "addBot", seat, level }),
    onRemoveBot: (seat) => send({ type: "removeBot", seat })
  });
  if (seatHint) {
    seatHint.textContent = phase === "playing"
      ? "对局进行中，暂时不能换座位；可以留在观战席看完这局。"
      : "1 号位执红（先手）、2 号位执黑；空位点「＋电脑」可补人机，观战席不限人数。";
  }
  if (spectateBtn) {
    spectateBtn.textContent = myPlayer === 0 ? "留在观战席" : "转为观战";
    spectateBtn.disabled = myPlayer === 0 || phase === "playing";
  }
  if (seatBtn) seatBtn.textContent = myPlayer === 0 ? "观战中" : `座位 ${myPlayer}（${myPlayer === 1 ? "红" : "黑"}）`;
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
  if (myPlayer !== 0 && phase !== "playing") {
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

document.querySelectorAll("#roleChoice .role-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    intentMode = btn.dataset.role === "spectate" ? "spectate" : "play";
    document.querySelectorAll("#roleChoice .role-btn").forEach((b) => {
      b.classList.toggle("active", b === btn);
    });
  });
});

// ===== 观战列表弹层 =====
spectatorsBtn.addEventListener("click", () => {
  renderPeopleList();
  peoplePanel.classList.remove("hidden");
});
closePeopleBtn.addEventListener("click", () => peoplePanel.classList.add("hidden"));
peoplePanel.addEventListener("click", (e) => {
  if (e.target === peoplePanel) peoplePanel.classList.add("hidden");
});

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
  if (wait > 0) {
    showNotice(`说太快了，${Math.ceil(wait / 1000)} 秒后再试`, "error");
    return;
  }
  if (typeof item === "string") send({ type: "say", emoji: item });
  else send({ type: "say", id: item.id });
  sayCooldownUntil = Date.now() + ((chatOptions && chatOptions.minIntervalMs) || 1500);
  chatPanel.classList.add("hidden");
}

// 气泡：红方贴左、黑方贴右、观战居中，2.6 秒后自动淡出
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

// 建房默认公开与否跟设置走
if (window.MiniArcadeSettings && el("publicRoom")) {
  el("publicRoom").checked = MiniArcadeSettings.get("autoPublic");
}

// 页面加载：先确认登录，若带邀请链接的房间号则自动加入
const params = new URLSearchParams(location.search);
const inviteRoom = params.get("room");

(async () => {
  const ok = await requireLogin();
  if (!ok) return;
  if (inviteRoom) {
    roomInput.value = inviteRoom;
    lobbyMsg.textContent = "正在通过邀请链接加入房间…";
    await joinRoom(inviteRoom);
  } else if (window.MiniArcadeGuide) {
    MiniArcadeGuide.maybeTour("chessLobby", { delay: 700 });
  }
})();

if (window.MiniArcadeFeed) {
  feed = MiniArcadeFeed.create(el("feed"), {
    visible: 6,
    empty: "开局后，吃子、将军、将死、认输这些关键时刻会记在这里"
  });
}

window.__pageReady = "chess";
