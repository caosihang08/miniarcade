// ===== 联机五子棋前端 =====
const SIZE = 15;

// 页面元素（el 供少量动态场景复用）
const el = (id) => document.getElementById(id);
const lobby = document.getElementById("lobby");
const gameRoom = document.getElementById("gameRoom");
const nameInput = document.getElementById("nameInput");
const roomInput = document.getElementById("roomInput");
const createBtn = document.getElementById("createBtn");
const joinBtn = document.getElementById("joinBtn");
const lobbyMsg = document.getElementById("lobbyMsg");
const roomLabel = document.getElementById("roomLabel");
const copyRoomBtn = document.getElementById("copyRoomBtn");
const copyLinkBtn = document.getElementById("copyLinkBtn");
const statusEl = document.getElementById("status");
const noticeEl = document.getElementById("notice");
const playersBar = document.getElementById("playersBar");
const boardEl = document.getElementById("board");
const restartBtn = document.getElementById("restart");
const undoBtn = document.getElementById("undoBtn");
const resignBtn = document.getElementById("resignBtn");
const requestBar = document.getElementById("requestBar");
const requestText = document.getElementById("requestText");
const acceptRequestBtn = document.getElementById("acceptRequestBtn");
const declineRequestBtn = document.getElementById("declineRequestBtn");
const spectatorBar = document.getElementById("spectatorBar");
const spectatorText = document.getElementById("spectatorText");
const takeSeatBtn = document.getElementById("takeSeatBtn");
const resultBanner = document.getElementById("resultBanner");
const resultTitle = document.getElementById("resultTitle");
const resultSub = document.getElementById("resultSub");
const soundToggleBtn = document.getElementById("soundToggle");
const leaveBtn = document.getElementById("leaveBtn");
const blackNameEl = document.getElementById("blackName");
const whiteNameEl = document.getElementById("whiteName");
const blackMovesEl = document.getElementById("blackMoves");
const whiteMovesEl = document.getElementById("whiteMoves");
const blackTimeEl = document.getElementById("blackTime");
const whiteTimeEl = document.getElementById("whiteTime");
const panelBlack = document.getElementById("panelBlack");
const panelWhite = document.getElementById("panelWhite");
const spectatorsBtn = document.getElementById("spectatorsBtn");
const spectatorsLabel = document.getElementById("spectatorsLabel");
const peoplePanel = document.getElementById("peoplePanel");
const peopleList = document.getElementById("peopleList");
const closePeopleBtn = document.getElementById("closePeopleBtn");
const chatBtn = document.getElementById("chatBtn");
const chatPanel = document.getElementById("chatPanel");
const chatGrid = document.getElementById("chatGrid");
const closeChatBtn = document.getElementById("closeChatBtn");
const bubbleLayer = document.getElementById("bubbleLayer");
const seatBtn = document.getElementById("seatBtn");
const seatPanel = document.getElementById("seatPanel");
const seatGrid = document.getElementById("seatGrid");
const seatHint = document.getElementById("seatHint");
const spectateBtn = document.getElementById("spectateBtn");
const closeSeatBtn = document.getElementById("closeSeatBtn");
const hostLeavePanel = document.getElementById("hostLeavePanel");
const hostCandidates = document.getElementById("hostCandidates");
const hostLeaveHint = document.getElementById("hostLeaveHint");
const confirmHostLeaveBtn = document.getElementById("confirmHostLeaveBtn");
const cancelHostLeaveBtn = document.getElementById("cancelHostLeaveBtn");
const roleChoice = document.getElementById("roleChoice");

// T6：胜率提示里的座位名（五子棋是黑 / 白）
if (window.MiniArcadeOdds) MiniArcadeOdds.setLabels({ 1: "黑", 2: "白" });

