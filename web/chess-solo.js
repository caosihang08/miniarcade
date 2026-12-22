// ===== 中国象棋单机版（含人机三档）=====
// 规则来自 chess-core.js（走法生成与将军判定只读复用 ai-core.js 的象棋内核，与服务端 worker/chess-rules.js 同口径），
// 这里只管交互与展示。联机对局请用 chess.html（服务端权威判定）。
const el = (id) => document.getElementById(id);
const Chess = window.MiniArcadeChess;
const RED = Chess.RED;
const BLACK = Chess.BLACK;

const boardEl = el("board");
const statusEl = el("status");
const noticeEl = el("notice");
const restartBtn = el("restart");
const undoBtn = el("undoBtn");
const soundToggleBtn = el("soundToggle");
const feedEl = el("feed");
const resultBanner = el("resultBanner");
const resultTitle = el("resultTitle");
const resultSub = el("resultSub");
const redNameEl = el("redName");
const blackNameEl = el("blackName");
const redCapturesEl = el("redCaptures");
const blackCapturesEl = el("blackCaptures");
const redWinsEl = el("redWins");
const blackWinsEl = el("blackWins");
const panelRed = el("panelRed");
const panelBlack = el("panelBlack");
const moveListEl = el("moveList");
const moveEmptyEl = el("moveEmpty");
const moveCountLabel = el("moveCountLabel");
const vsBotEl = el("vsBot");
const botLevelEl = el("botLevel");
const botSideEl = el("botSide");

const feed = feedEl && window.MiniArcadeFeed
  ? MiniArcadeFeed.create(feedEl, {
      visible: 5,
      empty: "吃子、将军、将死这些关键时刻会记在这里"
    })
  : null;

let boardApi = null;
let board = [];
let turn = RED;
let moves = [];              // [{ from, to, piece, captured, notation, check }]
let positions = [];          // [{ key, turn, inCheck }]（重复局面 / 长将判定用）
let lastMove = null;
let inCheck = "";
let over = false;
let winner = "";             // "r" / "b" / "draw"
let reason = "";
let selected = null;
let targets = [];
let humanSide = RED;
let botSide = BLACK;
let botThinking = false;
let botTimer = null;
let aiWorker = null;
let aiToken = 0;
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true;

// ===== 偏好：与联机页共用同一份人机配置（难度 / 执子）=====
const CFG_KEY = window.MiniArcadeAI ? MiniArcadeAI.CONFIG_KEY : "miniarcade_bot_config_v1";

function loadConfig() {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(CFG_KEY) || "{}") || {}; } catch (e) { /* 忽略 */ }
  const one = raw.chess || {};
  return {
    enabled: !!one.enabled,
    level: ["easy", "normal", "hard"].includes(one.level) ? one.level : "normal",
    side: one.side === "black" ? "black" : "red"     // 存的是"我执哪一色"
  };
}

function saveConfig() {
  if (!window.MiniArcadeAI) return;
  MiniArcadeAI.setBotConfig("chess", {
    enabled: vsBotEl.checked,
    level: botLevelEl.value,
    side: botSideEl.value
  });
}

// ===== 胜场：只存本机（联机战绩进账号）=====
const WINS_KEY = "miniarcade_chess_wins";
function loadWins() {
  try {
    const data = JSON.parse(localStorage.getItem(WINS_KEY) || "{}") || {};
    return { red: data.red || 0, black: data.black || 0 };
  } catch (e) { return { red: 0, black: 0 }; }
}
function saveWins() {
  try { localStorage.setItem(WINS_KEY, JSON.stringify(wins)); } catch (e) { /* 隐私模式忽略 */ }
}
let wins = loadWins();

function botEnabled() { return !!(window.MiniArcadeAI && vsBotEl && vsBotEl.checked); }
function levelName() {
  return window.MiniArcadeAI && MiniArcadeAI.chessProfile
    ? MiniArcadeAI.chessProfile(botLevelEl.value).name
    : "电脑";
}

