const vsBotEl = document.getElementById("vsBot");
const botLevelEl = document.getElementById("botLevel");
if (window.MiniArcadeAI && vsBotEl) {
  const saved = MiniArcadeAI.botConfig("ludo");
  vsBotEl.checked = saved.enabled;
  botLevelEl.value = saved.level;
}
function syncBotLevel() { if (botLevelEl) botLevelEl.disabled = !vsBotEl.checked; }
if (vsBotEl) { vsBotEl.addEventListener("change", syncBotLevel); syncBotLevel(); }
// ===== 老北京飞行棋前端 =====
// 棋盘几何由服务端 /api/ludo/rules 下发，保证与规则判定共用同一份坐标。
// 所有判定由 DO 完成，这里只负责展示与交互。
const el = (id) => document.getElementById(id);

const lobby = el("lobby");
const gameRoom = el("gameRoom");
const boardEl = el("board");
const truckLayer = el("truckLayer");
const statusEl = el("status");
const noticeEl = el("notice");
const playersBar = el("playersBar");
const turnNameEl = el("turnName");
const turnHintEl = el("turnHint");
const diceEl = el("dice");
const startBtn = el("startBtn");
const rollBtn = el("rollBtn");
const passBtn = el("passBtn");
const myFleetEl = el("myFleet");
const roomLabel = el("roomLabel");
const lobbyMsg = el("lobbyMsg");
const roomInput = el("roomInput");
const nameInput = el("nameInput");
const publicRoom = el("publicRoom");
const spectatorsBtn = el("spectatorsBtn");
const spectatorsLabel = el("spectatorsLabel");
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
const scorePanel = el("scorePanel");
const scoreRows = el("scoreRows");
const closeScoreBtn = el("closeScoreBtn");
const roleChoice = el("roleChoice");

let board = null;
let ws = null;
let currentRoom = "";
let currentUser = null;
let intentMode = "play";
let mySeat = 0;
let hostUid = "";
let phase = "waiting";
let playersList = [];
let factions = {};
let pieces = {};
let turn = 0;
let dice = 0;
let needPass = false;
let winner = 0;
let scoreboard = [];
let lastAction = "";
let seatAutoShown = false;
let manualLeave = false;
let wasKicked = false;
let pendingLeave = false;
let reconnectTimer = null;
let noticeTimer = null;
let boardReady = false;
let canStart = false;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ===== 服务端下发的棋盘数据 =====
async function loadBoard() {
  const res = await fetch("/api/ludo/rules", { cache: "no-store" });
  board = await res.json();
  if (!board || !board.track || !board.factions) throw new Error("棋盘数据加载失败");
}

let boardApi = null;
const cellKey = (r, c) => r + "," + c;

// 棋盘与美术交给共享模块：游戏页和回放页必须是同一份几何与画法
function buildBoard() {
  boardApi = MiniArcadeLudoBoard.mount(boardEl, board);
  boardReady = true;
}

function cellAt(pos, faction) {
  return boardApi ? boardApi.cellAt(pos, faction) : null;
}

function personSvg(faction, year, size) {
  return MiniArcadeLudoBoard.personSvg(board, faction, year, size);
}

function truckSvg(faction) {
  return MiniArcadeLudoBoard.truckSvg(board, faction);
}

function pieceLabel(seat, idx) {
  const faction = factions[String(seat)] ?? 0;
  const f = board.factions[faction] || board.factions[0];
  return f.name + ["大一", "大二", "大三", "大四"][idx];
}

function renderPieces() {
  if (!boardReady) return;
  boardEl.querySelectorAll(".ludo-piece").forEach((n) => n.remove());
  const occupied = new Map();
  for (const seat of [1, 2, 3, 4]) {
    const faction = factions[String(seat)] ?? 0;
    (pieces[String(seat)] || []).forEach((pos, idx) => {
      const cell = cellAt(pos, faction);
      if (!cell) return;
      const key = cellKey(cell.dataset.r, cell.dataset.c);
      const n = occupied.get(key) || 0;
      occupied.set(key, n + 1);
      const wrap = document.createElement("div");
      wrap.className = "ludo-piece tone-" + faction + (pos.z === "home" ? " in-home" : "");
      wrap.style.setProperty("--stack", String(n));
      wrap.dataset.seat = String(seat);
      wrap.dataset.piece = String(idx);
      wrap.innerHTML = personSvg(faction, idx, pos.z === "base" ? 29 : 27);
      wrap.title = pieceLabel(seat, idx) + (pos.z === "home" ? " · 已进地道" : "");
      if (mySeat === seat && phase === "playing" && dice) wrap.classList.add("movable");
      wrap.addEventListener("click", () => onPieceClick(idx));
      cell.appendChild(wrap);
    });
  }
}

