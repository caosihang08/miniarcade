// ===== 联机围棋前端 =====
// 服务端权威：落子、提子、劫、虚手、终局数子都由 worker/go-room.js 判定，
// 这里只负责把快照画出来、把操作发出去。
const el = (id) => document.getElementById(id);
const Go = window.MiniArcadeGo;

// T6：胜率提示里的座位名（围棋是黑 / 白）
if (window.MiniArcadeOdds) MiniArcadeOdds.setLabels({ 1: "黑", 2: "白" });

const lobby = el("lobby");
const gameRoom = el("gameRoom");
const nameInput = el("nameInput");
const roomInput = el("roomInput");
const createBtn = el("createBtn");
const joinBtn = el("joinBtn");
const lobbyMsg = el("lobbyMsg");
const lobbySize = el("lobbySize");
const lobbyHandicap = el("lobbyHandicap");
const roomLabel = el("roomLabel");
const copyRoomBtn = el("copyRoomBtn");
const copyLinkBtn = el("copyLinkBtn");
const statusEl = el("status");
const noticeEl = el("notice");
const playersBar = el("playersBar");
const boardEl = el("board");
const configBar = el("configBar");
const cfgSize = el("cfgSize");
const cfgHandicap = el("cfgHandicap");
const restartBtn = el("restart");
const passBtn = el("passBtn");
const undoBtn = el("undoBtn");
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
const scoreEl = el("goScore");
const soundToggleBtn = el("soundToggle");
const leaveBtn = el("leaveBtn");
const blackNameEl = el("blackName");
const whiteNameEl = el("whiteName");
const blackCapturesEl = el("blackCaptures");
const whiteCapturesEl = el("whiteCaptures");
const blackMovesEl = el("blackMoves");
const whiteMovesEl = el("whiteMoves");
const blackTimeEl = el("blackTime");
const whiteTimeEl = el("whiteTime");
const panelBlack = el("panelBlack");
const panelWhite = el("panelWhite");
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
      location.replace("auth.html?next=" + encodeURIComponent("go-online.html" + location.search));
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

