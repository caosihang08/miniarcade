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
        renderError("找不到这位玩家", "UID 可能有误，或者该账号已不存在");
        return;
      }
      const data = await res.json();
      profile = data.profile;
      isSelf = false;
    } catch (e) {
      renderError("加载失败", "网络异常，请刷新重试");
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
      renderError("加载失败，请刷新重试", "网络异常，稍后再试");
      return;
    }
  }

  document.body.dataset.mode = isSelf ? "self" : "other";
  document.title = "MiniArcade — " + (isSelf ? "个人主页" : profile.displayName + " 的主页");

  render();
  renderSilent();
  initProfileTabs();
  if (isSelf) {
    startTimer();
    loadRecent();
    if (viewer && !viewer.isGuest) loadSelfFriends();
  }
  loadBoard();
  loadAchievements();   // 异步加载徽章，不阻塞首屏
  if (!isSelf && viewer && !viewer.isGuest) loadFriendAction();
}

// ===== 成就徽章：数据全部来自服务端 /api/achievements，前端不判定、不上报 =====
async function loadAchievements() {
  const grid = el("achGrid");
  const hint = el("achHint");
  if (!grid) return;
  try {
    const query = isSelf || !profile || !profile.uid ? "" : "?uid=" + encodeURIComponent(profile.uid);
    const res = await fetch("/api/achievements" + query);
    if (!res.ok) throw new Error("bad");
    renderAchievements(await res.json());
  } catch (e) {
    // 加载失败不报错：只留一句提示
    grid.textContent = "";
    const p = document.createElement("p");
    p.className = "ach-empty";
    p.textContent = "成就暂时加载不出来，稍后再试试";
    grid.appendChild(p);
    if (hint) hint.textContent = "";
  }
}

let cachedAchList = [];
let achFilterMode = "all";

function renderAchievements(data) {
  const list = Array.isArray(data && data.achievements) ? data.achievements : [];
  cachedAchList = list.slice().sort((a, b) => (b.unlocked ? 1 : 0) - (a.unlocked ? 1 : 0));
  const got = cachedAchList.filter((a) => a.unlocked).length;
  const tabCnt = el("pfAchCount");
  if (tabCnt) tabCnt.textContent = `${got}/${cachedAchList.length}`;
  if (el("achHint")) el("achHint").textContent = `已解锁 ${got} / ${cachedAchList.length}`;
  paintAchievements();
}

function paintAchievements() {
  const grid = el("achGrid");
  if (!grid) return;
  const filtered = cachedAchList.filter((a) => {
    if (achFilterMode === "unlocked") return !!a.unlocked;
    if (achFilterMode === "locked") return !a.unlocked;
    return true;
  });
  grid.textContent = "";
  if (!filtered.length) {
    const p = document.createElement("p");
    p.className = "ach-empty";
    p.textContent = achFilterMode === "unlocked" ? "尚未解锁任何成就，开一局即可点亮首枚徽章" : "没有符合筛选条件的成就";
    grid.appendChild(p);
    return;
  }
  for (const a of filtered) {
    const card = document.createElement("div");
    card.className = "ach-card" + (a.unlocked ? " is-unlocked" : " is-locked") + (a.pending ? " is-pending" : "");

    const badge = document.createElement("div");
    badge.className = "ach-badge";
    // 徽章是服务端模块里的常量内联 SVG（无外部素材、无脚本），只接受 <svg 开头的字符串
    if (typeof a.svg === "string" && a.svg.startsWith("<svg")) badge.innerHTML = a.svg;

    const name = document.createElement("b");
    name.className = "ach-name";
    name.textContent = a.name;

    const desc = document.createElement("p");
    desc.className = "ach-desc";
    desc.textContent = a.unlocked ? a.desc : a.hint;   // 未解锁显示条件提示

    const meta = document.createElement("span");
    meta.className = "ach-meta";
    meta.textContent = a.pending
      ? "即将开放"
      : a.unlocked ? `解锁于 ${fmtTime(a.unlockedAt)}` : `${a.rarityLabel} · ${a.categoryLabel}`;

    card.append(badge, name, desc, meta);
    grid.appendChild(card);
  }
}