function onPieceClick(idx) {
  if (phase !== "playing" || mySeat === 0 || turn !== mySeat || !dice || needPass) return;
  const faction = factions[String(mySeat)] ?? 0;
  const pos = (pieces[String(mySeat)] || [])[idx];
  if (!pos || pos.z === "home") return;
  if (pos.z === "base" && dice !== 6) {
    showNotice("掷出 6 才能让大运从校门出发", "error");
    return;
  }
  send({ type: "move", piece: idx });
}

// ===== 大运驶过动画 =====
function flyTruck(from, to, faction, effect, pieceIdx) {
  if (!boardReady || !from || !to) return;
  const a = cellAt(from, faction);
  const b = cellAt(to, faction);
  if (!a || !b) return;
  const base = boardEl.getBoundingClientRect();
  const ra = a.getBoundingClientRect();
  const rb = b.getBoundingClientRect();
  const node = document.createElement("div");
  node.className = "ludo-truck-fly";
  const isTruck = effect === "truck";
  node.innerHTML = isTruck ? truckSvg(faction) : personSvg(faction, pieceIdx || 0, 26);
  if (!isTruck) node.classList.add("is-person");
  truckLayer.appendChild(node);
  const dx = isTruck ? 41 : 13, dy = isTruck ? 19 : 16;
  const x1 = ra.left - base.left + ra.width / 2 - dx;
  const y1 = ra.top - base.top + ra.height / 2 - dy;
  const x2 = rb.left - base.left + rb.width / 2 - dx;
  const y2 = rb.top - base.top + rb.height / 2 - dy;
  node.style.transform = `translate(${x1}px, ${y1}px)`;
  requestAnimationFrame(() => {
    node.style.transition = effect === "truck" ? "transform 0.85s cubic-bezier(.3,.7,.3,1)" : "transform 0.38s ease-out";
    node.style.transform = `translate(${x2}px, ${y2}px)`;
  });
  setTimeout(() => node.remove(), effect === "truck" ? 950 : 500);
}

