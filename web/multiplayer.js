// ===== 联机五子棋前端 =====
const SIZE = 15;

// 页面元素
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
const restartBar = document.getElementById("restartBar");
const restartText = document.getElementById("restartText");
const acceptRestartBtn = document.getElementById("acceptRestartBtn");
const declineRestartBtn = document.getElementById("declineRestartBtn");
const soundToggleBtn = document.getElementById("soundToggle");
const leaveBtn = document.getElementById("leaveBtn");
const blackNameEl = document.getElementById("blackName");
const whiteNameEl = document.getElementById("whiteName");
const blackMovesEl = document.getElementById("blackMoves");
const whiteMovesEl = document.getElementById("whiteMoves");
const panelBlack = document.getElementById("panelBlack");
const panelWhite = document.getElementById("panelWhite");

// ===== 身份：由服务端会话 Cookie 决定，不再使用浏览器本地 ID =====
// 进页面先检查登录，未登录直接跳登录页（强制登录）
let currentUser = null;
async function requireLogin() {
  try {
    const res = await fetch("/api/me");
    const data = await res.json();
    if (!data.user) {
      location.replace("auth.html?next=" + encodeURIComponent("multiplayer.html" + location.search));
      return false;
    }
    currentUser = data.user;
    nameInput.value = data.user.displayName;
    nameInput.disabled = true; // 昵称来自账号，不能在这里改
    return true;
  } catch (e) {
    lobbyMsg.textContent = "无法确认登录状态，请刷新重试";
    return false;
  }
}

// 游戏状态
let board = [];
let myPlayer = 0;
let phase = "waiting";
let currentPlayer = 1;
let winner = 0;
let winLine = [];
let lastMove = null;
let pendingCell = null; // 触屏待确认的格子
let restartRequestedBy = 0;
let soundOn = true;
let ws = null;

// 连接上下文（重连要用）
let currentRoom = "";
let currentName = "";
let manualLeave = false;
let wasKicked = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// ===== 音效 =====
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}
function playStoneSound(player) {
  if (!soundOn) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const osc = ctx.createOscillator(), gain = ctx.createGain();
  osc.type = "sine";
  const base = player === 1 ? 190 : 280;
  osc.frequency.setValueAtTime(base, ctx.currentTime);
  osc.frequency.exponentialRampToValueAtTime(base * 0.55, ctx.currentTime + 0.09);
  gain.gain.setValueAtTime(0.28, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
  osc.connect(gain); gain.connect(ctx.destination);
  osc.start(); osc.stop(ctx.currentTime + 0.15);
}
function playWinSound() {
  if (!soundOn) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.type = "triangle"; osc.frequency.value = freq;
    const start = ctx.currentTime + i * 0.13;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.18, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.28);
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(start); osc.stop(start + 0.3);
  });
}

