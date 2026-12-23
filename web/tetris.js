// 俄罗斯方块对战（tetris）前端
//
// 服务端权威：移动 / 旋转 / 消行 / 垃圾行 / 顶出 / 胜负全部由 worker/tetris-room.js 判定，
// 这里只把快照画出来、把「我想怎么动」发出去（客户端只发意图，绝不上报结果）。
// 规则引擎用动态 import 加载 web/tetris-core.js —— 它与 worker/tetris-rules.js 逐字节相同
// （tests 里有 MD5 守卫），前端不另写一份规则，回放也用同一个引擎重演。
const el = (id) => document.getElementById(id);
let T = null;   // 规则引擎（boot 里动态 import 拿到）
const COLORS = {
  1: "#22d3ee", 2: "#facc15", 3: "#c084fc", 4: "#4ade80",
  5: "#f87171", 6: "#60a5fa", 7: "#fb923c", 8: "#6b7280"
};
const DPR = () => Math.min(2, window.devicePixelRatio || 1);

if (window.MiniArcadeOdds) MiniArcadeOdds.setLabels({ 1: "1 号位", 2: "2 号位" });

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
const holdCanvas = el("holdCanvas");
const nextCanvas = el("nextCanvas");
const foeCanvas = el("foeCanvas");
const foeTitle = el("foeTitle");
const foeLinesEl = el("foeLines");
const myLinesEl = el("myLines");
const myComboEl = el("myCombo");
const matchLeftEl = el("matchLeft");
const garbageCountEl = el("garbageCount");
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
const touchBar = el("touchBar");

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
      location.replace("auth.html?next=" + encodeURIComponent("tetris.html" + location.search));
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
let feedSeeded = false;
let myPlayer = 0;
let phase = "waiting";
let actSeq = 0;
let winner = 0;
let resultReason = "";
let gameId = "";
let rematchBy = 0;
let playersList = [];
let me = null;            // 我的完整盘面
let foe = null;           // 对手摘要
let both = null;          // 观战时两边摘要
let matchLeftMs = 0;
let matchLeftAt = 0;
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true;
let ws = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;
let resignArmed = false;
let resignTimer = null;

// 本地预测：只预测「自己的块按重力往下掉」，绝不预测碰撞结果与别人的盘面
let localCur = null;
let localDropAt = 0;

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

// ===== 操作队列：全量本地即时预测（含硬降/存块）+ 滑动窗口管线（最多 4 条在途）=====
const opQueue = [];
const MAX_IN_FLIGHT = 4;
let inFlightCount = 0;
let nextSendSeq = 0;
let barrierInFlight = false;
let inFlightTimer = null;
let predBoard = null;
let predQueue = null;
let predHold = null;
let predHoldUsed = false;
let predLockSounds = 0;
let boardDirty = true;
let cachedBoardW = 0;

if (typeof ResizeObserver === "function" && boardCanvas && boardCanvas.parentElement) {
  new ResizeObserver(() => { cachedBoardW = 0; boardDirty = true; }).observe(boardCanvas.parentElement);
}
window.addEventListener("resize", () => { cachedBoardW = 0; boardDirty = true; });

