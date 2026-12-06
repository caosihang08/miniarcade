// 12 人贪吃蛇（snake）前端
//
// 服务端权威：位置、碰撞、吃食物、死亡、胜负全部由 worker/snake-room.js 判定。
// 这里只负责渲染与插值：收到头部坐标后自己维护身体链，按帧线性插值头部（不硬跳）。
// 规则常量（地图尺寸、方向）用动态 import 的 /snake-core.js（与 worker/snake-rules.js 逐字节相同）。
const el = (id) => document.getElementById(id);
let S = null;   // 规则引擎（boot 里动态 import 拿到）

// 12 人颜色池：按座位号分配，不按 id 哈希（相邻两蛇不会同色）
const COLORS = [
  "#ef4444", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#06b6d4",
  "#3b82f6", "#6366f1", "#a855f7", "#ec4899", "#84cc16", "#f43f5e"
];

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
const boardCanvas = el("board");
const rankList = el("rankList");
const myLenEl = el("myLen");
const aliveCountEl = el("aliveCount");
const matchLeftEl = el("matchLeft");
const boostBtn = el("boostBtn");
const startBtn = el("startBtn");
const restartBtn = el("restart");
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
const touchBar = el("touchBar");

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
      location.replace("auth.html?next=" + encodeURIComponent("snake.html" + location.search));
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

// ===== 对局状态 =====
let feed = null;
let myPlayer = 0;
let phase = "waiting";
let playersList = [];
let matchLeftMs = 0;
let matchLeftAt = 0;
let rematchBy = 0;
let winner = 0;
let practice = false;
let reason = "";
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true;
let ws = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;

// 客户端维护的蛇身链：{ id: { body:[[x,y],...], len, alive, boost, prevHead, head, lastAt } }
const snakes = new Map();
let food = new Map();          // "x,y" -> kind
let lastTick = 0;
let lastTickAt = 0;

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

