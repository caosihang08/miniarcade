// ===== 个人主页 =====
const el = (id) => document.getElementById(id);
let cooldown = { allowed: true, nextAt: 0, remainMs: 0 };
let profile = null;
let timer = null;

async function loadProfile() {
  try {
    const res = await fetch("/api/profile");
    if (res.status === 401) {
      location.replace("auth.html?next=" + encodeURIComponent("profile.html"));
      return;
    }
    const data = await res.json();
    profile = data.profile;
    cooldown = data.cooldown || cooldown;
    render();
    startTimer();
  } catch (e) {
    el("displayName").textContent = "加载失败，请刷新重试";
  }
}

function render() {
  const p = profile;
  el("displayName").textContent = p.displayName;
  el("avatarLetter").textContent = p.displayName.slice(0, 1) || "玩";
  // 用 UID 生成稳定的头像配色，同一个号永远是同一个颜色
  const hue = (parseInt(String(p.uid).replace(/\D/g, ""), 10) || 0) % 360;
  el("avatar").style.background = `linear-gradient(145deg, hsl(${hue},62%,55%), hsl(${(hue + 55) % 360},62%,38%))`;

  el("uidValue").textContent = p.uid;
  el("username").textContent = p.username;
  el("motto").textContent = p.motto || "这个人很神秘，还没有写下宣言";
  el("createdAt").textContent = p.createdAt
    ? new Date(p.createdAt).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })
    : "—";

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
}

// 昵称冷却倒计时
function startTimer() {
  clearInterval(timer);
  const tick = () => {
    if (!cooldown || cooldown.allowed) {
      el("cooldownHint").textContent = "昵称现在可以修改";
      el("cooldownHint").className = "cooldown-hint ready";
      clearInterval(timer);
      return;
    }
    const ms = cooldown.nextAt - Date.now();
    if (ms <= 0) {
      cooldown.allowed = true;
      el("cooldownHint").textContent = "昵称现在可以修改";
      el("cooldownHint").className = "cooldown-hint ready";
      clearInterval(timer);
      return;
    }
    const min = Math.floor(ms / 60000);
    const sec = Math.floor(ms % 60000 / 1000);
    el("cooldownHint").textContent = `昵称冷却中：${min} 分 ${String(sec).padStart(2, "0")} 秒后可再次修改`;
    el("cooldownHint").className = "cooldown-hint waiting";
  };
  tick();
  if (!cooldown.allowed) timer = setInterval(tick, 1000);
}

// 打开编辑面板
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

// 保存资料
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

    await loadProfile();
    if (data.nameError) {
      // 昵称没改成，但宣言可能已保存：留在面板提示，不关闭
      el("editMsg").textContent = data.nameError + "（宣言已保存）";
      el("editMsg").className = "auth-msg auth-msg-error";
      if (data.cooldown) {
        cooldown = data.cooldown;
        startTimer();
      }
      return;
    }

    el("editPanel").classList.add("hidden");
    // 昵称确实改动了才进入冷却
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

// 复制 UID
el("copyUidBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(String(profile.uid));
    el("copyUidBtn").textContent = "已复制 ✓";
    setTimeout(() => { el("copyUidBtn").textContent = "复制"; }, 1500);
  } catch (e) { /* 忽略 */ }
});

loadProfile();

// ===== 最近对局 =====
const REASON_LABEL = { five: "五连", draw: "棋盘下满", resign: "认输" };

function fmtDate(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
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
  l1.textContent = (isBlack ? "执黑 对 " : "执白 对 ") + (oppName || "对手");
  const l2 = document.createElement("div");
  l2.className = "recent-sub";
  l2.textContent = `${fmtDate(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)} · ${REASON_LABEL[g.reason] || "结束"}`;
  info.append(l1, l2);

  const btn = document.createElement("button");
  btn.className = "btn btn-ghost btn-small";
  btn.textContent = "复盘";
  btn.addEventListener("click", () => openReplay(g.game_id));

  row.append(badge, info, btn);
  return row;
}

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
    replay.step = replay.moves.length; // 默认停在终局，再往回拖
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

loadProfile().then(loadRecent);