function syncPredFromMe() {
  if (me && me.board) {
    predBoard = T.cloneBoard(me.board);
    predQueue = Array.isArray(me.queue) ? me.queue.slice() : [];
    predHold = me.hold || null;
    predHoldUsed = !!me.holdUsed;
    localCur = me.cur ? { ...me.cur } : null;
    localDropAt = Date.now();
  } else {
    predBoard = null;
    predQueue = null;
    predHold = null;
    predHoldUsed = false;
    localCur = null;
  }
  boardDirty = true;
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function predictLocalOp(type, extra) {
  const b = predBoard || (me && me.board);
  if (!b || !localCur) return true;
  if (type === "move") {
    const m = T.tryMove(b, localCur, Number(extra && extra.dir) < 0 ? -1 : 1, 0);
    if (m) { localCur = m; boardDirty = true; renderBoard(); }
    return true;
  }
  if (type === "rotate") {
    const r = T.tryRotate(b, localCur, Number(extra && extra.dir) < 0 ? -1 : 1);
    if (r) { localCur = r; boardDirty = true; renderBoard(); }
    return true;
  }
  if (type === "softdrop") {
    const m = T.tryMove(b, localCur, 0, 1);
    if (m) { localCur = m; localDropAt = Date.now(); boardDirty = true; renderBoard(); }
    return true;
  }
  if (type === "harddrop") {
    const d = T.hardDrop(b, localCur);
    const locked = T.lockPiece(b, d.cur);
    const cleared = T.clearLines(locked);
    predBoard = cleared.board;
    predHoldUsed = false;
    const nextType = predQueue && predQueue.length ? predQueue.shift() : null;
    localCur = nextType && !T.isTopOut(predBoard, nextType) ? T.spawnPiece(predBoard, nextType) : null;
    localDropAt = Date.now();
    predLockSounds++;
    if (cleared.cleared >= 4) MiniArcadeSound.count();
    else if (cleared.cleared > 0) MiniArcadeSound.take();
    else MiniArcadeSound.stone(1);
    // 待落垃圾行会在本次锁定时抬升盘面（洞口随机由服务端决定）：加屏障等服务端回包再发下一块操作，避免误操作
    if (me && me.pending > 0 && cleared.cleared === 0) barrierInFlight = true;
    boardDirty = true;
    renderBoard();
    renderSide();
    return true;
  }
  if (type === "hold") {
    if (predHoldUsed) {
      showNotice("这一块已经存过了，落地后才能再存", "error");
      return false;
    }
    const swap = predHold;
    const nextType = swap || (predQueue && predQueue.length ? predQueue.shift() : null);
    if (!nextType) return true;
    predHold = localCur.type;
    predHoldUsed = true;
    localCur = T.isTopOut(b, nextType) ? null : T.spawnPiece(b, nextType);
    localDropAt = Date.now();
    boardDirty = true;
    renderBoard();
    renderSide();
    return true;
  }
  return true;
}

function enqueueOp(type, extra) {
  if (phase !== "playing" || myPlayer === 0) return;
  if (opQueue.length >= 8) return;            // 队列满时不再提前预测，避免本地与服务端队列错位
  if (!predictLocalOp(type, extra)) return;
  const payload = { type, ...(extra || {}) };
  opQueue.push(payload);
  pumpOps();
}

let joinedRoomId = "";

function resetOpPipeline(seq) {
  opQueue.length = 0;
  inFlightCount = 0;
  barrierInFlight = false;
  nextSendSeq = seq;
  predLockSounds = 0;
  clearTimeout(inFlightTimer);
  inFlightTimer = null;
}

function pumpOps() {
  if (!opQueue.length) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (inFlightCount === 0) {
    nextSendSeq = actSeq;
    barrierInFlight = false;
  }
  let sent = false;
  while (opQueue.length && inFlightCount < MAX_IN_FLIGHT && !barrierInFlight) {
    const op = opQueue.shift();
    const sendSeq = nextSendSeq++;
    inFlightCount++;
    // 只有本地预测队列见底时才设屏障；平时硬降/存块后可立刻连打下一块，彻底消除停顿
    if ((op.type === "harddrop" || op.type === "hold") && (!predQueue || !predQueue.length)) {
      barrierInFlight = true;
    }
    send(sendSeq === actSeq ? { ...op, seq: actSeq } : { ...op, seq: sendSeq });
    sent = true;
  }
  if (sent) {
    clearTimeout(inFlightTimer);
    inFlightTimer = setTimeout(() => {
      inFlightCount = 0;
      barrierInFlight = false;
      nextSendSeq = actSeq;
      predLockSounds = 0;
      syncPredFromMe();
      renderAll();
      pumpOps();
    }, 700);
  }
}

// ===== 连接房间 =====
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
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "tetris");

  sock.onopen = () => {
    if (sock !== ws) return;
    joinedRoomId = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("tetrisRoom", { delay: 1000 });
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
      resetOpPipeline(0);
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      if (feed) {
        feed.clear();
        feed.push("start", "新的一局开始：消行把垃圾送给对手");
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
    case "locked":
      onLocked(data);
      break;
    case "garbage_in":
      onGarbage(data);
      break;
    case "result":
      applyResult(data);
      break;
    case "rematchRequest":
      rematchBy = data.by;
      showNotice(`${data.name || "对方"} 想再来一局`, "info");
      updateRequestUI();
      break;
    case "rematchDeclined":
      rematchBy = 0;
      showNotice("对方拒绝了再来一局", "info");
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
    case "odds":
      if (window.MiniArcadeOdds) MiniArcadeOdds.onMessage(data);
      break;
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "error":
      showNotice(data.text, "error");
      resetOpPipeline(actSeq);
      syncPredFromMe();
      renderAll();
      break;
  }
}

