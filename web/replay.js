// ===== 对局回放 =====
// 五子棋：按落子序列重建每一步棋盘
// UNO：服务端存了初始牌局 + 操作事件，这里按事件重放，
//      任意一步都能看到每家手牌、弃牌堆与牌堆下一张
const el = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const gameId = params.get("id") || "";

const COLOR_NAME = { r: "红", y: "黄", g: "绿", b: "蓝" };
const FACE_NAME = { skip: "跳过", rev: "反转", d2: "+2", wild: "万能", w4: "+4 万能" };

let gameType = "";
let ludoBoardInfo = null;
let seats = [];
let events = [];
let states = [];
let step = 0;
let timer = null;
// 围棋专用
let goBoardApi = null;
let goSize = 19;
let goMoves = [];
let goScore = null;
// 中国象棋专用
let chessBoardApi = null;
let chessMoves = [];
// 黑白棋专用
let reversiRules = null;
let reversiCells = null;
// 你画我猜专用：回合回放（按笔画事件流重演，不做 AI 评价）
let drawBoard = null;
let drawSteps = [];     // 每一步 = 一条笔画事件 { round, ev }
let drawRounds = [];    // 每个回合的摘要 + 它在 drawSteps 里的起点
let drawDrawn = 0;      // 当前回合已经重放到第几条
let drawRoundNow = -1;  // 画板当前承载的回合号
// T6：服务端胜率曲线（按 game_id 拉一次，折线只画一次，之后只移动竖线）
let oddsCurve = null;
// T3：AI 复盘报告（按 game_id 拉一次，面板只渲染一次，之后只切换当前步高亮）
let reviewPanel = null;
let loadedGameData = null;
let loadedReviewQuote = "";

const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const clone = (v) => JSON.parse(JSON.stringify(v));

function fmtTime(ms) {
  const d = new Date(Number(ms) || 0);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function cardTitle(card) {
  if (!card) return "未知牌";
  if (card.c === "w") return card.v === "w4" ? "+4 万能" : "万能";
  return `${COLOR_NAME[card.c] || ""} ${FACE_NAME[card.v] || card.v}`;
}

function removeFromDeck(deck, id) {
  const idx = deck.findIndex((c) => c.i === id);
  if (idx >= 0) deck.splice(idx, 1);
}

function nameOf(seat) {
  const s = seats.find((x) => x.seat === seat);
  return s ? s.name : `座位 ${seat}`;
}

function showError(text) {
  el("replayLoading").classList.add("hidden");
  const sub = el("replaySub");
  if (sub) sub.textContent = "没有可显示的对局";
  const box = el("replayError");
  box.className = "replay-empty";
  box.innerHTML = `
    <div class="replay-empty-icon">!</div>
    <p class="replay-empty-text"></p>
    <div class="replay-empty-actions">
      <a class="btn btn-ghost btn-small" href="index.html">回首页</a>
      <a class="btn btn-small" href="profile.html">去个人主页</a>
    </div>`;
  box.querySelector(".replay-empty-text").textContent = text;
  box.classList.remove("hidden");
}

// ===== UNO：事件重放 =====
function buildUnoStates(replay) {
  const init = replay.initial || {};
  let cur = {
    hands: clone(init.hands || {}),
    deck: clone(init.deck || []),
    discard: clone(init.discard || []),
    color: init.currentColor || "r",
    direction: init.direction || 1,
    turn: init.turn || 1,
    uno: 0,
    winner: 0
  };
  const list = [clone(cur)];
  for (const ev of replay.events || []) {
    if (ev.t === "shuffle") {
      cur.deck = clone(ev.deck || []);
    } else if (ev.t === "play") {
      const hand = cur.hands[String(ev.seat)] || (cur.hands[String(ev.seat)] = []);
      const idx = hand.findIndex((c) => c.i === ev.card.i);
      if (idx >= 0) hand.splice(idx, 1);
      cur.discard.push(clone(ev.card));
      cur.color = ev.color || cur.color;
      for (const d of ev.draws || []) {
        const target = cur.hands[String(d.seat)] || (cur.hands[String(d.seat)] = []);
        for (const card of d.cards || []) {
          removeFromDeck(cur.deck, card.i);
          target.push(clone(card));
        }
      }
      cur.turn = ev.turn || cur.turn;
      cur.direction = ev.dir || cur.direction;
      if (ev.win) cur.winner = ev.seat;
    } else if (ev.t === "draw") {
      if (ev.card) {
        removeFromDeck(cur.deck, ev.card.i);
        const hand = cur.hands[String(ev.seat)] || (cur.hands[String(ev.seat)] = []);
        hand.push(clone(ev.card));
      }
      cur.turn = ev.turn || cur.turn;
    } else if (ev.t === "pass") {
      cur.turn = ev.turn || cur.turn;
    } else if (ev.t === "uno") {
      cur.uno = ev.seat;
    } else if (ev.t === "catch") {
      const hand = cur.hands[String(ev.victim)] || (cur.hands[String(ev.victim)] = []);
      for (const card of ev.cards || []) {
        removeFromDeck(cur.deck, card.i);
        hand.push(clone(card));
      }
    }
    list.push(clone(cur));
  }
  return list;
}

function actionLabel(ev) {
  if (!ev) return "开局";
  if (ev.t === "play") {
    const color = ev.card && ev.card.c === "w" ? ` → ${COLOR_NAME[ev.color] || ""}` : "";
    return `${nameOf(ev.seat)} 打出 ${cardTitle(ev.card)}${color}`;
  }
  if (ev.t === "draw") return `${nameOf(ev.seat)} 摸了一张牌`;
  if (ev.t === "pass") return `${nameOf(ev.seat)} 过牌`;
  if (ev.t === "uno") return `${nameOf(ev.seat)} 喊了 UNO`;
  if (ev.t === "catch") return `${nameOf(ev.actor)} 抓到 ${nameOf(ev.victim)}，罚摸 2 张`;
  if (ev.t === "shuffle") return "牌堆用完，弃牌堆洗回牌堆";
  return "";
}

function renderUno() {
  const cur = states[step];
  el("replayTurn").textContent = cur.winner
    ? `${nameOf(cur.winner)} 已出完手牌`
    : `轮到 ${nameOf(cur.turn)}`;
  el("replayMeta").textContent = `${seats.length} 人局 · 第 ${step} / ${states.length - 1} 步`
    + ` · ${cur.direction === 1 ? "顺时针" : "逆时针"} · ${actionLabel(events[step - 1])}`;

  const discard = el("replayDiscard");
  discard.textContent = "";
  const top = cur.discard[cur.discard.length - 1];
  if (top) discard.appendChild(MiniArcadeRoomUI.cardNode(top));
  else discard.textContent = "—";

  const next = el("replayDeckNext");
  next.textContent = "";
  if (cur.deck.length) next.appendChild(MiniArcadeRoomUI.cardNode(cur.deck[0]));
  else next.textContent = "牌堆已空";

  const dot = el("replayColor");
  dot.className = "replay-color color-" + (cur.color || "r");
  dot.title = "当前颜色：" + (COLOR_NAME[cur.color] || "");

  const box = el("replayPlayers");
  box.textContent = "";
  for (const s of seats) {
    const hand = cur.hands[String(s.seat)] || [];
    const card = document.createElement("div");
    card.className = "replay-player";
    if (cur.turn === s.seat && !cur.winner) card.classList.add("active");
    if (cur.winner === s.seat) card.classList.add("winner");
    const head = document.createElement("div");
    head.className = "replay-player-head";
    const nm = document.createElement("span");
    nm.className = "replay-player-name";
    nm.textContent = s.name;
    const cnt = document.createElement("span");
    cnt.className = "replay-player-count";
    cnt.textContent = `${hand.length} 张`;
    head.append(nm, cnt);
    if (cur.uno === s.seat && !cur.winner) {
      const tag = document.createElement("i");
      tag.className = "replay-uno";
      tag.textContent = "UNO";
      head.appendChild(tag);
    }
    const handBox = document.createElement("div");
    handBox.className = "replay-hand";
    MiniArcadeRoomUI.hand(handBox, hand, "没有手牌");
    card.append(head, handBox);
    box.appendChild(card);
  }
}

// ===== 五子棋：落子序列重建 =====
function buildGomokuStates(moves) {
  const SIZE = 15;
  const board = Array.from({ length: SIZE }, () => new Array(SIZE).fill(0));
  const list = [{ board: clone(board), last: null, player: 0 }];
  for (const [r, c, p] of moves) {
    board[r][c] = p;
    list.push({ board: clone(board), last: { r, c }, player: p });
  }
  return list;
}

let gomokuCells = null;

function renderGomoku() {
  const cur = states[step];
  const boardEl = el("replayBoard");
  if (!gomokuCells || gomokuCells.length !== 225 || !boardEl.contains(gomokuCells[0])) {
    boardEl.textContent = "";
    gomokuCells = [];
    for (let i = 0; i < 225; i++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      boardEl.appendChild(cell);
      gomokuCells.push(cell);
    }
  }
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 15; c++) {
      const cell = gomokuCells[r * 15 + c];
      const isLast = !!(cur.last && cur.last.r === r && cur.last.c === c);
      cell.classList.toggle("last-move", isLast);
      const v = cur.board[r][c];
      let piece = cell.firstElementChild;
      if (v) {
        if (!piece) {
          piece = document.createElement("div");
          cell.appendChild(piece);
        }
        piece.className = "piece " + (v === 1 ? "black" : "white");
      } else if (piece) {
        piece.remove();
      }
    }
  }
  el("gomokuMeta").textContent = step === 0
    ? "开局 · 黑棋先手"
    : `第 ${step} 手 · ${cur.player === 1 ? "黑棋" : "白棋"}落子 (${cur.last.r + 1}, ${cur.last.c + 1})`;
}

