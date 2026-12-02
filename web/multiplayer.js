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
const statusEl = document.getElementById("status");
const noticeEl = document.getElementById("notice");
const playersBar = document.getElementById("playersBar");
const boardEl = document.getElementById("board");
const restartBtn = document.getElementById("restart");
const soundToggleBtn = document.getElementById("soundToggle");
const leaveBtn = document.getElementById("leaveBtn");
const blackNameEl = document.getElementById("blackName");
const whiteNameEl = document.getElementById("whiteName");
const blackMovesEl = document.getElementById("blackMoves");
const whiteMovesEl = document.getElementById("whiteMoves");
const panelBlack = document.getElementById("panelBlack");
const panelWhite = document.getElementById("panelWhite");

// 游戏状态
let board = [];
let myPlayer = 0;      // 我的身份：1黑 2白 0观众
let currentPlayer = 1;
let winner = 0;
let winLine = [];
let lastMove = null;
let soundOn = true;
let ws = null;

// ===== 音效（与单机版相同）=====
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

// ===== 生成 4 位房间号 =====
function randomRoom() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// ===== 连接房间 =====
function connect(roomId) {
  const name = (nameInput.value || "玩家").trim().slice(0, 12);
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&name=${encodeURIComponent(name)}`;

  ws = new WebSocket(url);

  ws.onopen = () => {
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接，等待对手…";
  };

  ws.onmessage = (event) => {
    const data = JSON.parse(event.data);
    handleMessage(data);
  };

  ws.onclose = () => {
    statusEl.textContent = "连接已断开";
  };

  ws.onerror = () => {
    lobbyMsg.textContent = "连接失败，请重试";
    lobby.classList.remove("hidden");
    gameRoom.classList.add("hidden");
  };
}

// ===== 处理服务器消息 =====
function handleMessage(data) {
  if (data.type === "welcome") {
    myPlayer = data.player;
    board = data.board;
    currentPlayer = data.currentPlayer;
    winner = data.winner;
    updateStatus();
    updatePlayers(data.players);
    drawBoard();
    if (myPlayer === 0) {
      statusEl.textContent = "房间已满，你在观战";
    } else if (data.players.length < 2) {
      statusEl.textContent = "等待对手加入…（把房间号发给朋友）";
    }
  } else if (data.type === "move") {
    board = data.board;
    currentPlayer = data.currentPlayer;
    winner = data.winner;
    winLine = data.winLine || [];
    lastMove = { row: data.row, col: data.col };
    playStoneSound(data.player);
    updateStatus();
    drawBoard();
    if (winner) playWinSound();
  } else if (data.type === "restart") {
    board = data.board;
    currentPlayer = data.currentPlayer;
    winner = data.winner;
    winLine = [];
    lastMove = null;
    updateStatus();
    drawBoard();
  } else if (data.type === "system") {
    showNotice(data.text, "info");
  } else if (data.type === "players") {
    updatePlayers(data.players);
  } else if (data.type === "error") {
    showNotice(data.text, "error");
  }
}

// 更新玩家名字显示
function updatePlayers(players) {
  const black = players.find(p => p.player === 1);
  const white = players.find(p => p.player === 2);
  blackNameEl.textContent = black ? black.name : "黑方（等待）";
  whiteNameEl.textContent = white ? white.name : "白方（等待）";
  playersBar.textContent = players.map(p =>
    `${p.player === 1 ? "黑" : p.player === 2 ? "白" : "观"}: ${p.name}`
  ).join("  ·  ");
}

// 更新状态栏
function updateStatus() {
  if (winner) {
    statusEl.textContent = (winner === 1 ? "黑棋" : "白棋") + " 获胜！";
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

// 画棋盘
function drawBoard() {
  boardEl.innerHTML = "";
  let blackCount = 0, whiteCount = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      if (lastMove && lastMove.row === r && lastMove.col === c) cell.classList.add("last-move");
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
  panelBlack.classList.toggle("active", !winner && currentPlayer === 1);
  panelWhite.classList.toggle("active", !winner && currentPlayer === 2);
}

// 落子：发给服务器（服务器权威判定，这里不自己判断）
function sendMove(row, col) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (winner) return;
  if (myPlayer === 0) { showToast("观战模式下不能落子"); return; }
  if (currentPlayer !== myPlayer) { showToast("还没轮到你"); return; }
  if (board[row][col] !== 0) return;
  ws.send(JSON.stringify({ type: "move", row, col }));
}

// 独立提示条：不覆盖状态栏（状态栏长期显示"轮到你/等待对手"）
// type: "error" 红色醒目 / "info" 蓝色中性
let noticeTimer = null;
function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(noticeTimer);
  // 报错显示更久（4秒），系统消息 3 秒
  noticeTimer = setTimeout(() => {
    noticeEl.classList.add("hidden");
  }, type === "error" ? 4000 : 3000);
}
// 保留 showToast 别名，兼容之前的调用
function showToast(text) { showNotice(text, "error"); }

// ===== 按钮事件 =====
createBtn.addEventListener("click", () => {
  const room = randomRoom();
  connect(room);
});

joinBtn.addEventListener("click", () => {
  const room = roomInput.value.trim();
  if (!room) { lobbyMsg.textContent = "请输入房间号"; return; }
  connect(room);
});

copyRoomBtn.addEventListener("click", async () => {
  const room = roomLabel.textContent;
  try {
    await navigator.clipboard.writeText(room);
    copyRoomBtn.textContent = "已复制 ✓";
    setTimeout(() => { copyRoomBtn.textContent = "复制房间号"; }, 1500);
  } catch (e) {
    showToast("房间号: " + room);
  }
});

restartBtn.addEventListener("click", () => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "restart" }));
  }
});

soundToggleBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  soundToggleBtn.textContent = soundOn ? "音效：开" : "音效：关";
});

leaveBtn.addEventListener("click", () => {
  if (ws) ws.close();
  gameRoom.classList.add("hidden");
  lobby.classList.remove("hidden");
  lobbyMsg.textContent = "已离开房间";
});

// URL 带 ?room=xxxx 时自动填入
const params = new URLSearchParams(location.search);
if (params.get("room")) {
  roomInput.value = params.get("room");
}