let roomRules = { startLevel: 0 };

function applySnapshot(data) {
  const prevActSeq = actSeq;
  const prevBoardRows = me && me.board ? JSON.stringify(me.board) : "";
  phase = data.phase || phase;
  if (data.rules && typeof data.rules === "object") roomRules = data.rules;
  actSeq = Number(data.actSeq) || 0;
  winner = Number(data.winner) || 0;
  resultReason = data.reason || "";
  rematchBy = Number(data.rematchBy) || 0;
  me = data.me || null;
  foe = data.foe || null;
  both = data.both || null;
  matchLeftMs = Number(data.matchLeftMs) || 0;
  matchLeftAt = Date.now();
  if (data.gameId) gameId = data.gameId;
  if (Array.isArray(data.players)) playersList = data.players;
  if (phase !== "playing") {
    resetOpPipeline(actSeq);
  } else if (inFlightCount > 0) {
    if (actSeq >= nextSendSeq) {
      inFlightCount = 0;
      barrierInFlight = false;
      nextSendSeq = actSeq;
      clearTimeout(inFlightTimer);
      inFlightTimer = null;
    } else if (actSeq > prevActSeq) {
      inFlightCount = Math.max(0, nextSendSeq - actSeq);
    }
  } else {
    nextSendSeq = actSeq;
  }
  const serverBoardChanged = actSeq === prevActSeq && me && me.board && JSON.stringify(me.board) !== prevBoardRows;
  if (inFlightCount === 0 || !predBoard || !localCur || phase !== "playing" || serverBoardChanged) {
    syncPredFromMe();
  } else {
    boardDirty = true;
  }
  pumpOps();
  updatePlayersBar();
  updateStatus();
  updateControlsUI();
  updateRequestUI();
  updateSpectatorUI();
  updateResultVisibility();
  renderAll();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
}

function seatName(seat) {
  const p = playersList.find((x) => Number(x.player) === Number(seat));
  return (p && p.name) || `${seat} 号位`;
}

function onLocked(data) {
  const who = seatName(data.seat);
  const mine = Number(data.seat) === Number(myPlayer);
  const alreadySounded = mine && predLockSounds > 0;
  if (alreadySounded) predLockSounds--;
  if (data.lines > 0) {
    if (!alreadySounded) {
      if (data.lines >= 4) MiniArcadeSound.count();
      else MiniArcadeSound.take();
    }
    const bits = [`${who} ${data.tspin ? "T-Spin " : ""}消 ${data.lines} 行`];
    if (data.attack > 0) bits.push(`送出 ${data.attack} 行`);
    if (data.combo > 0) bits.push(`${data.combo + 1} 连击`);
    if (data.b2b) bits.push("B2B");
    if (feed) feed.push("tetris_clear", bits.join("，"));
    if (data.pc && feed) feed.push("tetris_pc", `${who} 全消！`);
  } else if (mine && !alreadySounded) {
    MiniArcadeSound.stone(1);
  }
}

function onGarbage(data) {
  const who = seatName(data.seat);
  if (feed) {
    feed.push("tetris_garbage", data.landed
      ? `${who} 盘底落下 ${data.n} 行垃圾`
      : `${who} 收到 ${data.n} 行垃圾`);
  }
}

function applyResult(data) {
  winner = Number(data.winner) || 0;
  resultReason = data.reason || "";
  if (data.gameId) gameId = data.gameId;
  phase = "finished";
  resetOpPipeline(actSeq);
  if (winner === 0) MiniArcadeSound.resign();
  else if (winner === myPlayer) MiniArcadeSound.win();
  else MiniArcadeSound.lose();
  if (feed) {
    if (winner === 0) feed.push("draw", "时间到：双方消行数相同，判平局");
    else if (resultReason === "ko") feed.push("tetris_ko", `${seatName(winner === 1 ? 2 : 1)} 被顶出，${seatName(winner)} 获胜`);
    else if (resultReason === "resign") feed.push("resign", `${seatName(winner === 1 ? 2 : 1)} 认输，${seatName(winner)} 获胜`);
    else if (resultReason === "leave") feed.push("resign", `${seatName(winner === 1 ? 2 : 1)} 离席，${seatName(winner)} 获胜`);
    else feed.push("win", `时间到：${seatName(winner)} 消行更多，获胜`);
  }
  updateStatus();
  updateControlsUI();
  updateResultVisibility();
  renderAll();
}

