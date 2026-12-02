// ===== 个人主页（支持查看自己 / 查看他人）=====
const el = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const targetUid = params.get("uid");

let cooldown = { allowed: true, nextAt: 0, remainMs: 0 };
let profile = null;
let viewer = null;
let isSelf = false;
let timer = null;

// ===== 启动：区分"自己的主页"和"别人的主页" =====
async function boot() {
  try {
    const meRes = await fetch("/api/me");
    const me = await meRes.json().catch(() => ({}));
    viewer = me.user || null;
  } catch (e) {
    viewer = null;
  }

  const viewingOther = targetUid && (!viewer || String(viewer.uid) !== String(targetUid));

  if (viewingOther) {
    try {
      const res = await fetch("/api/user/" + encodeURIComponent(targetUid));
      if (!res.ok) {
        el("displayName").textContent = "找不到这位玩家";
        el("motto").textContent = "UID 可能有误，或者该账号已不存在";
        el("boardList").innerHTML = '<p class="board-empty">无法加载留言板</p>';
        return;
      }
      const data = await res.json();
      profile = data.profile;
      isSelf = false;
    } catch (e) {
      el("displayName").textContent = "加载失败";
      return;
    }
  } else {
    if (!viewer) {
      location.replace("auth.html?next=" + encodeURIComponent("profile.html"));
      return;
    }
    try {
      const res = await fetch("/api/profile");
      if (res.status === 401) {
        location.replace("auth.html?next=" + encodeURIComponent("profile.html"));
        return;
      }
      const data = await res.json();
      profile = data.profile;
      cooldown = data.cooldown || cooldown;
      isSelf = true;
    } catch (e) {
      el("displayName").textContent = "加载失败，请刷新重试";
      return;
    }
  }

  document.body.dataset.mode = isSelf ? "self" : "other";
  document.title = "MiniArcade — " + (isSelf ? "个人主页" : profile.displayName + " 的主页");

  render();
  renderSilent();
  if (isSelf) {
    startTimer();
    loadRecent();
    if (cooldown && !cooldown.allowed) startTimer();
  }
  loadBoard();
}

function render() {
  const p = profile;
  el("displayName").textContent = p.displayName;
  el("avatarLetter").textContent = p.displayName.slice(0, 1) || "玩";

  // 用 UID 生成稳定的头像配色，同一个号永远是同一个颜色
  const hue = (parseInt(String(p.uid).replace(/\D/g, ""), 10) || 0) % 360;
  el("avatar").style.background = `linear-gradient(145deg, hsl(${hue},62%,55%), hsl(${(hue + 55) % 360},62%,38%))`;

  el("uidValue").textContent = p.uid;
  el("motto").textContent = p.motto || "这个人很神秘，还没有写下宣言";
  el("createdAt").textContent = p.createdAt
    ? new Date(p.createdAt).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })
    : "—";

  // 正在对局：任何人都能从这里直接观战
  const inGame = !!p.inGame && !!p.activeRoom;
  el("liveBadge").classList.toggle("hidden", !inGame);
  if (inGame) el("liveBadge").href = "multiplayer.html?room=" + encodeURIComponent(p.activeRoom);

  const wins = p.wins || 0, losses = p.losses || 0, draws = p.draws || 0;
  const total = wins + losses + draws;
  const rate = total > 0 ? Math.round(wins / total * 100) : null;

  el("rating").textContent = p.rating ?? 1000;
  el("wins").textContent = wins;
  el("losses").textContent = losses;
  el("draws").textContent = draws;
  el("winRate").textContent = rate === null ? "—" : rate + "%";
  el("totalGames").textContent = total > 0 ? `共 ${total} 场对局` : "还没有对局记录";
  el("rateFill").style.width = (rate || 0) + "%";
  renderPerGame(p);

  // 别人的主页：隐藏账号信息与编辑入口
  if (!isSelf) {
    el("username").textContent = "—（仅本人可见）";
    el("editBtn").classList.add("hidden");
    el("cooldownHint").classList.add("hidden");
    const recent = document.querySelector(".recent-section");
    if (recent) recent.classList.add("hidden");
  } else {
    el("username").textContent = p.username || "—";
    el("editBtn").classList.remove("hidden");
  }
}