function cancelAiWork() {
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  botThinking = false;
  aiToken++;
  if (aiWorker) {
    try { aiWorker.terminate(); } catch (e) { /* 忽略 */ }
    aiWorker = null;
  }
}

// ===== 开局 =====
function newGame() {
  cancelAiWork();
  board = Chess.fenToBoard(Chess.INIT_FEN);
  turn = RED;
  moves = [];
  positions = [Chess.positionEntry(board, turn)];
  lastMove = null;
  inCheck = "";
  over = false;
  winner = "";
  reason = "";
  selected = null;
  targets = [];
  humanSide = botEnabled() && botSideEl.value === "black" ? BLACK : RED;
  botSide = Chess.other(humanSide);
  if (!boardApi) {
    boardApi = MiniArcadeChessBoard.mount(boardEl);
    boardApi.onCellClick = onCell;
  }
  hideResult();
  if (botEnabled()) {
    redNameEl.textContent = humanSide === RED ? "你" : `电脑（${levelName()}）`;
    blackNameEl.textContent = humanSide === BLACK ? "你" : `电脑（${levelName()}）`;
  } else {
    redNameEl.textContent = "红方";
    blackNameEl.textContent = "黑方";
  }
  renderAll();
  if (feed) {
    feed.clear();
    feed.push("start", "新的一局开始，红方先行");
  }
  maybeBot();
}

// ===== 展示 =====
function renderAll() {
  if (!boardApi) return;
  boardApi.render({
    board,
    flipped: botEnabled() && humanSide === BLACK,   // 执黑时翻转：玩家始终在下方
    lastMove,
    selected,
    targets,
    inCheck
  });
  let redCaps = 0;
  let blackCaps = 0;
  for (const m of moves) {
    if (!m.captured) continue;
    const side = m.piece ? m.piece.side : RED;
    if (side === BLACK) blackCaps++; else redCaps++;
  }
  redCapturesEl.textContent = String(redCaps);
  blackCapturesEl.textContent = String(blackCaps);
  redWinsEl.textContent = String(wins.red);
  blackWinsEl.textContent = String(wins.black);
  panelRed.classList.toggle("active", !over && turn === RED);
  panelBlack.classList.toggle("active", !over && turn === BLACK);
  renderMoveList();
  updateStatus();
  updateControls();
}

function updateStatus() {
  if (over) {
    if (winner === "draw") statusEl.textContent = "本局和棋（同一局面第三次出现）";
    else statusEl.textContent = `${winner === BLACK ? "黑方" : "红方"} 获胜！`;
    return;
  }
  if (botThinking) return;
  if (botEnabled() && turn === botSide) {
    statusEl.textContent = `电脑（${levelName()}）思考中…`;
    return;
  }
  const who = turn === BLACK ? "黑方" : "红方";
  statusEl.textContent = inCheck === turn ? `${who}被将军，必须应将` : `${who}走子`;
}

function updateControls() {
  undoBtn.disabled = !moves.length || botThinking;
}

function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => noticeEl.classList.add("hidden"), type === "error" ? 4000 : 3000);
}

function renderMoveList() {
  if (!moveListEl) return;
  moveListEl.textContent = "";
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    const side = m.piece ? m.piece.side : RED;
    const li = document.createElement("li");
    li.className = "chess-move " + (side === BLACK ? "black" : "red");
    const no = document.createElement("span");
    no.className = "chess-move-no";
    no.textContent = (i + 1) + ".";
    const tx = document.createElement("span");
    tx.className = "chess-move-text";
    tx.textContent = m.notation || "";
    li.append(no, tx);
    if (m.captured) {
      const tag = document.createElement("span");
      tag.className = "chess-move-tag is-capture";
      tag.textContent = "吃" + (Chess.pieceName(m.captured) || "子");
      li.appendChild(tag);
    }
    if (m.check) {
      const tag = document.createElement("span");
      tag.className = "chess-move-tag is-check";
      tag.textContent = "将军";
      li.appendChild(tag);
    }
    moveListEl.appendChild(li);
  }
  if (moveEmptyEl) moveEmptyEl.classList.toggle("hidden", moves.length > 0);
  if (moveCountLabel) moveCountLabel.textContent = moves.length + " 手";
  moveListEl.scrollTop = moveListEl.scrollHeight;
}