// ===== 围棋：按棋谱重放（提子、劫、终局数子都由 go-core 重建）=====
function buildGoStates(replay) {
  goSize = Number(replay.size) || 19;
  goMoves = replay.moves || [];
  return MiniArcadeGo.replayStates(goSize, replay.handicap || 0, goMoves);
}

function goAction(mv) {
  if (!mv) return "开局";
  const who = mv[mv.length - 1] === 1 ? "黑棋" : "白棋";
  if (mv[0] === "pass") return `${who} 虚手`;
  return `${who} 落子 ${MiniArcadeGo.coordLabel(mv[0], mv[1], goSize)}`;
}

function renderGo() {
  const cur = states[step];
  const root = el("goReplayBoard");
  if (!goBoardApi || goBoardApi.size !== goSize) {
    goBoardApi = MiniArcadeGoBoard.mount(root, goSize, { coords: true });
  }
  const finished = !!goScore && step === states.length - 1;
  goBoardApi.render({
    board: cur.board,
    lastMove: cur.lastMove,
    ko: cur.ko,
    territory: finished ? goScore.territory : null,
    dead: finished ? goScore.dead : null,
    current: cur.current,
    interactive: false
  });
  el("goMeta").textContent = step === 0
    ? `开局 · ${goSize} 路${cur.handicap ? `，让 ${cur.handicap} 子，白棋先行` : "，黑贴 7.5 目"}`
    : `第 ${step} 手 · ${goAction(goMoves[step - 1])}`;

  const box = el("goReplayScore");
  if (!finished) {
    box.classList.add("hidden");
    return;
  }
  const sc = goScore;
  const verdict = sc.winner === 0
    ? "双方目数相同，本局和棋"
    : `${sc.winner === 1 ? "黑" : "白"}胜 ${Math.abs(sc.diff).toFixed(1)} 目`;
  box.innerHTML = `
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
  box.classList.remove("hidden");
}

// ===== 老北京飞行棋回放 =====
function ludoSeat(ev) {
  return ev ? (ev.seat || ev.by || 0) : 0;
}

function buildLudoStates(replay) {
  const init = replay.initial || {};
  let cur = { pieces: clone(init.pieces || {}), turn: 0, last: null, winner: 0, homeShow: [] };
  let prevSeat = 0;
  const out = [clone(cur)];
  for (const ev of replay.events || []) {
    // 换手时收回地道展示（与实时对局按 turnSeq 判断等价）：
    // 同一个人连掷 / 吃子再掷时 turnSeq 不前进，展示继续保留。
    const seat = ludoSeat(ev);
    if (seat && prevSeat && seat !== prevSeat) cur.homeShow = [];
    if (seat) prevSeat = seat;
    if (ev.t === "takeoff" || ev.t === "move") {
      const key = String(ev.seat);
      if (!cur.pieces[key]) cur.pieces[key] = [];
      cur.pieces[key][ev.piece] = clone(ev.to);
      cur.turn = ev.seat;
      if (ev.to && ev.to.z === "home") cur.homeShow.push({ seat: ev.seat, piece: ev.piece });
    } else if (ev.t === "capture") {
      const key = String(ev.victim);
      if (cur.pieces[key]) cur.pieces[key][ev.piece] = { z: "base", i: ev.piece };
      cur.turn = ev.by;
    } else if (ev.t === "pass" || ev.t === "burn") {
      cur.turn = ev.seat;
    } else if (ev.t === "win") {
      cur.winner = ev.seat;
    }
    cur.last = ev;
    out.push(clone(cur));
  }
  return out;
}

function ludoAction(ev) {
  if (!ev) return "开局";
  const who = nameOf(ev.seat || ev.by || ev.victim);
  if (ev.t === "roll") return `${who} 掷出 ${ev.value}`;
  if (ev.t === "takeoff") return `${who} 的大运开到校门口`;
  if (ev.t === "move") {
    // 进地道必须看终点：点数超出时 effects 里也会有 home，但棋子其实回弹到了归家道
    const arrived = ev.to && ev.to.z === "home";
    const bounced = (ev.effects || []).some((e) => e.t === "bounce");
    const bits = (ev.effects || [])
      .map((e) => e.t === "truck" ? "大运直达" : e.t === "jump" ? "同色跳四" : e.t === "lane" ? "转入归家道" : "")
      .filter(Boolean);
    if (arrived) bits.push("进地道");
    else if (bounced) bits.push("点数超出，回弹");
    return `${who} 前进 ${ev.steps} 格${bits.length ? " · " + bits.join("、") : ""}`;
  }
  if (ev.t === "capture") return `${nameOf(ev.by)} 撞下 ${nameOf(ev.victim)} 的大运`;
  if (ev.t === "pass") return `${who} 无棋可走，过牌`;
  if (ev.t === "burn") return `${who} 连掷三个 6，回合作废`;
  if (ev.t === "win") return `${who} 全员进地道`;
  return "";
}

let ludoMounted = null;   // 飞行棋棋盘只挂载一次，避免每一步都整块重建

function renderLudo() {
  const cur = states[step];
  const root = el("ludoReplayBoard");
  // 与游戏页共用同一份棋盘美术，回放不会出现"另一种棋盘"。
  // 棋盘本体只挂载一次：mount 每次都会 textContent="" 全量重建（15×15 格子 + 四块营地 + 多个 SVG），
  // 2× 播放或拖动进度条时每秒要重建 3 次以上，这里改成只重画棋子层。
  if (!ludoMounted) ludoMounted = MiniArcadeLudoBoard.mount(root, ludoBoardInfo, { flat: true });
  const cells = ludoMounted.cells;
  const camps = ludoMounted.camps || {};
  const stage = ludoMounted.homeStage;
  Object.keys(camps).forEach((k) => { if (camps[k]) camps[k].textContent = ""; });
  if (stage) { stage.textContent = ""; stage.classList.remove("is-on"); }
  // 清掉上一步画上去的棋子（棋盘格子本身保留）
  for (const cell of cells.values()) {
    cell.querySelectorAll(".replay-ludo-piece").forEach((n) => n.remove());
  }
  const cellCounts = {};
  const cheerful = {};
  const stageItems = [];
  const shown = Array.isArray(cur.homeShow) ? cur.homeShow : [];
  for (const seat of [1, 2, 3, 4]) {
    const faction = (cur.factions && cur.factions[String(seat)]) ?? 0;
    (cur.pieces[String(seat)] || []).forEach((pos, idx) => {
      if (!pos) return;
      if (pos.z === "home") {
        const onStage = shown.some((h) => h.seat === seat && h.piece === idx);
        if (onStage && stage) {
          stageItems.push({ seat, piece: idx, faction });
        } else {
          const row = camps[faction];
          if (row) {
            cheerful[faction] = (cheerful[faction] || 0) + 1;
            const fig = document.createElement("span");
            fig.className = "camp-cheer-item";
            fig.style.setProperty("--i", String(cheerful[faction] - 1));
            fig.innerHTML = MiniArcadeLudoBoard.personSvg(ludoBoardInfo, faction, idx, 16, "cheer");
            row.appendChild(fig);
            let badge = row.querySelector(".camp-cheer-n");
            if (!badge) { badge = document.createElement("b"); badge.className = "camp-cheer-n"; row.appendChild(badge); }
            badge.textContent = "凯旋 " + cheerful[faction];
          }
        }
        return;
      }
      let coord = null;
      if (pos.z === "track") coord = ludoBoardInfo.track[pos.i];
      else if (pos.z === "lane") coord = ludoBoardInfo.lanes[faction][pos.i];
      else if (pos.z === "base") coord = ludoBoardInfo.bases[faction][pos.i];
      else if (pos.z === "gate") coord = (ludoBoardInfo.gates || [])[faction];
      if (!coord) return;
      const key = coord[0] + "," + coord[1];
      const cell = cells.get(key);
      if (!cell) return;
      cellCounts[key] = (cellCounts[key] || 0) + 1;
      const p = document.createElement("div");
      p.className = "replay-ludo-piece";
      p.style.background = (ludoBoardInfo.factions[faction] || {}).color || "#888";
      p.textContent = cellCounts[key] === 1 ? (["一", "二", "三", "四"][idx] || "") : String(cellCounts[key]);
      if (cellCounts[key] > 1) p.classList.add("stacked");
      cell.appendChild(p);
    });
  }
  // 门楼舞台与对局页同一套结构与样式：同回合连进多枚时并排站
  if (stage && stageItems.length) {
    const list = stageItems.slice(0, 4);
    const last = list[list.length - 1];
    const fleet = cur.pieces[String(last.seat)] || [];
    const allHome = fleet.filter((p) => p && p.z === "home").length >= fleet.length;
    const glow = (ludoBoardInfo.factions[last.faction] || {}).color || "#f2cc60";
    const bits = Array.from({ length: 12 }, (_, i) =>
      `<i style="--x:${(i * 29 + 7) % 100}%;--d:${(i % 6) * 0.1}s;--r:${(i % 2 ? 1 : -1) * 32}deg"></i>`).join("");
    const persons = list.map((it, i) => `
      <span class="home-person" style="--i:${i}">
        ${MiniArcadeLudoBoard.personSvg(ludoBoardInfo, it.faction, it.piece, 30, "cheer")}
      </span>`).join("");
    stage.classList.toggle("is-solo", list.length === 1);
    stage.classList.toggle("is-group", list.length > 1);
    stage.innerHTML = `
      <span class="home-ring" style="--glow:${glow}" aria-hidden="true"></span>
      <span class="home-beam" style="--glow:${glow}" aria-hidden="true"></span>
      <span class="home-crowd">${persons}</span>
      <span class="home-confetti" aria-hidden="true">${bits}</span>
      <span class="home-caption">${allHome ? "全员到齐！" : list.length > 1 ? `进地道 ×${list.length}` : "地道！"}</span>`;
    stage.classList.add("is-on");
  }
  el("ludoTurn").textContent = cur.winner ? `${nameOf(cur.winner)} 全员进地道` : "大运行进中";
  el("ludoMeta").textContent = `${seats.length} 人局 · 第 ${step} / ${states.length - 1} 步 · ${ludoAction(events[step - 1])}`;
}

// ===== 中国象棋：按棋谱重放（走法合法性由 chess-core.js 复核，规则与实时对局同一份）=====
function buildChessStates(replay) {
  const Chess = window.MiniArcadeChess;
  chessMoves = Array.isArray(replay.moves) ? replay.moves : [];
  let board = Chess.fenToBoard(Chess.INIT_FEN);
  let turn = Chess.RED;
  const list = [{ board: clone(board), lastMove: null, turn, notation: "", inCheck: "" }];
  for (const m of chessMoves) {
    const from = m.from || { r: m[0], c: m[1] };
    const to = m.to || { r: m[2], c: m[3] };
    const move = Chess.findLegalMove(board, turn, from, to);
    if (!move) break;
    const next = Chess.applyMove(board, move);
    const nextTurn = Chess.other(turn);
    const note = m.notation || Chess.notation(board, move);
    list.push({
      board: clone(next),
      lastMove: { from, to },
      turn: nextTurn,
      notation: note,
      inCheck: Chess.inCheck(next, nextTurn) ? nextTurn : ""
    });
    board = next;
    turn = nextTurn;
  }
  return list;
}

function chessAction(st) {
  if (!st || !st.lastMove) return "开局 · 红方先行";
  const who = st.turn === "b" ? "红方" : "黑方";   // 这一手走完轮到对方，所以走子方是另一方
  return `${who} ${st.notation || ""}`;
}

function renderChess() {
  const cur = states[step];
  const root = el("chessReplayBoard");
  if (!chessBoardApi) chessBoardApi = MiniArcadeChessBoard.mount(root);
  chessBoardApi.render({
    board: cur.board,
    flipped: false,
    lastMove: cur.lastMove,
    selected: null,
    targets: [],
    inCheck: cur.inCheck || ""
  });
  el("chessMeta").textContent = step === 0
    ? "开局 · 红方先行"
    : `第 ${step} 手 · ${chessAction(cur)}${cur.inCheck ? " · 将军" : ""}`;
}

// ===== 你画我猜：回合回放（按笔画事件流重演，不做 AI 评价）=====
function buildDrawStates(replay) {
  drawSteps = [];
  drawRounds = [];
  const rounds = Array.isArray(replay.rounds) ? replay.rounds : [];
  for (const r of rounds) {
    const raw = Array.isArray(r.strokes) ? r.strokes : [];
    // 兼容两种归档形状：事件列表，或「一个回合一个数组」的嵌套列表
    const strokes = [];
    for (const ev of raw) {
      if (Array.isArray(ev)) { for (const inner of ev) strokes.push(inner); }
      else strokes.push(ev);
    }
    const start = drawSteps.length;
    for (const ev of strokes) drawSteps.push({ round: Number(r.round) || 0, ev });
    drawRounds.push({
      round: Number(r.round) || 0,
      word: String(r.word || ""),
      reason: String(r.reason || ""),
      drawerSeat: Number(r.drawerSeat) || 0,
      correctSeats: Array.isArray(r.correctSeats) ? r.correctSeats : [],
      start,
      count: strokes.length
    });
  }
  // 第 0 步 = 空白画板；第 k 步 = 已经重放完前 k 条笔画事件
  return [0].concat(drawSteps.map((_, i) => i + 1));
}

function drawRoundOf(step) {
  if (step <= 0) return drawRounds[0] || null;
  const cur = drawSteps[step - 1];
  return drawRounds.find((r) => r.round === (cur ? cur.round : -1)) || drawRounds[0] || null;
}

function drawAction(step) {
  const info = drawRoundOf(step);
  if (!info) return "没有可回放的笔画";
  const n = Math.max(0, step - info.start);
  const who = nameOf(info.drawerSeat) || `${info.drawerSeat} 号位`;
  const tail = info.reason === "timeout" ? "时间到"
    : info.reason === "abort" ? "本回合作废"
    : info.correctSeats.length ? `${nameOf(info.correctSeats[0]) || "有人"} 猜对` : "";
  return `第 ${info.round + 1} 回合 · 画者 ${who} · 第 ${n} / ${info.count} 笔`
    + (n > 0 || step > 0 ? ` · 答案「${info.word}」${tail ? " · " + tail : ""}` : "");
}

function renderDraw() {
  const root = el("drawReplayBoard");
  if (!drawBoard && window.MiniArcadeDrawBoard) {
    drawBoard = MiniArcadeDrawBoard.create(root, { interactive: false });
  }
  if (!drawBoard) return;
  drawBoard.resize();   // 尺寸没变时内部直接返回；变了就按已重放的事件重画
  const info = drawRoundOf(step);
  if (!info) {
    drawBoard.reset();
    drawDrawn = 0;
    drawRoundNow = -1;
  } else {
    if (drawRoundNow !== info.round) {
      drawBoard.reset();
      drawDrawn = 0;
      drawRoundNow = info.round;
    }
    const want = step <= 0 ? 0 : Math.max(0, Math.min(info.count, step - info.start));
    if (want < drawDrawn) {
      drawBoard.reset();
      drawDrawn = 0;
    }
    for (let i = drawDrawn; i < want; i++) {
      drawBoard.apply(drawSteps[info.start + i].ev);
      drawDrawn = i + 1;
    }
  }
  el("drawMeta").textContent = drawAction(step);
}

// ===== 俄罗斯方块：按落库的 bags + ops 逐步重演（同一个规则引擎）=====
let tetrisRules = null;      // 动态 import 的 web/tetris-core.js（与 worker/tetris-rules.js 逐字节相同）
let tetrisOps = { 1: [], 2: [] };

function buildTetrisStates(replay) {
  const bags = replay.bags || {};
  const ops = replay.ops || {};
  tetrisOps = { 1: ops["1"] || [], 2: ops["2"] || [] };
  // O(N) 一次全量重演并取出每一步快照，避免每步从头重演 O(N^2)
  const r1 = tetrisRules.replayBoard(bags["1"] || [], tetrisOps[1], { trace: true });
  const r2 = tetrisRules.replayBoard(bags["2"] || [], tetrisOps[2], { trace: true });
  const snapAt = (res, k) => {
    const tr = Array.isArray(res.trace) ? res.trace : [];
    if (k === 0) return tr.length ? tr[0].before : res;
    if (k <= tr.length) return tr[k - 1].after;
    return res;
  };
  const maxOps = Math.max(tetrisOps[1].length, tetrisOps[2].length, 0);
  const states = [];
  for (let k = 0; k <= maxOps; k++) {
    const s1 = snapAt(r1, k);
    const s2 = snapAt(r2, k);
    states.push({
      boards: { 1: s1.board, 2: s2.board },
      cur: { 1: s1.cur, 2: s2.cur },
      lines: { 1: s1.lines, 2: s2.lines },
      pending: { 1: s1.pending, 2: s2.pending },
      ops: { 1: k, 2: k }
    });
  }
  return states;
}

function tetrisAction(k) {
  if (k === 0) return "开局";
  const bits = [];
  for (const seat of [1, 2]) {
    const op = tetrisOps[seat][k - 1];
    if (!op) continue;
    const kind = String(op.type || "");
    const name = `${seat} 号位`;
    if (kind === "move") bits.push(`${name} ${op.dir < 0 ? "左移" : "右移"}`);
    else if (kind === "rotate") bits.push(`${name} 旋转`);
    else if (kind === "softdrop") bits.push(`${name} 软降`);
    else if (kind === "hold") bits.push(`${name} 存块`);
    else if (kind === "garbage") bits.push(`${name} 收到 ${op.n} 行垃圾`);
    else if (kind === "harddrop") bits.push(`${name} 硬降锁定`);
    else if (kind === "place") bits.push(`${name} 电脑落块`);
    else if (kind === "lock") bits.push(`${name} 落底锁定`);
  }
  return bits.join("；") || `第 ${k} 步`;
}

function drawTetrisBoard(canvas, board, cur) {
  if (!canvas || !tetrisRules) return;
  const R = tetrisRules;
  const cell = 12;
  const cssW = cell * R.COLS;
  const cssH = cell * (R.ROWS - R.HIDDEN_ROWS);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.style.width = cssW + "px";
    canvas.style.height = cssH + "px";
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#0b1220";
  ctx.fillRect(0, 0, cssW, cssH);
  const COLORS = {
    1: "#22d3ee", 2: "#facc15", 3: "#c084fc", 4: "#4ade80",
    5: "#f87171", 6: "#60a5fa", 7: "#fb923c", 8: "#6b7280"
  };
  if (board) {
    for (let r = R.HIDDEN_ROWS; r < R.ROWS; r++) {
      for (let c = 0; c < R.COLS; c++) {
        const v = board[r][c];
        if (!v) continue;
        ctx.fillStyle = COLORS[v] || "#9ca3af";
        ctx.fillRect(c * cell + 1, (r - R.HIDDEN_ROWS) * cell + 1, cell - 2, cell - 2);
      }
    }
  }
  if (cur && cur.type) {
    const cells = R.SHAPES[cur.type][((cur.rot % 4) + 4) % 4];
    ctx.fillStyle = COLORS[R.TYPE_ID[cur.type]] || "#9ca3af";
    for (const [dy, dx] of cells) {
      const r = cur.y + dy - R.HIDDEN_ROWS;
      if (r < 0) continue;
      ctx.fillRect((cur.x + dx) * cell + 1, r * cell + 1, cell - 2, cell - 2);
    }
  }
}

function renderTetris() {
  const st = states[step];
  if (!st) return;
  drawTetrisBoard(el("tetrisBoard1"), st.boards[1], st.cur[1]);
  drawTetrisBoard(el("tetrisBoard2"), st.boards[2], st.cur[2]);
  el("tetrisStat1").textContent = `消行 ${st.lines[1]} · 待落垃圾 ${st.pending[1]}`;
  el("tetrisStat2").textContent = `消行 ${st.lines[2]} · 待落垃圾 ${st.pending[2]}`;
  const meta = el("tetrisMeta");
  if (meta) meta.textContent = `第 ${step} / ${states.length - 1} 步 · ${tetrisAction(step)}`;
}

// ===== 斗地主：按落库的发牌 + 出牌序列逐步重演（同一个规则引擎；复盘时三家手牌全部可见）=====
let doudizhuRules = null;
let doudizhuPlays = [];
let doudizhuNames = {};
let doudizhuLandlord = 0;

function buildDoudizhuStates(replay) {
  doudizhuRules = window.__ddzRules;
  doudizhuPlays = Array.isArray(replay.plays) ? replay.plays : [];
  const deck = new Map();
  const all = [...Object.values(replay.hands || {}).flat(), ...(replay.bottom || [])];
  for (const id of all) {
    const m = String(id).match(/^(\d+)/);
    if (!m) continue;
    const rank = Number(m[1]);
    deck.set(String(id), {
      id: String(id), rank,
      suit: String(id).includes("JOKER") ? "" : String(id).slice(String(rank).length)
    });
  }
  const hands = {};
  for (const seat of [1, 2, 3]) {
    hands[seat] = ((replay.hands && replay.hands[String(seat)]) || []).map((id) => deck.get(String(id))).filter(Boolean);
  }
  const landlord = Number(replay.result && replay.result.landlord) || 0;
  if (landlord && replay.bottom) {
    hands[landlord] = window.__ddzRules.sortHand([...hands[landlord], ...replay.bottom.map((id) => deck.get(String(id))).filter(Boolean)]);
  }
  const states = [{ hands: { 1: hands[1].slice(), 2: hands[2].slice(), 3: hands[3].slice() }, last: null }];
  for (const p of doudizhuPlays) {
    const seat = Number(p.seat) || 0;
    const next = { hands: { 1: states[states.length - 1].hands[1].slice(), 2: states[states.length - 1].hands[2].slice(), 3: states[states.length - 1].hands[3].slice() }, last: p };
    if (seat && p.cards && p.cards.length) {
      const used = new Set(p.cards.map((id) => String(id)));
      next.hands[seat] = next.hands[seat].filter((c) => !used.has(String(c.id)));
    }
    states.push(next);
  }
  return states;
}

function doudizhuAction(k) {
  if (k === 0) return "开局（发牌）";
  const p = doudizhuPlays[k - 1];
  if (!p) return `第 ${k} 手`;
  const who = doudizhuNames[String(p.seat)] || `${p.seat} 号位`;
  if (p.type === "pass") return `${who} 不出`;
  const R = window.__ddzRules;
  const label = R && R.TYPE_LABEL[p.type] ? R.TYPE_LABEL[p.type] : p.type;
  return `${who} ${label}`;
}

function renderDoudizhu() {
  const st = states[step];
  if (!st || !window.__ddzRules) return;
  const R = window.__ddzRules;
  for (const seat of [1, 2, 3]) {
    const box = el("ddzHand" + seat);
    if (!box) continue;
    box.textContent = "";
    for (const c of R.sortHand(st.hands[seat] || [])) {
      const n = document.createElement("span");
      n.className = "ddz-card" + (c.rank >= 16 ? " is-joker" : "");
      n.textContent = (R.RANK_LABEL[c.rank] || String(c.rank)) + (c.rank >= 16 ? "" : (c.suit || ""));
      box.appendChild(n);
    }
    const rem = el("ddzRemain" + seat);
    if (rem) rem.textContent = String((st.hands[seat] || []).length);
  }
  const last = el("ddzLastPlay");
  if (last) {
    last.textContent = "";
    const p = st.last;
    if (p && p.type === "pass") {
      last.textContent = `${doudizhuNames[String(p.seat)] || p.seat + " 号位"} 不出`;
    } else if (p && p.cards) {
      const who = document.createElement("span");
      who.className = "ddz-lastplay-who";
      who.textContent = `${doudizhuNames[String(p.seat)] || p.seat + " 号位"} ${R.TYPE_LABEL[p.type] || ""}`;
      last.appendChild(who);
      for (const rawId of p.cards) {
        const s = String(rawId || "");
        const m = s.match(/^(\d+)(.*)$/);
        const rank = m ? Number(m[1]) : 0;
        const suit = s.includes("JOKER") ? "" : (m ? m[2] : "");
        const cardEl = document.createElement("span");
        cardEl.className = "ddz-card" + (rank >= 16 ? " is-joker" : "");
        cardEl.textContent = (R.RANK_LABEL[rank] || s) + (rank >= 16 ? "" : suit);
        last.appendChild(cardEl);
      }
    }
  }
}

// ===== 黑白棋：8×8 逐手翻子重放 =====
function buildReversiStates(moves) {
  const R = reversiRules;
  let board = R.createBoard();
  const list = [{ board: R.cloneBoard(board), counts: R.countDiscs(board), last: null, flips: [], player: 0 }];
  for (const mv of moves || []) {
    const r = Number(mv[0]);
    const c = Number(mv[1]);
    const p = Number(mv[2]);
    const res = R.applyMove(board, r, c, p);
    if (!res.ok) continue;
    board = res.board;
    list.push({
      board: R.cloneBoard(board),
      counts: res.counts,
      last: { r, c },
      flips: res.flips || [],
      player: p
    });
  }
  return list;
}

function reversiAction(st) {
  if (!st || !st.last) return "开局（黑 2 : 白 2）";
  const who = st.player === 1 ? "黑方" : "白方";
  return `${who} 落 (${st.last.r + 1},${st.last.c + 1}) 翻 ${st.flips.length} 子 · 黑 ${st.counts.black} : 白 ${st.counts.white}`;
}

function renderReversi() {
  const cur = states[step];
  const boardEl = el("reversiReplayBoard");
  if (!boardEl || !cur) return;
  if (!reversiCells || reversiCells.length !== 64 || !boardEl.contains(reversiCells[0])) {
    boardEl.textContent = "";
    reversiCells = [];
    for (let i = 0; i < 64; i++) {
      const cell = document.createElement("div");
      cell.className = "rv-cell";
      const disc = document.createElement("span");
      disc.className = "rv-disc is-empty";
      cell.appendChild(disc);
      boardEl.appendChild(cell);
      reversiCells.push(cell);
    }
  }
  const flipSet = new Set((cur.flips || []).map(([fr, fc]) => fr * 8 + fc));
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const idx = r * 8 + c;
      const cell = reversiCells[idx];
      const v = cur.board[r][c];
      cell.classList.toggle("is-last", !!(cur.last && cur.last.r === r && cur.last.c === c));
      cell.classList.toggle("is-will-flip", flipSet.has(idx));
      cell.firstElementChild.className = "rv-disc " + (v === 1 ? "is-black" : v === 2 ? "is-white" : "is-empty");
    }
  }
  el("reversiMeta").textContent = `第 ${step} / ${states.length - 1} 手 · 黑 ${cur.counts.black} : 白 ${cur.counts.white}`;
}

// ===== 海战奇谋逐炮回放 =====
let battleshipRules = null;
let bsReplayCells1 = [];
let bsReplayCells2 = [];

function buildBattleshipStates(replay) {
  const B = battleshipRules;
  const f1 = (replay.fleets && replay.fleets[1]) || [];
  const f2 = (replay.fleets && replay.fleets[2]) || [];
  const s1 = B.createShotGrid();
  const s2 = B.createShotGrid();
  const list = [{
    shots1: B.cloneShotGrid(s1),
    shots2: B.cloneShotGrid(s2),
    fleets: { 1: f1, 2: f2 },
    last: null
  }];
  for (const h of (replay.history || [])) {
    const by = Number(h.by);
    const r = Number(h.r);
    const c = Number(h.c);
    if (by === 1) B.applyShot(f2, s1, r, c);
    else if (by === 2) B.applyShot(f1, s2, r, c);
    list.push({
      shots1: B.cloneShotGrid(s1),
      shots2: B.cloneShotGrid(s2),
      fleets: { 1: f1, 2: f2 },
      last: { by, r, c, hit: !!h.hit, sunkId: h.sunkId || "" }
    });
  }
  return list;
}

function battleshipAction(st) {
  if (!st || !st.last) return "布阵完毕，开战";
  const who = st.last.by === 1 ? "1 号舰长" : "2 号舰长";
  const coord = String.fromCharCode(65 + st.last.c) + (st.last.r + 1);
  return `${who} 炮击 ${coord} · ${st.last.sunkId ? "击沉敌舰！" : st.last.hit ? "命中" : "落空"}`;
}

function renderBattleshipBoard(host, cache, fleet, shots, lastHit) {
  const B = battleshipRules;
  if (!host || !B) return cache;
  if (!cache || cache.length !== 64 || !host.contains(cache[0])) {
    host.textContent = "";
    cache = [];
    for (let i = 0; i < 64; i++) {
      const d = document.createElement("div");
      d.className = "bs-cell";
      host.appendChild(d);
      cache.push(d);
    }
  }
  const shipSet = new Set();
  for (const s of (fleet || [])) {
    for (const [sr, sc] of B.shipCells(s)) shipSet.add(sr * 8 + sc);
  }
  for (let i = 0; i < 64; i++) {
    const r = Math.floor(i / 8), c = i % 8;
    const v = shots[r][c];
    const isLast = !!(lastHit && lastHit.r === r && lastHit.c === c);
    cache[i].className = "bs-cell"
      + (shipSet.has(i) ? " is-own-ship" : "")
      + (v === 1 ? " is-miss" : v === 2 ? " is-hit" : v === 3 ? " is-sunk" : "")
      + (isLast ? " is-last" : "");
    cache[i].textContent = v === 1 ? "•" : v === 2 ? "✕" : v === 3 ? "☠" : "";
  }
  return cache;
}

function renderBattleship() {
  const cur = states[step];
  if (!cur) return;
  const lastOn1 = cur.last && cur.last.by === 2 ? cur.last : null;
  const lastOn2 = cur.last && cur.last.by === 1 ? cur.last : null;
  bsReplayCells1 = renderBattleshipBoard(el("bsReplayBoard1"), bsReplayCells1, cur.fleets[1], cur.shots2, lastOn1);
  bsReplayCells2 = renderBattleshipBoard(el("bsReplayBoard2"), bsReplayCells2, cur.fleets[2], cur.shots1, lastOn2);
  el("battleshipMeta").textContent = `第 ${step} / ${states.length - 1} 炮 · ${battleshipAction(cur)}`;
}

// ===== 时间轴 =====
function stopPlay() {
  if (timer) { clearInterval(timer); timer = null; }
  el("replayPlay").textContent = "播放";
}

function renderStep() {
  el("replayStepLabel").textContent = `${step} / ${states.length - 1}`;
  el("replaySlider").value = String(step);
  el("replayAction").textContent = gameType === "uno"
    ? actionLabel(events[step - 1])
    : gameType === "ludo" ? ludoAction(events[step - 1])
    : gameType === "go" ? goAction(goMoves[step - 1])
    : gameType === "chess" ? chessAction(states[step])
    : gameType === "reversi" ? reversiAction(states[step])
    : gameType === "battleship" ? battleshipAction(states[step])
    : gameType === "drawguess" ? drawAction(step)
    : gameType === "tetris" ? tetrisAction(step)
    : gameType === "doudizhu" ? doudizhuAction(step)
    : gameType === "snake" || gameType === "codenames" || gameType === "hockey" || gameType === "mines" || gameType === "yahtzee" || gameType === "match3" ? "结算面板"
    : (step === 0 ? "开局" : `第 ${step} 手`);
  if (gameType === "uno") renderUno();
  else if (gameType === "ludo") renderLudo();
  else if (gameType === "go") renderGo();
  else if (gameType === "chess") renderChess();
  else if (gameType === "reversi") renderReversi();
  else if (gameType === "battleship") renderBattleship();
  else if (gameType === "drawguess") renderDraw();
  else if (gameType === "tetris") renderTetris();
  else if (gameType === "doudizhu") renderDoudizhu();
  else if (gameType === "snake" || gameType === "codenames" || gameType === "hockey" || gameType === "mines" || gameType === "yahtzee" || gameType === "match3") return;
  else renderGomoku();
  if (oddsCurve) oddsCurve.setStep(step);
  if (reviewPanel) reviewPanel.setStep(step);
}

function setStep(next) {
  step = clamp(Number(next) || 0, 0, states.length - 1);
  renderStep();
}

function playEventSound(i) {
  if (!window.MiniArcadeSound) return;
  if (gameType === "drawguess" || gameType === "snake") return;   // 回合回放 / 结算面板不出声
  if (gameType === "gomoku" || gameType === "reversi" || gameType === "battleship") { MiniArcadeSound.stone(i % 2 === 1 ? 1 : 2); return; }
  if (gameType === "chess") {
    // 象棋红先：奇数手是红方（1）、偶数手是黑方（2）
    MiniArcadeSound.stone(i % 2 === 1 ? 1 : 2);
    const st = states[i];
    if (st && st.inCheck && MiniArcadeSound.take) MiniArcadeSound.take();
    return;
  }
  if (gameType === "go") {
    const mv = goMoves[i - 1];
    if (!mv) return;
    if (mv[0] === "pass") { if (MiniArcadeSound.pass) MiniArcadeSound.pass(); return; }
    MiniArcadeSound.stone(mv[2]);
    const before = states[i - 1], after = states[i];
    if (after && before && (after.captures[mv[2]] || 0) > (before.captures[mv[2]] || 0)) {
      if (MiniArcadeSound.take) MiniArcadeSound.take();
    }
    return;
  }
  if (gameType === "ludo") {
    const ev = events[i - 1];
    if (ev && ev.t === "roll" && MiniArcadeSound.dice) MiniArcadeSound.dice();
    else if (ev && (ev.t === "takeoff" || ev.t === "move") && MiniArcadeSound.truck) MiniArcadeSound.truck();
    else if (ev && ev.t === "win" && MiniArcadeSound.didao) MiniArcadeSound.didao();
    return;
  }
  const ev = events[i - 1];
  if (!ev) return;
  if (ev.t === "play") {
    MiniArcadeSound.flip();
    if (ev.card.v === "skip") MiniArcadeSound.skip();
    else if (ev.card.v === "rev") MiniArcadeSound.reverse();
    else if (ev.card.v === "d2" || ev.card.v === "w4") MiniArcadeSound.penalty();
  } else if (ev.t === "draw") MiniArcadeSound.draw();
  else if (ev.t === "uno") MiniArcadeSound.uno();
  else if (ev.t === "catch") MiniArcadeSound.catch();
  else if (ev.t === "shuffle") MiniArcadeSound.shuffle();
}

function togglePlay() {
  if (timer) { stopPlay(); return; }
  if (step >= states.length - 1) setStep(0);
  el("replayPlay").textContent = "暂停";
  const speed = Number(el("replaySpeed").value) || 900;
  timer = setInterval(() => {
    if (step >= states.length - 1) { stopPlay(); return; }
    setStep(step + 1);
    playEventSound(step);
  }, speed);
}

function jumpTurn(dir) {
  stopPlay();
  if (gameType === "gomoku" || gameType === "go" || gameType === "chess" || gameType === "reversi" || gameType === "battleship" || gameType === "tetris") { setStep(step + dir); return; }
  if (gameType === "doudizhu") { setStep(step + dir); return; }
  if (gameType === "drawguess") {
    // 你画我猜：一个回合 = 一位画者的整段笔画；跳到上一 / 下一回合的第一笔
    if (dir > 0) {
      const next = drawRounds.find((r) => r.start + 1 > step);
      setStep(next ? next.start + 1 : states.length - 1);
    } else {
      const prev = [...drawRounds].reverse().find((r) => r.start + 1 < step);
      setStep(prev ? prev.start + 1 : 0);
    }
    return;
  }
  if (gameType === "ludo") {
    // 飞行棋没有 play 事件：一个回合 = 同一个座位连续行动，跳到换手的那一步
    let i = step + dir;
    while (i > 0 && i < events.length) {
      if (ludoSeat(events[i]) !== ludoSeat(events[i - 1])) { setStep(i); return; }
      i += dir;
    }
    setStep(dir > 0 ? events.length : 0);
    return;
  }
  let i = step + dir;
  while (i > 0 && i < events.length) {
    if (events[i - 1] && events[i - 1].t === "play") { setStep(i); return; }
    i += dir;
  }
  setStep(dir > 0 ? events.length : 0);
}

function bindTimeline() {
  const slider = el("replaySlider");
  slider.max = String(states.length - 1);
  slider.addEventListener("input", () => { stopPlay(); setStep(slider.value); });
  el("replayFirst").addEventListener("click", () => { stopPlay(); setStep(0); });
  el("replayLast").addEventListener("click", () => { stopPlay(); setStep(states.length - 1); });
  el("replayPrev").addEventListener("click", () => { stopPlay(); setStep(step - 1); });
  el("replayNext").addEventListener("click", () => { stopPlay(); setStep(step + 1); });
  el("replayPrevTurn").addEventListener("click", () => jumpTurn(-1));
  el("replayNextTurn").addEventListener("click", () => jumpTurn(1));
  el("replayPlay").addEventListener("click", togglePlay);
  el("replaySpeed").addEventListener("change", () => { if (timer) { stopPlay(); togglePlay(); } });
  document.addEventListener("keydown", (e) => {
    // 焦点在表单控件上时不抢按键：否则滑块按方向键会走两步、按钮按空格会双触发
    const t = e.target;
    if (t && t.closest && t.closest("input, select, textarea, button, a")) return;
    if (e.key === "ArrowLeft") { stopPlay(); setStep(step - 1); }
    else if (e.key === "ArrowRight") { stopPlay(); setStep(step + 1); }
    else if (e.key === " ") { e.preventDefault(); togglePlay(); }
  });
  // 标签页切到后台时停掉自动播放：后台定时器会被节流，但仍然会继续出声
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPlay();
  });
}

// ===== 启动 =====
async function boot() {
  if (!gameId) { showError("缺少对局编号"); return; }
  let res;
  try {
    res = await fetch("/api/game/" + encodeURIComponent(gameId), { cache: "no-store" });
  } catch (e) {
    showError("网络异常，读取回放失败");
    return;
  }
  if (res.status === 401) { showError("请先登录后再看回放"); return; }
  if (!res.ok) { showError("对局不存在，或你不是这局的参与者"); return; }
  const data = await res.json();
  gameType = data.game === "uno" ? "uno"
    : data.game === "ludo" ? "ludo"
    : data.game === "go" ? "go"
    : data.game === "chess" ? "chess"
    : data.game === "drawguess" ? "drawguess"
    : data.game === "tetris" ? "tetris"
    : data.game === "doudizhu" ? "doudizhu"
    : data.game === "snake" ? "snake"
    : data.game === "codenames" ? "codenames"
    : data.game === "hockey" ? "hockey"
    : data.game === "reversi" ? "reversi"
    : data.game === "mines" ? "mines"
    : data.game === "battleship" ? "battleship"
    : data.game === "yahtzee" ? "yahtzee"
    : data.game === "match3" ? "match3"
    : "gomoku";
  el("replayLoading").classList.add("hidden");

  if (gameType === "ludo") {
    if (!data.replay || !data.replay.initial) {
      showError("这局没有完整回放数据");
      return;
    }
    try {
      const rules = await fetch("/api/ludo/rules", { cache: "no-store" });
      if (!rules.ok) throw new Error("rules_http_" + rules.status);
      ludoBoardInfo = await rules.json();
    } catch (e) {
      showError("读取飞行棋棋盘规则失败，请稍后重试");
      return;
    }
    seats = data.replay.initial.seats || [];
    events = data.replay.events || [];
    states = buildLudoStates(data.replay);
    states.forEach((st) => { st.factions = Object.fromEntries(seats.map((s) => [String(s.seat), s.faction])); });
    el("ludoReplay").classList.remove("hidden");
    el("replaySub").textContent = `老北京飞行棋 · ${seats.length} 人 · ${fmtTime(data.played_at)}`;
  } else if (gameType === "uno") {
    if (!data.replay || !data.replay.initial) {
      showError("这局没有完整回放数据（早期对局只记录了结果）");
      return;
    }
    seats = data.replay.initial.seats || [];
    events = data.replay.events || [];
    states = buildUnoStates(data.replay);
    el("unoReplay").classList.remove("hidden");
    el("replaySub").textContent = `UNO · ${seats.length} 人 · ${fmtTime(data.played_at)}`;
  } else if (gameType === "go") {
    const replay = data.replay || {};
    const moves = Array.isArray(replay.moves) ? replay.moves : (Array.isArray(data.moves) ? data.moves : []);
    if (!moves.length) { showError("这局没有可回放的棋谱"); return; }
    goScore = replay.score || null;
    states = buildGoStates({ size: replay.size || 19, handicap: replay.handicap || 0, moves });
    el("goReplay").classList.remove("hidden");
    el("replaySub").textContent = `围棋 · ${data.black_name || "黑方"} 对 ${data.white_name || "白方"} · ${fmtTime(data.played_at)}`;
  } else if (gameType === "chess") {
    const replay = data.replay || {};
    const moves = Array.isArray(replay.moves) && replay.moves.length
      ? replay.moves
      : (Array.isArray(data.moves) ? data.moves : []);
    if (!moves.length) { showError("这局没有可回放的棋谱"); return; }
    states = buildChessStates({ moves });
    el("chessReplay").classList.remove("hidden");
    el("replaySub").textContent = `中国象棋 · ${data.black_name || "红方"} 对 ${data.white_name || "黑方"} · ${fmtTime(data.played_at)}`;
  } else if (gameType === "drawguess") {
    const replay = data.replay || {};
    const rounds = Array.isArray(replay.rounds) ? replay.rounds : [];
    if (!rounds.length) { showError("这局没有可回放的笔画记录"); return; }
    seats = (Array.isArray(data.scoreboard) ? data.scoreboard : [])
      .map((r) => ({ seat: Number(r.seat) || 0, name: String(r.name || "") }));
    states = buildDrawStates(replay);
    el("drawReplay").classList.remove("hidden");
    el("replaySub").textContent = `你画我猜 · 回合回放 · ${rounds.length} 个回合 · ${fmtTime(data.played_at)}`;
  } else if (gameType === "tetris") {
    const replay = data.replay || {};
    if (!replay.ops || !replay.bags) { showError("这局没有可回放的操作流"); return; }
    try {
      tetrisRules = await import("/tetris-core.js?v=20261224b");
    } catch (e) {
      showError("规则引擎加载失败，无法回放俄罗斯方块");
      return;
    }
    states = buildTetrisStates(replay);
    el("tetrisName1").textContent = data.black_name || "1 号位";
    el("tetrisName2").textContent = data.white_name || "2 号位";
    el("tetrisReplay").classList.remove("hidden");
    el("replaySub").textContent = `俄罗斯方块对战 · ${data.black_name || "1 号位"} 对 ${data.white_name || "2 号位"} · ${fmtTime(data.played_at)}`;
  } else if (gameType === "snake") {
    const replay = data.replay || {};
    const board = el("snakeReplay");
    if (board) {
      board.textContent = "";
      const note = document.createElement("p");
      note.className = "replay-note";
      note.textContent = "贪吃蛇只保存结算面板数据，不做逐帧回放（12 人 × 3000 帧的体积与重演成本都不值得）。";
      board.appendChild(note);
      const list = document.createElement("ol");
      list.className = "snake-rank";
      for (const r of (replay.ranking || [])) {
        const li = document.createElement("li");
        li.className = "snake-rank-item";
        li.textContent = `${r.rank}. 座位 ${r.id} · 最长 ${r.maxLen || r.len || 0} 节 · 击杀 ${r.kills || 0} · 存活 ${r.frames || 0} 帧`;
        list.appendChild(li);
      }
      board.appendChild(list);
      board.classList.remove("hidden");
    }
    el("replaySub").textContent = `12 人贪吃蛇 · 结算面板 · ${fmtTime(data.played_at)}`;
    states = [{ n: 0 }];
  } else if (gameType === "reversi") {
    const replay = data.replay || {};
    const moves = Array.isArray(replay.moves) && replay.moves.length
      ? replay.moves
      : (Array.isArray(data.moves) ? data.moves : []);
    if (!moves.length) { showError("这局没有可回放的黑白棋棋谱"); return; }
    try {
      reversiRules = await import("/reversi-core.js?v=20261224b");
    } catch (e) {
      showError("黑白棋规则引擎加载失败，无法回放");
      return;
    }
    states = buildReversiStates(moves);
    el("reversiReplay").classList.remove("hidden");
    el("replaySub").textContent = `黑白棋 · ${data.black_name || "黑方"} 对 ${data.white_name || "白方"} · ${fmtTime(data.played_at)}`;
  } else if (gameType === "battleship") {
    const replay = data.replay || {};
    if (!replay.fleets || !Array.isArray(replay.history)) { showError("这局没有可回放的海战记录"); return; }
    try {
      battleshipRules = await import("/battleship-core.js?v=20261224b");
    } catch (e) {
      showError("海战规则引擎加载失败，无法回放");
      return;
    }
    states = buildBattleshipStates(replay);
    el("bsReplayName1").textContent = `${data.black_name || "1 号舰长"} 的海域`;
    el("bsReplayName2").textContent = `${data.white_name || "2 号舰长"} 的海域`;
    el("battleshipReplay").classList.remove("hidden");
    el("replaySub").textContent = `海战奇谋 · ${data.black_name || "1 号舰长"} 对 ${data.white_name || "2 号舰长"} · ${fmtTime(data.played_at)}`;
  } else if (gameType === "codenames" || gameType === "hockey" || gameType === "mines" || gameType === "yahtzee" || gameType === "match3") {
    const box = el("summaryReplay");
    const sc = Array.isArray(data.scoreboard) ? data.scoreboard : [];
    const label = gameType === "codenames" ? "行动代号"
      : gameType === "hockey" ? "霓虹桌面冰球"
      : gameType === "mines" ? "庄园排雷"
      : gameType === "yahtzee" ? "庄园十三骰"
      : "秘石连消";
    if (box) {
      box.textContent = "";
      const note = document.createElement("p");
      note.className = "replay-note";
      note.textContent = gameType === "codenames"
        ? "行动代号记录阵营胜负与结算明细（词盘不存逐手回放）。"
        : gameType === "hockey"
          ? "霓虹桌面冰球为 30Hz 实时物理对决，仅保存最终比分与积分结算。"
          : gameType === "mines"
            ? "庄园排雷记录同图竞速完赛排名、耗时、剩余护盾与积分结算。"
            : gameType === "yahtzee"
              ? "庄园十三骰记录各玩家终局总分、上区奖励达成与排名积分结算。"
              : "秘石连消记录同种子实时三消总分、最高连锁与排名积分结算。";
      box.appendChild(note);
      const list = document.createElement("ol");
      list.className = "snake-rank";
      for (const r of sc) {
        const li = document.createElement("li");
        li.className = "snake-rank-item";
        const sideText = r.team ? (r.team === "red" ? "红队" : "蓝队") : (r.rank ? `第 ${r.rank} 名` : (r.seat ? `${r.seat} 号位` : ""));
        const extra = gameType === "mines"
          ? (r.finishMs > 0 ? ` · 用时 ${(r.finishMs / 1000).toFixed(1)}s` : ` · 进度 ${r.pct || 0}%`) + ` · 护盾 ${r.shields ?? 0}`
          : gameType === "yahtzee"
            ? ` · 总分 ${r.total || 0}${r.upperBonus > 0 ? "（含上区奖）" : ""}`
            : gameType === "match3"
              ? ` · 得分 ${r.score || 0} · 最高 ${r.maxChain || 0}× 连锁`
              : (typeof r.score === "number" ? ` · 得分 ${r.score}` : "");
        const deltaPart = typeof r.delta === "number" && r.delta !== 0 ? ` · 积分 ${r.delta > 0 ? "+" : ""}${r.delta}` : "";
        li.textContent = `${r.name || "玩家"}${sideText ? "（" + sideText + "）" : ""} · ${r.isWinner ? "胜" : "负"}${extra}${deltaPart}`;
        list.appendChild(li);
      }
      box.appendChild(list);
      box.classList.remove("hidden");
    }
    el("replaySub").textContent = `${label} · 结算面板 · ${fmtTime(data.played_at)}`;
    states = [{ n: 0 }];
  } else if (gameType === "doudizhu") {
    const replay = data.replay || {};
    if (!replay.hands || !Array.isArray(replay.plays)) { showError("这局没有可回放的发牌与出牌记录"); return; }
    try {
      window.__ddzRules = await import("/doudizhu-core.js?v=20261224b");
    } catch (e) {
      showError("规则引擎加载失败，无法回放斗地主");
      return;
    }
    const sc = Array.isArray(data.scoreboard) ? data.scoreboard : [];
    const nameFor = (s, fallback) => {
      const row = sc.find((r) => Number(r.seat) === s);
      return (row && row.name) || fallback;
    };
    doudizhuNames = {
      1: nameFor(1, data.black_name || "1 号位"),
      2: nameFor(2, data.white_name || "2 号位"),
      3: nameFor(3, "3 号位")
    };
    doudizhuLandlord = Number(replay.result && replay.result.landlord) || 0;
    for (const seat of [1, 2, 3]) {
      const rem = el("ddzRemain" + seat);
      const label = rem && rem.parentElement;
      if (label && label.firstChild && label.firstChild.nodeType === 3) {
        label.firstChild.nodeValue = `${doudizhuNames[seat]}${seat === doudizhuLandlord ? "（地主）" : ""} `;
      }
    }
    states = buildDoudizhuStates(replay);
    el("ddzReplay").classList.remove("hidden");
    el("replaySub").textContent = `斗地主 · ${data.black_name || "1 号位"} 等三人 · ${fmtTime(data.played_at)}`;
  } else {
    const moves = Array.isArray(data.moves) ? data.moves : [];
    if (!moves.length) { showError("这局没有可回放的落子记录"); return; }
    states = buildGomokuStates(moves);
    el("gomokuReplay").classList.remove("hidden");
    el("replaySub").textContent = `五子棋 · ${data.black_name || "黑方"} 对 ${data.white_name || "白方"} · ${fmtTime(data.played_at)}`;
  }

  const isSummaryOnly = gameType === "snake" || gameType === "codenames" || gameType === "hockey" || gameType === "mines" || gameType === "yahtzee" || gameType === "match3";
  if (!isSummaryOnly) el("replayTimeline").classList.remove("hidden");
  // 你画我猜、黑白棋、海战奇谋与结算面板类游戏不做胜率曲线，也不做 AI 评价
  if (gameType !== "drawguess" && gameType !== "reversi" && gameType !== "battleship" && !isSummaryOnly) {
    // T6：按 game_id 拉服务端胜率曲线；拉不到（老对局 / 无权限）就整块隐藏，不报错
    try {
      const res = await fetch("/api/odds?game_id=" + encodeURIComponent(gameId), { cache: "no-store" });
      if (res.ok) {
        const odds = await res.json();
        if (window.MiniArcadeOdds) {
          if (gameType === "gomoku" || gameType === "go") MiniArcadeOdds.setLabels({ 1: "黑", 2: "白" });
          else if (gameType === "chess") MiniArcadeOdds.setLabels({ 1: "红", 2: "黑" });
          else if (gameType === "tetris") MiniArcadeOdds.setLabels({ 1: "1 号位", 2: "2 号位" });
          else if (gameType === "doudizhu") MiniArcadeOdds.setLabels({ 1: "地主方", 2: "农民方" });
          oddsCurve = MiniArcadeOdds.mountCurve(el("oddsCurve"), odds.rows || []);
        }
      }
    } catch (e) { /* 曲线只是辅助信息，拉不到不影响回放 */ }
  }
  if (!isSummaryOnly) {
    bindTimeline();
    setStep(states.length - 1); // 默认停在终局，像看录像一样可以往回拖
  }
  loadedGameData = data;
  bindPosterButton();
  // T3：复盘报告放在最后拉（不 await，不阻塞回放）；拉不到就整块隐藏，不报错
  if (gameType !== "drawguess" && gameType !== "reversi" && gameType !== "battleship" && !isSummaryOnly) loadReview();
}

const POSTER_GAME_NAME = {
  gomoku: "五子棋", uno: "UNO", ludo: "老北京飞行棋", go: "围棋",
  chess: "中国象棋", reversi: "黑白棋", battleship: "海战奇谋", drawguess: "你画我猜", tetris: "俄罗斯方块",
  doudizhu: "斗地主", snake: "12 人贪吃蛇", codenames: "行动代号", hockey: "霓虹桌面冰球",
  mines: "庄园排雷", yahtzee: "庄园十三骰", match3: "秘石连消"
};

function bindPosterButton() {
  const btn = el("sharePosterBtn");
  if (!btn || !window.MiniArcadePoster || !loadedGameData) return;
  btn.classList.remove("hidden");
  btn.onclick = () => {
    const d = loadedGameData;
    const gLabel = POSTER_GAME_NAME[gameType] || "MiniArcade";
    const durSec = Math.max(1, Math.round((Number(d.duration_ms) || 0) / 1000));
    const durText = durSec >= 60 ? `${Math.floor(durSec / 60)}分${durSec % 60}秒` : `${durSec}秒`;
    const cur = states[step] || {};
    const snap = {};
    if (gameType === "drawguess") snap.canvas = el("drawReplayBoard");
    else if (gameType === "tetris") snap.canvas = el("tetrisBoard1");
    else if (gameType === "gomoku" && cur.board) snap.gomokuBoard = cur.board;
    else if (gameType === "reversi" && cur.board) snap.reversiBoard = cur.board;
    else if (gameType === "battleship" && cur.shots1) snap.battleshipShots = cur.shots1;
    else if (gameType === "go" && cur.board) { snap.goBoard = cur.board; snap.goSize = goSize; }
    else if (Array.isArray(d.scoreboard) && d.scoreboard.length) snap.scoreboard = d.scoreboard;
    else snap.fallbackText = `${d.black_name || "玩家"} VS ${d.white_name || "对手"}`;

    let headline = `${d.black_name || "玩家"} VS ${d.white_name || "对手"}`;
    if (Array.isArray(d.scoreboard) && d.scoreboard.length) {
      headline = `${d.scoreboard[0].name || "胜者"} 夺得本局第一`;
    } else if (d.winner === 1 || d.winner === "black" || d.winner === "red") {
      headline = `${d.black_name || "先手"} 赢得对局`;
    } else if (d.winner === 2 || d.winner === "white") {
      headline = `${d.white_name || "后手"} 赢得对局`;
    } else if (d.winner === 0 || d.winner === "draw") {
      headline = `${d.black_name || "双方"} 握手言和`;
    }

    MiniArcadePoster.openModal({
      gameLabel: gLabel,
      dateText: fmtTime(d.played_at),
      headline,
      subline: el("replaySub") ? el("replaySub").textContent : "",
      snapshot: snap,
      stats: [
        { label: "总步数", value: String(d.move_count || states.length - 1 || 0) },
        { label: "对局耗时", value: durText },
        { label: "房间号", value: String(d.room_id || "—") }
      ],
      quote: loadedReviewQuote,
      shareUrl: location.origin + "/",
      filename: `${gameType}-${String(d.room_id || "game")}`
    });
  };
}

// T3：按 game_id 拉一页复盘报告。面板只渲染一次，点关键手跳到那一步。
async function loadReview() {
  if (gameType === "snake") return;
  const host = el("reviewPanel");
  if (!host || !window.MiniArcadeReview) return;
  try {
    const res = await fetch("/api/review?game_id=" + encodeURIComponent(gameId), { cache: "no-store" });
    if (!res.ok) return;
    const report = await res.json();
    if (report && report.summary) loadedReviewQuote = String(report.summary).slice(0, 68);
    reviewPanel = MiniArcadeReview.mount(host, report, {
      onJump(ply) {
        stopPlay();
        setStep(ply);
      }
    });
    if (reviewPanel) reviewPanel.setStep(step);
  } catch (e) { /* 复盘只是辅助信息，拉不到不影响回放 */ }
}

boot();