// 分游戏战绩：五子棋与 UNO 各自独立积分
function renderPerGame(p) {
  const box = el("perGame");
  if (!box) return;
  const games = p.byGame || {};
  const items = [["gomoku", "五子棋"], ["uno", "UNO"]];
  box.innerHTML = "";
  for (const [key, label] of items) {
    const st = games[key] || { wins: 0, losses: 0, draws: 0, rating: 1000 };
    const row = document.createElement("div");
    row.className = "pergame-item";
    const name = document.createElement("span");
    name.className = "pergame-name";
    name.textContent = label;
    const score = document.createElement("span");
    score.className = "pergame-score";
    score.textContent = `${st.rating ?? 1000} 分`;
    const rec = document.createElement("span");
    rec.className = "pergame-rec";
    rec.textContent = `${st.wins} 胜 ${st.losses} 负${st.draws ? ` ${st.draws} 平` : ""}`;
    row.append(name, score, rec);
    box.appendChild(row);
  }
}

// ===== 静默行动开关 =====
function renderSilent() {
  const row = el("silentRow");
  if (!isSelf) {
    row.classList.add("hidden");
    return;
  }
  row.classList.remove("hidden");
  const on = !!profile.silent;
  const toggle = el("silentToggle");
  toggle.classList.toggle("on", on);
  toggle.setAttribute("aria-checked", on ? "true" : "false");
}

el("silentToggle").addEventListener("click", async () => {
  const next = !profile.silent;
  const btn = el("silentToggle");
  btn.disabled = true;
  try {
    const res = await fetch("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ silent: next })
    });
    if (res.ok) {
      profile.silent = next;
      renderSilent();
    }
  } catch (e) { /* 失败就保持原状 */ } finally {
    btn.disabled = false;
  }
});

// ===== 留言板 =====
function fmtTime(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function loadBoard() {
  const list = el("boardList");
  el("boardTitle").textContent = isSelf ? "我的留言板" : `${profile.displayName} 的留言板`;
  try {
    const res = await fetch("/api/board/" + encodeURIComponent(profile.uid));
    if (!res.ok) throw new Error("bad");
    const data = await res.json();
    renderBoard(data);
  } catch (e) {
    list.innerHTML = '<p class="board-empty">留言加载失败，请刷新重试</p>';
  }
}

function renderBoard(data) {
  const list = el("boardList");
  list.innerHTML = "";

  if (!data.messages || data.messages.length === 0) {
    list.innerHTML = '<p class="board-empty">还没有人留言，来当第一个吧</p>';
  } else {
    for (const m of data.messages) {
      const row = document.createElement("div");
      row.className = "board-msg";
      const head = document.createElement("div");
      head.className = "board-msg-head";
      const name = document.createElement("b");
      name.textContent = m.from_name;
      const time = document.createElement("span");
      time.className = "board-msg-time";
      time.textContent = fmtTime(m.created_at);
      head.append(name, time);
      const body = document.createElement("p");
      body.className = "board-msg-body";
      body.textContent = m.content;
      row.append(head, body);
      list.appendChild(row);
    }
  }

  // 输入区状态
  const form = el("boardForm");
  if (!data.canPost) {
    form.classList.add("hidden");
    el("boardHint").textContent = "登录后可以留言";
    return;
  }
  form.classList.remove("hidden");
  const left = data.limits?.remaining;
  el("boardHint").textContent = typeof left === "number" ? `今天还能留 ${left} 条` : "";
  if (typeof left === "number" && left <= 0) {
    el("boardSend").disabled = true;
    el("boardHint").textContent = "今天的 10 条已经用完，明天再来吧";
  } else {
    el("boardSend").disabled = false;
  }
}

el("boardInput").addEventListener("input", () => {
  const n = [...el("boardInput").value].length;
  el("boardCounter").textContent = `${n} / 120`;
});

el("boardSend").addEventListener("click", async () => {
  const input = el("boardInput");
  const content = input.value.trim();
  const msg = el("boardMsg");
  if (!content) { msg.textContent = "写点什么再发吧"; msg.className = "auth-msg auth-msg-error"; return; }

  const btn = el("boardSend");
  btn.disabled = true;
  try {
    const res = await fetch("/api/board/" + encodeURIComponent(profile.uid), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content })
    });
    const data = await res.json();
    if (!res.ok) {
      msg.textContent = data.error || "发送失败";
      msg.className = "auth-msg auth-msg-error";
      return;
    }
    input.value = "";
    el("boardCounter").textContent = "0 / 120";
    msg.textContent = data.masked ? "已发送（个别词已打码）" : "已发送";
    msg.className = "auth-msg auth-msg-ok";
    await loadBoard();
  } catch (e) {
    msg.textContent = "网络错误，请重试";
    msg.className = "auth-msg auth-msg-error";
  } finally {
    btn.disabled = false;
  }
});

