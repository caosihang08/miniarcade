// ===== 围棋单机版（含音效、提子动画、数子结算、人机三档）=====
// 规则全部在 go-core.js（与联机服务端同一份），这里只管交互与展示。
const el = (id) => document.getElementById(id);
const Go = window.MiniArcadeGo;

const boardEl = el("board");
const statusEl = el("status");
const noticeEl = el("notice");
const restartBtn = el("restart");
const passBtn = el("passBtn");
const undoBtn = el("undoBtn");
const soundToggleBtn = el("soundToggle");
const feedEl = el("feed");
const scoreEl = el("goScore");
const resultBanner = el("resultBanner");
const resultTitle = el("resultTitle");
const resultSub = el("resultSub");
const blackNameEl = el("blackName");
const whiteNameEl = el("whiteName");
const blackCapturesEl = el("blackCaptures");
const whiteCapturesEl = el("whiteCaptures");
const blackMovesEl = el("blackMoves");
const whiteMovesEl = el("whiteMoves");
const blackWinsEl = el("blackWins");
const whiteWinsEl = el("whiteWins");
const panelBlack = el("panelBlack");
const panelWhite = el("panelWhite");

const vsBotEl = el("vsBot");
const botLevelEl = el("botLevel");
const botSideEl = el("botSide");
const boardSizeEl = el("boardSize");
const handicapEl = el("handicap");

let state = null;        // go-core 的对局状态（纯数据）
let boardApi = null;     // 棋盘渲染器
let pendingCell = null;  // 触屏待确认的落点
let botPlayer = 2;       // 电脑执哪一色
let botThinking = false;
let aiWorker = null;
let aiToken = 0;
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true;

const feed = feedEl && window.MiniArcadeFeed
  ? MiniArcadeFeed.create(feedEl, {
      visible: 5,
      empty: "提子、虚手、终局数子这些关键时刻会记在这里"
    })
  : null;

// ===== 偏好：与联机页共用同一份人机配置（难度/执子），路数与让子存在同一份记录里 =====
const CFG_KEY = window.MiniArcadeAI ? MiniArcadeAI.CONFIG_KEY : "miniarcade_bot_config_v1";
const HANDICAPS = [0, 2, 3, 4, 5, 6, 7, 8, 9];

function loadConfig() {
  let raw = {};
  try { raw = JSON.parse(localStorage.getItem(CFG_KEY) || "{}") || {}; } catch (e) { /* 忽略 */ }
  const one = raw.go || {};
  return {
    enabled: !!one.enabled,
    level: ["easy", "normal", "hard"].includes(one.level) ? one.level : "normal",
    side: one.side === "black" ? "black" : "white",   // 存的是"电脑执哪一色"，默认电脑执白、我执黑
    size: [9, 13, 19].includes(Number(one.size)) ? Number(one.size) : 19,
    handicap: HANDICAPS.includes(Number(one.handicap)) ? Number(one.handicap) : 0
  };
}

function saveConfig() {
  if (!window.MiniArcadeAI) return;
  MiniArcadeAI.setBotConfig("go", {
    enabled: vsBotEl.checked,
    level: botLevelEl.value,
    side: botSideEl.value,
    size: Number(boardSizeEl.value),
    handicap: Number(handicapEl.value)
  });
}

// ===== 胜场：只存本机（联机战绩进账号）=====
const WINS_KEY = "miniarcade_go_wins";
function loadWins() {
  try {
    const data = JSON.parse(localStorage.getItem(WINS_KEY) || "{}") || {};
    return { black: data.black || 0, white: data.white || 0 };
  } catch (e) { return { black: 0, white: 0 }; }
}
function saveWins() {
  try { localStorage.setItem(WINS_KEY, JSON.stringify(wins)); } catch (e) { /* 隐私模式忽略 */ }
}
let wins = loadWins();

function botEnabled() { return !!(vsBotEl && vsBotEl.checked); }
function levelName() {
  return window.MiniArcadeAI ? MiniArcadeAI.profile(botLevelEl.value).name : "电脑";
}