// 找不到人 / 加载失败：只留一句说明，把所有"要有资料才有意义"的区块收起来，
// 否则页面上会残留可点的编辑/复制按钮（profile 为 null 时点击会抛 TypeError）
function renderError(title, sub) {
  el("displayName").textContent = title;
  el("motto").textContent = sub;
  ["editBtn", "copyUidBtn"].forEach((id) => {
    const node = el(id);
    if (node) node.classList.add("hidden");
  });
  [".stats-grid", ".rate-bar-wrap", ".profile-meta", ".recent-section", ".ach-section"].forEach((sel) => {
    const node = document.querySelector(sel);
    if (node) node.classList.add("hidden");
  });
  const perGame = el("perGame");
  if (perGame) perGame.classList.add("hidden");
  el("boardList").innerHTML = '<p class="board-empty">无法加载留言板</p>';
  document.body.dataset.mode = "error";
}

function render() {
  const p = profile;
  el("displayName").textContent = p.displayName;
  el("avatarLetter").textContent = p.displayName.slice(0, 1) || "玩";

  // 用 UID 映射到 8 款克制实色印章色，稳定且耐看
  const AVATAR_PALETTE = ["#c25934", "#3b6998", "#2f7d57", "#a67433", "#6f538c", "#495867", "#9e4444", "#3b7a75"];
  const idx = (parseInt(String(p.uid).replace(/\D/g, ""), 10) || 0) % AVATAR_PALETTE.length;
  el("avatar").style.background = AVATAR_PALETTE[idx];

  el("uidValue").textContent = p.uid;
  el("motto").textContent = p.motto || "这个人很神秘，还没有写下宣言";
  el("createdAt").textContent = p.createdAt
    ? new Date(p.createdAt).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })
    : "—";

  // 正在对局：任何人都能从这里直接观战（观战页按游戏区分）
  const inGame = !!p.inGame && !!p.activeRoom;
  el("liveBadge").classList.toggle("hidden", !inGame);
  if (inGame) {
    const watchPage = p.activeGame === "uno" ? "uno.html"
      : p.activeGame === "ludo" ? "ludo.html"
      : p.activeGame === "go" ? "go-online.html"
      : p.activeGame === "chess" ? "chess.html"
      : p.activeGame === "drawguess" ? "draw.html"
      : p.activeGame === "tetris" ? "tetris.html"
      : p.activeGame === "doudizhu" ? "doudizhu.html"
      : p.activeGame === "snake" ? "snake.html"
      : p.activeGame === "codenames" ? "codenames.html"
      : p.activeGame === "hockey" ? "hockey.html"
      : "multiplayer.html";
    el("liveBadge").href = watchPage + "?room=" + encodeURIComponent(p.activeRoom);
  }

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

  // 别人的主页：隐藏私密管理项与本人对局记录
  const metaUserRow = el("metaUserRow");
  const metaUidNote = el("metaUidNote");
  if (!isSelf) {
    el("username").textContent = "";
    if (metaUserRow) metaUserRow.classList.add("hidden");
    if (metaUidNote) metaUidNote.classList.add("hidden");
    el("editBtn").classList.add("hidden");
    el("cooldownHint").classList.add("hidden");
    const recent = document.querySelector(".recent-section");
    if (recent) recent.classList.add("hidden");
  } else {
    el("username").textContent = p.username || "—";
    if (metaUserRow) metaUserRow.classList.remove("hidden");
    if (metaUidNote) metaUidNote.classList.remove("hidden");
    el("editBtn").classList.remove("hidden");
  }
}