// ===== 昵称冷却倒计时（仅本人）=====
function startTimer() {
  clearInterval(timer);
  const tick = () => {
    const hint = el("cooldownHint");
    if (!cooldown || cooldown.allowed) {
      hint.textContent = "昵称现在可以修改";
      hint.className = "cooldown-hint ready";
      clearInterval(timer);
      return;
    }
    const ms = cooldown.nextAt - Date.now();
    if (ms <= 0) {
      cooldown.allowed = true;
      hint.textContent = "昵称现在可以修改";
      hint.className = "cooldown-hint ready";
      clearInterval(timer);
      return;
    }
    const min = Math.floor(ms / 60000);
    const sec = Math.floor(ms % 60000 / 1000);
    hint.textContent = `昵称冷却中：${min} 分 ${String(sec).padStart(2, "0")} 秒后可再次修改`;
    hint.className = "cooldown-hint waiting";
  };
  tick();
  if (!cooldown.allowed) timer = setInterval(tick, 1000);
}

// ===== 编辑资料（仅本人）=====
el("editBtn").addEventListener("click", () => {
  el("editName").value = profile.displayName;
  el("editMotto").value = profile.motto || "";
  el("editMsg").textContent = "";
  el("nameHint").textContent = cooldown.allowed
    ? "昵称每 30 分钟可修改一次，现在可以修改"
    : "昵称冷却中，本次只能修改宣言";
  el("editName").disabled = !cooldown.allowed;
  el("editPanel").classList.remove("hidden");
});

el("cancelEditBtn").addEventListener("click", () => {
  el("editPanel").classList.add("hidden");
});

el("saveEditBtn").addEventListener("click", async () => {
  const payload = { motto: el("editMotto").value };
  if (cooldown.allowed) {
    const name = el("editName").value.trim();
    if (name && name !== profile.displayName) payload.displayName = name;
  }
  el("saveEditBtn").disabled = true;
  try {
    const res = await fetch("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    // 两个字段独立处理：一个失败另一个仍可能已保存
    if (!res.ok && data.nameError && data.mottoError) {
      el("editMsg").textContent = data.error || "保存失败";
      el("editMsg").className = "auth-msg auth-msg-error";
      return;
    }

    await refreshSelf();
    render();

    if (data.nameError) {
      el("editMsg").textContent = data.nameError + "（宣言已保存）";
      el("editMsg").className = "auth-msg auth-msg-error";
      if (data.cooldown) {
        cooldown = data.cooldown;
        startTimer();
      }
      return;
    }

    el("editPanel").classList.add("hidden");
    if (data.nameChanged) {
      cooldown = { allowed: false, nextAt: Date.now() + 30 * 60 * 1000 };
      startTimer();
    }
  } catch (e) {
    el("editMsg").textContent = "网络错误，请重试";
    el("editMsg").className = "auth-msg auth-msg-error";
  } finally {
    el("saveEditBtn").disabled = false;
  }
});

async function refreshSelf() {
  const res = await fetch("/api/profile");
  if (!res.ok) return;
  const data = await res.json();
  profile = data.profile;
  cooldown = data.cooldown || cooldown;
}

// ===== 复制 UID =====
el("copyUidBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(String(profile.uid));
    el("copyUidBtn").textContent = "已复制 ✓";
    setTimeout(() => { el("copyUidBtn").textContent = "复制"; }, 1500);
  } catch (e) { /* 忽略 */ }
});

