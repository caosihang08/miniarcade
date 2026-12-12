// ===== 你画我猜（联机）前端 =====
// 服务端权威：出题、答案判定、计分、回合推进都在 worker/draw-room.js 里做。
// 前端只做三件事：把画者的笔画事件发给服务端、把服务端广播的笔画事件重放到画板上、把状态画出来。
// 铁律：
//  1. 答案只来自 { type:"word" }（只发给画者）与回合结束后的 revealWord / roundEnd；
//     前端不加载词库（worker/draw-words.js 只被服务端 import，不在静态资源目录里），也不从任何接口猜答案。
//  2. 一切用户可见文本都用 textContent 写入，不拼 HTML（无 XSS）。
const el = (id) => document.getElementById(id);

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
const spectatorsBtn = el("spectatorsBtn");
const spectatorsLabel = el("spectatorsLabel");
const roundLabel = el("roundLabel");
const drawerLabel = el("drawerLabel");
const hintLabel = el("hintLabel");
const timeBar = el("timeBar");
const timeFill = el("timeFill");
const timeLabel = el("timeLabel");
const drawerWord = el("drawerWord");
const drawerWordText = el("drawerWordText");
const boardMask = el("boardMask");
const boardMaskText = el("boardMaskText");
const toolbar = el("toolbar");
const toolDraw = el("toolDraw");
const toolErase = el("toolErase");
const toolClear = el("toolClear");
const colorRow = el("colorRow");
const widthRange = el("widthRange");
const widthLabel = el("widthLabel");
const guessForm = el("guessForm");
const guessInput = el("guessInput");
const guessBtn = el("guessBtn");
const guessHint = el("guessHint");
const startBtn = el("startBtn");
const leaveBtn = el("leaveBtn");
const scoreboardEl = el("scoreboard");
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
const peoplePanel = el("peoplePanel");
const peopleList = el("peopleList");
const closePeopleBtn = el("closePeopleBtn");
const bubbleLayer = el("bubbleLayer");

// 与服务端 worker/draw-rules.js 的受限输入校验保持一致（≤20 字、仅中文 / 英文 / 数字、词内可含空格）
const GUESS_CLEAN_RE = /^[\u4e00-\u9fffA-Za-z0-9 ]+$/;
const ZERO_WIDTH_RE = /[\u200b-\u200f\u2028\u2029\ufeff]/g;
const MAX_GUESS_LEN = 20;
const GUESS_MIN_INTERVAL_MS = 1200;   // 与服务端每连接最小间隔一致，前端先拦一次避免无谓报错
const COLORS = ["#1f2937", "#e11d48", "#f97316", "#eab308", "#16a34a", "#0ea5e9", "#7c3aed", "#ffffff"];

let currentUser = null;
let ws = null;
let currentRoom = "";
let manualLeave = false;
let wasKicked = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// ===== 对局状态（全部来自服务端广播）=====
let mySeat = 0;
let phase = "waiting";
let roundPhase = "waiting";
let round = 0;
let totalRounds = 0;
let roundsPlayed = 0;
let drawerSeat = 0;
let scores = {};
let wordLen = 0;
let category = "";
let categoryLabel = "";
let revealWord = "";
let roundReason = "";
let startedAt = 0;
let roundDuration = 0;
let serverOffset = 0;          // serverNow - Date.now()：剩余时间按服务端时钟算
let canStart = false;
let maxSeats = 6;
let playersList = [];
let hostUid = "";
let intentMode = "play";
let seatAutoShown = false;
let pendingLeave = false;
let myWord = "";               // 只有画者会收到 {type:"word"}；换回合 / 离开时清空
let myWordRound = -1;
let boardRound = 0;            // 画板当前承载的回合号
let boardSeq = 0;              // 已重放的最大笔画序号（去重 / 丢旧帧）
let strokeSeq = 0;             // 画者本地笔画序号（单调递增，服务端按它去重）
let lastPhase = "";
let feed = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;
let guessCooldownUntil = 0;
let tickTimer = null;