function cancelAiWork() {
  aiToken += 1;
  botThinking = false;
  if (aiWorker) {
    try { aiWorker.terminate(); } catch (e) { /* 忽略 */ }
    aiWorker = null;
  }
}

// ===== 开局 =====
function newGame() {
  cancelAiWork();
  pendingCell = null;
  state = Go.newState(Number(boardSizeEl.value) || 19, Number(handicapEl.value) || 0);
  botPlayer = botEnabled() && botSideEl.value === "black" ? 1 : 2;
  if (!boardApi || boardApi.size !== state.size) {
    boardApi = MiniArcadeGoBoard.mount(boardEl, state.size, { hover: !IS_COARSE_POINTER });
    boardApi.onCellClick = (r, c) => onCell(r, c);
  }
  hideResult();
  scoreEl.classList.add("hidden");
  if (botEnabled()) {
    blackNameEl.textContent = botPlayer === 1 ? `电脑（${levelName()}）` : "你";
    whiteNameEl.textContent = botPlayer === 2 ? `电脑（${levelName()}）` : "你";
  } else {
    blackNameEl.textContent = "黑方";
    whiteNameEl.textContent = "白方";
  }
  renderAll();
  if (feed) {
    feed.clear();
    feed.push("start", state.handicap
      ? `新的一局：${state.size} 路，让 ${state.handicap} 子，白棋先行`
      : `新的一局：${state.size} 路，黑棋先行（黑贴 7.5 目）`);
  }
  maybeBot();
}

// ===== 展示 =====
function renderAll() {
  if (!state || !boardApi) return;
  const finished = state.over && state.score;
  boardApi.render({
    board: state.board,
    lastMove: state.lastMove,
    ko: state.ko,
    pending: pendingCell ? { r: pendingCell.row, c: pendingCell.col, color: state.current } : null,
    territory: finished ? state.score.territory : null,
    dead: finished ? state.score.dead : null,
    current: state.current,
    interactive: !state.over && !botThinking && !(botEnabled() && state.current === botPlayer)
  });
  blackCapturesEl.textContent = String(state.captures[1] || 0);
  whiteCapturesEl.textContent = String(state.captures[2] || 0);
  const moves = { 1: 0, 2: 0 };
  for (const mv of state.moves) moves[mv[2]] = (moves[mv[2]] || 0) + 1;
  blackMovesEl.textContent = String(moves[1]);
  whiteMovesEl.textContent = String(moves[2]);
  blackWinsEl.textContent = String(wins.black);
  whiteWinsEl.textContent = String(wins.white);
  panelBlack.classList.toggle("active", !state.over && state.current === 1);
  panelWhite.classList.toggle("active", !state.over && state.current === 2);
  updateStatus();
  updateControls();
}

function updateStatus() {
  if (!state) return;
  if (state.over) {
    statusEl.textContent = state.resultReason === "count" && state.score
      ? `终局数子：${state.winner === 1 ? "黑" : "白"}胜 ${Math.abs(state.score.diff).toFixed(1)} 目`
      : "对局结束";
    return;
  }
  if (botThinking) return;                        // 已经显示"思考中"
  if (botEnabled() && state.current === botPlayer) {
    statusEl.textContent = "等待电脑落子…";
    return;
  }
  statusEl.textContent = `${state.current === 1 ? "黑棋" : "白棋"}落子`
    + (state.handicap ? "（让子局）" : "");
}

function updateControls() {
  const playing = !!state && !state.over;
  const myTurn = playing && !botThinking && !(botEnabled() && state.current === botPlayer);
  passBtn.disabled = !myTurn;
  undoBtn.disabled = !state || !state.moves.length || botThinking;
}

function showNotice(text, type = "error") {
  noticeEl.textContent = text;
  noticeEl.className = "notice " + (type === "error" ? "notice-error" : "notice-info");
  clearTimeout(showNotice.timer);
  showNotice.timer = setTimeout(() => noticeEl.classList.add("hidden"), type === "error" ? 4000 : 3000);
}

