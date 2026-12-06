// 12 人贪吃蛇（snake）前端
//
// 服务端权威：位置、碰撞、吃食物、死亡、胜负全部由 worker/snake-room.js 判定。
// 这里只负责渲染与插值：收到头部坐标后自己维护身体链，按帧线性插值头部（不硬跳）。
// 规则常量（地图尺寸、方向）用动态 import 的 /snake-core.js（与 worker/snake-rules.js 逐字节相同）。
const el = (id) => document.getElementById(id);
let S = null;   // 规则引擎（boot 里动态 import 拿到）

// 12 款程序化皮肤：按座位号分配，不按 id 哈希（相邻两蛇不会撞色）。
// 每款 = 暗边 + 主色 + 高光三层描边；主色两两色相差异 ≥ 30°，分辨率无关、零请求、零版权。
const SKINS = [
  { main: "#ff5a3c", dark: "#8f1d10", light: "#ffd0ae" },  // lava
  { main: "#ff9f1c", dark: "#7a3d00", light: "#ffe0a8" },  // ember
  { main: "#ffd12e", dark: "#8a6a00", light: "#fff3bf" },  // gold
  { main: "#7ee14a", dark: "#2c6b13", light: "#e3ffc9" },  // lime
  { main: "#2fbf71", dark: "#0c5c33", light: "#c6ffe0" },  // emerald
  { main: "#1fc8c8", dark: "#075a5a", light: "#c2ffff" },  // teal
  { main: "#35b7f5", dark: "#0b5580", light: "#c9edff" },  // sky
  { main: "#4a6cf7", dark: "#16217a", light: "#c7d2ff" },  // cobalt
  { main: "#9a5cf5", dark: "#40177a", light: "#e2ceff" },  // violet
  { main: "#ec5cbf", dark: "#7a1050", light: "#ffd0ec" },  // magenta
  { main: "#f45b7d", dark: "#7d1130", light: "#ffd2dc" },  // rose
  { main: "#9aa8bd", dark: "#3b4454", light: "#e8eef7" }   // slate
];
// 12 人颜色池（皮肤主色）：按座位号分配，不按 id 哈希（相邻两蛇不会同色）
const COLORS = SKINS.map((s) => s.main);
const skinOf = (seat) => SKINS[(Number(seat) - 1) % SKINS.length];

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

// 客户端维护的蛇身链：{ id: { body:[[x,y],...], prevBody, len, alive, boost, prevHead, head, lastAt } }
const snakes = new Map();
let food = new Map();          // "x,y" -> kind
let lastTick = 0;
let lastTickAt = 0;

// ===== 渲染状态（全部缓存，绝不每帧重建）=====
const particles = [];          // 死亡粒子 { x, y, vx, vy, born, color }，上限 200
let canvasMeta = null;         // 画布像素尺寸缓存：尺寸没变就不重设 width/height（重设会清屏 + 重置 transform）
let ctx2d = null;              // getContext("2d") 只取一次
let bgGradient = null;         // 背景对角渐变（尺寸变了才重建）
let noisePattern = null;       // 预渲染噪点 pattern（只在 resize 时生成一次）
let haloCache = null;          // 食物光晕 radialGradient（按 kind 缓存 2 个）
// 画布上禁止浏览器手势：滑动转向时页面不要跟着滚
boardCanvas.style.touchAction = "none";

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

// 新建一条蛇的客户端状态。prevBody 必须给一份拷贝（等于当前身体），
// 否则第一帧插值会读到 undefined；body 与 prevBody 绝不能是同一个数组。
function makeSnake(id, body, len, alive, boost) {
  const head = body[0] || [0, 0];
  return {
    id: Number(id),
    body,
    prevBody: body.map((c) => [c[0], c[1]]),
    len,
    alive: !!alive,
    boost: !!boost,
    prevHead: [head[0], head[1]],
    head: [head[0], head[1]],
    lastAt: Date.now(),
    dirX: 0, dirY: -1,            // 头部朝向（画眼睛用），由身体相邻两格推出
    predictedDir: 0, predictedAt: 0,   // 本地预测：只动自己的头
    ghost: null,                  // 死亡后淡出用的残影
    ptsBuf: null, ptsLen: 0,      // 插值结果缓冲（复用，避免每帧新建数组）
    smBuf: null, smLen: 0,        // 平滑结果缓冲
    smBuf2: null                  // 长蛇（>120 段）拼接缓冲
  };
}