// ===== 画板 =====
let board = null;
if (window.MiniArcadeDrawBoard) {
  board = MiniArcadeDrawBoard.create(el("board"), {
    interactive: false,
    onStroke: (ev) => {
      if (!canDrawNow()) return;
      strokeSeq += 1;
      const msg = { type: "stroke", round, seq: strokeSeq, op: ev.op, points: ev.points || [] };
      if (ev.op !== "clear") {
        if (ev.color) msg.color = ev.color;
        if (ev.width) msg.width = ev.width;
      }
      send(msg);
    }
  });
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

// ===== 登录检查 =====
async function requireLogin() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch("/api/me", { signal: ctrl.signal, cache: "no-store" });
    clearTimeout(timer);
    const data = await res.json();
    if (!data.user) {
      lobbyMsg.textContent = "尚未登录，正在跳转登录页…";
      location.replace("auth.html?next=" + encodeURIComponent("draw.html" + location.search));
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
  pendingLeave = false;
  if (ws) { try { ws.close(); } catch (e) { /* 已关 */ } }

  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const sock = new WebSocket(`${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`);
  ws = sock;
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "drawguess");

  sock.onopen = () => {
    if (sock !== ws) return;
    connect._joinedRoom = roomId;
    reconnectAttempts = 0;
    lobby.classList.add("hidden");
    gameRoom.classList.remove("hidden");
    roomLabel.textContent = roomId;
    statusEl.textContent = "已连接";
    if (board) board.resize();
    if (window.MiniArcadeGuide) {
      MiniArcadeGuide.maybeTour("drawRoom", { delay: 1000 });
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

// ===== 消息处理 =====
function handleMessage(data) {
  switch (data.type) {
    case "welcome":
      mySeat = Number(data.player) || 0;
      intentMode = mySeat > 0 ? "play" : "spectate";
      applyState(data);
      break;
    case "state":
      applyState(data);
      break;
    case "seat":
      mySeat = Number(data.player) || 0;
      intentMode = mySeat > 0 ? "play" : "spectate";
      if (mySeat > 0) { showNotice(`你已入座 ${mySeat} 号位`, "info"); closeSeatPanel(); }
      render();
      break;
    case "started":
      if (window.MiniArcadeSound && MiniArcadeSound.start) MiniArcadeSound.start();
      resetBoardFor(0);
      myWord = "";
      myWordRound = -1;
      resetGuessHint();
      if (feed) {
        feed.clear();
        feed.push("start", "新的一局开始，轮流当画者");
      }
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      break;
    case "roundStart":
      onRoundStart(data);
      break;
    case "word":
      // 只发给画者本人；猜者与观战者永远收不到这条消息
      if (Number(data.round) !== round) return;
      myWord = String(data.word || "");
      myWordRound = Number(data.round);
      if (feed) feed.push("info", "你是本回合的画者，开始作画吧");
      render();
      break;
    case "strokes":
      onStrokesSnapshot(data);
      break;
    case "stroke":
      onStrokeEvent(data);
      break;
    case "guessed":
      if (feed) {
        feed.push("guessed", `${data.name || "有人"} 猜对了`, { tag: `+${Number(data.points) || 0}` });
      }
      if (window.MiniArcadeSound && MiniArcadeSound.win) MiniArcadeSound.win();
      break;
    case "guessResult":
      onGuessResult(data);
      break;
    case "roundEnd":
      onRoundEnd(data);
      break;
    case "result":
      onResult(data);
      break;
    case "presence":
      if (data.name && currentUser && data.name !== currentUser.displayName) {
        if (data.action === "join") { if (window.MiniArcadeSound && MiniArcadeSound.join) MiniArcadeSound.join(); }
        else if (window.MiniArcadeSound && MiniArcadeSound.leave) MiniArcadeSound.leave();
      }
      break;
    case "hostChanged":
      hostUid = data.hostUid || "";
      if (window.MiniArcadeSound && MiniArcadeSound.host) MiniArcadeSound.host();
      showNotice(`房主已转交给 ${data.hostName || "新玩家"}`, "info");
      break;
    case "roomClosed":
      manualLeave = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
      if (window.MiniArcadeSound && MiniArcadeSound.leave) MiniArcadeSound.leave();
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
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      break;
    case "kicked":
      wasKicked = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = String(data.text || "你已被顶下线") + "（如需继续，请重新加入房间）";
      break;
    case "system":
      showNotice(String(data.text || ""), "info");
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
    case "leaderboardStale":
      showNotice("战绩写入失败，排行榜可能未更新", "error");
      break;
    case "error":
      showNotice(String(data.text || "操作失败"), "error");
      break;
  }
}

function applyState(s) {
  if (s.hostUid !== undefined) hostUid = s.hostUid || "";
  phase = String(s.phase || "waiting");
  roundPhase = String(s.roundPhase || "waiting");
  round = Number(s.round) || 0;
  totalRounds = Number(s.totalRounds) || 0;
  roundsPlayed = Number(s.roundsPlayed) || 0;
  drawerSeat = Number(s.drawerSeat) || 0;
  scores = s.scores || {};
  wordLen = Number(s.wordLen) || 0;
  category = String(s.category || "");
  categoryLabel = String(s.categoryLabel || "");
  revealWord = String(s.revealWord || "");
  roundReason = String(s.roundReason || "");
  startedAt = Number(s.startedAt) || 0;
  roundDuration = Number(s.roundDuration) || 0;
  if (Number(s.serverNow) > 0) serverOffset = Number(s.serverNow) - Date.now();
  canStart = !!s.canStart;
  maxSeats = Number(s.maxSeats) || 6;
  playersList = Array.isArray(s.players) ? s.players : [];
  if (Number(s.strokeSeq) > strokeSeq) strokeSeq = Number(s.strokeSeq);

  // 画板跟着回合走：换回合 / 回到等待阶段都清空
  if (phase !== "playing") {
    if (lastPhase === "playing") resetBoardFor(round);
    myWord = "";
    myWordRound = -1;
  } else if (round !== boardRound) {
    resetBoardFor(round);
  }
  lastPhase = phase;

  // 画者的答案只在同一回合内有效
  if (myWordRound !== round || phase !== "playing" || !inRound()) {
    myWord = "";
    myWordRound = -1;
  }

  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
  if (mySeat === 0 && intentMode === "play" && phase !== "playing" && !seatAutoShown) {
    seatAutoShown = true;
    openSeatPanel();
  }
  render();
}

function inRound() {
  return roundPhase === "drawing" || roundPhase === "guessing";
}

function canDrawNow() {
  return phase === "playing" && inRound() && mySeat !== 0 && mySeat === drawerSeat;
}

function canGuessNow() {
  return phase === "playing" && inRound() && mySeat !== 0 && mySeat !== drawerSeat;
}

function resetBoardFor(r) {
  boardRound = Number(r) || 0;
  boardSeq = 0;
  strokeSeq = 0;
  if (board) board.reset();
}

// ===== 回合 / 笔画 =====
function onRoundStart(data) {
  const r = Number(data.round) || 0;
  if (r !== boardRound) resetBoardFor(r);
  myWord = "";
  myWordRound = -1;
  resetGuessHint();
  if (feed) {
    feed.push("round_start", `第 ${r + 1} / ${Number(data.totalRounds) || 0} 回合 · ${data.drawerName || "画者"} 来画`);
  }
  if (window.MiniArcadeSound && MiniArcadeSound.deal) MiniArcadeSound.deal();
  render();
}

function onStrokesSnapshot(data) {
  const r = Number(data.round) || 0;
  if (r !== boardRound) resetBoardFor(r);
  if (board) board.replay(Array.isArray(data.events) ? data.events : []);
  boardSeq = Number(data.seq) || 0;
  if (boardSeq > strokeSeq) strokeSeq = boardSeq;
}

function onStrokeEvent(data) {
  if (Number(data.round) !== boardRound) return;
  const seq = Number(data.seq) || 0;
  if (seq <= boardSeq) return;   // 重复 / 旧帧：丢弃
  boardSeq = seq;
  if (board) board.apply(data);
}

function onGuessResult(data) {
  const verdict = String(data.verdict || "");
  if (verdict === "correct") {
    guessHint.textContent = `猜对了！+${Number(data.points) || 0} 分`;
    guessHint.className = "draw-guess-hint is-good";
  } else if (verdict === "close") {
    guessHint.textContent = String(data.hint || "很接近了");
    guessHint.className = "draw-guess-hint is-close";
  } else {
    guessHint.textContent = "不对哦，再想想";
    guessHint.className = "draw-guess-hint is-wrong";
  }
}

function resetGuessHint() {
  guessHint.textContent = "";
  guessHint.className = "draw-guess-hint";
  guessInput.value = "";
}

function onRoundEnd(data) {
  const word = String(data.word || "");
  const reason = String(data.reason || "");
  if (feed) {
    const who = (data.correctSeats || []).length ? "有人猜对" : (reason === "timeout" ? "时间到" : "本回合作废");
    feed.push("round_end", `答案是「${word}」· ${who}`, {
      tag: Number(data.drawerPoints) > 0 ? `画者 +${Number(data.drawerPoints)}` : ""
    });
  }
  showNotice(`答案是「${word}」`, "info");
  myWord = "";
  myWordRound = -1;
  render();
}

function onResult(data) {
  const winners = Array.isArray(data.winners) ? data.winners : [];
  const names = winners.map((n) => nameOf(n)).filter(Boolean);
  if (feed) {
    feed.push("win", names.length ? `${names.join("、")} 本局得分第一` : "本局结束");
  }
  showNotice(names.length ? `本局结束，${names.join("、")} 得分第一` : "本局结束", "info");
  if (mySeat !== 0 && window.MiniArcadeSound) {
    if (winners.includes(mySeat) && MiniArcadeSound.win) MiniArcadeSound.win();
    else if (MiniArcadeSound.lose) MiniArcadeSound.lose();
  }
}

// ===== 渲染 =====
function nameOf(seat) {
  const p = playersList.find((x) => x.player === seat);
  return p ? p.name : "";
}

function render() {
  renderRoundBar();
  renderTime();
  renderBoard();
  renderToolbar();
  renderGuessForm();
  renderActions();
  renderPlayersBar();
  renderScoreboard();
  renderStatus();
}

function renderRoundBar() {
  if (phase === "playing" && totalRounds > 0) {
    roundLabel.textContent = `第 ${Math.min(round + 1, totalRounds)} / ${totalRounds} 回合`;
  } else if (phase === "finished") {
    roundLabel.textContent = "本局结束";
  } else {
    roundLabel.textContent = "等待房主开始";
  }
  const drawerName = nameOf(drawerSeat);
  drawerLabel.textContent = drawerSeat && phase === "playing"
    ? `画者：${drawerName || `${drawerSeat} 号位`}${mySeat === drawerSeat ? "（你）" : ""}`
    : "画者：—";
  if (phase === "playing" && inRound()) {
    const bits = [];
    if (wordLen > 0) bits.push(`${wordLen} 个字`);
    if (categoryLabel || category) bits.push(categoryLabel || category);
    hintLabel.textContent = bits.length ? `提示：${bits.join(" · ")}` : "提示：—";
  } else if (phase === "playing" && revealWord) {
    hintLabel.textContent = `上一回合答案：「${revealWord}」`;
  } else {
    hintLabel.textContent = "提示：—";
  }
}

function serverNow() {
  return Date.now() + serverOffset;
}

function remainingMs() {
  if (phase !== "playing" || !inRound() || !startedAt || !roundDuration) return 0;
  return Math.max(0, startedAt + roundDuration - serverNow());
}

function renderTime() {
  if (phase !== "playing" || !inRound() || !roundDuration) {
    timeFill.style.width = "0%";
    timeLabel.textContent = phase === "playing" ? "回合结算中…" : "—";
    timeBar.setAttribute("aria-valuenow", "0");
    return;
  }
  const left = remainingMs();
  const pct = Math.max(0, Math.min(100, (left / roundDuration) * 100));
  timeFill.style.width = pct.toFixed(1) + "%";
  timeLabel.textContent = `${Math.ceil(left / 1000)} 秒`;
  timeBar.setAttribute("aria-valuenow", String(Math.round(pct)));
  timeBar.classList.toggle("is-low", left < 10000);
}

function renderBoard() {
  if (!board) return;
  const drawable = canDrawNow();
  board.setInteractive(drawable);
  if (boardMask) {
    const waiting = phase === "waiting";
    boardMask.classList.toggle("hidden", !waiting);
    if (waiting) boardMaskText.textContent = "等房主点「开始游戏」";
  }
  const showWord = canDrawNow() && myWord !== "" && myWordRound === round;
  drawerWord.classList.toggle("hidden", !showWord);
  if (showWord) drawerWordText.textContent = myWord;
}

function renderToolbar() {
  const drawable = canDrawNow();
  toolbar.classList.toggle("hidden", !drawable);
  if (!drawable || !board) return;
  const tool = board.getTool();
  toolDraw.classList.toggle("active", tool.mode === "draw");
  toolErase.classList.toggle("active", tool.mode === "erase");
  widthLabel.textContent = String(tool.width);
  for (const b of colorRow.querySelectorAll(".draw-color")) {
    b.classList.toggle("active", b.dataset.color === tool.color);
  }
}

function renderGuessForm() {
  const guessable = canGuessNow();
  guessForm.classList.toggle("hidden", !guessable);
  guessBtn.disabled = !guessable;
  if (!guessable) return;
  if (!guessHint.textContent) {
    guessHint.textContent = "答案由服务端判定；猜错只有你自己看得到";
    guessHint.className = "draw-guess-hint";
  }
}

function renderActions() {
  startBtn.classList.toggle("hidden", !(canStart && mySeat !== 0 && isHost()));
}

function isHost() {
  return !!hostUid && !!currentUser && String(hostUid) === String(currentUser.uid);
}

function renderPlayersBar() {
  playersBar.textContent = "";
  for (const p of playersList.filter((x) => x.player !== 0)) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "player-chip" + (p.player === drawerSeat && phase === "playing" ? " active-turn" : "");
    const role = document.createElement("span");
    role.className = "chip-role spec";
    role.textContent = String(p.player);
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
    if (p.player === drawerSeat && phase === "playing") {
      const tag = document.createElement("i");
      tag.className = "chip-drawer";
      tag.textContent = "画";
      chip.appendChild(tag);
    }
    if (p.uid) chip.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(p.uid); });
    playersBar.appendChild(chip);
  }
  const specs = playersList.filter((x) => x.player === 0);
  spectatorsBtn.classList.toggle("hidden", specs.length === 0);
  spectatorsLabel.textContent = `观战 ${specs.length} 人`;
  renderPeopleList();
}