// ===== 对局状态（都来自服务端快照）=====
let go = null;               // go-core 的快照
let boardApi = null;
let feed = null;
let feedSeeded = false;
let myPlayer = 0;
let phase = "waiting";
let playersList = [];
let restartRequestedBy = 0;
let undoRequestedBy = 0;
let lastResult = null;       // { winner, reason, score }
let pendingCell = null;      // 触屏待确认的落点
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
let sendConfigOnOpen = false;   // 自己刚建的房：连上后把大厅选的路数/让子发过去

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
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "go");

  sock.onopen = () => {
    if (sock !== ws) return;
    connect._joinedRoom = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (sendConfigOnOpen) {
      sendConfigOnOpen = false;
      send({ type: "config", size: Number(lobbySize.value), handicap: Number(lobbyHandicap.value) });
    }
    if (window.MiniArcadeGuide) {
      MiniArcadeGuide.maybeTour("goRoom", { delay: 1000 });
      setTimeout(() => MiniArcadeGuide.hintOnce("goOnline", "grace", "掉线后有 60 秒宽限，刷新页面可以回到原座位。"), 2600);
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
      lastResult = null;
      hideResult();
      scoreEl.classList.add("hidden");
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      if (feed) {
        feed.clear();
        feed.push("start", go && go.handicap
          ? `新的一局：${go.size} 路，让 ${go.handicap} 子，白棋先行`
          : `新的一局：${go.size} 路，黑棋先行`);
        feedSeeded = true;
      }
      break;
    case "config":
      showNotice(data.text || "对局设置已更新", "info");
      if (feed) feed.push("info", data.text || "对局设置已更新");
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
    case "undoDone":
      MiniArcadeSound.undo();
      if (feed) feed.push("undo", "撤回上一手");
      break;
    case "move": {
      if (phase !== "playing") feedSeeded = false;
      if (feed && !feedSeeded && phase === "playing") {
        feedSeeded = true;
        feed.push("info", "对局进行中，从这一刻开始记录战报");
      }
      const before = go;
      const matchedOpt = optimisticGo
        && optimisticGo.row === data.row
        && optimisticGo.col === data.col
        && optimisticGo.player === data.player;
      clearOptimisticGo();
      go = data.go;
      syncClock(data);
      pendingCell = null;
      undoRequestedBy = 0;
      if (!matchedOpt) MiniArcadeSound.stone(data.player);
      const captured = data.captured || [];
      if (captured.length) {
        if (boardApi) boardApi.fadeCaptured(captured, 3 - data.player);
        MiniArcadeSound.take();
        if (feed) feed.push("capture", `${data.player === 1 ? "黑棋" : "白棋"}提掉 ${captured.length} 子`);
      }
      if (feed && before && before.ko !== go.ko && go.ko >= 0) {
        feed.push("info", "出现劫争：不能立即回提");
      }
      updateStatus();
      drawBoard();
      updateControlsUI();
      break;
    }
    case "pass":
      go = data.go;
      syncClock(data);
      pendingCell = null;
      undoRequestedBy = 0;
      MiniArcadeSound.pass();
      if (feed) feed.push("info", `${data.player === 1 ? "黑棋" : "白棋"}虚手`);
      updateStatus();
      drawBoard();
      updateControlsUI();
      break;
    case "result":
      if (data.go) go = data.go;
      lastResult = { winner: data.winner, reason: data.reason, score: data.score || null };
      phase = "finished";
      if (feed) {
        if (data.reason === "resign") feed.push("resign", `${data.winner === 1 ? "黑棋" : "白棋"}获胜 · 对方认输`);
        else if (data.winner === 0) feed.push("info", "终局数子：双方目数相同，本局和棋");
        else feed.push("win", `终局数子：${data.winner === 1 ? "黑" : "白"}胜 ${Math.abs(data.score.diff).toFixed(1)} 目`);
      }
      updateStatus();
      drawBoard();
      showResultBanner();
      renderScore();
      if (myPlayer !== 0) {
        if (data.reason === "resign") MiniArcadeSound.resign();
        else if (data.winner === myPlayer) MiniArcadeSound.win();
        else MiniArcadeSound.lose();
      } else {
        MiniArcadeSound.count();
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
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "error":
      rollbackOptimisticGo();
      showNotice(data.text, "error");
      break;
  }
}

// 应用服务器下发的完整状态快照
function applySnapshot(data) {
  clearOptimisticGo();
  if (data.hostUid !== undefined) hostUid = data.hostUid || "";
  if (data.go) go = data.go;
  phase = data.phase || phase;
  restartRequestedBy = data.restartRequestedBy || 0;
  undoRequestedBy = data.undoRequestedBy || 0;
  if (go && go.over) {
    lastResult = {
      winner: go.winner,
      reason: go.resultReason,
      score: go.score || null
    };
  } else if (phase !== "finished") {
    lastResult = null;
  }
  syncClock(data);
  pendingCell = null;
  if (data.players) updatePlayers(data.players);
  syncConfigBar();
  updateStatus();
  drawBoard();
  updateRequestUI();
  updateControlsUI();
  updateSpectatorUI();
  updateResultVisibility();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

function syncConfigBar() {
  if (!go) return;
  cfgSize.value = String(go.size);
  cfgHandicap.value = String(go.handicap || 0);
  const show = phase === "waiting" && myPlayer > 0 && isHost();
  configBar.classList.toggle("hidden", !show);
  cfgSize.disabled = !isHost();
  cfgHandicap.disabled = !isHost();
}

// ===== 计时（服务端为准，客户端只做展示性推算）=====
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
  const running = phase === "playing" && turnStartedAt > 0 && go && !go.over;
  const live = running ? Math.max(0, now - turnStartedAt) : 0;
  const cur = go ? go.current : 0;
  blackTimeEl.textContent = fmtTime(elapsed[1] + (cur === 1 ? live : 0));
  whiteTimeEl.textContent = fmtTime(elapsed[2] + (cur === 2 ? live : 0));
}
setInterval(renderClocks, 1000);

// ===== 玩家与观战 =====
function updatePlayers(players) {
  playersList = players || [];
  const black = playersList.find((p) => p.player === 1);
  const white = playersList.find((p) => p.player === 2);
  const spectators = playersList.filter((p) => p.player === 0);

  blackNameEl.textContent = black ? black.name + (black.connected === false ? "（掉线）" : "") : "黑方（等待）";
  whiteNameEl.textContent = white ? white.name + (white.connected === false ? "（掉线）" : "") : "白方（等待）";
  bindProfile(blackNameEl, black);
  bindProfile(whiteNameEl, white);

  playersBar.innerHTML = "";
  for (const p of [black, white]) {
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
  role.className = "chip-role " + (p.player === 1 ? "black" : p.player === 2 ? "white" : "spec");
  role.textContent = p.player === 1 ? "黑" : p.player === 2 ? "白" : "观";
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
  if (!go) return;
  if (phase === "finished" || go.over) {
    statusEl.textContent = lastResult && lastResult.reason === "resign"
      ? `${lastResult.winner === 1 ? "黑棋" : "白棋"}获胜（对方认输）`
      : lastResult && lastResult.score
        ? `终局数子：${lastResult.winner === 1 ? "黑" : "白"}胜 ${Math.abs(lastResult.score.diff).toFixed(1)} 目`
        : "本局结束";
    return;
  }
  if (phase === "waiting") {
    statusEl.textContent = `等待对手加入…（${go.size} 路${go.handicap ? `，让 ${go.handicap} 子` : ""}）`;
    return;
  }
  if (myPlayer === 0) {
    statusEl.textContent = "观战中 · 棋盘只读";
  } else if (go.current === myPlayer) {
    statusEl.textContent = "轮到你落子";
  } else {
    statusEl.textContent = "等待对手落子…";
  }
}

// ===== 终局：遮罩 + 数子表 =====
function updateResultVisibility() {
  const show = (phase === "finished" || (go && go.over)) && !!lastResult;
  resultBanner.classList.toggle("hidden", !show);
  if (show) {
    showResultBanner();
    renderScore();
  } else {
    hideResult();
    scoreEl.classList.add("hidden");
  }
}

function showResultBanner() {
  if (!lastResult) return;
  resultBanner.classList.remove("hidden", "win", "lose", "draw");
  const sc = lastResult.score;
  let title, sub, tone;
  if (lastResult.reason === "resign") {
    if (myPlayer === 0) {
      title = (lastResult.winner === 1 ? "黑棋" : "白棋") + "获胜";
      sub = "对手认输";
      tone = "win";
    } else {
      title = lastResult.winner === myPlayer ? "你赢了" : "你输了";
      sub = lastResult.winner === myPlayer ? "对方认输" : "你已认输";
      tone = lastResult.winner === myPlayer ? "win" : "lose";
    }
  } else if (!sc || sc.winner === 0) {
    title = "和棋";
    sub = "双方目数相同";
    tone = "draw";
  } else {
    const margin = `胜 ${Math.abs(sc.diff).toFixed(1)} 目`;
    if (myPlayer === 0) {
      title = (sc.winner === 1 ? "黑棋" : "白棋") + "获胜";
      sub = margin;
      tone = "win";
    } else {
      title = sc.winner === myPlayer ? "你赢了" : "你输了";
      sub = `${sc.winner === 1 ? "黑" : "白"}棋${margin}`;
      tone = sc.winner === myPlayer ? "win" : "lose";
    }
  }
  resultTitle.textContent = title;
  resultSub.textContent = sub;
  resultBanner.classList.add(tone);
}

function hideResult() {
  resultBanner.classList.add("hidden");
  resultBanner.classList.remove("win", "lose", "draw");
}

function renderScore() {
  const sc = lastResult && lastResult.score;
  if (!sc) {
    scoreEl.classList.add("hidden");
    return;
  }
  const verdict = sc.winner === 0
    ? "双方目数相同，本局和棋"
    : `${sc.winner === 1 ? "黑" : "白"}胜 ${Math.abs(sc.diff).toFixed(1)} 目`;
  scoreEl.innerHTML = `
    <h3>终局数子（中国规则 · 子空皆地）</h3>
    <table>
      <thead><tr><th>项目</th><th>黑</th><th>白</th></tr></thead>
      <tbody>
        <tr><td>子</td><td>${sc.blackStones}</td><td>${sc.whiteStones}</td></tr>
        <tr><td>围空</td><td>${sc.blackTerritory}</td><td>${sc.whiteTerritory}</td></tr>
        <tr><td>贴目</td><td class="komi">—</td><td class="komi">+${sc.komi}</td></tr>
        <tr class="total"><td>合计</td><td>${sc.black}</td><td>${(sc.white + sc.komi).toFixed(1)}</td></tr>
      </tbody>
    </table>
    <p class="verdict">${verdict}</p>`;
  scoreEl.classList.remove("hidden");
}

// ===== 请求条：重开（终局）与悔棋（对局中）共用 =====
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

// ===== 控制按钮 =====
function myTurn() {
  return phase === "playing" && myPlayer > 0 && go && !go.over && go.current === myPlayer;
}

function lastMoveIsMine() {
  if (!go || !go.moves || !go.moves.length) return false;
  const last = go.moves[go.moves.length - 1];
  return last[last.length - 1] === myPlayer;
}

function updateControlsUI() {
  const playing = phase === "playing" && go && !go.over;
  const seated = myPlayer !== 0;

  passBtn.classList.toggle("hidden", !playing || !seated);
  passBtn.disabled = !myTurn();

  restartBtn.classList.toggle("hidden", phase !== "finished" || !seated);
  restartBtn.textContent = restartRequestedBy === myPlayer ? "已邀请，等待对方…" : "邀请再来一局";
  restartBtn.disabled = !!restartRequestedBy;

  const canUndo = playing && seated && lastMoveIsMine();
  undoBtn.classList.toggle("hidden", !canUndo);
  undoBtn.disabled = !!undoRequestedBy;
  undoBtn.textContent = undoRequestedBy === myPlayer ? "已请求悔棋…" : "悔棋";

  resignBtn.classList.toggle("hidden", !playing || !seated);
  if (!resignArmed) resignBtn.textContent = "认输";
}

// ===== 画棋盘 =====
function ensureBoard() {
  if (!go) return;
  if (!boardApi || boardApi.size !== go.size) {
    boardApi = MiniArcadeGoBoard.mount(boardEl, go.size, { hover: !IS_COARSE_POINTER });
    boardApi.onCellClick = (r, c) => sendMove(r, c);
  }
}

function drawBoard() {
  if (!go) return;
  ensureBoard();
  const finished = !!go.over && !!go.score;
  boardApi.render({
    board: go.board,
    lastMove: go.lastMove,
    ko: go.ko,
    pending: pendingCell ? { r: pendingCell.row, c: pendingCell.col, color: go.current } : null,
    territory: finished ? go.score.territory : null,
    dead: finished ? go.score.dead : null,
    current: go.current,
    interactive: myTurn()
  });
  blackCapturesEl.textContent = String((go.captures && go.captures[1]) || 0);
  whiteCapturesEl.textContent = String((go.captures && go.captures[2]) || 0);
  const moves = { 1: 0, 2: 0 };
  for (const mv of go.moves || []) moves[mv[2]] = (moves[mv[2]] || 0) + 1;
  blackMovesEl.textContent = String(moves[1]);
  whiteMovesEl.textContent = String(moves[2]);
  panelBlack.classList.toggle("active", phase === "playing" && !go.over && go.current === 1);
  panelWhite.classList.toggle("active", phase === "playing" && !go.over && go.current === 2);
  renderClocks();
}

// 落子：本地用同源 go-core 做即时合法性校验 + 零延迟预览落子/提子，服务端权威确认（拒则回滚）
let optimisticGo = null;
let optimisticGoTimer = null;
function clearOptimisticGo() {
  optimisticGo = null;
  if (optimisticGoTimer) { clearTimeout(optimisticGoTimer); optimisticGoTimer = null; }
}
function rollbackOptimisticGo() {
  if (!optimisticGo) return;
  go = optimisticGo.backup;
  clearOptimisticGo();
  updateStatus();
  drawBoard();
  updateControlsUI();
}
function commitGoMove(row, col) {
  if (Go && typeof Go.play === "function" && go && Array.isArray(go.board)) {
    const clone = {
      ...go,
      board: go.board.slice(),
      captures: { 1: (go.captures && go.captures[1]) || 0, 2: (go.captures && go.captures[2]) || 0 },
      moves: (go.moves || []).slice()
    };
    const res = Go.play(clone, row, col);
    if (!res.ok) {
      showNotice(res.reason || "这里不能落子", "error");
      return;
    }
    clearOptimisticGo();
    optimisticGo = { backup: go, row, col, player: myPlayer };
    optimisticGoTimer = setTimeout(rollbackOptimisticGo, 2000);
    go = clone;
    pendingCell = null;
    MiniArcadeSound.stone(myPlayer);
    updateStatus();
    drawBoard();
    updateControlsUI();
  }
  ws.send(JSON.stringify({ type: "move", row, col }));
}

function sendMove(row, col) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (phase !== "playing" || !go || go.over) return;
  if (myPlayer === 0) { showNotice("观战模式下不能落子", "error"); return; }
  if (go.current !== myPlayer) { showNotice("还没轮到你", "error"); return; }
  if (go.board[row * go.size + col] !== 0) {
    if (pendingCell) { pendingCell = null; drawBoard(); }
    return;
  }

  const needConfirm = IS_COARSE_POINTER && (!window.MiniArcadeSettings || MiniArcadeSettings.tapConfirm());
  if (needConfirm) {
    if (pendingCell && pendingCell.row === row && pendingCell.col === col) {
      commitGoMove(row, col);
    } else {
      pendingCell = { row, col };
      statusEl.textContent = "再点一次确认落子";
      drawBoard();
    }
    return;
  }
  commitGoMove(row, col);
}

let noticeTimer = null;
function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => noticeEl.classList.add("hidden"), type === "error" ? 4000 : 3000);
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
    const res = await fetch("/api/room/new?game=go" + (isPublic ? "" : "&private=1"), { method: "POST" });
    const data = await res.json();
    if (!data.room) throw new Error(data.error || "分配失败");
    lobbyMsg.textContent = "";
    sendConfigOnOpen = true;   // 连上后把大厅里选的路数/让子发给房间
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
    if (data.game && data.game !== "go") { lobbyMsg.textContent = "这个房间号不是围棋房间"; return; }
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

