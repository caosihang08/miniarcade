// ===== 五子棋单机版（含音效、统计、胜场）=====
// 棋盘用 15x15 的二维数组：0=空，1=黑，2=白
const SIZE = 15;
let board = [];
let currentPlayer = 1; // 1=黑，2=白
let gameOver = false;
let lastMove = null;   // 记录最后落子位置，用于高亮
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true; // 音效开关（跟全局设置同步）
let pendingCell = null; // 触屏待确认的格子 {row, col}

const boardEl = document.getElementById("board");
const statusEl = document.getElementById("status");
const restartBtn = document.getElementById("restart");
const soundToggleBtn = document.getElementById("soundToggle");
const feedEl = document.getElementById("feed");
const feed = feedEl && window.MiniArcadeFeed
  ? MiniArcadeFeed.create(feedEl, {
      visible: 5,
      empty: "成四、获胜、重开这些关键时刻会记在这里"
    })
  : null;

const vsBotEl = document.getElementById("vsBot");
const botLevelEl = document.getElementById("botLevel");
const botSideEl = document.getElementById("botSide");
let botPlayer = 2;
let botTimer = null;
let botThinking = false;

// ===== 胜场统计：存浏览器本地，刷新不丢（联机后改为存云数据库）=====
const STORAGE_KEY = "miniarcade_gomoku_wins";
function loadWins() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const data = JSON.parse(raw);
      return { black: data.black || 0, white: data.white || 0 };
    }
  } catch (e) { /* 忽略读取失败 */ }
  return { black: 0, white: 0 };
}
function saveWins() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(wins));
  } catch (e) { /* 忽略写入失败 */ }
}
let wins = loadWins();
let winLine = []; // 胜利时高亮的五颗棋子坐标

// ===== 页面元素引用 =====
const blackMovesEl = document.getElementById("blackMoves");
const whiteMovesEl = document.getElementById("whiteMoves");
const blackWinsEl = document.getElementById("blackWins");
const whiteWinsEl = document.getElementById("whiteWins");
const panelBlack = document.getElementById("panelBlack");
const panelWhite = document.getElementById("panelWhite");

// 初始化棋盘数据（全部填 0）
function botEnabled() { return !!(window.MiniArcadeAI && vsBotEl && vsBotEl.checked); }

// 人机开关/难度变化：立刻存偏好、清掉待触发的电脑落子并重开一局
function onBotConfigChange() {
  if (window.MiniArcadeAI && vsBotEl) {
    MiniArcadeAI.setBotConfig("gomoku", {
      enabled: vsBotEl.checked,
      level: botLevelEl.value,
      side: botSideEl.value
    });
  }
  initBoard();
  updatePanels();
  drawBoard();
  scheduleBotMove();
}

// 轮到电脑：稍作停顿再落子，看起来更像在思考
function scheduleBotMove() {
  if (!botEnabled() || gameOver || currentPlayer !== botPlayer) return;
  if (botTimer) clearTimeout(botTimer);
  botThinking = true;
  const name = MiniArcadeAI.profile(botLevelEl.value).name;
  statusEl.textContent = `电脑（${name}）思考中…`;
  botTimer = setTimeout(() => {
    botTimer = null;
    botThinking = false;
    if (!botEnabled() || gameOver || currentPlayer !== botPlayer) return;
    const mv = MiniArcadeAI.gomokuMove(board, botPlayer, botLevelEl.value);
    if (mv) applyMove(mv.row, mv.col, botPlayer);
  }, 240 + Math.random() * 180);
}

function initBoard() {
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  botThinking = false;
  board = [];
  for (let r = 0; r < SIZE; r++) {
    board[r] = new Array(SIZE).fill(0);
  }
  currentPlayer = 1;
  gameOver = false;
  lastMove = null;
  winLine = [];
  pendingCell = null;
  botPlayer = botEnabled() && botSideEl.value === "black" ? 1 : 2;
  const levelName = botEnabled() && botLevelEl ? MiniArcadeAI.profile(botLevelEl.value).name : "";
  statusEl.textContent = botEnabled()
    ? (botPlayer === 1 ? `电脑（${levelName}）执黑先手` : `你执黑先手 · 电脑：${levelName}`)
    : "黑棋先手，请落子";
}

