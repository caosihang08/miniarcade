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
const rematchBar = el("rematchBar");
const rematchText = el("rematchText");
const rematchAcceptBtn = el("rematchAcceptBtn");
const rematchDeclineBtn = el("rematchDeclineBtn");
const rematchBtn = el("rematchBtn");
const rematchBtn2 = el("rematchBtn2");
const rematchHint = el("rematchHint");
const roleChoice = el("roleChoice");
const chatBtn = el("chatBtn");
const chatPanel = el("chatPanel");
const chatGrid = el("chatGrid");
const closeChatBtn = el("closeChatBtn");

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
let turnSeq = 0;
let homeShow = [];
let rematchBy2 = 0;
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
let reconnectAttempts = 0;
let noticeTimer = null;
let boardReady = false;
let canStart = false;
let feed = null;
let chatOptions = null;
let chatTab = "text";
let sayCooldownUntil = 0;
let feedSeeded = false;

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

function personSvg(faction, year, size, mood) {
  return MiniArcadeLudoBoard.personSvg(board, faction, year, size, mood);
}

// 进地道后只在门楼展示一个回合：turnSeq 前进一格就收回营地
// 同一个人连掷 6 时 turnSeq 不动，一回合里接连进的多枚会一起留在门楼
function homeShowing() {
  if (!Array.isArray(homeShow) || !homeShow.length) return [];
  const turns = board && board.homeShowTurns !== undefined ? board.homeShowTurns : 1;
  return homeShow.filter((h) => h && (turnSeq || 0) - (h.seq || 0) <= turns);
}

function truckSvg(faction) {
  return MiniArcadeLudoBoard.truckSvg(board, faction);
}

function pieceLabel(seat, idx) {
  const faction = factions[String(seat)] ?? 0;
  const f = board.factions[faction] || board.factions[0];
  return f.name + ["大一", "大二", "大三", "大四"][idx];
}

function nameOf(seat) {
  const p = playersList.find((x) => x.player === seat);
  return p ? p.name : "玩家" + seat;
}

// 地道舞台：刚进地道的棋子在这里欢呼一个回合（同回合多枚并排站）
function renderHomeStage(items, homeOf) {
  const stage = boardApi && boardApi.homeStage;
  if (!stage) return;
  const list = items.slice(0, 4);
  const last = list[list.length - 1];
  const fleetSize = last ? (pieces[String(last.seat)] || []).length : 4;
  const allHome = last ? homeOf(last.seat) >= fleetSize : false;
  const glow = ((board && board.factions[last ? last.faction : 0]) || {}).color || "#f2cc60";
  const bits = Array.from({ length: 12 }, (_, i) =>
    `<i style="--x:${(i * 29 + 7) % 100}%;--d:${(i % 6) * 0.1}s;--r:${(i % 2 ? 1 : -1) * 32}deg"></i>`).join("");
  const persons = list.map((it, i) => `
    <span class="home-person" style="--i:${i}" title="${pieceLabel(it.seat, it.piece)} · 已进地道">
      ${personSvg(it.faction, it.piece, 30, "cheer")}
    </span>`).join("");
  const caption = allHome
    ? "全员到齐！"
    : list.length > 1 ? `进地道 ×${list.length}` : "地道！";
  stage.classList.toggle("is-solo", list.length === 1);
  stage.classList.toggle("is-group", list.length > 1);
  stage.innerHTML = `
    <span class="home-ring" style="--glow:${glow}" aria-hidden="true"></span>
    <span class="home-beam" style="--glow:${glow}" aria-hidden="true"></span>
    <span class="home-crowd">${persons}</span>
    <span class="home-confetti" aria-hidden="true">${bits}</span>
    <span class="home-caption">${caption}</span>`;
  stage.classList.add("is-on");
}

// 营地凯旋席：展示完一个回合的棋子收回出发点，举手庆祝表示"已完成"
function renderCampCheer(faction, seat, idx, nth) {
  const row = boardApi && boardApi.camps && boardApi.camps[faction];
  if (!row) return;
  const fig = document.createElement("span");
  fig.className = "camp-cheer-item";
  fig.style.setProperty("--i", String(nth - 1));
  fig.title = pieceLabel(seat, idx) + " · 已进地道";
  fig.innerHTML = personSvg(faction, idx, 16, "cheer");
  row.appendChild(fig);
  let badge = row.querySelector(".camp-cheer-n");
  if (!badge) {
    badge = document.createElement("b");
    badge.className = "camp-cheer-n";
    row.appendChild(badge);
  }
  badge.textContent = "凯旋 " + nth;
}