// ===== 落子 / 虚手 / 悔棋 =====
function onCell(r, c) {
  if (!state || state.over || botThinking) return;
  if (botEnabled() && state.current === botPlayer) {
    showNotice("电脑正在思考", "info");
    return;
  }
  const reason = Go.moveError(state, r, c);
  if (reason) {
    if (pendingCell) { pendingCell = null; renderAll(); }
    showNotice(reason, "error");
    return;
  }
  const needConfirm = IS_COARSE_POINTER && (!window.MiniArcadeSettings || MiniArcadeSettings.tapConfirm());
  if (needConfirm) {
    if (pendingCell && pendingCell.row === r && pendingCell.col === c) {
      pendingCell = null;
      doMove(r, c);
    } else {
      pendingCell = { row: r, col: c };
      statusEl.textContent = "再点一次确认落子";
      renderAll();
    }
    return;
  }
  doMove(r, c);
}

function doMove(r, c) {
  const res = Go.play(state, r, c);
  if (!res.ok) { showNotice(res.reason, "error"); return; }
  pendingCell = null;
  MiniArcadeSound.stone(res.color);
  if (res.captured.length) {
    boardApi.fadeCaptured(res.captured, 3 - res.color);
    MiniArcadeSound.take();
    if (feed) feed.push("capture", `${res.color === 1 ? "黑棋" : "白棋"}提掉 ${res.captured.length} 子`);
  }
  afterAction();
}

function doPass() {
  if (!state || state.over || botThinking) return;
  if (botEnabled() && state.current === botPlayer) return;
  const res = Go.pass(state);
  if (!res.ok) return;
  pendingCell = null;
  MiniArcadeSound.pass();
  if (feed) feed.push("info", `${res.color === 1 ? "黑棋" : "白棋"}虚手`);
  afterAction();
}

function doUndo() {
  if (!state || !state.moves.length || botThinking) return;
  cancelAiWork();
  pendingCell = null;
  Go.undo(state);
  // 人机局：把电脑刚应的那一手也撤掉，回到自己该下的局面
  if (botEnabled() && state.current !== 3 - botPlayer && state.moves.length) Go.undo(state);
  hideResult();
  scoreEl.classList.add("hidden");
  MiniArcadeSound.undo();
  if (feed) feed.push("undo", "撤回上一手");
  renderAll();
  maybeBot();
}

function afterAction() {
  renderAll();
  if (state.over) { finish(); return; }
  maybeBot();
}

// ===== 人机：优先放 Web Worker，失败时退回主线程 =====
function ensureWorker() {
  if (aiWorker) return aiWorker;
  try {
    aiWorker = new Worker("go-worker.js");
    aiWorker.onmessage = (e) => {
      const payload = e.data || {};
      if (payload.token !== undefined && payload.token !== aiToken) return;
      if (!botThinking) return;   // 局面已经变了（重开/悔棋），丢弃过期结果
      applyBotMove(payload.mv !== undefined ? payload.mv : payload);
    };
    aiWorker.onerror = () => {
      aiWorker = null;
      if (botThinking) {
        const token = aiToken;
        botThinking = false;
        if (token === aiToken) applyBotMove(Go.aiMove(state, botLevelEl.value, { seed: Date.now() }));
      }
    };
  } catch (e) {
    aiWorker = null;
  }
  return aiWorker;
}

function maybeBot() {
  if (!botEnabled() || !state || state.over || state.current !== botPlayer) return;
  botThinking = true;
  const token = ++aiToken;
  statusEl.textContent = `电脑（${levelName()}）思考中…`;
  renderAll();
  const worker = ensureWorker();
  if (worker) {
    worker.postMessage({ token, state: Go.snapshot(state), level: botLevelEl.value, seed: Date.now() });
    return;
  }
  setTimeout(() => {
    if (!botThinking || token !== aiToken) return;
    applyBotMove(Go.aiMove(state, botLevelEl.value, { seed: Date.now() }));
  }, 80);
}