// ===== 渲染 =====
function renderAll() {
  renderBoard();
  renderSide();
  renderFoe();
  updateStats();
}

function sizeCanvas(canvas, cssW, cssH) {
  const dpr = DPR();
  const pxW = Math.round(cssW * dpr);
  const pxH = Math.round(cssH * dpr);
  if (canvas._pxW === pxW && canvas._pxH === pxH && canvas._dpr === dpr && canvas._ctx) {
    return canvas._ctx;
  }
  canvas.style.width = cssW + "px";
  canvas.style.height = cssH + "px";
  canvas.width = pxW;
  canvas.height = pxH;
  const ctx = canvas._ctx || canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  canvas._pxW = pxW;
  canvas._pxH = pxH;
  canvas._dpr = dpr;
  canvas._ctx = ctx;
  return ctx;
}

function drawPiece(ctx, type, rot, x, y, cell, alpha) {
  const cells = T.SHAPES[type][((rot % 4) + 4) % 4];
  ctx.globalAlpha = alpha === undefined ? 1 : alpha;
  ctx.fillStyle = COLORS[T.TYPE_ID[type]] || "#9ca3af";
  for (const [dy, dx] of cells) {
    ctx.fillRect((x + dx) * cell + 1, (y + dy) * cell + 1, cell - 2, cell - 2);
  }
  ctx.globalAlpha = 1;
}

function renderBoard() {
  boardDirty = false;
  if (!cachedBoardW) {
    const wrap = boardCanvas.parentElement;
    cachedBoardW = Math.max(160, Math.min((wrap && wrap.clientWidth) || 260, 320));
  }
  const cssW = cachedBoardW;
  const cell = cssW / T.COLS;
  const cssH = cell * (T.ROWS - T.HIDDEN_ROWS);
  const ctx = sizeCanvas(boardCanvas, cssW, cssH);
  ctx.fillStyle = "#0b1220";
  ctx.fillRect(0, 0, cssW, cssH);

  const board = (phase === "playing" && predBoard) || (me && me.board) || null;
  if (board) {
    for (let r = T.HIDDEN_ROWS; r < T.ROWS; r++) {
      for (let c = 0; c < T.COLS; c++) {
        const v = board[r][c];
        if (!v) continue;
        ctx.fillStyle = COLORS[v] || "#9ca3af";
        ctx.fillRect(c * cell + 1, (r - T.HIDDEN_ROWS) * cell + 1, cell - 2, cell - 2);
      }
    }
  }
  // 网格线合并为单次 stroke（省掉 28 次 GPU 路径提交）
  ctx.strokeStyle = "rgba(255,255,255,.06)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let c = 1; c < T.COLS; c++) {
    ctx.moveTo(c * cell, 0);
    ctx.lineTo(c * cell, cssH);
  }
  for (let r = 1; r < T.ROWS - T.HIDDEN_ROWS; r++) {
    ctx.moveTo(0, r * cell);
    ctx.lineTo(cssW, r * cell);
  }
  ctx.stroke();
  // 当前块（本地预测）+ 落点预览
  if (board && localCur && phase === "playing") {
    const ghost = T.hardDrop(board, localCur).cur;
    drawPiece(ctx, ghost.type, ghost.rot, ghost.x, ghost.y - T.HIDDEN_ROWS, cell, 0.25);
    drawPiece(ctx, localCur.type, localCur.rot, localCur.x, localCur.y - T.HIDDEN_ROWS, cell, 1);
  }
}