function renderPieces() {
  if (!boardReady) return;
  boardEl.querySelectorAll(".ludo-piece").forEach((n) => n.remove());
  const camps = boardApi.camps || {};
  Object.keys(camps).forEach((k) => { if (camps[k]) camps[k].textContent = ""; });
  if (boardApi.homeStage) {
    boardApi.homeStage.textContent = "";
    boardApi.homeStage.classList.remove("is-on", "is-solo", "is-group");
  }

  const occupied = new Map();
  const show = homeShowing();
  const onStage = new Set(show.map((h) => h.seat + ":" + h.piece));
  const stageItems = [];
  const cheer = {};

  for (const seat of [1, 2, 3, 4]) {
    const faction = factions[String(seat)] ?? 0;
    (pieces[String(seat)] || []).forEach((pos, idx) => {
      if (!pos) return;

      // 已进地道：刚进门的（本回合内可能有多枚）留在中央门楼庆祝，其余收回营地凯旋席
      if (pos.z === "home") {
        if (onStage.has(seat + ":" + idx)) {
          stageItems.push({ seat, piece: idx, faction });
        } else {
          cheer[faction] = (cheer[faction] || 0) + 1;
          renderCampCheer(faction, seat, idx, cheer[faction]);
        }
        return;
      }

      const cell = cellAt(pos, faction);
      if (!cell) return;
      const key = cellKey(cell.dataset.r, cell.dataset.c);
      const n = occupied.get(key) || 0;
      occupied.set(key, n + 1);
      const wrap = document.createElement("div");
      const waiting = pos.z === "base" || pos.z === "gate";
      wrap.className = "ludo-piece tone-" + faction + (waiting ? " is-idle" : "");
      wrap.style.setProperty("--stack", String(n));
      wrap.dataset.seat = String(seat);
      wrap.dataset.piece = String(idx);
      wrap.innerHTML = personSvg(faction, idx, pos.z === "base" ? 29 : 27,
        waiting ? "idle" : "march");
      wrap.title = pieceLabel(seat, idx)
        + (pos.z === "base" ? " · 校门待发，掷 6 出发"
          : pos.z === "gate" ? " · 停在校门口，掷任意点数上路" : "");
      if (mySeat === seat && phase === "playing" && dice) wrap.classList.add("movable");
      wrap.addEventListener("click", () => onPieceClick(idx));
      cell.appendChild(wrap);
    });
  }

  if (stageItems.length) {
    const homeOf = (seat) => (pieces[String(seat)] || []).filter((p) => p && p.z === "home").length;
    renderHomeStage(stageItems, homeOf);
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
  if (connect._joinedRoom !== roomId) connect._joinedRoom = "";
  manualLeave = false;
  wasKicked = false;
  pendingLeave = false;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) { try { ws.close(); } catch (e) { /* 已关 */ } }
  currentRoom = roomId;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${protocol}//${location.host}/ws?room=${encodeURIComponent(roomId)}&mode=${encodeURIComponent(mode || intentMode)}`;
  const sock = new WebSocket(url);
  ws = sock;
  if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) MiniArcadeRoomUI.trackRtt(sock, "ludo");
  sock.onopen = () => {
    if (sock !== ws) return;
    connect._joinedRoom = roomId;
    reconnectAttempts = 0;
    statusEl.textContent = "已连接";
  };
  sock.onmessage = (ev) => {
    if (sock !== ws) return;
    let data;
    try { data = JSON.parse(ev.data); } catch (e) { return; }
    handleMessage(data);
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    if (manualLeave || wasKicked || pendingLeave) return;
    if (connect._joinedRoom !== roomId) {
      // 握手就失败：房间号不存在或已回收，继续重连没有意义
      statusEl.textContent = "进入房间失败";
      if (new URLSearchParams(location.search).get("room")) {
        location.replace("/?gone=1");
      } else {
        // 回到大厅，避免卡在一张已经失效的牌桌上
        gameRoom.classList.add("hidden");
        lobby.classList.remove("hidden");
        lobbyMsg.textContent = "进入房间失败：房间可能已被回收，请重新建房或让房主重发邀请链接";
      }
      return;
    }
    if (reconnectAttempts >= 10) {
      statusEl.textContent = "重连失败，请回主页重新加入";
      return;
    }
    statusEl.textContent = "连接断开，正在重连…";
    const delay = Math.min(1000 * Math.pow(1.4, reconnectAttempts), 6000);
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => connect(currentRoom, intentMode), delay);
  };
  sock.onerror = () => { /* close 统一处理 */ };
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
      // 首次进房的分步引导
      if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("ludoRoom", { delay: 1000 });
      break;
    case "state":
      if (data.hostUid !== undefined) hostUid = data.hostUid;
      applyState(data);
      break;
    case "rolled":
      if (window.MiniArcadeSound && !(optimisticRoll && data.seat === mySeat)) MiniArcadeSound.dice();
      clearOptimisticRoll();
      if (data.burned) {
        showNotice("连掷三个 6，本回合作废", "error");
        if (feed) feed.push("info", `${nameOf(data.seat)} 连掷三个 6，回合作废`);
      } else {
        showNotice(`掷出 ${data.value}${data.needPass ? " · 无棋可走，请过牌" : " · 选一位大运出发"}`, "info");
        if (feed && data.value === 6) feed.push("six", `${nameOf(data.seat)} 掷出 6，再来一次`);
      }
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
      if (feed && isTruck) feed.push("truck", `${nameOf(data.seat)} 的大运一路直达 12 格`);
      break;
    case "captured":
      if (window.MiniArcadeSound) MiniArcadeSound.capture();
      showNotice("撞上了！对手大运回营", "info");
      if (feed) feed.push("capture", `${nameOf(data.by)} 撞下 ${nameOf(data.victim)} 的大运`, { tag: "再来一次" });
      break;
    case "arrived": {
      if (window.MiniArcadeSound) MiniArcadeSound.didao();
      const done = data.total && data.home >= data.total;
      const progress = data.home ? `（${data.home}/${data.total || 4}）` : "";
      showNotice(done ? "全员进地道！地地道道地道~" : `地地道道地道~ 到位${progress}`, "info");
      if (feed) feed.push("home", `${nameOf(data.seat)} 的大运进地道${progress}！`, { tag: done ? "全员到齐" : "地地道道" });
      break;
    }
    case "finished":
      scoreboard = data.scoreboard || [];
      if (rematchBtn2 && mySeat > 0) rematchBtn2.classList.remove("hidden");
      if (feed && data.winner) feed.push("win", `${nameOf(data.winner)} 四辆大运全部进地道，拿下第一`);
      renderScoreboard();
      scorePanel.classList.remove("hidden");
      if (window.MiniArcadeSound) MiniArcadeSound.bgmStop(); // 对局结束，停掉背景音乐
      if (mySeat !== 0) {
        if (data.winner === mySeat) {
          if (window.MiniArcadeSound) MiniArcadeSound.win();
          if (window.MiniArcadeSound) MiniArcadeSound.didao();
        } else if (window.MiniArcadeSound) MiniArcadeSound.lose();
      }
      break;
    case "rematchRequested":
      rematchBy2 = data.by || 0;
      if (rematchBy2 && rematchBy2 !== mySeat) {
        rematchText.textContent = `${nameOf(rematchBy2)} 邀请再来一局`;
        rematchBar.classList.remove("hidden");
      } else {
        rematchBar.classList.add("hidden");
        if (rematchHint) rematchHint.textContent = data.bot ? "电脑接受了邀请，马上开始…" : "已发出邀请，等待对方…";
        if (rematchBtn) rematchBtn.disabled = true;
      }
      break;
    case "rematchDeclined":
      rematchBy2 = 0;
      rematchBar.classList.add("hidden");
      if (rematchHint) rematchHint.textContent = "对方拒绝了邀请";
      if (rematchBtn) rematchBtn.disabled = false;
      break;
    case "started":
      if (window.MiniArcadeSound) {
        MiniArcadeSound.start();
        MiniArcadeSound.bgmStart("ludo"); // 对局背景音乐（循环，音量跟随设置）
      }
      scorePanel.classList.add("hidden");
      rematchBy2 = 0;
      rematchBar.classList.add("hidden");
      if (rematchHint) rematchHint.textContent = "";
      if (rematchBtn) rematchBtn.disabled = false;
      if (rematchBtn2) { rematchBtn2.disabled = false; rematchBtn2.classList.add("hidden"); }
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      // 中途加入时可能迟到收到 started，此时战报已有内容，不能清空重来
      // 服务端保证 started 在"新一局的 state"之后到达，这里无条件清空并写开局
      if (feed) {
        feed.clear();
        feed.push("start", "对局开始，掷出 6 才能派大运出发");
        feedSeeded = true;
      }
      break;
    case "seat":
      mySeat = data.player;
      intentMode = data.player > 0 ? "play" : "spectate";
      if (data.player > 0) { showNotice(`你已入座 ${data.player} 号位`, "info"); closeSeatPanel(); }
      break;
    case "seatChanged":
      if (window.MiniArcadeSound) MiniArcadeSound.seat();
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
      manualLeave = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (window.MiniArcadeSound) MiniArcadeSound.bgmStop();
      try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
      scorePanel.classList.add("hidden");
      location.replace("/?closed=1");
      break;
    case "left":
      manualLeave = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      if (window.MiniArcadeSound) MiniArcadeSound.bgmStop();
      try { if (ws) ws.close(); } catch (e) { /* 已关 */ }
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      scorePanel.classList.add("hidden");
      lobbyMsg.textContent = "已离开房间";
      if (window.MiniArcadeOdds) MiniArcadeOdds.reset();
      if (window.MiniArcadeCheer) MiniArcadeCheer.reset();
      break;
    case "kicked":
      wasKicked = true;
      if (window.MiniArcadeSound) MiniArcadeSound.bgmStop();
      clearTimeout(reconnectTimer);
      gameRoom.classList.add("hidden");
      lobby.classList.remove("hidden");
      lobbyMsg.textContent = data.text || "该账号已在其他窗口进入房间";
      break;
    case "error":
      rollbackOptimisticRoll();
      showNotice(data.text || "操作失败", "error");
      break;
    case "system":
      if (data.text) showNotice(data.text, "info");
      break;
    case "opponentLeft":
      showNotice(data.text || "有人掉线了，60 秒内可重连回原座位", "info");
      break;
    case "odds":
      // T6：服务端算完这一步的胜率后推来的轻量消息，只做展示
      if (window.MiniArcadeOdds) MiniArcadeOdds.onMessage(data);
      break;
    case "leaderboardStale":
      showNotice("战绩写入失败，稍后刷新页面即可看到最新积分", "error");
      break;
    case "leaderboardUpdated":
      break;
  }
}