function applyBotMove(mv) {
  botThinking = false;
  if (!state || state.over) { renderAll(); return; }
  let res = null;
  if (mv && !mv.pass && Number.isInteger(mv.row) && Number.isInteger(mv.col)) {
    res = Go.play(state, mv.row, mv.col);
  }
  if (res && res.ok) {
    MiniArcadeSound.stone(res.color);
    if (res.captured.length) {
      boardApi.fadeCaptured(res.captured, 3 - res.color);
      MiniArcadeSound.take();
      if (feed) feed.push("capture", `电脑提掉 ${res.captured.length} 子`);
    }
  } else {
    // 电脑选择虚手（或给出非法着法的兜底）：按虚手处理，绝不卡死对局
    Go.pass(state);
    MiniArcadeSound.pass();
    if (feed) feed.push("info", "电脑虚手");
  }
  renderAll();
  if (state.over) { finish(); return; }
  maybeBot();
}

// ===== 终局：数子结算 =====
function finish() {
  botThinking = false;
  if (state.resultReason === "count" && state.score) {
    const sc = state.score;
    if (sc.winner === 1) wins.black++;
    else if (sc.winner === 2) wins.white++;
    saveWins();
    renderScore(sc);
    showResult();
    const who = sc.winner === 1 ? "黑棋" : sc.winner === 2 ? "白棋" : "双方";
    const margin = Math.abs(sc.diff).toFixed(1);
    if (feed) {
      feed.push("win", sc.winner === 0
        ? "双方目数相同，本局和棋"
        : `${who}胜 ${margin} 目（黑 ${sc.black} · 白 ${sc.white}，贴 ${sc.komi}）`);
    }
    if (botEnabled()) {
      if (sc.winner === 3 - botPlayer) MiniArcadeSound.win();
      else MiniArcadeSound.lose();
    } else {
      MiniArcadeSound.count();
    }
  }
  renderAll();
}

function showResult() {
  const sc = state.score;
  resultBanner.classList.remove("hidden", "win", "lose", "draw");
  let title, sub, tone;
  if (!sc || sc.winner === 0) {
    title = "和棋";
    sub = "双方目数相同";
    tone = "draw";
  } else {
    const margin = `胜 ${Math.abs(sc.diff).toFixed(1)} 目`;
    if (botEnabled()) {
      const humanWon = sc.winner === 3 - botPlayer;
      title = humanWon ? "你赢了" : "你输了";
      sub = `${sc.winner === 1 ? "黑" : "白"}棋${margin}`;
      tone = humanWon ? "win" : "lose";
    } else {
      title = (sc.winner === 1 ? "黑棋" : "白棋") + "获胜";
      sub = margin;
      tone = "win";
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

function renderScore(sc) {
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

// ===== 事件绑定 =====
passBtn.addEventListener("click", doPass);
undoBtn.addEventListener("click", doUndo);
restartBtn.addEventListener("click", () => {
  newGame();
  if (feed) feed.push("start", "重新开始");
});

[vsBotEl, botLevelEl, botSideEl, boardSizeEl, handicapEl].forEach((node) => {
  if (!node) return;
  node.addEventListener("change", () => {
    saveConfig();
    newGame();
  });
});

// 音效开关（与首页设置双向同步）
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

// 首次进入自动引导（受设置里的「进入游戏自动引导」控制）
if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("go", { delay: 700 });

// 初始化偏好并开局
const cfg = loadConfig();
vsBotEl.checked = cfg.enabled;
botLevelEl.value = cfg.level;
botSideEl.value = cfg.side;
boardSizeEl.value = String(cfg.size);
handicapEl.value = String(cfg.handicap);
newGame();

// 触屏确认的小贴士：延后出现，避免和自动引导叠在一起
setTimeout(() => {
  if (window.MiniArcadeGuide) {
    MiniArcadeGuide.hintOnce("go", "tap", "手机端需要点同一格两次才会落子，桌面单击即可；可在设置里关闭二次确认。");
  }
}, 2200);

window.__pageReady = "go";