function connect(roomId, name, mode) {
  currentRoom = roomId;
  currentName = name;
  manualLeave = false;
  wasKicked = false;
  pendingLeave = false;
  if (ws) { try { ws.close(); } catch (e) { /* 已关 */ } }

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`;
  ws = new WebSocket(url);
  let openedOnce = false;

  ws.onopen = () => {
    openedOnce = true;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("snakeRoom", { delay: 1000 });
  };

  ws.onmessage = (event) => {
    let data;
    try { data = JSON.parse(event.data); } catch (e) { return; }
    handleMessage(data);
  };

  ws.onclose = () => {
    if (manualLeave || wasKicked || pendingLeave) return;
    if (!openedOnce) {
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = "进入房间失败：房间可能已被回收（空房间约 1 分钟后释放），请重新建房或让房主重发邀请链接";
      if (new URLSearchParams(location.search).get("room")) location.replace("/?gone=1");
      return;
    }
    statusEl.textContent = "连接断开，正在重连…";
    scheduleReconnect();
  };

  ws.onerror = () => {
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
      snakes.clear();
      food = new Map();
      lastTick = 0;
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      if (feed) {
        feed.clear();
        feed.push("start", "新的一局开始：活到最后就赢");
      }
      break;
    case "snake_full":
      applyFull(data);
      break;
    case "snake":
      applyFrame(data);
      break;
    case "rank":
      renderRank(data.list || []);
      break;
    case "dead":
      onDead(data);
      break;
    case "over":
      applyOver(data);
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
    case "error":
      showNotice(data.text, "error");
      break;
  }
}

function applySnapshot(data) {
  phase = data.phase || phase;
  matchLeftMs = Number(data.matchLeftMs) || 0;
  matchLeftAt = Date.now();
  rematchBy = Number(data.rematchBy) || 0;
  winner = Number(data.winner) || 0;
  practice = !!data.practice;
  reason = data.reason || "";
  if (Array.isArray(data.players)) playersList = data.players;
  updatePlayersBar();
  updateStatus();
  updateControlsUI();
  updateRequestUI();
  updateSpectatorUI();
  updateResultVisibility();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

// 完整快照（重连用）：全量食物 + 每条蛇的完整身体
function applyFull(data) {
  food = new Map();
  for (const f of data.f || []) food.set(`${f[0]},${f[1]}`, f[2]);
  snakes.clear();
  for (const row of data.s || []) {
    const [id, x, y, len, alive, boost] = row;
    const body = (data.bodies && data.bodies[String(id)]) || [[x, y]];
    snakes.set(Number(id), { id: Number(id), body: body.map((c) => [c[0], c[1]]), len, alive: !!alive, boost: !!boost, prevHead: [x, y], head: [x, y], lastAt: Date.now() });
  }
  lastTick = Number(data.t) || 0;
  lastTickAt = Date.now();
}

// 一帧：头部坐标 + 长度 + 状态；食物只发增删；死亡蛇带完整身体
function applyFrame(data) {
  if (data.t <= lastTick) return;      // 丢弃旧帧
  lastTick = data.t;
  lastTickAt = Date.now();
  for (const row of data.s || []) {
    const [id, x, y, len, alive, boost] = row;
    let sn = snakes.get(Number(id));
    if (!sn) {
      sn = { id: Number(id), body: [[x, y]], len, alive: !!alive, boost: !!boost, prevHead: [x, y], head: [x, y], lastAt: Date.now() };
      snakes.set(Number(id), sn);
    }
    sn.prevHead = sn.head;
    sn.head = [x, y];
    sn.len = len;
    sn.alive = !!alive;
    sn.boost = !!boost;
    sn.lastAt = Date.now();
    // 身体链：把新头 push 进去，长度超出就砍尾
    sn.body.unshift([x, y]);
    while (sn.body.length > Math.max(1, len)) sn.body.pop();
  }
  for (const f of data.fa || []) food.set(`${f[0]},${f[1]}`, f[2] || 0);
  for (const f of data.fr || []) food.delete(`${f[0]},${f[1]}`);
  // 死亡的蛇：身体转食物（客户端画成食物）
  for (const d of data.d || []) {
    const [id, body] = d;
    for (const c of body || []) food.set(`${c[0]},${c[1]}`, 0);
    const sn = snakes.get(Number(id));
    if (sn) { sn.alive = false; sn.body = []; }
  }
}

function onDead(data) {
  const who = seatName(data.id);
  if (feed) {
    feed.push("snake_dead", data.killer ? `${who} 撞上了 ${seatName(data.killer)} 的身体` : `${who} 出局`);
  }
  if (Number(data.id) === Number(myPlayer)) {
    MiniArcadeSound.lose();
    showNotice("你已出局，转为观战", "info");
  } else {
    MiniArcadeSound.capture();
  }
}

function applyOver(data) {
  phase = "finished";
  winner = Number(data.winner) || 0;
  reason = data.reason || "";
  practice = !!data.practice;
  if (data.ranking && data.ranking.length) renderRank(data.ranking.map((r) => [r.id, r.rank, r.len, r.alive ? 1 : 0]));
  if (winner && winner === myPlayer) MiniArcadeSound.win();
  else MiniArcadeSound.resign();
  if (feed) {
    feed.push("snake_win", winner ? `${seatName(winner)} 存活到最后，获胜` : "本局结束");
  }
  updateStatus();
  updateControlsUI();
  updateResultVisibility();
}

function seatName(seat) {
  const p = playersList.find((x) => Number(x.player) === Number(seat));
  return (p && p.name) || `${seat} 号位`;
}

// ===== 渲染（Canvas + 插值）=====
function sizeCanvas() {
  const wrap = boardCanvas.parentElement;
  const cssW = Math.max(240, Math.min(wrap.clientWidth || 640, 900));
  const cell = cssW / (S ? S.COLS : 64);
  const cssH = cell * (S ? S.ROWS : 40);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  boardCanvas.style.width = cssW + "px";
  boardCanvas.style.height = cssH + "px";
  boardCanvas.width = Math.round(cssW * dpr);
  boardCanvas.height = Math.round(cssH * dpr);
  const ctx = boardCanvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, cell, cssW, cssH };
}

function draw() {
  if (!S) { requestAnimationFrame(draw); return; }
  const { ctx, cell, cssW, cssH } = sizeCanvas();
  ctx.fillStyle = "#0b1220";
  ctx.fillRect(0, 0, cssW, cssH);
  // 网格
  ctx.strokeStyle = "rgba(255,255,255,.05)";
  ctx.lineWidth = 1;
  for (let c = 1; c < S.COLS; c++) { ctx.beginPath(); ctx.moveTo(c * cell, 0); ctx.lineTo(c * cell, cssH); ctx.stroke(); }
  for (let r = 1; r < S.ROWS; r++) { ctx.beginPath(); ctx.moveTo(0, r * cell); ctx.lineTo(cssW, r * cell); ctx.stroke(); }
  // 食物
  for (const [key, kind] of food) {
    const [x, y] = key.split(",").map(Number);
    ctx.fillStyle = kind ? "#facc15" : "#f87171";
    ctx.beginPath();
    ctx.arc((x + 0.5) * cell, (y + 0.5) * cell, cell * (kind ? 0.42 : 0.3), 0, Math.PI * 2);
    ctx.fill();
  }
  // 蛇：头部按时间线性插值，身体按轨迹跟随
  const now = Date.now();
  for (const sn of snakes.values()) {
    if (!sn.alive || !sn.body.length) continue;
    const t = Math.max(0, Math.min(1, (now - sn.lastAt) / (S.TICK_MS || 100)));
    const hx = sn.prevHead[0] + (sn.head[0] - sn.prevHead[0]) * t;
    const hy = sn.prevHead[1] + (sn.head[1] - sn.prevHead[1]) * t;
    const color = COLORS[(sn.id - 1) % COLORS.length];
    ctx.fillStyle = color;
    for (let i = 1; i < sn.body.length; i++) {
      const [x, y] = sn.body[i];
      ctx.fillRect(x * cell + 1, y * cell + 1, cell - 2, cell - 2);
    }
    ctx.fillRect(hx * cell + 1, hy * cell + 1, cell - 2, cell - 2);
    if (sn.id === myPlayer) {
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.strokeRect(hx * cell + 1, hy * cell + 1, cell - 2, cell - 2);
    }
  }
  const left = Math.max(0, matchLeftMs - (now - matchLeftAt));
  const sec = Math.ceil(left / 1000);
  if (matchLeftEl) matchLeftEl.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  requestAnimationFrame(draw);
}

function renderRank(list) {
  if (!rankList) return;
  rankList.textContent = "";
  for (const row of list.slice(0, 5)) {
    const [id, rank, len, alive] = row;
    const li = document.createElement("li");
    li.className = "snake-rank-item" + (Number(id) === Number(myPlayer) ? " mine" : "");
    const dot = document.createElement("span");
    dot.className = "snake-dot";
    dot.style.background = COLORS[(Number(id) - 1) % COLORS.length];
    const name = document.createElement("span");
    name.textContent = `${rank}. ${seatName(id)}`;
    const lenEl = document.createElement("b");
    lenEl.textContent = String(len);
    li.append(dot, name, lenEl);
    if (!alive) li.classList.add("is-dead");
    rankList.appendChild(li);
  }
  let alive = 0;
  for (const sn of snakes.values()) if (sn.alive) alive++;
  if (aliveCountEl) aliveCountEl.textContent = String(alive);
  const me = snakes.get(Number(myPlayer));
  if (myLenEl) myLenEl.textContent = String(me ? me.len : 0);
}

function updateStatus() {
  if (phase === "waiting") {
    const seated = playersList.filter((p) => Number(p.player) > 0).length;
    statusEl.textContent = seated < 2 ? "至少两人（含电脑）才能开始" : "房主点「开始游戏」";
  } else if (phase === "playing") {
    statusEl.textContent = myPlayer === 0 ? "对局进行中（你在观战）" : "对局进行中：吃到食物变长，活到最后";
  } else {
    statusEl.textContent = "本局已结束";
  }
}

function updatePlayersBar() {
  if (!playersBar) return;
  playersBar.textContent = "";
  for (const p of playersList.filter((x) => Number(x.player) > 0)) {
    const chip = document.createElement("span");
    chip.className = "player-chip" + (Number(p.player) === Number(myPlayer) ? " mine" : "");
    chip.textContent = `${p.player} 号位 ${p.name}${p.isBot ? "（电脑）" : ""}`;
    playersBar.appendChild(chip);
  }
  const specs = playersList.filter((p) => Number(p.player) === 0).length;
  if (spectatorsBtn) spectatorsBtn.classList.toggle("hidden", specs === 0);
  if (spectatorsLabel) spectatorsLabel.textContent = `观战 ${specs} 人`;
}

function isHost() {
  return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid);
}

function updateControlsUI() {
  const seated = playersList.filter((p) => Number(p.player) > 0).length;
  if (startBtn) startBtn.classList.toggle("hidden", !(phase === "waiting" && isHost() && seated >= 2));
  if (restartBtn) restartBtn.classList.toggle("hidden", !(phase === "finished" && myPlayer > 0));
  if (boostBtn) boostBtn.disabled = !(phase === "playing" && myPlayer > 0);
}

function updateSpectatorUI() {
  if (!spectatorBar) return;
  const spectating = myPlayer === 0 && phase !== "waiting";
  spectatorBar.classList.toggle("hidden", !spectating);
  if (spectatorText) spectatorText.textContent = phase === "finished" ? "你正在观战" : "你正在观战（座位已满）";
  if (takeSeatBtn) takeSeatBtn.classList.toggle("hidden", phase === "playing");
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
  if (reason === "abort") {
    resultTitle.textContent = "本局作废";
    resultSub.textContent = "人不够了，本局不结算";
  } else if (winner && winner === myPlayer) {
    resultTitle.textContent = "你赢了";
    resultSub.textContent = "存活到最后" + (practice ? "（练习局，不计积分）" : "");
  } else {
    resultTitle.textContent = myPlayer === 0 ? "对局结束" : "你输了";
    resultSub.textContent = winner ? `${seatName(winner)} 存活到最后` : "";
  }
}

// ===== 输入：键盘 + 触屏按钮（客户端只发意图）=====
const KEY_DIR = {
  ArrowUp: 0, w: 0, W: 0,
  ArrowRight: 1, d: 1, D: 1,
  ArrowDown: 2, s: 2, S: 2,
  ArrowLeft: 3, a: 3, A: 3
};
document.addEventListener("keydown", (e) => {
  if (phase !== "playing" || myPlayer === 0) return;
  if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  if (e.key === " ") {
    e.preventDefault();
    send({ type: "boost", on: true });
    return;
  }
  const d = KEY_DIR[e.key];
  if (d === undefined) return;
  e.preventDefault();
  send({ type: "dir", d, seq: lastTick });
});
document.addEventListener("keyup", (e) => {
  if (e.key === " ") send({ type: "boost", on: false });
});

if (touchBar) {
  touchBar.querySelectorAll(".snake-btn[data-dir]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      send({ type: "dir", d: Number(btn.dataset.dir), seq: lastTick });
    });
  });
}
if (boostBtn) {
  boostBtn.addEventListener("pointerdown", () => send({ type: "boost", on: true }));
  boostBtn.addEventListener("pointerup", () => send({ type: "boost", on: false }));
  boostBtn.addEventListener("pointerleave", () => send({ type: "boost", on: false }));
}

// ===== 提示条 =====
let noticeTimer = null;
function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { noticeEl.classList.add("hidden"); }, type === "error" ? 4000 : 3000);
}

// ===== 大厅 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const isPublic = !el("publicRoom") || el("publicRoom").checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new?game=snake" + (isPublic ? "" : "&private=1"), { method: "POST" });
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
    if (data.game && data.game !== "snake") {
      lobbyMsg.textContent = "这个房间不是贪吃蛇，请到对应的游戏页进入";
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

if (startBtn) startBtn.addEventListener("click", () => send({ type: "start" }));
restartBtn.addEventListener("click", () => {
  if (rematchBy) return;
  send({ type: "rematch" });
  showNotice("已发出邀请，等对方同意", "info");
});
acceptRequestBtn.addEventListener("click", () => send({ type: "rematchAccept" }));
declineRequestBtn.addEventListener("click", () => send({ type: "rematchDecline" }));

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
function goProfile(uid) {
  if (uid) location.href = "profile.html?uid=" + encodeURIComponent(uid);
}

function renderSeatPanel() {
  if (!seatGrid) return;
  MiniArcadeRoomUI.seatGrid(seatGrid, {
    maxSeats: S ? S.MAX_SEATS : 12,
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
      : "12 个座位；空位点「＋电脑」可补人机（单机练习），观战席不限人数。";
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
  b.className = "bubble center";
  const who = document.createElement("span");
  who.className = "bubble-name";
  who.textContent = msg.name;
  const body = document.createElement("span");
  body.className = "bubble-body" + (msg.kind === "emoji" ? " bubble-emoji" : "");
  body.textContent = msg.kind === "emoji" ? msg.emoji : msg.text;
  b.append(who, body);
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
    empty: "开局后，金色食物、出局、吃鸡这些关键时刻会记在这里"
  });
}

const params = new URLSearchParams(location.search);
const inviteRoom = params.get("room");

(async () => {
  try {
    S = await import("/snake-core.js?v=20261206j");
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
    MiniArcadeGuide.maybeTour("snakeLobby", { delay: 700 });
  }
  window.addEventListener("resize", () => { /* 下一帧自动重算尺寸 */ });
  requestAnimationFrame(draw);
  window.__pageReady = "snake";
})();