// 分游戏战绩：有对局的项目按活跃度与积分优先呈现，未开局项目折叠收起，降低噪音
const GAME_ENTRY_PAGE = {
  gomoku: "multiplayer.html", go: "go-online.html", uno: "uno.html",
  ludo: "ludo.html", chess: "chess.html", drawguess: "draw.html",
  tetris: "tetris.html", doudizhu: "doudizhu.html", snake: "snake.html",
  codenames: "codenames.html", hockey: "hockey.html"
};

function renderPerGame(p) {
  const box = el("perGame");
  if (!box) return;
  const games = p.byGame || {};
  const defs = [
    ["gomoku", "五子棋"], ["go", "围棋"], ["chess", "中国象棋"],
    ["uno", "UNO"], ["doudizhu", "斗地主"], ["ludo", "老北京飞行棋"],
    ["drawguess", "你画我猜"], ["codenames", "行动代号"],
    ["tetris", "俄罗斯方块"], ["snake", "贪吃蛇"], ["hockey", "桌面冰球"]
  ];
  const entries = defs.map(([key, label]) => {
    const st = games[key] || { wins: 0, losses: 0, draws: 0, rating: 1000 };
    const total = (st.wins || 0) + (st.losses || 0) + (st.draws || 0);
    return { key, label, st, total, rating: st.rating ?? 1000 };
  });
  const active = entries.filter((e) => e.total > 0).sort((a, b) => (b.rating - a.rating) || (b.total - a.total));
  const idle = entries.filter((e) => e.total === 0);

  box.textContent = "";
  const hint = el("perGameHint");
  if (hint) hint.textContent = active.length ? `已参与 ${active.length} / ${defs.length} 款游戏` : "尚无对局记录，挑一款开局吧";

  const buildRow = (e, muted) => {
    const row = document.createElement("div");
    row.className = "pergame-row" + (muted ? " is-idle" : "");
    const name = document.createElement("a");
    name.className = "pergame-name";
    name.href = GAME_ENTRY_PAGE[e.key] || "index.html";
    name.textContent = e.label;

    const score = document.createElement("span");
    score.className = "pergame-score";
    score.textContent = String(e.rating);

    const rec = document.createElement("span");
    rec.className = "pergame-rec";
    if (e.total > 0) {
      const wr = Math.round((e.st.wins || 0) / e.total * 100);
      rec.textContent = `${e.st.wins} 胜 ${e.st.losses} 负${e.st.draws ? ` ${e.st.draws} 平` : ""} · ${wr}%`;
    } else {
      rec.textContent = "未开局";
    }
    row.append(name, score, rec);
    return row;
  };

  if (active.length) {
    const head = document.createElement("div");
    head.className = "pergame-head";
    head.innerHTML = "<span>项目</span><span>积分</span><span>战绩</span>";
    box.appendChild(head);
    for (const e of active) box.appendChild(buildRow(e, false));
  } else {
    const empty = document.createElement("p");
    empty.className = "pergame-empty";
    empty.textContent = "还没有任何项目的积分记录，完成首场对局后将自动记录在此。";
    box.appendChild(empty);
  }

  if (idle.length) {
    const wrap = document.createElement("div");
    wrap.className = "pergame-idle-wrap hidden";
    for (const e of idle) wrap.appendChild(buildRow(e, true));

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "pergame-toggle";
    toggle.textContent = `展开其余 ${idle.length} 款未开局项目`;
    toggle.addEventListener("click", () => {
      const open = wrap.classList.toggle("hidden");
      toggle.textContent = open ? `展开其余 ${idle.length} 款未开局项目` : "收起未开局项目";
    });
    box.append(toggle, wrap);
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
  const cntEl = el("pfBoardCount");
  if (cntEl) cntEl.textContent = String((data && data.messages && data.messages.length) || 0);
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
  if (!profile) return;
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
    if (!res.ok) {
      el("editMsg").textContent = data.error || data.nameError || data.mottoError || "保存失败";
      el("editMsg").className = "auth-msg auth-msg-error";
      return;
    }

    await refreshSelf();
    render();

    if (data.nameError || data.mottoError) {
      const parts = [];
      if (data.nameError) parts.push(data.nameError);
      if (data.mottoError) parts.push(data.mottoError);
      const savedNote = (!data.nameError && data.nameChanged) ? "（昵称已保存）"
        : (!data.mottoError && payload.motto !== undefined) ? "（宣言已保存）" : "";
      el("editMsg").textContent = parts.join("；") + savedNote;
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
  if (!profile) return;
  try {
    await navigator.clipboard.writeText(String(profile.uid));
    el("copyUidBtn").textContent = "已复制 ✓";
    setTimeout(() => { el("copyUidBtn").textContent = "复制"; }, 1500);
  } catch (e) { /* 忽略 */ }
});

// ===== 最近对局（仅本人可见）=====
const REASON_LABEL = {
  five: "五连", draw: "棋盘下满", resign: "认输", count: "数子",
  checkmate: "将死", stalemate: "困毙", repetition: "三次重复和棋", perpetual_check: "长将判负"
};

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
  const draw = g.winner === 3 || g.winner === 0;   // 五子棋用 3 表示平局，围棋数子后 0 表示和棋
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
      const replayBtn = document.createElement("button");
      replayBtn.className = "btn btn-ghost btn-small";
      replayBtn.textContent = "回放";
      replayBtn.addEventListener("click", () => {
        location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
      });
      row.append(badge, info, tag, replayBtn, btn);
    } else {
      row.append(badge, info, tag);
    }
    return row;
  }

  // 老北京飞行棋：多人局，胜负与名次以服务端结算表为准
  if (g.game === "ludo") {
    const rows = MiniArcadeScoreboard.parse(g.score_json);
    const mySeat = g.black_user_id === (profile && profile.userId) ? 1
      : g.white_user_id === (profile && profile.userId) ? 2 : 0;
    const mine = MiniArcadeScoreboard.findMine(rows, (profile && profile.uid) || (viewer && viewer.uid))
      || (mySeat ? rows.find((r) => Number(r.seat) === mySeat) : null);
    const total = rows.length || MiniArcadeScoreboard.parse(g.players_json).length;
    const won = !!mine && mine.rank === 1;
    badge.className = "recent-result " + (rows.length ? (won ? "win" : "lose") : "draw");
    badge.textContent = rows.length ? (won ? "胜" : "负") : "局";
    l1.textContent = `老北京飞行棋 · ${total || "?"} 人局` + (mine ? ` · 第 ${mine.rank} 名` : "");
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 步 · ${fmtDur(g.duration_ms)}`
      + (mine ? ` · 积分 ${MiniArcadeScoreboard.signed(mine.delta)}` : "");
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "飞行棋";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 围棋：1v1，数子或认输结束；带棋谱回放
  if (g.game === "go") {
    l1.textContent = `围棋 · ${isBlack ? "执黑" : "执白"} 对 ${oppName || "对手"}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)} · ${REASON_LABEL[g.reason] || "结束"}`;
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "围棋";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 中国象棋：1v1，将死 / 困毙 / 长将 / 认输结束；带棋谱回放（1 号位执红，存在 black_user_id 列里）
  if (g.game === "chess") {
    l1.textContent = `中国象棋 · ${isBlack ? "执红" : "执黑"} 对 ${oppName || "对手"}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)} · ${REASON_LABEL[g.reason] || "结束"}`;
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "象棋";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 你画我猜：多人回合制，胜负看服务端结算表（分数第一算赢）；回放是「回合回放」
  if (g.game === "drawguess") {
    const rows = MiniArcadeScoreboard.parse(g.score_json);
    const total = rows.length || MiniArcadeScoreboard.parse(g.players_json).length;
    // black/white 两列只存座位 1 / 2，且看别人主页时 profile 里没有 userId；
    // 3–6 号座位与「看他人主页」都要靠结算表里的 uid 认人，座位号只作老数据兜底。
    const mySeat = g.black_user_id === (profile && profile.userId) ? 1
      : g.white_user_id === (profile && profile.userId) ? 2 : 0;
    const mine = MiniArcadeScoreboard.findMine(rows, profile && profile.uid)
      || (mySeat ? rows.find((r) => Number(r.seat) === mySeat) : null);
    const won = !!mine && !!mine.isWinner;
    badge.className = "recent-result " + (rows.length ? (won ? "win" : "lose") : "draw");
    badge.textContent = rows.length ? (won ? "胜" : "负") : "局";
    l1.textContent = `你画我猜 · ${total || "?"} 人局`
      + (mine ? ` · ${mine.score || 0} 分` : "")
      + (rows.length ? ` · 冠军 ${(rows.find((r) => r.isWinner) || {}).name || "—"}` : "");
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 回合 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "你画我猜";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回合回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 俄罗斯方块对战：1v1 零和，胜负看 games.winner；回放按落库的 bags + ops 重演
  if (g.game === "tetris") {
    const mySeat = g.black_user_id === (profile && profile.userId) ? 1
      : g.white_user_id === (profile && profile.userId) ? 2 : 0;
    const won = Number(g.winner) > 0 && Number(g.winner) === mySeat;
    const draw = Number(g.winner) === 0;
    badge.className = "recent-result " + (draw ? "draw" : (won ? "win" : "lose"));
    badge.textContent = draw ? "平" : (won ? "胜" : "负");
    const oppName = mySeat === 1 ? g.white_name : g.black_name;
    l1.textContent = `俄罗斯方块 · ${mySeat === 1 ? "1 号位" : "2 号位"} 对 ${oppName || "对手"}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "俄罗斯方块";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 斗地主：三人一桌，胜负看地主 / 农民哪一方赢；回放按落库的发牌 + 出牌序列重演
  if (g.game === "doudizhu") {
    const mySeat = g.black_user_id === (profile && profile.userId) ? 1
      : g.white_user_id === (profile && profile.userId) ? 2 : 0;
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const mine = MiniArcadeScoreboard.findMine(rows, (profile && profile.uid) || (viewer && viewer.uid))
      || (mySeat ? rows.find((r) => Number(r.seat) === mySeat) : null);
    const won = !!mine && !!mine.isWinner;
    const aborted = String(g.reason || "") === "abort";
    badge.className = "recent-result " + (aborted ? "draw" : (won ? "win" : "lose"));
    badge.textContent = aborted ? "局" : (won ? "胜" : "负");
    l1.textContent = `斗地主 · ${mine && mine.isLandlord ? "地主" : "农民"}`
      + (mine ? ` · 积分 ${mine.points > 0 ? "+" : ""}${mine.points}` : "");
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "斗地主";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 贪吃蛇：12 人大乱斗，胜负看名次；回放页只展示结算面板（不做逐帧重演）
  if (g.game === "snake") {
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const mine = rows.find((r) => r && !r.isBot && (r.uid === (profile && profile.uid))) || null;
    const rank = mine ? Number(mine.rank) || 0 : 0;
    const won = !!mine && !!mine.isWinner;
    badge.className = "recent-result " + (won ? "win" : "lose");
    badge.textContent = won ? "胜" : (rank ? `第${rank}` : "局");
    l1.textContent = `贪吃蛇 · ${rows.length} 人局`
      + (mine ? ` · 最长 ${mine.maxLen || 0} 节 · 击杀 ${mine.kills || 0}` : "");
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 帧 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);

    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "贪吃蛇";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "结算面板";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 五子棋：保留棋盘复盘
  l1.textContent = (isBlack ? "执黑 对 " : "执白 对 ") + (oppName || "对手");
  l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)} · ${REASON_LABEL[g.reason] || "结束"}`;
  info.append(l1, l2);

  const tag = document.createElement("span");
  tag.className = "recent-tag";
  tag.textContent = "五子棋";
  const btn = document.createElement("button");
  btn.className = "btn btn-ghost btn-small";
  btn.textContent = "回放";
  btn.addEventListener("click", () => {
    location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
  });

  row.append(badge, info, tag, btn);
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

boot();


// ===== M3.3 查看他人主页时的好友操作按钮 =====
async function loadFriendAction() {
  const btn = el("friendActionBtn");
  if (!btn || !profile || !profile.uid) return;
  try {
    const res = await fetch("/api/friends");
    if (!res.ok) return;
    const data = await res.json();
    const uid = String(profile.uid);
    const isFriend = (data.friends || []).some((f) => String(f.uid) === uid);
    const isOut = (data.outgoing || []).some((f) => String(f.uid) === uid);
    const isIn = (data.incoming || []).some((f) => String(f.uid) === uid);
    btn.classList.remove("hidden");
    const sync = (st) => {
      if (st === "accepted") {
        btn.textContent = "已是好友";
        btn.className = "btn btn-ghost btn-small";
        btn.disabled = true;
      } else if (st === "outgoing") {
        btn.textContent = "已发送申请";
        btn.className = "btn btn-ghost btn-small";
        btn.disabled = true;
      } else if (st === "incoming") {
        btn.textContent = "通过好友申请";
        btn.className = "btn btn-small";
        btn.disabled = false;
      } else {
        btn.textContent = "加为好友";
        btn.className = "btn btn-small";
        btn.disabled = false;
      }
    };
    let state = isFriend ? "accepted" : isOut ? "outgoing" : isIn ? "incoming" : "none";
    sync(state);
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const endpoint = state === "incoming" ? "/api/friends/respond" : "/api/friends/request";
        const payload = state === "incoming" ? { uid, action: "accept" } : { uid };
        const r = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        const d = await r.json();
        if (r.ok) {
          state = d.status === "accepted" ? "accepted" : "outgoing";
          sync(state);
        } else {
          btn.disabled = false;
        }
      } catch (e) {
        btn.disabled = false;
      }
    };
  } catch (e) { /* 忽略 */ }
}


// ===== 个人主页标签页与筛选交互 =====
function initProfileTabs() {
  const tabs = [...document.querySelectorAll(".pf-tab")];
  const panels = {
    overview: el("pfPanelOverview"),
    achievements: el("pfPanelAchievements"),
    board: el("pfPanelBoard"),
    friends: el("pfPanelFriends")
  };
  const fTab = el("pfTabFriends");
  if (fTab) fTab.classList.toggle("hidden", !(isSelf && viewer && !viewer.isGuest));

  const activate = (key) => {
    const targetKey = panels[key] ? key : "overview";
    tabs.forEach((t) => {
      const on = t.dataset.pfTab === targetKey;
      t.classList.toggle("is-active", on);
      t.setAttribute("aria-selected", on ? "true" : "false");
    });
    Object.entries(panels).forEach(([k, p]) => {
      if (p) p.classList.toggle("hidden", k !== targetKey);
    });
  };

  tabs.forEach((t) => {
    t.addEventListener("click", () => {
      activate(t.dataset.pfTab);
      if (history.replaceState) history.replaceState(null, "", location.pathname + location.search + "#" + t.dataset.pfTab);
    });
  });

  const hash = (location.hash || "").replace(/^#/, "");
  if (hash && panels[hash] && (hash !== "friends" || (isSelf && viewer && !viewer.isGuest))) {
    activate(hash);
  } else {
    activate("overview");
  }

  // 成就筛选按钮
  const filterBtns = [...document.querySelectorAll("[data-ach-filter]")];
  filterBtns.forEach((b) => {
    b.addEventListener("click", () => {
      achFilterMode = b.dataset.achFilter || "all";
      filterBtns.forEach((x) => x.classList.toggle("is-active", x === b));
      paintAchievements();
    });
  });
}

// ===== 本人好友列表标签页（从首页独立沉淀到个人主页，条理更纯粹）=====
async function loadSelfFriends() {
  const listBox = el("pfFriendsList");
  const reqBox = el("pfFriendRequests");
  const cntBadge = el("pfFriendsCount");
  if (!listBox || !reqBox) return;
  try {
    const res = await fetch("/api/friends");
    if (!res.ok) return;
    const d = await res.json();
    const friends = d.friends || [];
    const incoming = d.incoming || [];
    if (cntBadge) cntBadge.textContent = String(friends.length + (incoming.length ? " +" + incoming.length : ""));

    reqBox.textContent = "";
    for (const r of incoming) {
      const row = document.createElement("div");
      row.className = "friend-req-row";
      const txt = document.createElement("span");
      txt.textContent = `${r.displayName} #${r.uid} 申请加你为好友`;
      const acts = document.createElement("div");
      acts.className = "pf-friend-acts";
      const ok = document.createElement("button");
      ok.type = "button"; ok.className = "btn btn-small"; ok.textContent = "同意";
      ok.onclick = async () => {
        await fetch("/api/friends/respond", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: r.uid, action: "accept" }) });
        loadSelfFriends();
      };
      const no = document.createElement("button");
      no.type = "button"; no.className = "btn btn-ghost btn-small"; no.textContent = "忽略";
      no.onclick = async () => {
        await fetch("/api/friends/respond", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: r.uid, action: "decline" }) });
        loadSelfFriends();
      };
      acts.append(ok, no);
      row.append(txt, acts);
      reqBox.appendChild(row);
    }

    listBox.textContent = "";
    if (!friends.length) {
      const empty = document.createElement("p");
      empty.className = "board-empty";
      empty.textContent = "还没有好友，输入对方 UID 或在他人主页点击「加为好友」即可建立联系";
      listBox.appendChild(empty);
    } else {
      for (const f of friends) {
        const row = document.createElement("div");
        row.className = "friend-item";
        const left = document.createElement("a");
        left.className = "friend-name";
        left.href = "profile.html?uid=" + encodeURIComponent(f.uid);
        left.textContent = `${f.displayName} #${f.uid}`;

        const right = document.createElement("div");
        right.className = "pf-friend-acts";
        if (f.inGame && f.activeRoom) {
          const go = document.createElement("a");
          go.className = "lb-live-btn";
          go.href = (GAME_ENTRY_PAGE[f.activeGame] || "multiplayer.html") + "?room=" + encodeURIComponent(f.activeRoom);
          go.textContent = "● 对局中 · 观战";
          right.appendChild(go);
        } else {
          const idle = document.createElement("span");
          idle.className = "section-hint";
          idle.textContent = "空闲";
          right.appendChild(idle);
        }
        const rm = document.createElement("button");
        rm.type = "button"; rm.className = "link-btn"; rm.textContent = "移除";
        rm.onclick = async () => {
          await fetch("/api/friends/respond", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: f.uid, action: "remove" }) });
          loadSelfFriends();
        };
        right.appendChild(rm);
        row.append(left, right);
        listBox.appendChild(row);
      }
    }
  } catch (e) { /* 忽略 */ }
}

const pfFriendAddBtn = el("pfFriendAddBtn");
const pfFriendUid = el("pfFriendUid");
const pfFriendMsg = el("pfFriendMsg");
if (pfFriendAddBtn && pfFriendUid) {
  pfFriendAddBtn.addEventListener("click", async () => {
    const uid = pfFriendUid.value.trim();
    if (!uid) return;
    pfFriendAddBtn.disabled = true;
    try {
      const r = await fetch("/api/friends/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid })
      });
      const d = await r.json();
      if (pfFriendMsg) pfFriendMsg.textContent = r.ok ? (d.message || "已发送好友申请") : (d.error || "添加失败");
      if (r.ok) { pfFriendUid.value = ""; loadSelfFriends(); }
    } catch (e) {
      if (pfFriendMsg) pfFriendMsg.textContent = "网络异常，请重试";
    }
    pfFriendAddBtn.disabled = false;
  });
}
