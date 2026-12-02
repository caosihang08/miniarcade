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
let seats = [];
let events = [];
let states = [];
let step = 0;
let timer = null;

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
    : (step === 0 ? "开局" : `第 ${step} 手`);
  if (gameType === "uno") renderUno(); else renderGomoku();
}

function setStep(next) {
  step = clamp(Number(next) || 0, 0, states.length - 1);
  renderStep();
}

function playEventSound(i) {
  if (!window.MiniArcadeSound) return;
  if (gameType === "gomoku") { MiniArcadeSound.stone(i % 2 === 1 ? 1 : 2); return; }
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
  if (gameType === "gomoku") { setStep(step + dir); return; }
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
    if (e.key === "ArrowLeft") { stopPlay(); setStep(step - 1); }
    else if (e.key === "ArrowRight") { stopPlay(); setStep(step + 1); }
    else if (e.key === " ") { e.preventDefault(); togglePlay(); }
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
  gameType = data.game === "uno" ? "uno" : "gomoku";
  el("replayLoading").classList.add("hidden");

  if (gameType === "uno") {
    if (!data.replay || !data.replay.initial) {
      showError("这局没有完整回放数据（早期对局只记录了结果）");
      return;
    }
    seats = data.replay.initial.seats || [];
    events = data.replay.events || [];
    states = buildUnoStates(data.replay);
    el("unoReplay").classList.remove("hidden");
    el("replaySub").textContent = `UNO · ${seats.length} 人 · ${fmtTime(data.played_at)}`;
  } else {
    const moves = Array.isArray(data.moves) ? data.moves : [];
    if (!moves.length) { showError("这局没有可回放的落子记录"); return; }
    states = buildGomokuStates(moves);
    el("gomokuReplay").classList.remove("hidden");
    el("replaySub").textContent = `五子棋 · ${data.black_name || "黑方"} 对 ${data.white_name || "白方"} · ${fmtTime(data.played_at)}`;
  }

  el("replayTimeline").classList.remove("hidden");
  bindTimeline();
  setStep(states.length - 1); // 默认停在终局，像看录像一样可以往回拖
}

boot();