function renderPeopleList() {
  peopleList.textContent = "";
  const order = (p) => (p.player === 0 ? 99 : p.player);
  for (const p of [...playersList].sort((a, b) => order(a) - order(b))) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "people-row";
    const role = document.createElement("span");
    role.className = "chip-role spec";
    role.textContent = p.player === 0 ? "观" : String(p.player);
    const nm = document.createElement("span");
    nm.className = "people-name";
    nm.textContent = p.name + (p.player === mySeat ? "（你）" : "");
    const tag = document.createElement("span");
    tag.className = "people-tag";
    tag.textContent = p.connected === false ? "掉线" : p.player === 0 ? "观战中" : `${Number(p.score) || 0} 分`;
    row.append(role, nm, tag);
    if (p.uid) row.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(p.uid); });
    peopleList.appendChild(row);
  }
}

function renderScoreboard() {
  if (!scoreboardEl) return;
  scoreboardEl.textContent = "";
  const head = document.createElement("div");
  head.className = "draw-score-head";
  const title = document.createElement("h2");
  title.textContent = "得分榜";
  const sub = document.createElement("span");
  sub.textContent = phase === "playing" ? `已打 ${roundsPlayed} / ${totalRounds} 回合` : "按座位显示";
  head.append(title, sub);
  scoreboardEl.appendChild(head);

  const seated = playersList.filter((x) => x.player !== 0).sort((a, b) => a.player - b.player);
  if (!seated.length) {
    const empty = document.createElement("p");
    empty.className = "draw-score-empty";
    empty.textContent = "入座后这里会显示每个人的分数";
    scoreboardEl.appendChild(empty);
    return;
  }
  const top = seated.reduce((m, p) => Math.max(m, Number(scores[String(p.player)]) || 0), 0);
  const list = document.createElement("ol");
  list.className = "draw-score-list";
  for (const p of seated) {
    const score = Number(scores[String(p.player)]) || 0;
    const li = document.createElement("li");
    li.className = "draw-score-row"
      + (p.player === mySeat ? " is-me" : "")
      + (top > 0 && score === top ? " is-top" : "")
      + (p.player === drawerSeat && phase === "playing" ? " is-drawer" : "");
    const no = document.createElement("span");
    no.className = "draw-score-no";
    no.textContent = String(p.player);
    const nm = document.createElement("span");
    nm.className = "draw-score-name";
    nm.textContent = p.name + (p.connected === false ? "（掉线）" : "");
    const pts = document.createElement("b");
    pts.className = "draw-score-pts";
    pts.textContent = String(score);
    li.append(no, nm, pts);
    if (p.player === drawerSeat && phase === "playing") {
      const tag = document.createElement("i");
      tag.className = "draw-score-tag";
      tag.textContent = "画者";
      li.appendChild(tag);
    }
    list.appendChild(li);
  }
  scoreboardEl.appendChild(list);
}