function drawPreviewPiece(ctx, type, boxW, boxH, offsetY, maxCell, alpha) {
  const cells = T.SHAPES[type] && T.SHAPES[type][0];
  if (!cells) return;
  let minX = 99, maxX = -99, minY = 99, maxY = -99;
  for (const [dy, dx] of cells) {
    if (dx < minX) minX = dx;
    if (dx > maxX) maxX = dx;
    if (dy < minY) minY = dy;
    if (dy > maxY) maxY = dy;
  }
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const cell = Math.max(6, Math.min(maxCell, Math.floor((boxW - 8) / w), Math.floor((boxH - 6) / h)));
  const ox = Math.floor((boxW - w * cell) / 2) - minX * cell;
  const oy = offsetY + Math.floor((boxH - h * cell) / 2) - minY * cell;
  ctx.globalAlpha = alpha === undefined ? 1 : alpha;
  ctx.fillStyle = COLORS[T.TYPE_ID[type]] || "#9ca3af";
  for (const [dy, dx] of cells) {
    ctx.fillRect(ox + dx * cell + 1, oy + dy * cell + 1, cell - 2, cell - 2);
  }
  ctx.globalAlpha = 1;
}

function renderSide() {
  // 存块（按实际包围盒缩放居中，竖排 I 块不裁切；在途时优先显示本地预测）
  const usePred = phase === "playing" && inFlightCount > 0 && predQueue;
  {
    const ctx = sizeCanvas(holdCanvas, 80, 60);
    ctx.fillStyle = "#0b1220";
    ctx.fillRect(0, 0, 80, 60);
    const type = usePred ? predHold : (me && me.hold);
    const used = usePred ? predHoldUsed : (me && me.holdUsed);
    if (type) drawPreviewPiece(ctx, type, 80, 60, 0, 14, used ? 0.45 : 1);
  }
  // Next 5（每格 52px 居中，5 块全部完整展示）
  {
    const ctx = sizeCanvas(nextCanvas, 80, 260);
    ctx.fillStyle = "#0b1220";
    ctx.fillRect(0, 0, 80, 260);
    const queue = (usePred ? predQueue : (me && me.queue)) || [];
    queue.slice(0, T.NEXT_COUNT).forEach((type, i) => {
      drawPreviewPiece(ctx, type, 80, 50, i * 52 + 1, 11, 1);
    });
  }
}

function renderFoe() {
  const ctx = sizeCanvas(foeCanvas, 100, 200);
  ctx.fillStyle = "#0b1220";
  ctx.fillRect(0, 0, 100, 200);
  const cell = 10;
  const side = myPlayer === 1 ? foe : (myPlayer === 2 ? foe : null);
  const rowsStr = side && side.rows;
  if (rowsStr) {
    const rows = String(rowsStr).split("/");
    ctx.fillStyle = "#94a3b8";
    rows.forEach((row, r) => {
      for (let c = 0; c < row.length; c++) {
        if (row[c] !== "#") continue;
        ctx.fillRect(c * cell + 1, r * cell + 1, cell - 2, cell - 2);
      }
    });
  } else if (both) {
    // 观战：左边画 1 号位、右边画 2 号位
    ["1", "2"].forEach((k, idx) => {
      const s = both[k];
      if (!s || !s.rows) return;
      ctx.fillStyle = idx === 0 ? "#60a5fa" : "#f87171";
      String(s.rows).split("/").forEach((row, r) => {
        for (let c = 0; c < row.length; c++) {
          if (row[c] !== "#") continue;
          ctx.fillRect(idx * 50 + c * 5 + 1, r * 10 + 1, 3, 8);
        }
      });
    });
  }
}

