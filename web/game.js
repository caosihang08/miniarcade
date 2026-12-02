// ===== 五子棋单机版（含音效、统计、胜场）=====
// 棋盘用 15x15 的二维数组：0=空，1=黑，2=白
const SIZE = 15;
let board = [];
let currentPlayer = 1; // 1=黑，2=白
let gameOver = false;
let lastMove = null;   // 记录最后落子位置，用于高亮
let soundOn = window.MiniArcadeSettings ? MiniArcadeSettings.get("sound") : true; // 音效开关（跟全局设置同步）
const soundGain = () => (window.MiniArcadeSettings ? MiniArcadeSettings.soundScale() : 1);
let pendingCell = null; // 触屏待确认的格子 {row, col}

const boardEl = document.getElementById("board");
const statusEl = document.getElementById("status");
const restartBtn = document.getElementById("restart");
const soundToggleBtn = document.getElementById("soundToggle");

// ===== 音效：用 Web Audio API 现场生成，无需外部音频文件 =====
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    audioCtx = new AudioContextClass();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

// 落子音：短促的"嗒"声，黑子低沉、白子清脆
function playStoneSound(player) {
  if (!soundOn) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "sine";
  const base = player === 1 ? 190 : 280;
  osc.frequency.setValueAtTime(base, ctx.currentTime);
  osc.frequency.exponentialRampToValueAtTime(base * 0.55, ctx.currentTime + 0.09);
  gain.gain.setValueAtTime(0.28 * soundGain(), ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.15);
}

// 胜利音：一段上行音阶
function playWinSound() {
  if (!soundOn) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const notes = [523.25, 659.25, 783.99, 1046.5]; // C E G C
  notes.forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.value = freq;
    const start = ctx.currentTime + i * 0.13;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.18 * soundGain(), start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.3);
  });
}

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
function initBoard() {
  board = [];
  for (let r = 0; r < SIZE; r++) {
    board[r] = new Array(SIZE).fill(0);
  }
  currentPlayer = 1;
  gameOver = false;
  lastMove = null;
  winLine = [];
  pendingCell = null;
  statusEl.textContent = "黑棋先手，请落子";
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

// 把棋盘画到页面上（生成 225 个格子）
function drawBoard() {
  boardEl.innerHTML = "";
  for (let r = 0; r < SIZE; r++) {
    for (let c = 0; c < SIZE; c++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      cell.dataset.row = r;
      cell.dataset.col = c;

      // 最后落子的格子加高亮
      if (lastMove && lastMove.row === r && lastMove.col === c) {
        cell.classList.add("last-move");
      }

      // 触屏待确认的格子：画半透明预览棋子
      if (sameCell(pendingCell, { row: r, col: c })) {
        cell.classList.add("pending");
        const ghost = document.createElement("div");
        ghost.className = "piece ghost " + (currentPlayer === 1 ? "black" : "white");
        cell.appendChild(ghost);
      }

      // 如果这个位置有棋子，就画一个圆点
      if (board[r][c] !== 0) {
        const piece = document.createElement("div");
        piece.className = "piece " + (board[r][c] === 1 ? "black" : "white");
        // 胜利线上的棋子加光晕
        if (winLine.some(([wr, wc]) => wr === r && wc === c)) {
          piece.classList.add("win");
        }
        cell.appendChild(piece);
      }

      // 点击格子 → 走 sendMove（联机时只改这个函数内部）
      cell.addEventListener("click", () => sendMove(r, c));
      boardEl.appendChild(cell);
    }
  }
}

// ===== 关键设计：这是联机改造的唯一接口 =====
// 单机版：直接把棋子放到本地棋盘
// 联机版（阶段五）：改成 ws.send(...) 发给服务器
function sendMove(row, col) {
  if (gameOver) return;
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
  playStoneSound(player);

  const line = checkWinner(row, col, player);
  if (line) {
    gameOver = true;
    winLine = line;
    if (player === 1) wins.black++;
    else wins.white++;
    saveWins();
    statusEl.textContent = (player === 1 ? "黑棋" : "白棋") + " 获胜！";
    updatePanels();
    drawBoard();
    playWinSound();
    return;
  }

  currentPlayer = player === 1 ? 2 : 1;
  statusEl.textContent = (currentPlayer === 1 ? "黑棋" : "白棋") + " 落子";
  updatePanels();
  drawBoard();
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
});

// 音效开关（与首页设置双向同步）
function syncSoundBtn() {
  soundToggleBtn.textContent = soundOn ? "音效：开" : "音效：关";
}
soundToggleBtn.addEventListener("click", () => {
  soundOn = !soundOn;
  if (window.MiniArcadeSettings) MiniArcadeSettings.set("sound", soundOn);
  syncSoundBtn();
  if (soundOn) playStoneSound(1); // 开启时试听一下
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

// 触屏确认的小贴士：延后出现，避免和自动引导叠在一起
setTimeout(() => {
  if (window.MiniArcadeGuide) {
    MiniArcadeGuide.hintOnce("gomoku", "tap", "手机端需要点同一格两次才会落子，桌面单击即可；可在设置里关闭二次确认。");
  }
}, 2200);