// ===== 走子 =====
function onCell(r, c) {
  if (over || botThinking) return;
  if (botEnabled() && turn === botSide) {
    showNotice("电脑正在思考", "info");
    return;
  }
  if (selected && targets.some((t) => t.r === r && t.c === c)) {
    doMove(selected, { r, c });
    return;
  }
  const p = board[r] && board[r][c];
  if (p && p.side === turn) {
    if (selected && selected.r === r && selected.c === c) {
      selected = null;
      targets = [];
    } else {
      selected = { r, c };
      targets = Chess.legalMovesFrom(board, r, c).map((m) => ({ r: m.to.r, c: m.to.c }));
      if (!targets.length) showNotice("这个子现在没有能走的地方", "info");
    }
    renderAll();
    return;
  }
  if (selected) {
    selected = null;
    targets = [];
    renderAll();
  }
}

function doMove(from, to) {
  const side = turn;
  const move = Chess.findLegalMove(board, side, from, to);
  if (!move) {
    showNotice("这一步不合规则（不能送将，也不能走被蹩住的路）", "error");
    selected = null;
    targets = [];
    renderAll();
    return;
  }
  const note = Chess.notation(board, move);
  const next = Chess.applyMove(board, move);
  const nextTurn = Chess.other(side);
  const check = Chess.inCheck(next, nextTurn);

  board = next;
  turn = nextTurn;
  lastMove = { from: move.from, to: move.to };
  inCheck = check ? nextTurn : "";
  moves.push({
    from: move.from,
    to: move.to,
    piece: move.piece,
    captured: move.captured || null,
    notation: note,
    check
  });
  positions.push(Chess.positionEntry(next, nextTurn));
  selected = null;
  targets = [];

  MiniArcadeSound.stone(side === RED ? 1 : 2);
  if (move.captured) {
    MiniArcadeSound.capture();
    if (feed) {
      feed.push("capture", `${side === BLACK ? "黑方" : "红方"} ${note}，吃掉${Chess.pieceName(move.captured) || "一子"}`);
    }
  }
  if (check) {
    MiniArcadeSound.take();
    if (feed) feed.push("check", `${side === BLACK ? "黑方" : "红方"} ${note}，将军！`);
  }

  if (judge()) {
    renderAll();
    finish();
    return;
  }
  renderAll();
  maybeBot();
}

// 终局判定：将死 / 困毙 → 三次重复局面 → 长将判负
function judge() {
  const oc = Chess.outcome(board, turn);
  if (oc.over) {
    winner = oc.winner;
    reason = oc.reason;
    over = true;
    return true;
  }
  const rv = Chess.repetitionVerdict(positions);
  if (rv.repeated) {
    if (rv.verdict === "loss") {
      winner = Chess.other(rv.loser);
      reason = "perpetual_check";
    } else {
      winner = "draw";
      reason = "repetition";
    }
    over = true;
    return true;
  }
  return false;
}

function finish() {
  botThinking = false;
  if (winner === RED) wins.red++;
  else if (winner === BLACK) wins.black++;
  if (winner !== "draw") saveWins();
  showResult();
  const who = winner === BLACK ? "黑方" : "红方";
  if (feed) {
    if (winner === "draw") feed.push("info", "同一局面第三次出现，本局和棋");
    else if (reason === "checkmate") feed.push("mate", `将死！${who}获胜`);
    else if (reason === "stalemate") feed.push("win", `困毙（无子可动），${who}获胜`);
    else if (reason === "perpetual_check") feed.push("win", `长将判负，${who}获胜`);
    else feed.push("win", `${who}获胜`);
  }
  if (botEnabled()) {
    if (winner === "draw") MiniArcadeSound.resign();
    else if (winner === humanSide) MiniArcadeSound.win();
    else MiniArcadeSound.lose();
  } else {
    MiniArcadeSound.win();
  }
  renderAll();
}