let lastStatsSig = "";
function updateStats() {
  const my = me || (both && myPlayer === 0 ? both["1"] : null);
  const other = foe || (both && myPlayer === 0 ? both["2"] : null);
  const myLines = (my && my.lines) || 0;
  const myCombo = my && my.combo >= 0 ? String(my.combo + 1) : "-";
  const foeLines = (other && other.lines) || 0;
  const pending = (my && my.pending) || 0;
  const titleText = myPlayer === 0 ? "双方" : `对手（${seatName(myPlayer === 1 ? 2 : 1)}）`;
  const left = Math.max(0, matchLeftMs - (Date.now() - matchLeftAt));
  const sec = Math.ceil(left / 1000);
  const sig = `${myLines}|${myCombo}|${foeLines}|${pending}|${titleText}|${sec}`;
  if (sig === lastStatsSig) return;
  lastStatsSig = sig;
  if (myLinesEl) myLinesEl.textContent = String(myLines);
  if (myComboEl) myComboEl.textContent = myCombo;
  if (foeLinesEl) foeLinesEl.textContent = String(foeLines);
  if (garbageCountEl) garbageCountEl.textContent = String(pending);
  if (foeTitle) foeTitle.textContent = titleText;
  if (matchLeftEl) matchLeftEl.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function updateStatus() {
  if (phase === "waiting") {
    const seated = playersList.filter((p) => Number(p.player) > 0).length;
    statusEl.textContent = seated < 2 ? "等待对手加入（房主可在「座位」里给空位补电脑）" : "两人到齐，房主点「开始游戏」";
  } else if (phase === "playing") {
    statusEl.textContent = myPlayer === 0 ? "对局进行中（你在观战）" : "对局进行中：消行把垃圾送给对手";
  } else {
    statusEl.textContent = "本局已结束";
  }
}

let lastPlayersSig = "";
function updatePlayersBar() {
  if (!playersBar) return;
  const seated = playersList.filter((p) => Number(p.player) > 0);
  const specs = playersList.length - seated.length;
  const sig = `${myPlayer}|${specs}|` + seated.map((p) => `${p.player}:${p.name}:${p.isBot ? 1 : 0}`).join(",");
  if (sig === lastPlayersSig) return;
  lastPlayersSig = sig;
  playersBar.textContent = "";
  for (const p of seated) {
    const chip = document.createElement("span");
    chip.className = "player-chip" + (Number(p.player) === Number(myPlayer) ? " mine" : "");
    chip.textContent = `${p.player} 号位 ${p.name}${p.isBot ? "（电脑）" : ""}`;
    playersBar.appendChild(chip);
  }
  if (spectatorsBtn) spectatorsBtn.classList.toggle("hidden", specs === 0);
  if (spectatorsLabel) spectatorsLabel.textContent = `观战 ${specs} 人`;
}

function updateSpectatorUI() {
  if (!spectatorBar) return;
  const spectating = myPlayer === 0 && phase !== "waiting";
  spectatorBar.classList.toggle("hidden", !spectating);
  if (spectatorText) spectatorText.textContent = phase === "finished" ? "你正在观战" : "你正在观战（座位已满）";
  if (takeSeatBtn) takeSeatBtn.classList.toggle("hidden", phase === "playing");
}

function isHost() {
  return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid);
}

function updateControlsUI() {
  const seated = playersList.filter((p) => Number(p.player) > 0).length;
  if (startBtn) startBtn.classList.toggle("hidden", !(phase === "waiting" && isHost() && seated >= 2));
  if (resignBtn) resignBtn.classList.toggle("hidden", !(phase === "playing" && myPlayer > 0));
  if (restartBtn) restartBtn.classList.toggle("hidden", !(phase === "finished" && myPlayer > 0));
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
  if (winner === 0) {
    resultTitle.textContent = "平局";
    resultSub.textContent = "时间到，双方消行数相同";
  } else if (myPlayer === 0) {
    const loser = winner === 1 ? 2 : 1;
    resultTitle.textContent = `${seatName(winner)} 获胜`;
    resultSub.textContent = resultReason === "ko" ? `${seatName(loser)} 被顶出`
      : resultReason === "resign" ? `${seatName(loser)} 认输`
      : resultReason === "leave" ? `${seatName(loser)} 离席`
      : `时间到，${seatName(winner)} 消行更多`;
  } else if (winner === myPlayer) {
    resultTitle.textContent = "你赢了";
    resultSub.textContent = resultReason === "ko" ? "对手被顶出"
      : resultReason === "resign" ? "对手认输"
      : resultReason === "leave" ? "对手离席"
      : "时间到，你消行更多";
  } else {
    resultTitle.textContent = "你输了";
    resultSub.textContent = resultReason === "ko" ? "你被顶出了"
      : resultReason === "resign" ? "你认输了"
      : resultReason === "leave" ? "你离席了"
      : "时间到，对手消行更多";
  }
  const l1 = myPlayer === 0 ? ((both && both["1"] && both["1"].lines) || 0) : ((me && me.lines) || 0);
  const l2 = myPlayer === 0 ? ((both && both["2"] && both["2"].lines) || 0) : ((foe && foe.lines) || 0);
  resultSub.textContent += ` · 消行 ${l1} : ${l2}`;
  if (replayLink) {
    replayLink.classList.toggle("hidden", !gameId);
    replayLink.href = "replay.html?id=" + encodeURIComponent(gameId);
  }
}