// ===== 最近对局（仅本人可见）=====
const REASON_LABEL = { five: "五连", draw: "棋盘下满", resign: "认输" };

function fmtDur(ms) {
  const total = Math.round((ms || 0) / 1000);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return m > 0 ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
}

async function loadRecent() {
  const box = el("recentList");
  try {
    const res = await fetch("/api/games/recent?limit=10");
    if (!res.ok) throw new Error("bad");
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) {
      box.innerHTML = '<p class="recent-empty">还没有对局记录，去联机打一局吧</p>';
      el("recentHint").textContent = "";
      return;
    }
    el("recentHint").textContent = `最近 ${list.length} 局`;
    box.innerHTML = "";
    for (const g of list) box.appendChild(recentRow(g));
  } catch (e) {
    box.innerHTML = '<p class="recent-empty">对局记录加载失败</p>';
  }
}

function recentRow(g) {
  const isBlack = g.black_user_id === (profile && profile.userId);
  const oppName = isBlack ? g.white_name : g.black_name;
  const draw = g.winner === 3;
  const iWon = !draw && g.winner === (isBlack ? 1 : 2);

  const row = document.createElement("div");
  row.className = "recent-row";

  const badge = document.createElement("span");
  badge.className = "recent-result " + (draw ? "draw" : iWon ? "win" : "lose");
  badge.textContent = draw ? "平" : iWon ? "胜" : "负";

  const info = document.createElement("div");
  info.className = "recent-info";
  const l1 = document.createElement("div");
  l1.className = "recent-opp";
  const l2 = document.createElement("div");
  l2.className = "recent-sub";

  // UNO 是多人局：胜负、名次、积分变动都以服务端结算表为准
  if (g.game === "uno") {
    const rows = MiniArcadeScoreboard.parse(g.score_json);
    const mine = MiniArcadeScoreboard.findMine(rows, viewer && viewer.uid);
    const total = rows.length || MiniArcadeScoreboard.parse(g.players_json).length;
    const won = !!mine && mine.rank === 1;
    badge.className = "recent-result " + (rows.length ? (won ? "win" : "lose") : "draw");
    badge.textContent = rows.length ? (won ? "胜" : "负") : "局";
    l1.textContent = `UNO · ${total || "?"} 人局` + (mine ? ` · 第 ${mine.rank} 名` : "");
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 步 · ${fmtDur(g.duration_ms)}`
      + (mine ? ` · 积分 ${MiniArcadeScoreboard.signed(mine.delta)} · 淘汰 ${mine.outlasted} 人` : "");
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "UNO";
    if (rows.length) {
      const btn = document.createElement("button");
      btn.className = "btn btn-ghost btn-small";
      btn.textContent = "结算";
      btn.addEventListener("click", () => openScorePanel(rows, mine));
      row.append(badge, info, tag, btn);
    } else {
      row.append(badge, info, tag);
    }
    return row;
  }

  // 五子棋：保留棋盘复盘
  l1.textContent = (isBlack ? "执黑 对 " : "执白 对 ") + (oppName || "对手");
  l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)} · ${REASON_LABEL[g.reason] || "结束"}`;
  info.append(l1, l2);

  const btn = document.createElement("button");
  btn.className = "btn btn-ghost btn-small";
  btn.textContent = "复盘";
  btn.addEventListener("click", () => openReplay(g.game_id));

  row.append(badge, info, btn);
  return row;
}

// ===== UNO 综合评分结算明细 =====
function openScorePanel(rows, mine) {
  MiniArcadeScoreboard.render(el("scoreRows"), el("scoreSummary"), rows, {
    mySeat: mine ? mine.seat : 0,
    myUid: viewer && viewer.uid,
    title: "UNO 对局"
  });
  el("scorePanel").classList.remove("hidden");
}
el("closeScoreBtn").addEventListener("click", () => el("scorePanel").classList.add("hidden"));

// ===== 复盘 =====
const RSIZE = 15;
const replay = { moves: [], step: 0, timer: null, game: null };

async function openReplay(gameId) {
  try {
    const res = await fetch("/api/game/" + encodeURIComponent(gameId));
    if (!res.ok) throw new Error("bad");
    const g = await res.json();
    replay.game = g;
    replay.moves = Array.isArray(g.moves) ? g.moves : [];
    replay.step = replay.moves.length;
    const isBlack = g.black_user_id === (profile && profile.userId);
    const draw = g.winner === 3;
    const iWon = !draw && g.winner === (isBlack ? 1 : 2);
    el("replayMeta").textContent = `${draw ? "平局" : iWon ? "你赢了" : "你输了"} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)} · ${REASON_LABEL[g.reason] || ""}`;
    el("replayPanel").classList.remove("hidden");
    renderReplay();
  } catch (e) {
    el("recentHint").textContent = "这局棋谱加载失败";
  }
}

function renderReplay() {
  const boardEl = el("replayBoard");
  boardEl.innerHTML = "";
  const total = replay.moves.length;
  const shown = Math.min(replay.step, total);
  const grid = Array.from({ length: RSIZE }, () => new Array(RSIZE).fill(0));
  for (let i = 0; i < shown; i++) {
    const [r, c, p] = replay.moves[i];
    grid[r][c] = p;
  }
  const lastMove = shown > 0 ? replay.moves[shown - 1] : null;

  for (let r = 0; r < RSIZE; r++) {
    for (let c = 0; c < RSIZE; c++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      if (lastMove && lastMove[0] === r && lastMove[1] === c) cell.classList.add("last-move");
      if (grid[r][c] !== 0) {
        const piece = document.createElement("div");
        piece.className = "piece " + (grid[r][c] === 1 ? "black" : "white");
        cell.appendChild(piece);
      }
      boardEl.appendChild(cell);
    }
  }
  el("stepLabel").textContent = `${shown} / ${total}`;
  el("prevBtn").disabled = shown <= 0;
  el("firstBtn").disabled = shown <= 0;
  el("nextBtn").disabled = shown >= total;
  el("lastBtn").disabled = shown >= total;
}

function setStep(n) {
  replay.step = Math.max(0, Math.min(n, replay.moves.length));
  renderReplay();
}

function stopAuto() {
  if (replay.timer) { clearInterval(replay.timer); replay.timer = null; }
  el("autoBtn").textContent = "自动播放";
}

el("closeReplayBtn").addEventListener("click", () => { stopAuto(); el("replayPanel").classList.add("hidden"); });
el("firstBtn").addEventListener("click", () => setStep(0));
el("prevBtn").addEventListener("click", () => setStep(replay.step - 1));
el("nextBtn").addEventListener("click", () => setStep(replay.step + 1));
el("lastBtn").addEventListener("click", () => setStep(replay.moves.length));
el("autoBtn").addEventListener("click", () => {
  if (replay.timer) { stopAuto(); return; }
  if (replay.step >= replay.moves.length) setStep(0);
  el("autoBtn").textContent = "停止";
  replay.timer = setInterval(() => {
    if (replay.step >= replay.moves.length) { stopAuto(); return; }
    setStep(replay.step + 1);
  }, 550);
});

// 返回按钮：从站内其他页面进来时回上一页，直接打开则回首页
// 注意排除 auth.html —— 登录页在已登录时会自动跳回来，回退会形成死循环
(function setupBackLink() {
  const link = document.getElementById("backLink");
  if (!link) return;
  let ref = null;
  try { ref = document.referrer ? new URL(document.referrer) : null; } catch (e) { ref = null; }
  const sameOrigin = !!ref && ref.origin === location.origin;
  const fromAuth = sameOrigin && /\/auth(\.html)?$/.test(ref.pathname);

  if (sameOrigin && !fromAuth) {
    link.textContent = "← 返回上一页";
    link.addEventListener("click", (e) => {
      e.preventDefault();
      history.back();
    });
  } else {
    link.textContent = "← 返回首页";
  }
})();

boot();