// 完整快照（重连用）：全量食物 + 每条蛇的完整身体
function applyFull(data) {
  food = new Map();
  for (const f of data.f || []) food.set(`${f[0]},${f[1]}`, f[2]);
  snakes.clear();
  for (const row of data.s || []) {
    const [id, x, y, len, alive, boost] = row;
    const body = ((data.bodies && data.bodies[String(id)]) || [[x, y]]).map((c) => [c[0], c[1]]);
    snakes.set(Number(id), makeSnake(id, body, len, alive, boost));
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
      sn = makeSnake(id, [[x, y]], len, alive, boost);
      snakes.set(Number(id), sn);
    }
    sn.prevHead = sn.head;
    sn.head = [x, y];
    sn.len = len;
    sn.alive = !!alive;
    sn.boost = !!boost;
    sn.lastAt = Date.now();
    // 身体链：旧数组直接留作 prevBody，新数组另建。
    // **绝不能**写成 sn.prevBody = sn.body 再 unshift —— 两个变量会指向同一个数组，
    // unshift 把 prevBody 一起改掉，插值永远等于「现在」，看起来完全没效果而且极难查。
    const prev = sn.body;
    sn.prevBody = prev;
    const next = new Array(prev.length + 1);
    next[0] = [x, y];
    for (let i = 1; i < next.length; i++) next[i] = prev[i - 1] || prev[prev.length - 1] || [x, y];
    while (next.length > Math.max(1, len)) next.pop();
    sn.body = next;
    // 头部朝向：身体相邻两格之差（长度 1 时沿用上一次的方向）
    if (next.length >= 2) {
      const dx = next[0][0] - next[1][0];
      const dy = next[0][1] - next[1][1];
      if (dx || dy) { sn.dirX = dx; sn.dirY = dy; }
    }
  }
  for (const f of data.fa || []) food.set(`${f[0]},${f[1]}`, f[2] || 0);
  for (const f of data.fr || []) food.delete(`${f[0]},${f[1]}`);
  // 死亡的蛇：身体转食物（客户端画成食物）+ 留一份残影做 200ms 淡出
  for (const d of data.d || []) {
    const [id, body] = d;
    for (const c of body || []) food.set(`${c[0]},${c[1]}`, 0);
    const sn = snakes.get(Number(id));
    if (sn) {
      sn.alive = false;
      sn.predictedAt = 0;              // 服务端判定死亡 → 立刻放弃本地预测
      sn.ghost = { pts: (body || sn.body).map((c) => [c[0], c[1]]), at: Date.now(), dirX: sn.dirX, dirY: sn.dirY };
      sn.body = [];
    }
  }
}

function onDead(data) {
  const who = seatName(data.id);
  if (feed) {
    feed.push("snake_dead", data.killer ? `${who} 撞上了 ${seatName(data.killer)} 的身体` : `${who} 出局`);
  }
  // 死亡特效：18 个粒子、随机方向、500ms 线性淡出；俯视视角不加重力
  const sn = snakes.get(Number(data.id));
  if (sn) spawnParticles(sn.head[0], sn.head[1], COLORS[(sn.id - 1) % COLORS.length]);
  if (Number(data.id) === Number(myPlayer)) {
    MiniArcadeSound.lose();
    showNotice("你已出局，转为观战", "info");
  } else {
    MiniArcadeSound.capture();
  }
}