// ===== 输入：键盘（原生 DAS 125ms + ARR 30ms，彻底告别系统 500ms 重复卡顿）+ 触屏 =====
const KEY_OPS = {
  ArrowLeft: { type: "move", dir: -1, repeat: true },
  ArrowRight: { type: "move", dir: 1, repeat: true },
  ArrowUp: { type: "rotate", dir: 1 },
  ArrowDown: { type: "softdrop", repeat: true },
  " ": { type: "harddrop" },
  c: { type: "hold" },
  C: { type: "hold" },
  Shift: { type: "hold" }
};
const DAS_MS = 125;
const ARR_MS = 30;
const heldRepeatKeys = [];
let keyDasTimer = null;
let keyArrTimer = null;

function stopKeyRepeat() {
  if (keyDasTimer) { clearTimeout(keyDasTimer); keyDasTimer = null; }
  if (keyArrTimer) { clearInterval(keyArrTimer); keyArrTimer = null; }
}

function startKeyRepeat(key) {
  stopKeyRepeat();
  const op = KEY_OPS[key];
  if (!op || !op.repeat) return;
  const fire = () => {
    if (phase !== "playing" || myPlayer === 0) { stopKeyRepeat(); return; }
    enqueueOp(op.type, op.dir === undefined ? {} : { dir: op.dir });
  };
  keyDasTimer = setTimeout(() => {
    keyDasTimer = null;
    fire();
    keyArrTimer = setInterval(fire, ARR_MS);
  }, DAS_MS);
}

document.addEventListener("keydown", (e) => {
  if (phase !== "playing" || myPlayer === 0) return;
  if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  const op = KEY_OPS[e.key];
  if (!op) return;
  e.preventDefault();
  if (e.repeat) return;   // 交由自定义 DAS/ARR 控制，跳过操作系统慢速重复
  enqueueOp(op.type, op.dir === undefined ? {} : { dir: op.dir });
  if (op.repeat) {
    const idx = heldRepeatKeys.indexOf(e.key);
    if (idx >= 0) heldRepeatKeys.splice(idx, 1);
    heldRepeatKeys.push(e.key);
    startKeyRepeat(e.key);
  }
});

document.addEventListener("keyup", (e) => {
  const idx = heldRepeatKeys.indexOf(e.key);
  if (idx < 0) return;
  heldRepeatKeys.splice(idx, 1);
  if (heldRepeatKeys.length) startKeyRepeat(heldRepeatKeys[heldRepeatKeys.length - 1]);
  else stopKeyRepeat();
});
window.addEventListener("blur", () => { heldRepeatKeys.length = 0; stopKeyRepeat(); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { heldRepeatKeys.length = 0; stopKeyRepeat(); }
});

if (touchBar) {
  const REPEAT_OPS = new Set(["left", "right", "down"]);
  touchBar.querySelectorAll(".tetris-btn").forEach((btn) => {
    const op = btn.dataset.op;
    let dasTimer = null;
    let arrTimer = null;
    const clearRepeat = () => {
      if (dasTimer) { clearTimeout(dasTimer); dasTimer = null; }
      if (arrTimer) { clearInterval(arrTimer); arrTimer = null; }
    };
    const trigger = () => {
      if (op === "left") enqueueOp("move", { dir: -1 });
      else if (op === "right") enqueueOp("move", { dir: 1 });
      else if (op === "rotate") enqueueOp("rotate", { dir: 1 });
      else if (op === "down") enqueueOp("softdrop");
      else if (op === "drop") enqueueOp("harddrop");
      else if (op === "hold") enqueueOp("hold");
    };
    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      clearRepeat();
      trigger();
      if (REPEAT_OPS.has(op)) {
        dasTimer = setTimeout(() => {
          arrTimer = setInterval(trigger, 55);
        }, 170);
      }
    });
    btn.addEventListener("pointerup", clearRepeat);
    btn.addEventListener("pointercancel", clearRepeat);
    btn.addEventListener("pointerleave", clearRepeat);
  });
}