function renderStatus() {
  if (phase === "playing") {
    if (canDrawNow()) statusEl.textContent = "你是本回合的画者：画出答案，别把词写出来";
    else if (canGuessNow()) statusEl.textContent = "看画板，在下面输入你猜的词";
    else statusEl.textContent = "本回合结算中…";
  } else if (phase === "finished") {
    statusEl.textContent = "本局已结束";
  } else {
    const seated = playersList.filter((p) => p.player !== 0).length;
    statusEl.textContent = `等待玩家加入（${seated}/${maxSeats}）`;
  }
}

// ===== 猜词（受限输入：与 worker/draw-rules.js 的 validateGuess 一致）=====
function validateGuessLocal(raw) {
  const cleaned = String(raw == null ? "" : raw).normalize("NFKC").replace(ZERO_WIDTH_RE, "").trim();
  if (!cleaned) return { ok: false, text: "请输入要猜的词" };
  if ([...cleaned].length > MAX_GUESS_LEN) return { ok: false, text: `猜词最多 ${MAX_GUESS_LEN} 个字` };
  if (!GUESS_CLEAN_RE.test(cleaned)) return { ok: false, text: "只能输入中文、英文或数字" };
  return { ok: true, text: cleaned };
}

function submitGuess() {
  if (!canGuessNow()) return;
  const v = validateGuessLocal(guessInput.value);
  if (!v.ok) {
    guessHint.textContent = v.text;
    guessHint.className = "draw-guess-hint is-wrong";
    return;
  }
  const wait = guessCooldownUntil - Date.now();
  if (wait > 0) {
    guessHint.textContent = `猜得太快了，${Math.ceil(wait / 1000)} 秒后再试`;
    guessHint.className = "draw-guess-hint is-wrong";
    return;
  }
  guessCooldownUntil = Date.now() + GUESS_MIN_INTERVAL_MS;
  send({ type: "guess", text: v.text, round });
  guessInput.value = "";
  guessHint.textContent = "已提交，等服务端判定…";
  guessHint.className = "draw-guess-hint";
}