// ===== 连接与消息 =====
function connect(roomId, mode) {
  manualLeave = false;
  wasKicked = false;
  pendingLeave = false;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) { try { ws.close(); } catch (e) { /* 已关 */ } }
  currentRoom = roomId;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`;
  ws = new WebSocket(url);
  ws.onopen = () => { statusEl.textContent = "已连接"; };
  ws.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch (e) { return; }
    handleMessage(data);
  };
  ws.onclose = () => {
    if (manualLeave || wasKicked || pendingLeave) return;
    statusEl.textContent = "连接断开，正在重连…";
    reconnectTimer = setTimeout(() => connect(currentRoom, intentMode), 1200);
  };
  ws.onerror = () => { /* close 统一处理 */ };
}

function send(data) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showNotice("还没连上房间，请稍等", "error");
    return;
  }
  ws.send(JSON.stringify(data));
}

function showNotice(text, kind) {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (kind === "error" ? "notice-error" : kind === "info" ? "notice-info" : "");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => noticeEl.classList.add("hidden"), 3600);
}

function handleMessage(data) {
  switch (data.type) {
    case "welcome":
      mySeat = data.player;
      hostUid = data.hostUid || "";
      lobby.classList.add("hidden");
      gameRoom.classList.remove("hidden");
      roomLabel.textContent = currentRoom;
      if (data.player === 0 && intentMode === "play" && !seatAutoShown) {
        seatAutoShown = true;
        openSeatPanel();
      }
      break;
    case "state":
      if (data.hostUid !== undefined) hostUid = data.hostUid;
      applyState(data);
      break;
    case "rolled":
      if (window.MiniArcadeSound) MiniArcadeSound.dice();
      if (data.burned) showNotice("连掷三个 6，本回合作废", "error");
      else showNotice(`掷出 ${data.value}${data.needPass ? " · 无棋可走，请过牌" : " · 选一位大运出发"}`, "info");
      break;
    case "moved":
      if (data.effects && data.effects.some((e) => e.t === "truck")) {
        if (window.MiniArcadeSound) MiniArcadeSound.truck();
        showNotice("大运直达！重卡一路开进胡同深处", "info");
      } else if (window.MiniArcadeSound) {
        MiniArcadeSound.seat();
      }
      const isTruck = !!(data.effects && data.effects.some((e) => e.t === "truck"));
      flyTruck(data.from, data.to, factions[String(data.seat)] ?? 0,
        isTruck ? "truck" : "move", data.piece);
      break;
    case "captured":
      if (window.MiniArcadeSound) MiniArcadeSound.capture();
      showNotice("撞上了！对手大运回营", "info");
      break;
    case "arrived":
      if (window.MiniArcadeSound) MiniArcadeSound.didao();
      showNotice("地地道道地道~ 到位！", "info");
      break;
    case "finished":
      scoreboard = data.scoreboard || [];
      renderScoreboard();
      scorePanel.classList.remove("hidden");
      if (mySeat !== 0) {
        if (data.winner === mySeat) {
          if (window.MiniArcadeSound) MiniArcadeSound.win();
          if (window.MiniArcadeSound) MiniArcadeSound.didao();
        } else if (window.MiniArcadeSound) MiniArcadeSound.lose();
      }
      break;
    case "started":
      if (window.MiniArcadeSound) MiniArcadeSound.start();
      scorePanel.classList.add("hidden");
      break;
    case "seat":
      mySeat = data.player;
      intentMode = data.player > 0 ? "play" : "spectate";
      if (data.player > 0) { showNotice(`你已入座 ${data.player} 号位`, "info"); closeSeatPanel(); }
      break;
    case "seatChanged":
      if (window.MiniArcadeSound) MiniArcadeSound.seat();
      break;
    case "presence":
      if (data.name && data.name !== (currentUser && currentUser.displayName)) {
        if (window.MiniArcadeSound) {
          if (data.action === "join") MiniArcadeSound.join(); else MiniArcadeSound.leave();
        }
      }
      break;
    case "hostChanged":
      hostUid = data.hostUid || "";
      if (window.MiniArcadeSound) MiniArcadeSound.host();
      showNotice(`房主已转交给 ${data.hostName || "新玩家"}`, "info");
      break;
    case "roomClosed":
    case "left":
      manualLeave = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      scorePanel.classList.add("hidden");
      lobbyMsg.textContent = data.type === "left" ? "已离开房间" : (data.text || "房间已解散");
      break;
    case "kicked":
      wasKicked = true;
      clearTimeout(reconnectTimer);
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = data.text || "该账号已在其他窗口进入房间";
      break;
    case "error":
      showNotice(data.text || "操作失败", "error");
      break;
  }
}

function applyState(s) {
  const wasPlaying = phase === "playing";
  mySeat = s.you;
  if (s.hostUid !== undefined) hostUid = s.hostUid;
  phase = s.phase;
  playersList = s.players || [];
  factions = s.factions || {};
  pieces = s.pieces || {};
  turn = s.turn;
  dice = s.dice || 0;
  needPass = !!s.needPass;
  winner = s.winner || 0;
  scoreboard = s.scoreboard || [];
  lastAction = s.lastAction || "";
  canStart = !!s.canStart;

  renderPlayers();
  renderPieces();
  renderTurn();
  renderFleet();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
  if (phase === "playing" && !wasPlaying && window.MiniArcadeGuide) {
    MiniArcadeGuide.hintOnce("ludo", "dice", "掷出 6 才能派一位大运从校门出发；同色格跳 4 格，专属站台开 12 格。");
  }
}

function renderPlayers() {
  playersBar.textContent = "";
  for (const p of playersList) {
    const chip = document.createElement("div");
    chip.className = "player-chip" + (p.player === turn && phase === "playing" ? " active-turn" : "");
    const role = document.createElement("span");
    role.className = "chip-role";
    role.textContent = p.player === 0 ? "观" : ["清", "北", "人", "理"][p.faction ?? 0];
    const nm = document.createElement("span");
    nm.textContent = p.name + (p.player === mySeat ? "（你）" : "") + (p.connected === false ? "（掉线）" : "");
    chip.append(role, nm);
    if (p.isHost) {
      const host = document.createElement("i");
      host.className = "chip-host";
      host.textContent = "房主";
      chip.appendChild(host);
    }
    playersBar.appendChild(chip);
  }
  const spectators = playersList.filter((p) => p.player === 0).length;
  spectatorsBtn.classList.toggle("hidden", spectators === 0);
  spectatorsLabel.textContent = `观战 ${spectators} 人`;
}

function renderTurn() {
  const p = playersList.find((x) => x.player === turn);
  turnNameEl.textContent = phase === "playing" && p ? p.name : (phase === "finished" ? "本局结束" : "等待开局");
  const tf = factions[String(turn)] ?? 0;
  turnNameEl.style.color = (board && board.factions[tf] && board.factions[tf].light) || "#e6edf3";
  const face = dice ? String(dice) : "?";
  diceEl.dataset.value = face;
  diceEl.innerHTML = `<span>${face}</span>`;
  diceEl.classList.toggle("rolling", !!dice && phase === "playing");

  const mine = phase === "playing" && mySeat !== 0 && turn === mySeat;
  startBtn.classList.toggle("hidden", !(phase !== "playing" && canStart && mySeat > 0 && isHost()));
  rollBtn.classList.toggle("hidden", !mine || !!dice);
  passBtn.classList.toggle("hidden", !mine || !needPass);
  if (phase === "finished") {
    turnHintEl.textContent = winner === mySeat ? "全员进地道，地地道道地道~" : "本局结束，可看结算";
  } else if (!mine) {
    turnHintEl.textContent = lastAction || "等待其他大运";
  } else if (dice) {
    turnHintEl.textContent = needPass ? "无棋可走，请过牌" : "点亮的大运可点击出发";
  } else {
    turnHintEl.textContent = "点「掷骰子」发车";
  }
  statusEl.textContent = phase === "waiting"
    ? `等待玩家（${playersList.filter((x) => x.player > 0).length}/4）`
    : lastAction || (phase === "playing" ? "对局进行中" : "本局结束");
}

function renderFleet() {
  myFleetEl.textContent = "";
  const faction = factions[String(mySeat)] ?? 0;
  (pieces[String(mySeat)] || []).forEach((pos, idx) => {
    const row = document.createElement("div");
    row.className = "ludo-fleet-row" + (pos && pos.z === "home" ? " done" : "");
    const icon = document.createElement("span");
    icon.className = "ludo-fleet-icon";
    icon.innerHTML = personSvg(faction, idx, 18);
    const label = document.createElement("span");
    label.textContent = ["大一", "大二", "大三", "大四"][idx];
    const state = document.createElement("b");
    state.textContent = !pos || pos.z === "base" ? "校门待发" : pos.z === "home" ? "已进地道" : pos.z === "lane" ? `归家道 ${pos.i + 1}/5` : `环路 ${pos.i + 1}/52`;
    row.append(icon, label, state);
    myFleetEl.appendChild(row);
  });
}

function renderScoreboard() {
  scoreRows.textContent = "";
  scoreboard.forEach((r) => {
    const row = document.createElement("div");
    row.className = "score-row" + (r.seat === mySeat ? " is-me" : "") + (r.rank === 1 ? " is-winner" : "");
    const rank = document.createElement("span");
    rank.className = "score-rank";
    rank.textContent = r.rank === 1 ? "地道" : String(r.rank);
    const main = document.createElement("div");
    main.className = "score-main";
    const name = document.createElement("div");
    name.className = "score-name";
    name.textContent = r.name;
    const sub = document.createElement("div");
    sub.className = "score-sub";
    sub.textContent = r.rank === 1 ? "全员抵达地道" : "按剩余大运进度排名";
    main.append(name, sub);
    const delta = document.createElement("span");
    delta.className = "score-delta " + (r.delta > 0 ? "up" : r.delta < 0 ? "down" : "");
    delta.textContent = (r.delta > 0 ? "+" : "") + (r.delta || 0);
    row.append(rank, main, delta);
    scoreRows.appendChild(row);
  });
}

// ===== 座位 / 房主 =====
function isHost() { return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid); }

function renderSeatPanel() {
  MiniArcadeRoomUI.seatGrid(seatGrid, {
    maxSeats: 4,
    players: playersList,
    mySeat,
    isHost: isHost(),
    locked: phase === "playing",
    botLocked: phase === "finished",
    onSit: (seat) => { intentMode = "play"; send({ type: "sit", seat }); },
    onSpectate: () => { if (phase !== "playing") { intentMode = "spectate"; send({ type: "stand" }); } },
    onProfile: (uid) => { location.href = "profile.html?uid=" + encodeURIComponent(uid); },
    onAddBot: (seat, level) => send({ type: "addBot", seat, level }),
    onRemoveBot: (seat) => send({ type: "removeBot", seat })
  });
  seatHint.textContent = phase === "playing"
    ? "对局进行中不能换座位；可留在观战席看完这局。"
    : "四所高校各占一位；空位点「＋电脑」补人机，观战席不限人数。";
  spectateBtn.textContent = mySeat === 0 ? "留在观战席" : "转为观战";
  spectateBtn.disabled = mySeat === 0 || phase === "playing";
  seatBtn.textContent = mySeat === 0 ? "观战中" : `座位 ${mySeat}`;
}

function openSeatPanel() { renderSeatPanel(); seatPanel.classList.remove("hidden"); }
function closeSeatPanel() { seatPanel.classList.add("hidden"); }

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

// ===== 按钮 =====
startBtn.addEventListener("click", () => send({ type: "start" }));
rollBtn.addEventListener("click", () => send({ type: "roll" }));
passBtn.addEventListener("click", () => send({ type: "pass" }));
seatBtn.addEventListener("click", openSeatPanel);
closeSeatBtn.addEventListener("click", closeSeatPanel);
seatPanel.addEventListener("click", (e) => { if (e.target === seatPanel) closeSeatPanel(); });
spectateBtn.addEventListener("click", () => {
  if (mySeat !== 0 && phase !== "playing") { intentMode = "spectate"; send({ type: "stand" }); }
  else closeSeatPanel();
});
cancelHostLeaveBtn.addEventListener("click", () => hostLeavePanel.classList.add("hidden"));
hostLeavePanel.addEventListener("click", (e) => { if (e.target === hostLeavePanel) hostLeavePanel.classList.add("hidden"); });
confirmHostLeaveBtn.addEventListener("click", () => {
  hostLeavePanel.classList.add("hidden");
  requestLeave(MiniArcadeRoomUI.selectedCandidate(hostCandidates));
});
el("leaveBtn").addEventListener("click", () => { if (isHost()) openHostLeave(); else requestLeave(""); });
closeScoreBtn.addEventListener("click", () => scorePanel.classList.add("hidden"));
document.querySelectorAll("#roleChoice .role-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    intentMode = btn.dataset.role === "spectate" ? "spectate" : "play";
    document.querySelectorAll("#roleChoice .role-btn").forEach((b) => b.classList.toggle("active", b === btn));
  });
});

async function copy(text, msg) {
  try { await navigator.clipboard.writeText(text); showNotice(msg, "info"); }
  catch (e) { showNotice("复制失败，请手动复制", "error"); }
}
el("copyRoomBtn").addEventListener("click", () => copy(currentRoom, "房间号已复制"));
el("copyLinkBtn").addEventListener("click", () => copy(location.href, "邀请链接已复制"));

// ===== 启动 =====
async function requireLogin() {
  try {
    const res = await fetch("/api/me", { cache: "no-store" });
    const data = await res.json();
    if (!data.user) { location.href = "auth.html?next=" + encodeURIComponent(location.pathname + location.search); return false; }
    currentUser = data.user;
    nameInput.value = data.user.displayName;
    return true;
  } catch (e) {
    location.href = "auth.html";
    return false;
  }
}

el("createBtn").addEventListener("click", async () => {
  if (!nameInput.value.trim()) return;
    const botLevel = vsBotEl && vsBotEl.checked ? botLevelEl.value : "";
  if (botLevel && window.MiniArcadeAI) MiniArcadeAI.setBotConfig("ludo", { enabled: true, level: botLevel });
  const botPart = botLevel ? "&bot=" + encodeURIComponent(botLevel) : "";
  const res = await fetch("/api/room/new?game=ludo" + (publicRoom.checked ? "" : "&private=1") + botPart);
  const data = await res.json();
  if (!data.room) { lobbyMsg.textContent = data.error || "建房失败"; return; }
  lobbyMsg.textContent = "";
  connect(data.room, intentMode);
});
el("joinBtn").addEventListener("click", async () => {
  const room = roomInput.value.trim();
  if (!/^\d{6}$/.test(room)) { lobbyMsg.textContent = "请输入 6 位房间号"; return; }
  const res = await fetch("/api/room/check?room=" + encodeURIComponent(room));
  const data = await res.json();
  if (!data.exists || data.game !== "ludo") { lobbyMsg.textContent = "房间不存在或不是老北京飞行棋"; return; }
  lobbyMsg.textContent = "";
  connect(room, intentMode);
});

(async () => {
  try { await loadBoard(); buildBoard(); }
  catch (e) { lobbyMsg.textContent = "棋盘加载失败，请刷新页面"; return; }
  if (!(await requireLogin())) return;
  const params = new URLSearchParams(location.search);
  const invite = params.get("room");
  if (/^\d{6}$/.test(invite || "")) {
    roomInput.value = invite;
    lobbyMsg.textContent = "正在通过邀请链接进入房间…";
    connect(invite, intentMode);
  }
  if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("ludo", { delay: 800 });
  window.__pageReady = "ludo";
})();