// 背景音乐跟着对局阶段走：重连、晚进房、再来一局都能自动接上
function syncBgm() {
  const S = window.MiniArcadeSound;
  if (!S || !S.bgmStart) return;
  if (S.bgmSync) S.bgmSync();   // 音量/音效开关变化即时生效（说明书承诺"音量跟随设置"）
  if (phase === "playing") {
    if (!S.bgmPlaying()) S.bgmStart("ludo");
  } else if (S.bgmPlaying()) {
    S.bgmStop();
  }
}

// 设置里的音量或音效开关一变，背景音乐立刻跟着变（对局中不用等下一条状态消息）
if (window.MiniArcadeSettings && MiniArcadeSettings.subscribe) {
  MiniArcadeSettings.subscribe((key) => {
    if (key !== "sound" && key !== "volume" && key !== "*") return;
    syncBgm();
  });
}

function applyState(s) {
  clearOptimisticRoll();
  rollBtn.disabled = false;
  const wasPlaying = phase === "playing";
  mySeat = s.you;
  if (s.hostUid !== undefined) hostUid = s.hostUid;
  phase = s.phase;
  playersList = s.players || [];
  factions = s.factions || {};
  pieces = s.pieces || {};
  turn = s.turn;
  turnSeq = s.turnSeq || 0;
  homeShow = Array.isArray(s.homeShow) ? s.homeShow : (s.homeShow ? [s.homeShow] : []);
  dice = s.dice || 0;
  needPass = !!s.needPass;
  winner = s.winner || 0;
  scoreboard = s.scoreboard || [];
  rematchBy2 = s.rematchBy || 0;
  lastAction = s.lastAction || "";
  canStart = !!s.canStart;

  if (phase !== "playing") feedSeeded = false;
  if (feed && !feedSeeded && phase === "playing") {
    feedSeeded = true;
    feed.push("info", "对局进行中，从这一刻开始记录战报");
    if (lastAction) feed.push("info", lastAction);
  }

  renderPlayers();
  renderPieces();
  renderTurn();
  renderFleet();
  syncBgm();
  if (seatPanel && !seatPanel.classList.contains("hidden")) renderSeatPanel();
  if (phase === "playing" && !wasPlaying && window.MiniArcadeGuide) {
    MiniArcadeGuide.hintOnce("ludo", "dice", "掷出 6 才能派一位大运从校门出发；同色格跳 4 格，专属站台开 12 格。");
  }
}