function showResult() {
  resultBanner.classList.remove("hidden", "win", "lose", "draw");
  const reasonText = {
    checkmate: "将死",
    stalemate: "困毙（无子可动）",
    perpetual_check: "长将判负",
    repetition: "同一局面第三次出现"
  }[reason] || "";
  let title, sub, tone;
  if (winner === "draw") {
    title = "和棋";
    sub = reasonText;
    tone = "draw";
  } else if (botEnabled()) {
    const humanWon = winner === humanSide;
    title = humanWon ? "你赢了" : "你输了";
    sub = `${winner === BLACK ? "黑方" : "红方"} · ${reasonText}`;
    tone = humanWon ? "win" : "lose";
  } else {
    title = (winner === BLACK ? "黑方" : "红方") + "获胜";
    sub = reasonText;
    tone = "win";
  }
  resultTitle.textContent = title;
  resultSub.textContent = sub;
  resultBanner.classList.add(tone);
}

function hideResult() {
  resultBanner.classList.add("hidden");
  resultBanner.classList.remove("win", "lose", "draw");
}

// ===== 悔棋：把局面重建到指定手数（人机局连电脑那一手一起撤掉）=====
function doUndo() {
  if (!moves.length || botThinking) return;
  cancelAiWork();
  let count = moves.length - 1;
  if (botEnabled() && count > 0 && turn === humanSide) count -= 1;   // 人机局：连电脑刚应的那一手一起撤掉
  if (count < 0) count = 0;
  applyHistory(count);
  hideResult();
  selected = null;
  targets = [];
  MiniArcadeSound.undo();
  if (feed) feed.push("undo", "撤回上一手");
  renderAll();
  maybeBot();
}

// 从初始局面重放到第 count 手（纯搬运 + 记谱，规则判定只在落子时做）
function applyHistory(count) {
  const snapshot = moves.slice(0, count);
  board = Chess.fenToBoard(Chess.INIT_FEN);
  turn = RED;
  moves = [];
  positions = [Chess.positionEntry(board, turn)];
  lastMove = null;
  inCheck = "";
  over = false;
  winner = "";
  reason = "";
  for (const m of snapshot) {
    const move = Chess.findLegalMove(board, turn, m.from, m.to);
    if (!move) break;
    const note = Chess.notation(board, move);
    const next = Chess.applyMove(board, move);
    const nextTurn = Chess.other(turn);
    board = next;
    turn = nextTurn;
    lastMove = { from: move.from, to: move.to };
    inCheck = Chess.inCheck(next, nextTurn) ? nextTurn : "";
    moves.push({
      from: move.from,
      to: move.to,
      piece: move.piece,
      captured: move.captured || null,
      notation: note,
      check: inCheck === nextTurn
    });
    positions.push(Chess.positionEntry(next, nextTurn));
  }
}

// ===== 人机：优先放 Web Worker，失败时退回主线程 =====
function scriptVersion(name) {
  const nodes = document.querySelectorAll("script[src]");
  for (const n of nodes) {
    const src = n.getAttribute("src") || "";
    const m = new RegExp("(^|/)" + name + "\\?v=([0-9a-z]+)").exec(src);
    if (m) return m[2];
  }
  return "";
}