// 虚手：双方连续两次即终局数子
passBtn.addEventListener("click", () => {
  if (!myTurn()) return;
  pendingCell = null;
  send({ type: "pass" });
});

restartBtn.addEventListener("click", () => {
  if (restartRequestedBy) return;
  send({ type: "restartRequest" });
});

undoBtn.addEventListener("click", () => {
  if (undoRequestedBy) return;
  send({ type: "undoRequest" });
});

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
  const kind = pendingRequestKind();
  if (kind === "restart") send({ type: "restartAccept" });
  else if (kind === "undo") send({ type: "undoAccept" });
});
declineRequestBtn.addEventListener("click", () => {
  const kind = pendingRequestKind();
  if (kind === "restart") send({ type: "restartDecline" });
  else if (kind === "undo") send({ type: "undoDecline" });
});

takeSeatBtn.addEventListener("click", () => {
  if (takeSeatBtn.disabled) return;
  intentMode = "play";
  send({ type: "sit" });
});

// 房主改路数 / 让子（只在等待阶段可用）
function pushConfig() {
  if (phase !== "waiting" || !isHost()) return;
  send({ type: "config", size: Number(cfgSize.value), handicap: Number(cfgHandicap.value) });
}
cfgSize.addEventListener("change", pushConfig);
cfgHandicap.addEventListener("change", pushConfig);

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
    MiniArcadeGuide.maybeTour("goLobby", { delay: 700 });
  }
})();

if (window.MiniArcadeFeed) {
  feed = MiniArcadeFeed.create(el("feed"), {
    visible: 6,
    empty: "开局后，提子、虚手、悔棋、认输、数子这些关键时刻会记在这里"
  });
}

window.__pageReady = "goOnline";