let lastPlayersSig = "";
function renderPlayers() {
  const sig = `${phase}|${turn}|${mySeat}|` + playersList.map((p) => {
    const fleet = p.player > 0 ? (pieces[String(p.player)] || []) : null;
    const homeN = fleet ? fleet.filter((x) => x && x.z === "home").length : 0;
    return `${p.player}:${p.faction ?? 0}:${p.name}:${p.connected === false ? 0 : 1}:${p.isHost ? 1 : 0}:${homeN}`;
  }).join(",");
  if (sig === lastPlayersSig) return;
  lastPlayersSig = sig;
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
    if (p.player > 0) {
      const fleet = pieces[String(p.player)] || [];
      const homeN = fleet.filter((x) => x && x.z === "home").length;
      if (homeN > 0) {
        const badge = document.createElement("i");
        badge.className = "chip-home";
        badge.textContent = `进 ${homeN}/${fleet.length || 4}`;
        chip.appendChild(badge);
      }
    }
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
    state.textContent = !pos || pos.z === "base" ? "校门待发"
      : pos.z === "gate" ? "校门口待发"
      : pos.z === "home" ? "已进地道"
      : pos.z === "lane" ? `归家道 ${pos.i + 1}/5` : `环路 ${pos.i + 1}/52`;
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
    // 人机没有账号：只展示这一局的表现分，不产生实际加减分
    delta.textContent = (r.isBot ? "表现 " : "") + (r.delta > 0 ? "+" : "") + (r.delta || 0)
      + (r.capped ? " · 今日人机上限" : "");
    if (r.isBot) delta.title = "电脑没有账号，只参与名次计算，不计入积分";
    if (r.capped) delta.title = "今日从人机对局获得的积分已达上限，超出部分不再计入";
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
let optimisticRoll = false;
let optimisticRollTimer = null;
function clearOptimisticRoll() {
  optimisticRoll = false;
  if (optimisticRollTimer) { clearTimeout(optimisticRollTimer); optimisticRollTimer = null; }
}
function rollbackOptimisticRoll() {
  if (!optimisticRoll) return;
  clearOptimisticRoll();
  rollBtn.disabled = false;
  diceEl.classList.remove("rolling");
}
rollBtn.addEventListener("click", () => {
  if (phase !== "playing" || turn !== mySeat || dice || optimisticRoll) return;
  clearOptimisticRoll();
  optimisticRoll = true;
  optimisticRollTimer = setTimeout(rollbackOptimisticRoll, 2000);
  rollBtn.disabled = true;
  diceEl.classList.add("rolling");
  if (window.MiniArcadeSound) MiniArcadeSound.dice();
  send({ type: "roll" });
});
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
function inviteRematch() {
  if (mySeat === 0 || phase !== "finished") return;
  send({ type: "rematch" });
  if (rematchHint) rematchHint.textContent = "已发出邀请，等待对方…";
  rematchBtn.disabled = true;
  rematchBtn2.disabled = true;
}
rematchBtn.addEventListener("click", inviteRematch);
rematchBtn2.addEventListener("click", () => {
  scorePanel.classList.remove("hidden");
  inviteRematch();
});
rematchAcceptBtn.addEventListener("click", () => {
  rematchBar.classList.add("hidden");
  send({ type: "rematchAccept" });
});
rematchDeclineBtn.addEventListener("click", () => {
  rematchBar.classList.add("hidden");
  send({ type: "rematchDecline" });
});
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
el("copyLinkBtn").addEventListener("click", () => {
  const room = currentRoom || roomLabel.textContent;
  copy(location.origin + "/ludo?room=" + encodeURIComponent(room), "邀请链接已复制");
});


// ===== 局内快捷发言 =====
async function loadChatOptions() {
  try {
    const res = await fetch("/api/chat/options");
    chatOptions = await res.json();
    renderChatGrid();
  } catch (e) { /* 忽略 */ }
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
  if (wait > 0) { showNotice(`说太快了，${Math.ceil(wait / 1000)} 秒后再试`, "error"); return; }
  if (typeof item === "string") send({ type: "say", emoji: item });
  else send({ type: "say", id: item.id });
  sayCooldownUntil = Date.now() + ((chatOptions && chatOptions.minIntervalMs) || 1500);
  chatPanel.classList.add("hidden");
}

// 气泡浮在棋盘下沿，不挡路线
function showBubble(msg) {
  const layer = document.querySelector(".ludo-stage");
  if (!layer) return;
  if (window.MiniArcadeSettings && !MiniArcadeSettings.get("chatBubble")) return;
  const b = document.createElement("div");
  b.className = "bubble ludo-bubble " + (msg.player === mySeat ? "right" : "left");
  const who = document.createElement("span");
  who.className = "bubble-name";
  who.textContent = msg.name;
  const body = document.createElement("span");
  body.className = "bubble-body" + (msg.kind === "emoji" ? " bubble-emoji" : "");
  body.textContent = msg.kind === "emoji" ? msg.emoji : msg.text;
  b.append(who, body);
  if (msg.uid) {
    b.classList.add("clickable");
    b.addEventListener("click", () => { location.href = "profile.html?uid=" + encodeURIComponent(msg.uid); });
  }
  layer.appendChild(b);
  setTimeout(() => {
    b.classList.add("fade-out");
    setTimeout(() => b.remove(), 420);
  }, 2600);
}

if (chatBtn) {
  chatBtn.addEventListener("click", () => {
    const opening = chatPanel.classList.contains("hidden");
    chatPanel.classList.toggle("hidden", !opening);
    if (opening) { chatOptions ? renderChatGrid() : loadChatOptions(); }
  });
}
if (closeChatBtn) closeChatBtn.addEventListener("click", () => chatPanel.classList.add("hidden"));
document.querySelectorAll(".chat-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    chatTab = tab.dataset.tab;
    document.querySelectorAll(".chat-tab").forEach((t) => t.classList.toggle("active", t === tab));
    renderChatGrid();
  });
});
loadChatOptions();
if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);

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