function ensureWorker() {
  if (aiWorker) return aiWorker;
  try {
    aiWorker = new Worker("chess-worker.js");
    aiWorker.onmessage = (e) => {
      const data = e.data || {};
      if (data.type === "ready") return;
      if (data.token !== undefined && data.token !== aiToken) return;
      if (data.error) { fallbackBot(); return; }
      const mv = Object.prototype.hasOwnProperty.call(data, "mv") ? data.mv : data;
      applyBotMove(mv && mv.from ? mv : null);
    };
    aiWorker.onerror = () => {
      aiWorker = null;
      fallbackBot();
    };
  } catch (e) {
    aiWorker = null;
  }
  return aiWorker;
}

// Worker 不可用 / 出错：主线程直接算（同一份 ai-core.js），绝不把对局卡死
function fallbackBot() {
  if (!botThinking) return;
  try {
    applyBotMove(MiniArcadeAI.chessMove(board, botSide, botLevelEl.value, {
      seed: Date.now(),
      historyKeys: positions.slice(-12).map((p) => p.key)
    }));
  } catch (e) {
    botThinking = false;
    renderAll();
  }
}

function maybeBot() {
  if (!botEnabled() || over || turn !== botSide) return;
  botThinking = true;
  aiToken++;
  const token = aiToken;
  statusEl.textContent = `电脑（${levelName()}）思考中…`;
  renderAll();
  const worker = ensureWorker();
  const payload = {
    token,
    board,
    side: botSide,
    level: botLevelEl.value,
    seed: Date.now(),
    historyKeys: positions.slice(-12).map((p) => p.key),
    v: scriptVersion("ai-core.js")
  };
  if (worker) {
    worker.postMessage(payload);
    // 兜底：Worker 迟迟不回（异常环境）就退回主线程
    botTimer = setTimeout(() => {
      if (token !== aiToken || !botThinking) return;
      try { aiWorker.terminate(); } catch (e) { /* 忽略 */ }
      aiWorker = null;
      fallbackBot();
    }, 8000);
    return;
  }
  botTimer = setTimeout(() => {
    if (token !== aiToken || !botThinking) return;
    fallbackBot();
  }, 120);
}

function applyBotMove(mv) {
  if (!botThinking) return;      // 局面已经变了（重开 / 悔棋），丢弃过期结果
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  botThinking = false;
  if (over) { renderAll(); return; }
  let move = mv && mv.from ? Chess.findLegalMove(board, botSide, mv.from, mv.to) : null;
  if (!move) {
    const legal = Chess.legalMoves(board, botSide);
    if (!legal.length) { renderAll(); return; }
    move = legal[0];             // 兜底：AI 没给出合法着时走第一个合法着
  }
  doMove(move.from, move.to);
}

// ===== 事件绑定 =====
restartBtn.addEventListener("click", () => {
  newGame();
  if (feed) feed.push("start", "重新开始");
});

undoBtn.addEventListener("click", doUndo);

[vsBotEl, botLevelEl, botSideEl].forEach((node) => {
  if (!node) return;
  node.addEventListener("change", () => {
    saveConfig();
    newGame();
  });
});

function syncSoundBtn() {
  soundToggleBtn.textContent = soundOn ? "音效：开" : "音效：关";
}
soundToggleBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("sound", soundOn);
  syncSoundBtn();
  if (soundOn) MiniArcadeSound.stone(1);
});
if (window.MiniArcadeSettings) {
  MiniArcadeSettings.subscribe((key) => {
    if (key !== "sound" && key !== "*") return;
    soundOn = MiniArcadeSettings.get("sound");
    syncSoundBtn();
  });
}
syncSoundBtn();

if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("chess", { delay: 700 });

// 初始化偏好并开局
const cfg = loadConfig();
vsBotEl.checked = cfg.enabled;
botLevelEl.value = cfg.level;
botSideEl.value = cfg.side;
newGame();

setTimeout(() => {
  if (window.MiniArcadeGuide) {
    MiniArcadeGuide.hintOnce("chess", "select", "先点自己的棋子，棋盘上会亮出它能走的落点，再点落点即可走子；执黑时棋盘会自动翻转。");
  }
}, 2400);

window.__pageReady = "chess-solo";