// 统计当前棋盘上黑白子数量
function countPieces() {
  let black = 0, white = 0;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      if (board[r][c] === 1) black++;
      else if (board[r][c] === 2) white++;
    }
  }
  return { black, white };
}

// 刷新两侧面板数据和高亮
function updatePanels() {
  const counts = countPieces();
  blackMovesEl.textContent = counts.black;
  whiteMovesEl.textContent = counts.white;
  blackWinsEl.textContent = wins.black;
  whiteWinsEl.textContent = wins.white;
  panelBlack.classList.toggle("active", !gameOver && currentPlayer === 1);
  panelWhite.classList.toggle("active", !gameOver && currentPlayer === 2);
}

// 把棋盘画到页面上（复用 225 个格子 DOM，避免每落一子整盘重建）
let boardCells = null;
function drawBoard() {
  if (!boardCells || boardCells.length !== SIZE * SIZE || !boardEl.contains(boardCells[0])) {
    boardEl.textContent = "";
    boardCells = [];
    for (let r = 0; r < SIZE; r++) {
      for (let c = 0; c < SIZE; c++) {
        const cell = document.createElement("div");
        cell.className = "cell";
        cell.dataset.row = r;
        cell.dataset.col = c;
        cell.addEventListener("click", () => sendMove(r, c));
        boardEl.appendChild(cell);
        boardCells.push(cell);
      }
    }
  }
  const winSet = winLine.length ? new Set(winLine.map(([wr, wc]) => wr * SIZE + wc)) : null;
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const idx = r * SIZE + c;
      const cell = boardCells[idx];
      const isLast = !!(lastMove && lastMove.row === r && lastMove.col === c);
      const isPending = sameCell(pendingCell, { row: r, col: c });
      cell.classList.toggle("last-move", isLast);
      cell.classList.toggle("pending", isPending);
      const val = board[r][c];
      let piece = cell.firstElementChild;
      if (val !== 0) {
        if (!piece) { piece = document.createElement("div"); cell.appendChild(piece); }
        piece.className = "piece " + (val === 1 ? "black" : "white") + (winSet && winSet.has(idx) ? " win" : "");
      } else if (isPending) {
        if (!piece) { piece = document.createElement("div"); cell.appendChild(piece); }
        piece.className = "piece ghost " + (currentPlayer === 1 ? "black" : "white");
      } else if (piece) {
        piece.remove();
      }
    }
  }
}

// ===== 关键设计：这是联机改造的唯一接口 =====
// 单机版：直接把棋子放到本地棋盘
// 联机版（阶段五）：改成 ws.send(...) 发给服务器
function sendMove(row, col) {
  if (gameOver || botThinking || (botEnabled() && currentPlayer === botPlayer)) return;
  if (board[row][col] !== 0) {
    // 点到已有棋子：取消待确认
    if (pendingCell) { pendingCell = null; drawBoard(); }
    return;
  }

  // 触屏设备：第一次点预览，第二次点同一格才落子
  const needConfirm = IS_COARSE_POINTER && (!window.MiniArcadeSettings || MiniArcadeSettings.tapConfirm());
  if (needConfirm) {
    if (sameCell(pendingCell, { row, col })) {
      pendingCell = null;
      applyMove(row, col, currentPlayer);
    } else {
      pendingCell = { row, col };
      statusEl.textContent = "再点一次确认落子";
      drawBoard();
    }
    return;
  }

  // 桌面鼠标：直接落子
  applyMove(row, col, currentPlayer);
}