const createBtn = el("createBtn");
createBtn.addEventListener("click", async () => {
  if (!nameInput.value.trim() || createBtn.disabled) return;
  const isPublic = !publicRoom || publicRoom.checked;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("autoPublic", isPublic);
  createBtn.disabled = true;
  lobbyMsg.textContent = "正在分配房间号…";
  try {
    const res = await fetch("/api/room/new?game=ludo" + (isPublic ? "" : "&private=1"), { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.room) { lobbyMsg.textContent = data.error || "建房失败"; return; }
    lobbyMsg.textContent = "";
    // 建房后把房间号写进地址栏，复制邀请链接才带得上房间号
    try { history.replaceState(null, "", "ludo.html?room=" + encodeURIComponent(data.room)); } catch (e) { /* 忽略 */ }
    connect(data.room, intentMode);
  } catch (e) {
    lobbyMsg.textContent = "创建房间失败：" + (e.message || "网络异常");
  } finally {
    createBtn.disabled = false;
  }
});
// 建房默认公开与否跟设置走
if (window.MiniArcadeSettings && publicRoom) {
  publicRoom.checked = MiniArcadeSettings.get("autoPublic");
}

const joinBtn = el("joinBtn");
joinBtn.addEventListener("click", async () => {
  const room = roomInput.value.trim();
  if (!/^\d{6}$/.test(room)) { lobbyMsg.textContent = "请输入 6 位房间号"; return; }
  if (joinBtn.disabled) return;
  joinBtn.disabled = true;
  try {
    const res = await fetch("/api/room/check?room=" + encodeURIComponent(room));
    const data = await res.json().catch(() => ({}));
    if (!data.exists || data.game !== "ludo") { lobbyMsg.textContent = "房间不存在或不是老北京飞行棋"; return; }
    lobbyMsg.textContent = "";
    connect(room, intentMode);
  } catch (e) {
    lobbyMsg.textContent = "检查房间失败：" + e.message;
  } finally {
    joinBtn.disabled = false;
  }
});

(async () => {
  try { await loadBoard(); buildBoard(); }
  catch (e) { lobbyMsg.textContent = "棋盘加载失败，请刷新页面"; return; }
  if (window.MiniArcadeFeed) {
    feed = MiniArcadeFeed.create(el("feed"), {
      visible: 6,
      empty: "开局后，掷出 6、吃子、进地道这些关键时刻会记在这里"
    });
  }
  if (!(await requireLogin())) return;
  const params = new URLSearchParams(location.search);
  const invite = params.get("room");
  if (/^\d{6}$/.test(invite || "")) {
    roomInput.value = invite;
    lobbyMsg.textContent = "正在通过邀请链接进入房间…";
    connect(invite, intentMode);
  }
  if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("ludoLobby", { delay: 800 });
  window.__pageReady = "ludo";
})();