// ===== 身份：由服务端会话 Cookie 决定，不再使用浏览器本地 ID =====
// 进页面先检查登录，未登录直接跳登录页（强制登录）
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
      location.replace("auth.html?next=" + encodeURIComponent("multiplayer.html" + location.search));
      return false;
    }
    currentUser = data.user;
    nameInput.value = data.user.displayName;
    nameInput.disabled = true; // 昵称来自账号，不能在这里改
    return true;
  } catch (e) {
    lobbyMsg.textContent = "读取登录状态失败（" + (e.message || "网络异常") + "），请强制刷新重试";
    return false;
  }
}

// 游戏状态
let board = [];
let feed = null;
let feedSeeded = false;
let myPlayer = 0;
let phase = "waiting";
let currentPlayer = 1;
let winner = 0;
let winLine = [];
let lastMove = null;
let pendingCell = null;      // 触屏待确认的格子
let restartRequestedBy = 0;
let undoRequestedBy = 0;
let playersList = [];
let lastResultReason = "";   // "five" | "draw" | "resign"
let elapsed = { 1: 0, 2: 0 };  // 双方累计用时（毫秒，服务端为准）
let turnStartedAt = 0;         // 当前这一手的开始时间（服务端时钟）
let clockSkew = 0;             // 服务端与本地时钟差，用于推算本步实时用时
let resignArmed = false;     // 认输二次确认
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
let intentMode = "play";     // 用户想以"入座"还是"仅观战"进入
let seatAutoShown = false;
let pendingLeave = false;
let manualLeave = false;
let wasKicked = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// ===== 连接房间 =====
function connect(roomId, name, mode) {
  currentRoom = roomId;
  if (connect._joinedRoom !== roomId) connect._joinedRoom = "";
  currentName = name;
  manualLeave = false;
  wasKicked = false;
  pendingLeave = false; // 上一次"离开房间"的标记必须清掉，否则之后掉线不会自动重连
  if (ws) { try { ws.close(); } catch (e) {} }

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  // 身份由 Cookie 携带，URL 只带房间号
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`;

  const sock = new WebSocket(url);
  ws = sock;
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "gomoku");

  sock.onopen = () => {
    if (sock !== ws) return;
    connect._joinedRoom = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    // 首次进房的分步引导 + 掉线宽限提示
    if (window.MiniArcadeGuide) {
      MiniArcadeGuide.maybeTour("multiplayerRoom", { delay: 1000 });
      setTimeout(() => MiniArcadeGuide.hintOnce("multiplayer", "grace", "掉线后有 60 秒宽限，刷新页面可以回到原座位。"), 2600);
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
      // 握手就没成功：房间号不存在或已被回收，重连也没用
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = "进入房间失败：房间可能已被回收（空房间约 1 分钟后释放），请重新建房或让房主重发邀请链接";
      // 从邀请链接/观战入口来的，直接回主页并提示，避免用户对着一个失效房间反复重试
      if (new URLSearchParams(location.search).get("room")) location.replace("/?gone=1");
      return;
    }
    statusEl.textContent = "连接断开，正在重连…";
    scheduleReconnect();
  };

  sock.onerror = () => {
    if (sock !== ws) return;
    if (!gameRoom.classList.contains("hidden")) return; // 已在房间内，交给 onclose 重连
    lobbyMsg.textContent = "连接失败，请重试";
  };
}

// 断线自动重连（最多 10 次，指数退避，覆盖 60 秒座位宽限期）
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
      // 想入座但房间满了：自动打开座位面板，让玩家选择等位或观战
      if (data.player === 0 && intentMode === "play" && !seatAutoShown) {
        seatAutoShown = true;
        openSeatPanel();
      }
      break;
    case "state":
      if (data.hostUid !== undefined) hostUid = data.hostUid;
      applySnapshot(data);
      break;
    case "seat":
      myPlayer = data.player;
      intentMode = data.player > 0 ? "play" : "spectate";
      if (data.player > 0) {
        showNotice(`你已入座，执${data.player === 1 ? "黑" : "白"}`, "info");
        closeSeatPanel();
      }
      updateStatus();
      drawBoard();
      updateSpectatorUI();
      updateControlsUI();
      break;
    case "seatChanged":
      MiniArcadeSound.seat();
      break;
    case "started":
      MiniArcadeSound.start();
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      // 服务端保证 started 一定在"新一局的 state"之后到达，
      // 所以这里无条件清空战报并写开局（不能靠 feedSeeded 判断，否则会被上一条 state 吃掉）
      if (feed) {
        feed.clear();
        feed.push("start", "新的一局开始，黑棋先行");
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
      // 房间已解散：玩家和观战者统一回主页，不在废弃房间里停留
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
    case "undoDone":
      MiniArcadeSound.undo();
      if (feed) feed.push("undo", "双方同意，撤回上一手");
      break;
    case "move": {
      if (phase !== "playing") feedSeeded = false;
      if (feed && !feedSeeded && phase === "playing" && Array.isArray(data.board)) {
        feedSeeded = true;
        feed.push("info", "对局进行中，从这一刻开始记录战报");
      }
      const matchedOpt = optimisticMove
        && optimisticMove.row === data.row
        && optimisticMove.col === data.col
        && optimisticMove.player === data.player;
      clearOptimisticMove();
      board = data.board;
      currentPlayer = data.currentPlayer;
      lastMove = { row: data.row, col: data.col };
      if (feed) {
        const run = longestRun(data.row, data.col, data.player);
        if (run === 4) feed.push("four", `${data.player === 1 ? "黑棋" : "白棋"}连成四子，下一手就能成五`);
      }
      pendingCell = null; // 落子已生效，清掉预览
      undoRequestedBy = 0; // 有人落子，悔棋请求作废
      syncClock(data);
      if (!matchedOpt) MiniArcadeSound.stone(data.player);
      updateStatus();
      drawBoard();
      updateControlsUI();
      break;
    }
    case "result":
      clearOptimisticMove();
      winner = data.winner;
      winLine = data.winLine || [];
      lastResultReason = data.reason || "five";
      if (feed) {
        const reason = data.reason || "five";
        if (winner === 3) feed.push("info", "棋盘已满，本局平局");
        else if (reason === "resign") feed.push("resign", `${winner === 1 ? "黑棋" : "白棋"}获胜 · 对方认输`);
        else if (reason === "timeout") feed.push("timeout", `${winner === 1 ? "黑棋" : "白棋"}获胜 · 对方超时`);
        else feed.push("win", `${winner === 1 ? "黑棋" : "白棋"}五子连珠，获胜`);
      }
      phase = "finished";
      updateStatus();
      drawBoard();
      showResultBanner();
      if (myPlayer !== 0) {
        if (winner === 3) MiniArcadeSound.resign();
        else if (winner === myPlayer) MiniArcadeSound.win();
        else MiniArcadeSound.lose();
      }
      updateRequestUI();
      updateControlsUI();
      updateSpectatorUI();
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
    case "undoRequested":
      undoRequestedBy = data.by;
      showNotice(data.text, "info");
      updateRequestUI();
      break;
    case "undoDeclined":
      undoRequestedBy = 0;
      showNotice(data.text, "info");
      updateRequestUI();
      break;
    case "kicked":
      // 被新窗口顶下线：禁止自动重连，避免两边互相顶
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
      // T4：观战应援条（观战者用快捷语面板发言也会落到这里），只做展示
      if (window.MiniArcadeCheer) MiniArcadeCheer.onMessage(data);
      break;
    case "cheerPrompt":
      // T4：T0 大事件触发的应援按钮，服务端只发给观战者
      if (window.MiniArcadeCheer) MiniArcadeCheer.onPrompt(data);
      break;
    case "system":
      showNotice(data.text, "info");
      break;
    case "players":
      updatePlayers(data.players);
      break;
    case "odds":
      // T6：服务端算完这一步的胜率后推来的轻量消息，只做展示
      if (window.MiniArcadeOdds) MiniArcadeOdds.onMessage(data);
      break;
    case "challengeUpdate":
      // T5：挑战书有更新（对手走了一步 / 超时判负 / 认输）。只做在线提示，
      // 对局状态全在 D1，这条消息不承载任何挑战书状态
      showNotice(data.text || "挑战书有更新", "info");
      break;
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "error":
      rollbackOptimisticMove();
      showNotice(data.text, "error");
      break;
  }
}

// 应用服务器下发的完整状态快照
function applySnapshot(data) {
  clearOptimisticMove();
  if (data.hostUid !== undefined) hostUid = data.hostUid || "";
  board = data.board;
  phase = data.phase;
  currentPlayer = data.currentPlayer;
  winner = data.winner;
  winLine = data.winLine || [];
  lastMove = data.lastMove || null;
  restartRequestedBy = data.restartRequestedBy || 0;
  undoRequestedBy = data.undoRequestedBy || 0;
  lastResultReason = data.resultReason || lastResultReason;
  syncClock(data);
  pendingCell = null; // 局面变化后清掉预览
  if (data.players) updatePlayers(data.players);
  updateStatus();
  drawBoard();
  updateRequestUI();
  updateControlsUI();
  updateSpectatorUI();
  updateResultVisibility();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

// ===== 计时 =====
// 服务端只下发"累计用时 + 本步开始时间"，客户端只做展示性推算，不作为判定依据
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
  // 还在大厅时不需要重绘（房间不可见），省掉每秒一次的 DOM 写入
  if (gameRoom.classList.contains("hidden")) return;
  const now = Date.now() + clockSkew;
  const running = phase === "playing" && turnStartedAt > 0;
  const live = running ? Math.max(0, now - turnStartedAt) : 0;
  blackTimeEl.textContent = fmtTime(elapsed[1] + (currentPlayer === 1 ? live : 0));
  whiteTimeEl.textContent = fmtTime(elapsed[2] + (currentPlayer === 2 ? live : 0));
}
setInterval(renderClocks, 1000);

// 更新玩家名字与在线状态：所有身份块都可点击进主页
function updatePlayers(players) {
  playersList = players || [];
  const black = playersList.find(p => p.player === 1);
  const white = playersList.find(p => p.player === 2);
  const spectators = playersList.filter(p => p.player === 0);

  blackNameEl.textContent = black ? black.name + (black.connected === false ? "（掉线）" : "") : "黑方（等待）";
  whiteNameEl.textContent = white ? white.name + (white.connected === false ? "（掉线）" : "") : "白方（等待）";
  bindProfile(blackNameEl, black);
  bindProfile(whiteNameEl, white);

  // 顶部身份条：黑 / 白 两位玩家，点名字看主页
  playersBar.innerHTML = "";
  for (const p of [black, white]) {
    if (!p) continue;
    playersBar.appendChild(chipFor(p));
  }

  // 观战入口：只有真的有人在看时才出现
  spectatorsBtn.classList.toggle("hidden", spectators.length === 0);
  spectatorsLabel.textContent = `观战 ${spectators.length} 人`;

  renderPeopleList();
  updateSpectatorUI();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

// 生成一个可点击的身份块
function chipFor(p) {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "player-chip" + (p.connected === false ? " offline" : "");
  const role = document.createElement("span");
  role.className = "chip-role " + (p.player === 1 ? "black" : p.player === 2 ? "white" : "spec");
  role.textContent = p.player === 1 ? "黑" : p.player === 2 ? "白" : "观";
  const nm = document.createElement("span");
  nm.className = "chip-name";
  nm.textContent = p.name + (p.connected === false ? "（掉线）" : "");
  el.append(role, nm);
  if (p.isHost) {
    const host = document.createElement("i");
    host.className = "chip-host";
    host.textContent = "房主";
    el.appendChild(host);
  }
  if (p.uid) {
    el.title = "查看 " + p.name + " 的主页";
    el.addEventListener("click", () => goProfile(p.uid));
  } else {
    el.disabled = true;
  }
  return el;
}

function goProfile(uid) {
  location.href = "profile.html?uid=" + encodeURIComponent(uid);
}

function bindProfile(el, p) {
  if (p && p.uid) {
    el.classList.add("clickable");
    el.title = "查看 " + p.name + " 的主页";
    el.onclick = () => goProfile(p.uid);
  } else {
    el.classList.remove("clickable");
    el.onclick = null;
    el.removeAttribute("title");
  }
}

// 房间里的人：对局双方 + 观战者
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
    role.className = "chip-role " + (p.player === 1 ? "black" : p.player === 2 ? "white" : "spec");
    role.textContent = p.player === 1 ? "黑" : p.player === 2 ? "白" : "观";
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

// 空座位数量（0 或 1）
function freeSeatCount() {
  const seated = playersList.filter(p => p.player === 1 || p.player === 2).length;
  return Math.max(0, 2 - seated);
}

// 观战条：只有观战者看得到；有空位时才可入座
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

// 状态栏：按阶段区分，长期提示不被报错覆盖
// 这一手之后四个方向里最长的连子数：用来在战报里提示"连成四子"
function longestRun(row, col, player) {
  if (!Array.isArray(board) || !board[row] || !board[row][col]) return 0;
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  let best = 0;
  for (const [dr, dc] of dirs) {
    let n = 1;
    for (const sign of [1, -1]) {
      let r = row + dr * sign;
      let c = col + dc * sign;
      while (r >= 0 && r < SIZE && c >= 0 && c < SIZE && board[r][c] === player) {
        n++;
        r += dr * sign;
        c += dc * sign;
      }
    }
    if (n > best) best = n;
  }
  return best;
}

function updateStatus() {
  if (phase === "finished") {
    if (winner === 3) statusEl.textContent = "本局平局";
    else statusEl.textContent = (winner === 1 ? "黑棋" : "白棋") + " 获胜！";
    return;
  }
  if (phase === "waiting") {
    statusEl.textContent = "等待对手加入…（把房间号发给朋友）";
    return;
  }
  if (myPlayer === 0) {
    statusEl.textContent = "观战中 · 棋盘只读";
  } else if (currentPlayer === myPlayer) {
    statusEl.textContent = "轮到你落子";
  } else {
    statusEl.textContent = "等待对手落子…";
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
  if (winner === 3) {
    title = "平局";
    sub = "棋盘已下满，无人五连";
    tone = "draw";
  } else if (myPlayer === 0) {
    title = (winner === 1 ? "黑棋" : "白棋") + "获胜";
    sub = lastResultReason === "resign" ? "对手认输" : "五连达成";
    tone = "win";
  } else if (winner === myPlayer) {
    title = "你赢了";
    sub = lastResultReason === "resign" ? "对方认输" : "五连达成";
    tone = "win";
  } else {
    title = "你输了";
    sub = lastResultReason === "resign" ? "你已认输" : "对手连成五子";
    tone = "lose";
  }
  resultTitle.textContent = title;
  resultSub.textContent = sub;
  resultBanner.classList.add(tone);
}

// 请求条：重开（终局）与悔棋（对局中）共用
function pendingRequestKind() {
  if (myPlayer === 0) return null;
  if (phase === "finished" && restartRequestedBy && restartRequestedBy !== myPlayer) return "restart";
  if (phase === "playing" && undoRequestedBy && undoRequestedBy !== myPlayer) return "undo";
  return null;
}

function updateRequestUI() {
  const kind = pendingRequestKind();
  requestBar.classList.toggle("hidden", !kind);
  if (!kind) return;
  requestText.textContent = kind === "restart" ? "对方请求再来一局" : "对方请求悔棋，撤回一步";
}

// 控制按钮可见性：悔棋只在对局中且最后一手是自己时出现
function updateControlsUI() {
  const playing = phase === "playing";
  const seated = myPlayer !== 0;

  restartBtn.classList.toggle("hidden", phase !== "finished" || !seated);
  restartBtn.textContent = restartRequestedBy === myPlayer ? "已邀请，等待对方…" : "邀请再来一局";
  restartBtn.disabled = !!restartRequestedBy;

  const canUndo = playing && seated && lastMove
    && board[lastMove.row] && board[lastMove.row][lastMove.col] === myPlayer;
  undoBtn.classList.toggle("hidden", !canUndo);
  undoBtn.disabled = !!undoRequestedBy;
  undoBtn.textContent = undoRequestedBy === myPlayer ? "已请求悔棋…" : "悔棋";

  resignBtn.classList.toggle("hidden", !playing || !seated);
  if (!resignArmed) resignBtn.textContent = "认输";
}

// 画棋盘（复用 225 个格子 DOM 节点，不再每手销毁重建 225 个节点与监听）
let optimisticMove = null;
let optimisticMoveTimer = null;
function clearOptimisticMove() {
  optimisticMove = null;
  if (optimisticMoveTimer) { clearTimeout(optimisticMoveTimer); optimisticMoveTimer = null; }
}
function rollbackOptimisticMove() {
  if (!optimisticMove) return;
  if (board[optimisticMove.row]) board[optimisticMove.row][optimisticMove.col] = 0;
  currentPlayer = optimisticMove.player;
  lastMove = optimisticMove.prevLast;
  clearOptimisticMove();
  updateStatus();
  drawBoard();
}
let boardCells = null;

function ensureBoardCells() {
  if (boardCells && boardCells.length === SIZE * SIZE && boardEl.childElementCount === SIZE * SIZE) {
    return boardCells;
  }
  boardEl.innerHTML = "";
  boardCells = new Array(SIZE * SIZE);
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      cell.addEventListener("click", () => sendMove(r, c));
      boardEl.appendChild(cell);
      boardCells[r * SIZE + c] = cell;
    }
  }
  return boardCells;
}

function drawBoard() {
  const cells = ensureBoardCells();
  let blackCount = 0, whiteCount = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const cell = cells[r * SIZE + c];
      const isLast = !!(lastMove && lastMove.row === r && lastMove.col === c);
      const isPending = sameCell(pendingCell, { row: r, col: c });
      const val = board[r][c];
      cell.classList.toggle("last-move", isLast);
      cell.classList.toggle("pending", isPending);

      let wantKey = "0";
      let winIdx = -1;
      if (val !== 0) {
        if (val === 1) blackCount++; else whiteCount++;
        winIdx = winLine.length ? winLine.findIndex(([wr, wc]) => wr === r && wc === c) : -1;
        wantKey = `${val}:${winIdx}`;
      } else if (isPending) {
        wantKey = `g:${myPlayer}`;
      }
      if (cell.dataset.k !== wantKey) {
        cell.dataset.k = wantKey;
        cell.textContent = "";
        if (val !== 0) {
          const piece = document.createElement("div");
          piece.className = "piece " + (val === 1 ? "black" : "white");
          if (winIdx >= 0) {
            piece.classList.add("win");
            piece.style.animationDelay = (winIdx * 110) + "ms";
          }
          cell.appendChild(piece);
        } else if (isPending) {
          const ghost = document.createElement("div");
          ghost.className = "piece ghost " + (myPlayer === 1 ? "black" : "white");
          cell.appendChild(ghost);
        }
      }
    }
  }
  blackMovesEl.textContent = blackCount;
  whiteMovesEl.textContent = whiteCount;
  panelBlack.classList.toggle("active", phase === "playing" && currentPlayer === 1);
  panelWhite.classList.toggle("active", phase === "playing" && currentPlayer === 2);
  renderClocks();
}

// 落子：本地零延迟乐观落子 + 服务端权威确认（若被拒则自动回滚）
function commitMove(row, col) {
  clearOptimisticMove();
  optimisticMove = { row, col, player: myPlayer, prevLast: lastMove };
  optimisticMoveTimer = setTimeout(rollbackOptimisticMove, 2000);
  board[row][col] = myPlayer;
  lastMove = { row, col };
  currentPlayer = myPlayer === 1 ? 2 : 1;
  pendingCell = null;
  MiniArcadeSound.stone(optimisticMove.player);
  updateStatus();
  drawBoard();
  ws.send(JSON.stringify({ type: "move", row, col }));
}

function sendMove(row, col) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (phase !== "playing") return;
  if (myPlayer === 0) { showNotice("观战模式下不能落子", "error"); return; }
  if (currentPlayer !== myPlayer) { showNotice("还没轮到你", "error"); return; }
  if (board[row][col] !== 0) {
    if (pendingCell) { pendingCell = null; drawBoard(); }
    return;
  }

  // 触屏设备：第一次点预览，第二次点同一格才发出
  const needConfirm = IS_COARSE_POINTER && (!window.MiniArcadeSettings || MiniArcadeSettings.tapConfirm());
  if (needConfirm) {
    if (sameCell(pendingCell, { row, col })) {
      commitMove(row, col);
    } else {
      pendingCell = { row, col };
      statusEl.textContent = "再点一次确认落子";
      drawBoard();
    }
    return;
  }

  commitMove(row, col);
}

// 独立提示条：不覆盖状态栏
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

// ===== 按钮事件 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const name = currentUser.displayName;
  const isPublic = !el("publicRoom") || el("publicRoom").checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new" + (isPublic ? "" : "?private=1"), { method: "POST" });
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

// 加入房间（按钮点击和邀请链接共用）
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
    if (data.game && data.game !== "gomoku") { lobbyMsg.textContent = "这个房间号不是五子棋房间"; return; }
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

// ===== 邀请链接：直接带房间号，点开自动加入 =====
// Cloudflare 静态资源会自动去掉 .html 后缀，这里统一输出规范路径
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
    // 剪贴板不可用时，把链接显示出来让用户手动复制
    showNotice(link, "info");
  }
});

// 再来一局：需对方同意
restartBtn.addEventListener("click", () => {
  if (restartRequestedBy) return;
  send({ type: "restartRequest" });
});

// 悔棋：需对方同意
undoBtn.addEventListener("click", () => {
  if (undoRequestedBy) return;
  send({ type: "undoRequest" });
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

// 请求条：同意 / 拒绝，按当前请求类型分发
acceptRequestBtn.addEventListener("click", () => {
  const kind = pendingRequestKind();
  if (kind === "restart") send({ type: "restartAccept" });
  else if (kind === "undo") send({ type: "undoAccept" });
});
declineRequestBtn.addEventListener("click", () => {
  const kind = pendingRequestKind();
  if (kind === "restart") send({ type: "restartDecline" });
  else if (kind === "undo") send({ type: "undoDecline" });
});

// 观战者入座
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
      : "入座参与对局；空位点「＋电脑」可补人机，观战席不限人数。";
  }
  if (spectateBtn) {
    spectateBtn.textContent = myPlayer === 0 ? "留在观战席" : "转为观战";
    spectateBtn.disabled = myPlayer === 0 || phase === "playing";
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
  // 服务端会回 left / roomClosed 并关闭连接；超时再兜底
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

// 大厅里的身份选择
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

// 气泡：黑方贴左、白方贴右、观战居中，2.6 秒后自动淡出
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
document.querySelectorAll(".chat-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    chatTab = tab.dataset.tab;
    document.querySelectorAll(".chat-tab").forEach(t => t.classList.toggle("active", t === tab));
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
    // 没有邀请链接时，先讲大厅怎么用
    MiniArcadeGuide.maybeTour("multiplayerLobby", { delay: 700 });
  }
})();

if (window.MiniArcadeFeed) {
  feed = MiniArcadeFeed.create(el("feed"), {
    visible: 6,
    empty: "开局后，成四、悔棋、认输、超时这些关键时刻会记在这里"
  });
}

window.__pageReady = "multiplayer";