// 俄罗斯方块画布滑动手势（跟随设置 tetrisGesture：左右按格移、轻点旋转、快下滑硬降、快上滑存块）
if (boardCanvas) {
  boardCanvas.style.touchAction = "none";
  let gStart = null;
  boardCanvas.addEventListener("pointerdown", (e) => {
    if (phase !== "playing" || myPlayer === 0) return;
    if (window.MiniArcadeSettings && !MiniArcadeSettings.get("tetrisGesture")) return;
    if (boardCanvas.setPointerCapture) {
      try { boardCanvas.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    }
    gStart = { id: e.pointerId, x: e.clientX, y: e.clientY, lastX: e.clientX, moved: false, at: Date.now() };
  });
  boardCanvas.addEventListener("pointermove", (e) => {
    if (!gStart || gStart.id !== e.pointerId) return;
    const stepX = e.clientX - gStart.lastX;
    if (Math.abs(stepX) >= 28) {
      const dir = stepX > 0 ? 1 : -1;
      gStart.lastX += dir * 28;
      gStart.moved = true;
      enqueueOp("move", { dir });
    }
  });
  boardCanvas.addEventListener("pointerup", (e) => {
    if (!gStart || gStart.id !== e.pointerId) return;
    const dx = e.clientX - gStart.x;
    const dy = e.clientY - gStart.y;
    const dt = Date.now() - gStart.at;
    const moved = gStart.moved;
    gStart = null;
    if (!moved && Math.abs(dx) < 16 && Math.abs(dy) < 16 && dt < 280) {
      enqueueOp("rotate", { dir: 1 });
    } else if (!moved && dy > 55 && Math.abs(dy) > Math.abs(dx) * 1.4) {
      enqueueOp("harddrop");
    } else if (!moved && dy < -45 && Math.abs(dy) > Math.abs(dx) * 1.4) {
      enqueueOp("hold");
    }
  });
  boardCanvas.addEventListener("pointercancel", () => { gStart = null; });
}

// 本地重力预测 + 按需重绘（仅状态变化或重力落格时画板，避免 60fps 空转强制布局）
function tick() {
  if (!document.hidden && !gameRoom.classList.contains("hidden") && phase !== "waiting") {
    const b = predBoard || (me && me.board);
    if (phase === "playing" && b && localCur) {
      const startLv = Number(roomRules && roomRules.startLevel) || 0;
      const interval = T.gravityInterval(((me && me.lines) || 0) + startLv * T.GRAVITY_LINES_PER_STEP);
      const now = Date.now();
      let guard = 0;
      while (now - localDropAt >= interval && guard++ < 40) {
        localDropAt += interval;
        const m = T.tryMove(b, localCur, 0, 1);
        if (!m) { localDropAt = now; break; }
        localCur = m;
        boardDirty = true;
      }
    }
    if (boardDirty) renderBoard();
    updateStats();
  }
  requestAnimationFrame(tick);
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

// ===== 大厅 =====
createBtn.addEventListener("click", async () => {
  if (!currentUser) return;
  const isPublic = !el("publicRoom") || el("publicRoom").checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new?game=tetris" + (isPublic ? "" : "&private=1"), { method: "POST" });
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
    if (data.game && data.game !== "tetris") {
      lobbyMsg.textContent = "这个房间不是俄罗斯方块，请到对应的游戏页进入";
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

// ===== 对局操作 =====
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

// ===== 座位 / 房主面板 =====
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
      : "1 号位与 2 号位各一人；空位点「＋电脑」可补人机（单机练习），观战席不限人数。";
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

function goProfile(uid) {
  if (uid) location.href = "profile.html?uid=" + encodeURIComponent(uid);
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
    empty: "开局后，消行、送垃圾、全消、KO 这些关键时刻会记在这里"
  });
}

// 页面加载：先确认登录，若带邀请链接的房间号则自动加入
const params = new URLSearchParams(location.search);
const inviteRoom = params.get("room");

(async () => {
  try {
    T = await import("/tetris-core.js?v=20261223b");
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
    MiniArcadeGuide.maybeTour("tetrisLobby", { delay: 700 });
  }
  window.addEventListener("resize", renderAll);
  requestAnimationFrame(tick);
  window.__pageReady = "tetris";
})();
