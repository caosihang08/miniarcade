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

function renderGomoku() {
  const cur = states[step];
  const boardEl = el("replayBoard");
  boardEl.textContent = "";
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 15; c++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      if (cur.last && cur.last.r === r && cur.last.c === c) cell.classList.add("last-move");
      const v = cur.board[r][c];
      if (v) {
        const piece = document.createElement("div");
        piece.className = "piece " + (v === 1 ? "black" : "white");
        cell.appendChild(piece);
      }
      boardEl.appendChild(cell);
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
    : gameType === "drawguess" ? drawAction(step)
    : (step === 0 ? "开局" : `第 ${step} 手`);
  if (gameType === "uno") renderUno();
  else if (gameType === "ludo") renderLudo();
  else if (gameType === "go") renderGo();
  else if (gameType === "chess") renderChess();
  else if (gameType === "drawguess") renderDraw();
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
  if (gameType === "drawguess") return;   // 回合回放只重演笔画，不出声
  if (gameType === "gomoku") { MiniArcadeSound.stone(i % 2 === 1 ? 1 : 2); return; }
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
  if (gameType === "gomoku" || gameType === "go" || gameType === "chess") { setStep(step + dir); return; }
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
    : "gomoku";
  el("replayLoading").classList.add("hidden");

  if (gameType === "ludo") {
    if (!data.replay || !data.replay.initial) {
      showError("这局没有完整回放数据");
      return;
    }
    const rules = await fetch("/api/ludo/rules", { cache: "no-store" });
    ludoBoardInfo = await rules.json();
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
  } else {
    const moves = Array.isArray(data.moves) ? data.moves : [];
    if (!moves.length) { showError("这局没有可回放的落子记录"); return; }
    states = buildGomokuStates(moves);
    el("gomokuReplay").classList.remove("hidden");
    el("replaySub").textContent = `五子棋 · ${data.black_name || "黑方"} 对 ${data.white_name || "白方"} · ${fmtTime(data.played_at)}`;
  }

  el("replayTimeline").classList.remove("hidden");
  // 你画我猜不做胜率曲线，也不做 AI 评价（回合回放只重演笔画事件流）
  if (gameType !== "drawguess") {
    // T6：按 game_id 拉服务端胜率曲线；拉不到（老对局 / 无权限）就整块隐藏，不报错
    try {
      const res = await fetch("/api/odds?game_id=" + encodeURIComponent(gameId), { cache: "no-store" });
      if (res.ok) {
        const odds = await res.json();
        if (window.MiniArcadeOdds) {
          if (gameType === "gomoku" || gameType === "go") MiniArcadeOdds.setLabels({ 1: "黑", 2: "白" });
          else if (gameType === "chess") MiniArcadeOdds.setLabels({ 1: "红", 2: "黑" });
          oddsCurve = MiniArcadeOdds.mountCurve(el("oddsCurve"), odds.rows || []);
        }
      }
    } catch (e) { /* 曲线只是辅助信息，拉不到不影响回放 */ }
  }
  bindTimeline();
  setStep(states.length - 1); // 默认停在终局，像看录像一样可以往回拖
  // T3：复盘报告放在最后拉（不 await，不阻塞回放）；拉不到就整块隐藏，不报错
  if (gameType !== "drawguess") loadReview();
}

// T3：按 game_id 拉一页复盘报告。面板只渲染一次，点关键手跳到那一步。
async function loadReview() {
  const host = el("reviewPanel");
  if (!host || !window.MiniArcadeReview) return;
  try {
    const res = await fetch("/api/review?game_id=" + encodeURIComponent(gameId), { cache: "no-store" });
    if (!res.ok) return;
    const report = await res.json();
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