// ===== 连接房间 =====
function connect(roomId, name) {
  currentRoom = roomId;
  currentName = name;
  manualLeave = false;
  wasKicked = false;
  if (ws) { try { ws.close(); } catch (e) {} }

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  // 身份由 Cookie 携带，URL 只带房间号
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}`;

  ws = new WebSocket(url);

  ws.onopen = () => {
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
  };

  ws.onmessage = (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch (e) { return; }
    handleMessage(data);
  };

  ws.onclose = () => {
    if (manualLeave || wasKicked) return;
    statusEl.textContent = "连接断开，正在重连…";
    scheduleReconnect();
  };

  ws.onerror = () => {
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
    connect(currentRoom, currentName);
  }, delay);
}

// ===== 处理服务器消息 =====
function handleMessage(data) {
  switch (data.type) {
    case "welcome":
      myPlayer = data.player;
      applySnapshot(data);
      break;
    case "state":
      applySnapshot(data);
      break;
    case "move":
      board = data.board;
      currentPlayer = data.currentPlayer;
      lastMove = { row: data.row, col: data.col };
      pendingCell = null; // 落子已生效，清掉预览
      playStoneSound(data.player);
      updateStatus();
      drawBoard();
      break;
    case "result":
      winner = data.winner;
      winLine = data.winLine || [];
      phase = "finished";
      updateStatus();
      drawBoard();
      if (winner !== 3) playWinSound();
      updateRestartUI();
      break;
    case "restartRequested":
      restartRequestedBy = data.by;
      showNotice(data.text, "info");
      updateRestartUI();
      break;
    case "restartDeclined":
      restartRequestedBy = 0;
      showNotice(data.text, "info");
      updateRestartUI();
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
    case "system":
      showNotice(data.text, "info");
      break;
    case "players":
      updatePlayers(data.players);
      break;
    case "error":
      showNotice(data.text, "error");
      break;
  }
}

// 应用服务器下发的完整状态快照
function applySnapshot(data) {
  board = data.board;
  phase = data.phase;
  currentPlayer = data.currentPlayer;
  winner = data.winner;
  winLine = data.winLine || [];
  restartRequestedBy = data.restartRequestedBy || 0;
  pendingCell = null; // 局面变化后清掉预览
  if (data.players) updatePlayers(data.players);
  updateStatus();
  drawBoard();
  updateRestartUI();
}

// 更新玩家名字与在线状态
function updatePlayers(players) {
  const black = players.find(p => p.player === 1);
  const white = players.find(p => p.player === 2);
  blackNameEl.textContent = black ? black.name + (black.connected === false ? "（掉线）" : "") : "黑方（等待）";
  whiteNameEl.textContent = white ? white.name + (white.connected === false ? "（掉线）" : "") : "白方（等待）";
  playersBar.textContent = players.map(p =>
    `${p.player === 1 ? "黑" : p.player === 2 ? "白" : "观"}: ${p.name}${p.connected === false ? "（掉线）" : ""}`
  ).join("  ·  ");
}

// 状态栏：按阶段区分，长期提示不被报错覆盖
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
    statusEl.textContent = "观战中";
  } else if (currentPlayer === myPlayer) {
    statusEl.textContent = "轮到你落子";
  } else {
    statusEl.textContent = "等待对手落子…";
  }
}

// 重开按钮与请求条
function updateRestartUI() {
  const finished = phase === "finished";
  restartBtn.classList.toggle("hidden", !finished);
  // 我发起的请求：等待对方；对方发起的请求：显示同意/拒绝
  const pendingFromOther = finished && restartRequestedBy && restartRequestedBy !== myPlayer && myPlayer !== 0;
  restartBar.classList.toggle("hidden", !pendingFromOther);
  if (pendingFromOther) {
    const names = playersBar.textContent;
    restartText.textContent = "对方请求再来一局";
  }
  restartBtn.textContent = restartRequestedBy === myPlayer ? "已请求，等待对方…" : "请求再来一局";
  restartBtn.disabled = !!restartRequestedBy;
}

// 画棋盘
function drawBoard() {
  boardEl.innerHTML = "";
  let blackCount = 0, whiteCount = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      if (lastMove && lastMove.row === r && lastMove.col === c) cell.classList.add("last-move");
      // 触屏待确认：半透明预览
      if (sameCell(pendingCell, { row: r, col: c })) {
        cell.classList.add("pending");
        const ghost = document.createElement("div");
        ghost.className = "piece ghost " + (myPlayer === 1 ? "black" : "white");
        cell.appendChild(ghost);
      }
      if (board[r][c] !== 0) {
        if (board[r][c] === 1) blackCount++; else whiteCount++;
        const piece = document.createElement("div");
        piece.className = "piece " + (board[r][c] === 1 ? "black" : "white");
        if (winLine.some(([wr, wc]) => wr === r && wc === c)) piece.classList.add("win");
        cell.appendChild(piece);
      }
      cell.addEventListener("click", () => sendMove(r, c));
      boardEl.appendChild(cell);
    }
  }
  blackMovesEl.textContent = blackCount;
  whiteMovesEl.textContent = whiteCount;
  panelBlack.classList.toggle("active", phase === "playing" && currentPlayer === 1);
  panelWhite.classList.toggle("active", phase === "playing" && currentPlayer === 2);
}

// 落子：发给服务器（服务器权威判定）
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
  if (IS_COARSE_POINTER) {
    if (sameCell(pendingCell, { row, col })) {
      pendingCell = null;
      ws.send(JSON.stringify({ type: "move", row, col }));
      drawBoard();
    } else {
      pendingCell = { row, col };
      statusEl.textContent = "再点一次确认落子";
      drawBoard();
    }
    return;
  }

  ws.send(JSON.stringify({ type: "move", row, col }));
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

// ===== 按钮事件 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const name = currentUser.displayName;
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new");
    const data = await res.json();
    if (!data.room) throw new Error(data.error || "分配失败");
    lobbyMsg.textContent = "";
    connect(data.room, name);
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

restartBtn.addEventListener("click", () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "restartRequest" }));
  }
});
acceptRestartBtn.addEventListener("click", () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "restartAccept" }));
  }
});
declineRestartBtn.addEventListener("click", () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "restartDecline" }));
  }
});

soundToggleBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  soundToggleBtn.textContent = soundOn ? "音效：开" : "音效：关";
});

leaveBtn.addEventListener("click", () => {
  manualLeave = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) ws.close();
  gameRoom.classList.add("hidden");
  lobby.classList.remove("hidden");
  lobbyMsg.textContent = "已离开房间";
});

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
  }
})();