// 粒子坐标用「格」，速度用「格/帧」（任务书：初速 cell*0.08）；绘制时按已过帧数外推
function spawnParticles(cx, cy, color) {
  for (let i = 0; i < 18; i++) {
    const a = Math.random() * Math.PI * 2;
    const v = 0.08 * (0.6 + Math.random() * 0.8);   // 格/帧
    particles.push({ x: cx + 0.5, y: cy + 0.5, vx: Math.cos(a) * v, vy: Math.sin(a) * v, born: Date.now(), color });
  }
  while (particles.length > 200) particles.shift();          // 上限 200：12 人同时暴毙也不爆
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

// ===== 渲染（Canvas + 全身插值 + 程序化皮肤）=====
// 坐标约定：规则里 (x, y) 是格子左上角；画的时候统一 +0.5 换成格子中心，
// 否则整条蛇会偏半格、与食物对不齐。
function sizeCanvas() {
  const wrap = boardCanvas.parentElement;
  const cols = S ? S.COLS : 64;
  const rows = S ? S.ROWS : 40;
  const vw = window.innerWidth || 800;
  const vh = window.innerHeight || 800;
  // 可用宽度：容器为 0（房间还隐藏着）时用视口；容器被内容撑开比视口宽时也以视口为准。
  // 旧写法 `wrap.clientWidth || 640` 在房间隐藏时会把画布算成 640px，
  // 手机上被容器裁掉一半（只剩中间一段可见），这是这次升级里顺手修掉的既有 bug。
  const wrapW = wrap.clientWidth || 0;
  const availW = Math.min(wrapW > 0 ? wrapW : vw - 24, vw - 24);
  let cssW = Math.max(240, Math.min(availW, 900));
  // 矮视口（横屏手机）按高度等比缩小，不让画布把页面撑出内滚动条
  const maxH = Math.max(200, vh - 160);
  const byHeight = maxH / rows * cols;
  if (cssW > byHeight) cssW = Math.max(160, byHeight);
  const cell = cssW / cols;
  const cssH = cell * rows;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  // 尺寸没变就复用：给 canvas 赋 width/height 会清空画布并重置上下文状态
  if (canvasMeta && canvasMeta.pxW === pxW && canvasMeta.pxH === pxH) {
    return { ctx: ctx2d, cell, cssW, cssH };
  }
  boardCanvas.style.width = cssW + "px";
  boardCanvas.style.height = cssH + "px";
  boardCanvas.width = pxW;
  boardCanvas.height = pxH;
  if (!ctx2d) ctx2d = boardCanvas.getContext("2d");
  ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  canvasMeta = { pxW, pxH, dpr };
  bgGradient = null;        // 尺寸变了才重建这些缓存
  noisePattern = null;
  haloCache = null;
  return { ctx: ctx2d, cell, cssW, cssH };
}

// 64×64 离屏噪点：只在 resize 时生成一次（每帧重新生成是最常见的性能自杀）
function buildNoisePattern(ctx) {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const g = c.getContext("2d");
  g.fillStyle = "rgba(255,255,255,.03)";
  for (let i = 0; i < 260; i++) g.fillRect((Math.random() * 64) | 0, (Math.random() * 64) | 0, 1, 1);
  return ctx.createPattern(c, "repeat");
}

// 背景：对角渐变 + 预渲染噪点；参考线改成每 4 格一条极淡的（每格一条正是「像素感」的来源）
function drawBackground(ctx, cssW, cssH, cell) {
  if (!bgGradient) {
    bgGradient = ctx.createLinearGradient(0, 0, cssW, cssH);
    bgGradient.addColorStop(0, "#0a0f1c");
    bgGradient.addColorStop(1, "#111a2e");
  }
  ctx.fillStyle = bgGradient;
  ctx.fillRect(0, 0, cssW, cssH);
  if (!noisePattern) noisePattern = buildNoisePattern(ctx);
  ctx.fillStyle = noisePattern;
  ctx.fillRect(0, 0, cssW, cssH);
  ctx.strokeStyle = "rgba(255,255,255,.03)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 4; c < S.COLS; c += 4) { ctx.moveTo(c * cell, 0); ctx.lineTo(c * cell, cssH); }
  for (let r = 4; r < S.ROWS; r += 4) { ctx.moveTo(0, r * cell); ctx.lineTo(cssW, r * cell); }
  ctx.stroke();
}

// 食物：普通 / 金色（金色带呼吸缩放）；光晕用按 kind 缓存的 radialGradient（只建 2 个，绝不每帧建）
const FOOD_STYLE = [
  { color: "#ff6b6b", r: 0.26, halo: 0.55 },   // 普通
  { color: "#ffd12e", r: 0.32, halo: 0.85 }    // 金色
];
function drawFood(ctx, cell, now) {
  if (!haloCache) haloCache = [null, null];
  for (let kind = 0; kind < 2; kind++) {
    if (haloCache[kind]) continue;
    const st = FOOD_STYLE[kind];
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, cell * st.halo);
    g.addColorStop(0, st.color);
    g.addColorStop(1, "rgba(0,0,0,0)");
    haloCache[kind] = g;
  }
  for (const [key, kind] of food) {
    const comma = key.indexOf(",");
    const x = Number(key.slice(0, comma));
    const y = Number(key.slice(comma + 1));
    const k = kind ? 1 : 0;
    const st = FOOD_STYLE[k];
    const breathe = k ? 1 + 0.08 * Math.sin(now / 300) : 1;
    ctx.save();
    ctx.translate((x + 0.5) * cell, (y + 0.5) * cell);
    ctx.fillStyle = haloCache[k];
    ctx.beginPath();
    ctx.arc(0, 0, cell * st.halo * breathe, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = st.color;
    ctx.beginPath();
    ctx.arc(0, 0, cell * st.r * breathe, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

// 全身插值：同索引 lerp，长度不一致时短的一侧用边界值兜底。
// 结果写进 sn.ptsBuf（复用），点数记在 sn.ptsLen —— 避免每帧新建几百个小数组。
function lerpBody(sn, t) {
  const cur = sn.body;
  const prev = sn.prevBody || sn.body;
  const n = cur.length;
  let out = sn.ptsBuf;
  if (!out || out.length < n) out = sn.ptsBuf = new Array(Math.max(n, 64));
  for (let i = 0; i < n; i++) {
    const a = prev[i] || prev[prev.length - 1] || cur[i];
    const b = cur[i];
    let p = out[i];
    if (!p) p = out[i] = [0, 0];
    p[0] = a[0] + (b[0] - a[0]) * t;
    p[1] = a[1] + (b[1] - a[1]) * t;
  }
  sn.ptsLen = n;
  return out;
}

// Chaikin 一次细分：把 90° 直角变圆润。任务书要求只做 1 次（再迭代收益为零、点数翻倍）。
function chaikinOnce(sn, pts, n) {
  if (n < 3) { sn.smLen = n; return pts; }
  const need = (n - 1) * 2 + 2;
  let out = sn.smBuf;
  if (!out || out.length < need) out = sn.smBuf = new Array(Math.max(need, 128));
  let m = 0;
  let p = out[0];
  if (!p) p = out[0] = [0, 0];
  p[0] = pts[0][0]; p[1] = pts[0][1];
  m = 1;
  for (let i = 0; i < n - 1; i++) {
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    let a = out[m];
    if (!a) a = out[m] = [0, 0];
    a[0] = p1[0] + dx * 0.25; a[1] = p1[1] + dy * 0.25;
    m++;
    let b = out[m];
    if (!b) b = out[m] = [0, 0];
    b[0] = p1[0] + dx * 0.75; b[1] = p1[1] + dy * 0.75;
    m++;
  }
  let z = out[m];
  if (!z) z = out[m] = [0, 0];
  z[0] = pts[n - 1][0]; z[1] = pts[n - 1][1];
  m++;
  sn.smLen = m;
  return out;
}

// 长蛇（> 120 段）只平滑前 80 段，其余直接 lineTo —— 远端看不清，省一半开销
function smoothBody(sn, pts, n) {
  if (n <= 120) return chaikinOnce(sn, pts, n);
  const head = chaikinOnce(sn, pts, 81);
  const headLen = sn.smLen;
  const need = headLen + (n - 81);
  let out = sn.smBuf2;
  if (!out || out.length < need) out = sn.smBuf2 = new Array(Math.max(need, 256));
  for (let i = 0; i < headLen; i++) {
    let p = out[i];
    if (!p) p = out[i] = [0, 0];
    p[0] = head[i][0]; p[1] = head[i][1];
  }
  for (let i = 81; i < n; i++) {
    let p = out[headLen + i - 81];
    if (!p) p = out[headLen + i - 81] = [0, 0];
    p[0] = pts[i][0]; p[1] = pts[i][1];
  }
  sn.smLen = need;
  return out;
}

// 蛇身：沿路径一次 stroke（不是逐段方块）。三层描边 = 暗边 → 主色 → 高光。
function drawSnake(ctx, cell, pts, n, skin, opts) {
  if (n < 1) return;
  const path = new Path2D();
  path.moveTo((pts[0][0] + 0.5) * cell, (pts[0][1] + 0.5) * cell);
  for (let i = 1; i < n; i++) path.lineTo((pts[i][0] + 0.5) * cell, (pts[i][1] + 0.5) * cell);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const bodyW = Math.max(cell * 0.68, 4);          // 手机上 cell 只有 6–8px，线宽不能低于 4px
  const edgeW = Math.max(cell * 0.86, bodyW + 2);
  if (opts.mine) {
    ctx.lineWidth = Math.max(cell * 0.94, edgeW + 2);   // 自己的蛇：最底层一圈白色外描边
    ctx.strokeStyle = "#ffffff";
    ctx.stroke(path);
  }
  ctx.lineWidth = edgeW;
  ctx.strokeStyle = skin.dark;
  ctx.stroke(path);
  ctx.lineWidth = bodyW;
  ctx.strokeStyle = skin.main;
  ctx.stroke(path);
  if (opts.boost) {                                // 加速：沿路径的虚线高光
    const alpha = ctx.globalAlpha;
    ctx.setLineDash([cell * 0.6, cell * 0.6]);
    ctx.lineWidth = Math.max(2, cell * 0.16);
    ctx.strokeStyle = skin.light;
    ctx.globalAlpha = alpha * 0.7;
    ctx.stroke(path);
    ctx.globalAlpha = alpha;
    ctx.setLineDash([]);
  }
  drawHighlight(ctx, cell, pts, n, skin);
}

// 高光：只画前 65% 的子路径，alpha 从 0.85 线性降到 0 —— 亮区集中在前段，立体感来自这里。
// 每条蛇每帧只建 1 个线性渐变（12 蛇 12 个，可接受）；不要逐段建。
function drawHighlight(ctx, cell, pts, n, skin) {
  if (n < 2) return;
  const cut = Math.max(2, Math.min(n, Math.floor(n * 0.65)));
  ctx.beginPath();
  ctx.moveTo((pts[0][0] + 0.5) * cell, (pts[0][1] + 0.5) * cell);
  for (let i = 1; i < cut; i++) ctx.lineTo((pts[i][0] + 0.5) * cell, (pts[i][1] + 0.5) * cell);
  ctx.lineCap = "round";
  ctx.lineWidth = Math.max(3, cell * 0.2);
  const g = ctx.createLinearGradient(
    (pts[0][0] + 0.5) * cell, (pts[0][1] + 0.5) * cell,
    (pts[cut - 1][0] + 0.5) * cell, (pts[cut - 1][1] + 0.5) * cell
  );
  g.addColorStop(0, skin.light);
  g.addColorStop(1, "rgba(255,255,255,0)");
  const alpha = ctx.globalAlpha;
  ctx.strokeStyle = g;
  ctx.globalAlpha = alpha * 0.85;
  ctx.stroke();
  ctx.globalAlpha = alpha;
}

// 头部：圆 + 两只眼睛（白底 + 黑瞳孔，瞳孔朝前进方向偏一点）；死亡时眼睛变 ×
function drawHead(ctx, cell, hx, hy, dirX, dirY, skin, alive) {
  const cx = (hx + 0.5) * cell;
  const cy = (hy + 0.5) * cell;
  const r = cell * 0.5;
  ctx.fillStyle = skin.main;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = skin.dark;
  ctx.lineWidth = Math.max(1.5, cell * 0.1);
  ctx.stroke();
  const len = Math.hypot(dirX, dirY) || 1;
  const ux = dirX / len;
  const uy = dirY / len;
  const px = -uy;                                  // 垂直于前进方向
  const py = ux;
  const off = cell * 0.2;
  const side = cell * 0.2;
  if (!alive) {
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = Math.max(1.5, cell * 0.09);
    ctx.lineCap = "round";
    const d = cell * 0.14;
    for (const s of [-1, 1]) {
      const ex = cx + ux * off + px * side * s;
      const ey = cy + uy * off + py * side * s;
      ctx.beginPath();
      ctx.moveTo(ex - d, ey - d); ctx.lineTo(ex + d, ey + d);
      ctx.moveTo(ex - d, ey + d); ctx.lineTo(ex + d, ey - d);
      ctx.stroke();
    }
    return;
  }
  for (const s of [-1, 1]) {
    const ex = cx + ux * off + px * side * s;
    const ey = cy + uy * off + py * side * s;
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(ex, ey, cell * 0.15, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#111827";
    ctx.beginPath();
    ctx.arc(ex + ux * cell * 0.04, ey + uy * cell * 0.04, cell * 0.075, 0, Math.PI * 2);
    ctx.fill();
  }
}

// 死亡残影：200ms 线性淡出后移除，不要瞬间消失
function drawGhost(ctx, cell, sn, now) {
  const g = sn.ghost;
  if (!g) return;
  const age = now - g.at;
  if (age >= 200) { sn.ghost = null; return; }
  const pts = g.pts;
  if (!pts || !pts.length) { sn.ghost = null; return; }
  const skin = skinOf(sn.id);
  ctx.globalAlpha = 1 - age / 200;
  if (pts.length >= 2) drawSnake(ctx, cell, pts, pts.length, skin, { mine: false, boost: false });
  drawHead(ctx, cell, pts[0][0], pts[0][1], g.dirX, g.dirY, skin, false);
  ctx.globalAlpha = 1;
}

function drawParticles(ctx, cell, now) {
  for (let i = particles.length - 1; i >= 0; i--) {
    const p = particles[i];
    const age = now - p.born;
    if (age >= 500) { particles.splice(i, 1); continue; }
    const k = age / 16.67;                          // 已经过了多少帧（速度是「格/帧」）
    ctx.globalAlpha = 1 - age / 500;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    // 手机上 cell 只有 5–6px，粒子半径给个下限，否则小到看不见
    ctx.arc((p.x + p.vx * k) * cell, (p.y + p.vy * k) * cell, Math.max(2.2, cell * 0.18), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function draw() {
  if (!S) { requestAnimationFrame(draw); return; }
  const { ctx, cell, cssW, cssH } = sizeCanvas();
  const now = Date.now();
  drawBackground(ctx, cssW, cssH, cell);
  drawFood(ctx, cell, now);
  // 观战者每 3 帧才收一次：插值周期要跟着变，否则看起来慢 3 倍
  const interval = (S.TICK_MS || 100) * (myPlayer === 0 ? 3 : 1);
  const maxX = S.COLS - 1;
  const maxY = S.ROWS - 1;
  for (const sn of snakes.values()) {
    if (sn.ghost) drawGhost(ctx, cell, sn, now);
    if (!sn.alive || !sn.body.length) continue;
    // 轻微超调（最多 1.25）：网络慢于 tick 时不会「每 tick 末尾停顿一下」
    const t = Math.max(0, Math.min(1.25, (now - sn.lastAt) / interval));
    const pts = lerpBody(sn, t);
    const n = sn.ptsLen;
    // 本地预测：只动自己的头，偏移最多 0.35 格，80ms 内线性回落到 0
    if (sn.id === myPlayer && sn.predictedAt) {
      const e = now - sn.predictedAt;
      if (e >= 80) sn.predictedAt = 0;
      else {
        const w = e < 16 ? e / 16 : 1 - (e - 16) / 64;
        const d = sn.predictedDir;
        pts[0][0] += (d === 1 ? 1 : d === 3 ? -1 : 0) * 0.35 * w;
        pts[0][1] += (d === 2 ? 1 : d === 0 ? -1 : 0) * 0.35 * w;
      }
    }
    for (let i = 0; i < n; i++) {                   // clamp 坐标：超调不能把蛇画出棋盘
      const p = pts[i];
      if (p[0] < 0) p[0] = 0; else if (p[0] > maxX) p[0] = maxX;
      if (p[1] < 0) p[1] = 0; else if (p[1] > maxY) p[1] = maxY;
    }
    const smooth = smoothBody(sn, pts, n);
    const skin = skinOf(sn.id);
    drawSnake(ctx, cell, smooth, sn.smLen, skin, { mine: sn.id === myPlayer, boost: sn.boost });
    drawHead(ctx, cell, smooth[0][0], smooth[0][1], sn.dirX, sn.dirY, skin, true);
  }
  drawParticles(ctx, cell, now);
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
// 本地预测：按下方向键立刻在本地把头部朝新方向预演一小段，不等服务端回包（消除操作延迟感）。
// 边界：只预测自己的头；偏移最多 0.35 格；80ms 内线性回落；服务端判定死亡时立刻放弃。
function predictDir(d) {
  const me = snakes.get(Number(myPlayer));
  if (!me || !me.alive) return;
  me.predictedDir = Number(d);
  me.predictedAt = Date.now();
}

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
  predictDir(d);
  send({ type: "dir", d, seq: lastTick });
});
document.addEventListener("keyup", (e) => {
  if (e.key === " ") send({ type: "boost", on: false });
});

if (touchBar) {
  touchBar.querySelectorAll(".snake-btn[data-dir]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      predictDir(Number(btn.dataset.dir));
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
    S = await import("/snake-core.js?v=20261206k");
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