// 真正把棋子落下、刷新画面、判断胜负
// 联机版里这个函数由服务器消息触发
function applyMove(row, col, player) {
  board[row][col] = player;
  lastMove = { row, col };
  pendingCell = null;
  MiniArcadeSound.stone(player);

  const line = checkWinner(row, col, player);
  if (line) {
    gameOver = true;
    winLine = line;
    if (player === 1) wins.black++;
    else wins.white++;
    saveWins();
    statusEl.textContent = (player === 1 ? "黑棋" : "白棋") + " 获胜！";
    if (feed) {
      const who = player === 1 ? "黑棋" : "白棋";
      const bot = vsBotEl && vsBotEl.checked;
      const sideText = player === 1 ? "执黑" : "执白";
      feed.push("win", bot
        ? (player === botPlayer ? `电脑${sideText}五子连珠，这局它赢了` : `你${sideText}五子连珠，拿下这局`)
        : `${who}五子连珠，获胜`);
    }
    updatePanels();
    drawBoard();
    MiniArcadeSound.win();
    return;
  }

  const counts = countPieces();
  if (counts.black + counts.white >= SIZE * SIZE) {
    gameOver = true;
    statusEl.textContent = "棋盘已满，本局和棋！";
    if (feed) feed.push("info", "225 格全部落满，本局和棋");
    updatePanels();
    drawBoard();
    if (MiniArcadeSound.resign) MiniArcadeSound.resign();
    return;
  }

  currentPlayer = player === 1 ? 2 : 1;
  statusEl.textContent = (currentPlayer === 1 ? "黑棋" : "白棋") + " 落子";
  updatePanels();
  drawBoard();
  scheduleBotMove();
}

// 检查刚落的这颗子是否形成五连
// 返回胜利线上五颗棋子的坐标数组，没赢返回 null
function checkWinner(row, col, player) {
  const directions = [
    [0, 1],  // 横向
    [1, 0],  // 竖向
    [1, 1],  // 主对角（↘）
    [1, -1]  // 副对角（↙）
  ];

  for (const [dr, dc] of directions) {
    const line = [[row, col]];

    // 往正方向数
    for (let step = 1; step < SIZE; step++) {
      const r = row + dr * step;
      const c = col + dc * step;
      if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) break;
      if (board[r][c] !== player) break;
      line.push([r, c]);
    }

    // 往反方向数
    for (let step = 1; step < SIZE; step++) {
      const r = row - dr * step;
      const c = col - dc * step;
      if (r < 0 || r >= SIZE || c < 0 || c >= SIZE) break;
      if (board[r][c] !== player) break;
      line.unshift([r, c]);
    }

    if (line.length >= 5) return line.slice(0, 5);
  }
  return null;
}

// 重新开始（不清空胜场）
restartBtn.addEventListener("click", () => {
  initBoard();
  updatePanels();
  drawBoard();
  if (feed) {
    feed.clear();
    feed.push("start", "新的一局开始，黑棋先行");
  }
  scheduleBotMove();
});

// 人机选项：与联机页共用同一份难度偏好
if (vsBotEl) {
  const cfg = window.MiniArcadeAI ? MiniArcadeAI.botConfig("gomoku") : null;
  if (cfg) {
    vsBotEl.checked = cfg.enabled;
    botLevelEl.value = cfg.level;
    botSideEl.value = cfg.side;
  }
  vsBotEl.addEventListener("change", onBotConfigChange);
  botLevelEl.addEventListener("change", onBotConfigChange);
  botSideEl.addEventListener("change", onBotConfigChange);
}

// 音效开关（与首页设置双向同步）
function syncSoundBtn() {
  soundToggleBtn.textContent = soundOn ? "音效：开" : "音效：关";
}
soundToggleBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("sound", soundOn);
  syncSoundBtn();
  if (soundOn) MiniArcadeSound.stone(1); // 开启时试听一下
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
if (window.MiniArcadeGuide) MiniArcadeGuide.maybeTour("gomoku", { delay: 700 });

// 页面加载：初始化并画棋盘
initBoard();
updatePanels();
drawBoard();
scheduleBotMove();

// 触屏确认的小贴士：延后出现，避免和自动引导叠在一起
setTimeout(() => {
  if (window.MiniArcadeGuide) {
    MiniArcadeGuide.hintOnce("gomoku", "tap", "手机端需要点同一格两次才会落子，桌面单击即可；可在设置里关闭二次确认。");
  }
}, 2200);