guessForm.addEventListener("submit", (e) => {
  e.preventDefault();
  submitGuess();
});

// ===== 画笔工具 =====
function buildColorRow() {
  if (!colorRow) return;
  colorRow.textContent = "";
  for (const color of COLORS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "draw-color";
    b.dataset.color = color;
    b.title = "颜色 " + color;
    b.setAttribute("aria-label", "颜色 " + color);
    b.style.background = color;
    b.addEventListener("click", () => {
      if (!board) return;
      board.setTool({ mode: "draw", color });
      renderToolbar();
    });
    colorRow.appendChild(b);
  }
}

toolDraw.addEventListener("click", () => { if (board) { board.setTool({ mode: "draw" }); renderToolbar(); } });
toolErase.addEventListener("click", () => { if (board) { board.setTool({ mode: "erase" }); renderToolbar(); } });
toolClear.addEventListener("click", () => { if (board && canDrawNow()) board.clear(); });
widthRange.addEventListener("input", () => {
  if (!board) return;
  board.setTool({ width: Number(widthRange.value) || 4 });
  widthLabel.textContent = String(board.getTool().width);
});

// ===== 座位 / 房主 / 离开 =====
function renderSeatPanel() {
  if (!seatGrid) return;
  MiniArcadeRoomUI.seatGrid(seatGrid, {
    maxSeats,
    players: playersList,
    mySeat,
    isHost: isHost(),
    locked: phase === "playing",
    botLocked: true,
    onSit: (seat) => { intentMode = "play"; send({ type: "sit", seat }); },
    onSpectate: () => { if (phase !== "playing") { intentMode = "spectate"; send({ type: "stand" }); } },
    onProfile: (uid) => { location.href = "profile.html?uid=" + encodeURIComponent(uid); }
  });
  if (seatHint) {
    seatHint.textContent = phase === "playing"
      ? "对局进行中，暂时不能换座位；可以留在观战席看完这局。"
      : "入座参与对局（2–6 人）；观战席不限人数。本游戏不支持电脑。";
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
  if (mySeat !== 0 && phase !== "playing") {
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
startBtn.addEventListener("click", () => send({ type: "start" }));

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
    const res = await fetch("/api/room/new?game=drawguess" + (isPublic ? "" : "&private=1"), { method: "POST" });
    const data = await res.json();
    if (!data.room) throw new Error(data.error || "分配失败");
    lobbyMsg.textContent = "";
    connect(data.room, intentMode);
    if (!isPublic) setTimeout(() => showNotice("私密房间：不会出现在首页列表，把房间号或链接发给朋友", "info"), 900);
    history.replaceState(null, "", "draw.html?room=" + encodeURIComponent(data.room));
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
    if (data.game && data.game !== "drawguess") {
      lobbyMsg.textContent = "这是别的游戏的房间号，你画我猜请使用自己的房间";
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
  const link = location.origin + "/draw?room=" + encodeURIComponent(roomLabel.textContent);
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

// ===== 提示条 =====
let noticeTimer = null;
function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => noticeEl.classList.add("hidden"), type === "error" ? 4000 : 3000);
}

// ===== 快捷发言（白名单，不含自由文本）=====
async function loadChatOptions() {
  try {
    const res = await fetch("/api/chat/options");
    chatOptions = await res.json();
    renderChatGrid();
  } catch (e) { /* 忽略 */ }
}

function renderChatGrid() {
  if (!chatOptions) return;
  chatGrid.textContent = "";
  if (chatTab === "text") {
    for (const item of chatOptions.texts || []) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-item tone-" + (item.tone || "neutral");
      b.textContent = item.text;
      b.addEventListener("click", () => sendSay(item));
      chatGrid.appendChild(b);
    }
  } else {
    for (const emoji of chatOptions.emojis || []) {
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

function showBubble(msg) {
  if (!bubbleLayer) return;
  if (window.MiniArcadeSettings && !MiniArcadeSettings.get("chatBubble")) return;
  const b = document.createElement("div");
  b.className = "bubble " + (msg.player === mySeat ? "right" : msg.player === 0 ? "center" : "left");
  const who = document.createElement("span");
  who.className = "bubble-name";
  who.textContent = String(msg.name || "");
  const body = document.createElement("span");
  body.className = "bubble-body" + (msg.kind === "emoji" ? " bubble-emoji" : "");
  body.textContent = msg.kind === "emoji" ? String(msg.emoji || "") : String(msg.text || "");
  b.append(who, body);
  if (msg.uid) {
    b.classList.add("clickable");
    b.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(msg.uid); });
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
buildColorRow();
loadChatOptions();
if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);
if (window.MiniArcadeFeed) {
  feed = MiniArcadeFeed.create(el("feed"), {
    visible: 6,
    empty: "开局后，新回合、猜对、揭晓答案这些关键时刻会记在这里"
  });
}
if (window.MiniArcadeSettings && el("publicRoom")) {
  el("publicRoom").checked = MiniArcadeSettings.get("autoPublic");
}

// 剩余时间条：按服务端 startedAt + roundDuration 与 serverNow 对齐，不靠本地倒计时
tickTimer = setInterval(() => {
  if (!document.hidden) renderTime();
}, 200);
window.addEventListener("resize", () => { if (board) board.resize(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden && board) board.resize(); });

(async () => {
  const ok = await requireLogin();
  if (!ok) return;
  if (inviteRoom) {
    roomInput.value = inviteRoom;
    lobbyMsg.textContent = "正在通过邀请链接加入房间…";
    await joinRoom(inviteRoom);
  } else if (window.MiniArcadeGuide) {
    MiniArcadeGuide.maybeTour("drawLobby", { delay: 700 });
  }
})();

window.__pageReady = "draw";
