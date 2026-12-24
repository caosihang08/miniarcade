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

let cachedAchData = null;
let cachedAchList = [];
let achFilterMode = "all";
let achCatFilter = "all";
let achTierFilter = "all";
let achSearchQuery = "";
let achTabActive = false;
let achGridDirty = true;

const TIER_ORDER = { legendary: 5, epic: 4, rare: 3, uncommon: 2, common: 1 };
const TIER_NAMES = { common: "灰铅", uncommon: "松青", rare: "奇珍", epic: "稀世", legendary: "典藏" };

function showcaseKey() {
  return "miniarcade_showcase_" + (profile && profile.uid ? profile.uid : "me");
}
function titleKey() {
  return "miniarcade_title_" + (profile && profile.uid ? profile.uid : "me");
}
function getPinnedKeys() {
  try {
    const arr = JSON.parse(localStorage.getItem(showcaseKey()) || "[]");
    return Array.isArray(arr) ? arr.slice(0, 3) : [];
  } catch (e) { return []; }
}
function setPinnedKeys(arr) {
  try { localStorage.setItem(showcaseKey(), JSON.stringify(arr.slice(0, 3))); } catch (e) { /* 忽略 */ }
}
function getCustomTitle() {
  try { return localStorage.getItem(titleKey()) || ""; } catch (e) { return ""; }
}
function setCustomTitle(name) {
  try {
    if (name) localStorage.setItem(titleKey(), name);
    else localStorage.removeItem(titleKey());
  } catch (e) { /* 忽略 */ }
}

function updateRankAndTitle() {
  const rank = (cachedAchData && cachedAchData.rank) || { level: 1, title: "庄园初访客", points: 0, nextPoints: 40 };
  const custom = isSelf ? getCustomTitle() : "";
  const seal = el("pfRankSeal");
  if (seal) {
    seal.textContent = custom ? `Lv.${rank.level} · ${custom}` : `Lv.${rank.level} · ${rank.title}`;
  }
  const expVal = el("pfExpVal");
  if (expVal) {
    expVal.textContent = rank.nextPoints > rank.points
      ? `${rank.points} / ${rank.nextPoints} pts`
      : `${rank.points} pts · 满级`;
  }
  const expFill = el("pfExpFill");
  if (expFill) {
    const pct = rank.nextPoints > 0 ? Math.min(100, Math.round((rank.points / rank.nextPoints) * 100)) : 100;
    expFill.style.width = pct + "%";
  }
}

function renderShowcase() {
  const box = el("pfShowcaseGrid");
  if (!box) return;
  box.textContent = "";
  const unlocked = cachedAchList.filter((a) => a.unlocked);
  const pinned = isSelf ? getPinnedKeys() : [];
  const chosen = [];
  for (const k of pinned) {
    const found = unlocked.find((a) => a.key === k);
    if (found) chosen.push(found);
  }
  const byRare = unlocked.slice().sort((a, b) => (TIER_ORDER[b.tier] || 0) - (TIER_ORDER[a.tier] || 0));
  for (const a of byRare) {
    if (chosen.length >= 3) break;
    if (!chosen.some((x) => x.key === a.key)) chosen.push(a);
  }
  const hint = el("pfShowcaseHint");
  if (hint) hint.textContent = unlocked.length ? `已展示 ${chosen.length} / 3 枚` : "解锁成就后自动陈列";

  for (let i = 0; i < 3; i++) {
    const a = chosen[i];
    const slot = document.createElement("div");
    slot.className = "pf-showcase-slot" + (a ? " is-filled tier-" + a.tier : " is-empty");
    if (a) {
      const badge = document.createElement("div");
      badge.className = "pf-showcase-svg";
      if (typeof a.svg === "string" && a.svg.startsWith("<svg")) badge.innerHTML = a.svg;
      const nm = document.createElement("b");
      nm.textContent = a.name;
      const tr = document.createElement("span");
      tr.textContent = a.tierLabel || TIER_NAMES[a.tier] || "";
      slot.title = a.desc;
      slot.append(badge, nm, tr);
    } else {
      const emptyMark = document.createElement("span");
      emptyMark.className = "pf-showcase-empty-seal";
      emptyMark.textContent = "❖";
      const emptyTxt = document.createElement("span");
      emptyTxt.textContent = "虚位以待";
      slot.append(emptyMark, emptyTxt);
    }
    box.appendChild(slot);
  }
}

function renderAchievements(data) {
  cachedAchData = data || {};
  const list = Array.isArray(data && data.achievements) ? data.achievements : [];
  cachedAchList = list.slice().sort((a, b) => {
    if (!!b.unlocked !== !!a.unlocked) return (b.unlocked ? 1 : 0) - (a.unlocked ? 1 : 0);
    return (TIER_ORDER[b.tier] || 0) - (TIER_ORDER[a.tier] || 0);
  });
  const got = cachedAchList.filter((a) => a.unlocked).length;
  const tabCnt = el("pfAchCount");
  if (tabCnt) tabCnt.textContent = `${got}/${cachedAchList.length}`;
  if (el("achUnlockedBig")) el("achUnlockedBig").textContent = String(got);
  if (el("achTotalBig")) el("achTotalBig").textContent = String(cachedAchList.length);
  if (el("achHint")) {
    const pts = Number(data && data.points) || 0;
    const maxPts = Number(data && data.maxPoints) || 0;
    el("achHint").textContent = `阅历点数 ${pts} / ${maxPts} · 点击右侧品阶可快捷筛选`;
  }

  // 5 档品阶进度矩阵
  const matrix = el("achTierMatrix");
  if (matrix) {
    matrix.textContent = "";
    const ts = (data && data.tierSummary) || {};
    for (const tk of ["common", "uncommon", "rare", "epic", "legendary"]) {
      const info = ts[tk] || { unlocked: 0, total: 0, label: TIER_NAMES[tk] };
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ach-tier-cell tier-" + tk + (achTierFilter === tk ? " is-active" : "");
      const pct = info.total > 0 ? Math.round((info.unlocked / info.total) * 100) : 0;
      const top = document.createElement("div");
      top.className = "ach-tier-top";
      const lbl = document.createElement("span");
      lbl.textContent = info.label || TIER_NAMES[tk];
      const num = document.createElement("b");
      num.textContent = `${info.unlocked}/${info.total}`;
      top.append(lbl, num);
      const bar = document.createElement("div");
      bar.className = "ach-tier-bar";
      const fill = document.createElement("div");
      fill.className = "ach-tier-fill";
      fill.style.width = pct + "%";
      bar.appendChild(fill);
      btn.append(top, bar);
      btn.addEventListener("click", () => {
        achTierFilter = achTierFilter === tk ? "all" : tk;
        matrix.querySelectorAll(".ach-tier-cell").forEach((x) => x.classList.remove("is-active"));
        if (achTierFilter === tk) btn.classList.add("is-active");
        paintAchievements();
      });
      matrix.appendChild(btn);
    }
  }

  // 7 大分类页签
  const catBox = el("achCatTabs");
  if (catBox) {
    catBox.textContent = "";
    const cats = [{ key: "all", label: "全部" }, ...((data && data.categories) || [])];
    for (const c of cats) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ach-cat-tab" + (achCatFilter === c.key ? " is-active" : "");
      const subCnt = c.key === "all"
        ? cachedAchList.length
        : cachedAchList.filter((a) => a.category === c.key).length;
      b.textContent = `${c.label} (${subCnt})`;
      b.addEventListener("click", () => {
        achCatFilter = c.key;
        catBox.querySelectorAll(".ach-cat-tab").forEach((x) => x.classList.toggle("is-active", x === b));
        paintAchievements();
      });
      catBox.appendChild(b);
    }
  }

  updateRankAndTitle();
  renderShowcase();
  renderRadar();
  achGridDirty = true;
  if (achTabActive) paintAchievements();
}

function paintAchievements() {
  const grid = el("achGrid");
  if (!grid) return;
  achGridDirty = false;
  const q = achSearchQuery.trim().toLowerCase();
  const filtered = cachedAchList.filter((a) => {
    if (achFilterMode === "unlocked" && !a.unlocked) return false;
    if (achFilterMode === "locked" && a.unlocked) return false;
    if (achCatFilter !== "all" && a.category !== achCatFilter) return false;
    if (achTierFilter !== "all" && a.tier !== achTierFilter) return false;
    if (q) {
      const hay = `${a.name} ${a.desc} ${a.hint} ${a.categoryLabel} ${a.tierLabel}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  grid.textContent = "";
  if (!filtered.length) {
    const p = document.createElement("p");
    p.className = "ach-empty";
    p.textContent = "没有符合当前筛选条件的庄园成就，换个分类或关键词试试";
    grid.appendChild(p);
    return;
  }

  const pinned = isSelf ? getPinnedKeys() : [];
  const equipped = isSelf ? getCustomTitle() : "";

  const frag = document.createDocumentFragment();
  for (const a of filtered) {
    const card = document.createElement("div");
    card.className = "ach-card tier-" + (a.tier || "common") + (a.unlocked ? " is-unlocked" : " is-locked");

    const badge = document.createElement("div");
    badge.className = "ach-badge";
    if (typeof a.svg === "string" && a.svg.startsWith("<svg")) badge.innerHTML = a.svg;

    const body = document.createElement("div");
    body.className = "ach-body";

    const head = document.createElement("div");
    head.className = "ach-card-head";
    const name = document.createElement("b");
    name.className = "ach-name";
    name.textContent = a.name;
    const pill = document.createElement("span");
    pill.className = "ach-tier-pill tier-" + (a.tier || "common");
    pill.textContent = `${a.tierLabel || "灰铅"} +${a.points || 10}`;
    head.append(name, pill);

    const desc = document.createElement("p");
    desc.className = "ach-desc";
    desc.textContent = a.unlocked ? a.desc : a.hint;

    const meta = document.createElement("div");
    meta.className = "ach-meta-row";
    const mTxt = document.createElement("span");
    mTxt.className = "ach-meta";
    mTxt.textContent = a.unlocked
      ? `${a.categoryLabel} · 解锁于 ${fmtTime(a.unlockedAt)}`
      : `${a.categoryLabel} · 全站 ${a.rarityLabel}`;
    meta.appendChild(mTxt);

    if (isSelf && a.unlocked) {
      const acts = document.createElement("div");
      acts.className = "ach-card-acts";
      const isPin = pinned.includes(a.key);
      const pinBtn = document.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = "ach-mini-btn" + (isPin ? " is-on" : "");
      pinBtn.textContent = isPin ? "已陈列" : "陈列";
      pinBtn.addEventListener("click", () => {
        let next = getPinnedKeys();
        if (next.includes(a.key)) next = next.filter((k) => k !== a.key);
        else next = [a.key, ...next].slice(0, 3);
        setPinnedKeys(next);
        renderShowcase();
        paintAchievements();
      });

      const isTitle = equipped === a.name;
      const titleBtn = document.createElement("button");
      titleBtn.type = "button";
      titleBtn.className = "ach-mini-btn" + (isTitle ? " is-on" : "");
      titleBtn.textContent = isTitle ? "已佩戴" : "戴头衔";
      titleBtn.addEventListener("click", () => {
        setCustomTitle(isTitle ? "" : a.name);
        updateRankAndTitle();
        paintAchievements();
      });
      acts.append(pinBtn, titleBtn);
      meta.appendChild(acts);
    }

    body.append(head, desc, meta);
    card.append(badge, body);
    frag.appendChild(card);
  }
  grid.appendChild(frag);
}

// ===== 纯 SVG 复古羊皮纸六维能力雷达图 =====
function renderRadar() {
  const mount = el("pfRadarMount");
  const metricsBox = el("pfRadarMetrics");
  if (!mount || !profile) return;
  const g = profile.byGame || {};
  const countGroup = (keys) => {
    let w = 0, tot = 0, maxR = 1000;
    for (const k of keys) {
      const st = g[k];
      if (!st) continue;
      w += st.wins || 0;
      tot += (st.wins || 0) + (st.losses || 0) + (st.draws || 0);
      if ((st.rating || 1000) > maxR) maxR = st.rating || 1000;
    }
    return { w, tot, maxR };
  };
  const board = countGroup(["gomoku", "go", "chess", "reversi", "battleship"]);
  const party = countGroup(["uno", "doudizhu", "ludo", "drawguess", "codenames", "yahtzee"]);
  const arcade = countGroup(["tetris", "snake", "hockey", "mines", "match3"]);
  const totalGames = (profile.wins || 0) + (profile.losses || 0) + (profile.draws || 0);
  const winRate = totalGames > 0 ? Math.round(((profile.wins || 0) / totalGames) * 100) : 0;
  const distinct = Object.values(g).filter((st) => ((st.wins || 0) + (st.losses || 0) + (st.draws || 0)) > 0).length;
  const achPts = Number(cachedAchData && cachedAchData.points) || 0;

  const scoreCat = (grp) => Math.min(100, Math.round(
    (grp.tot > 0 ? 22 : 8) + Math.min(48, grp.tot * 5) + Math.min(30, Math.max(0, grp.maxR - 980) * 0.22)
  ));
  const dims = [
    { label: "棋艺谋略", val: scoreCat(board) },
    { label: "派对博弈", val: scoreCat(party) },
    { label: "街机反应", val: scoreCat(arcade) },
    { label: "胜率压制", val: totalGames > 0 ? Math.max(16, Math.min(100, winRate)) : 12 },
    { label: "涉猎广度", val: Math.max(10, Math.min(100, Math.round((distinct / 16) * 100))) },
    { label: "庄园阅历", val: Math.max(10, Math.min(100, Math.round(Math.min(1, achPts / 1200) * 100))) }
  ];

  // 生成侦探侧写称号与评语
  let styleTag = "蓄势待发 · 庄园新客";
  let styleDesc = "尚未留下大量对局痕迹，挑一款拿手项目开启你的欧利蒂丝档案吧。";
  if (totalGames >= 3) {
    if (distinct >= 5) {
      styleTag = "全能博弈 · 庄园常客";
      styleDesc = `足迹遍布 ${distinct} 款游戏，棋牌街机皆能从容应战。`;
    } else if (board.tot >= party.tot && board.tot >= arcade.tot) {
      styleTag = "沉着缜密 · 棋盘策士";
      styleDesc = "偏爱深度思考与布局算杀，在纵横方寸间步步为营。";
    } else if (arcade.tot >= party.tot) {
      styleTag = "电光火石 · 街机猎手";
      styleDesc = "手速与直觉兼备，擅长在毫秒级节奏中抢占先机。";
    } else {
      styleTag = "纵横捭阖 · 派对智囊";
      styleDesc = "擅长心理博弈与局势把控，是多人牌桌上的氛围核心。";
    }
  }
  if (el("pfStyleTag")) el("pfStyleTag").textContent = styleTag;
  if (el("pfStyleDesc")) el("pfStyleDesc").textContent = styleDesc;

  const cx = 130, cy = 116, R = 74;
  const pt = (i, ratio) => {
    const ang = -Math.PI / 2 + (i * Math.PI * 2) / 6;
    return [cx + Math.cos(ang) * R * ratio, cy + Math.sin(ang) * R * ratio];
  };
  let rings = "";
  for (const r of [0.33, 0.66, 1]) {
    const pts = dims.map((_, i) => pt(i, r).map((n) => n.toFixed(1)).join(",")).join(" ");
    rings += `<polygon points="${pts}" fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="1"/>`;
  }
  let spokes = "";
  let labels = "";
  dims.forEach((d, i) => {
    const [x, y] = pt(i, 1);
    const [lx, ly] = pt(i, 1.24);
    spokes += `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="currentColor" stroke-opacity="0.16" stroke-width="1"/>`;
    labels += `<text x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.78">${d.label}</text>`;
  });
  const polyPts = dims.map((d, i) => pt(i, d.val / 100).map((n) => n.toFixed(1)).join(",")).join(" ");
  const dots = dims.map((d, i) => {
    const [x, y] = pt(i, d.val / 100);
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.2" fill="var(--accent)"/>`;
  }).join("");

  mount.innerHTML = `<svg class="pf-radar-svg" viewBox="0 0 260 232" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    ${rings}${spokes}
    <polygon points="${polyPts}" fill="var(--accent)" fill-opacity="0.22" stroke="var(--accent)" stroke-width="2"/>
    ${dots}${labels}
  </svg>`;

  if (metricsBox) {
    metricsBox.textContent = "";
    for (const d of dims) {
      const item = document.createElement("div");
      item.className = "pf-radar-metric";
      const sp = document.createElement("span");
      sp.textContent = d.label;
      const b = document.createElement("b");
      b.textContent = String(d.val);
      item.append(sp, b);
      metricsBox.appendChild(item);
    }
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
      : p.activeGame === "reversi" ? "reversi.html"
      : p.activeGame === "mines" ? "mines.html"
      : p.activeGame === "battleship" ? "battleship.html"
      : p.activeGame === "yahtzee" ? "yahtzee.html"
      : p.activeGame === "match3" ? "match3.html"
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
  renderRadar();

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
  ludo: "ludo.html", chess: "chess.html", reversi: "reversi.html", battleship: "battleship.html",
  drawguess: "draw.html", tetris: "tetris.html", doudizhu: "doudizhu.html",
  snake: "snake.html", codenames: "codenames.html", hockey: "hockey.html",
  mines: "mines.html", yahtzee: "yahtzee.html", match3: "match3.html"
};

function renderPerGame(p) {
  const box = el("perGame");
  if (!box) return;
  const games = p.byGame || {};
  const defs = [
    ["gomoku", "五子棋"], ["go", "围棋"], ["chess", "中国象棋"], ["reversi", "黑白棋"], ["battleship", "海战奇谋"],
    ["uno", "UNO"], ["doudizhu", "斗地主"], ["ludo", "老北京飞行棋"],
    ["drawguess", "你画我猜"], ["codenames", "行动代号"], ["yahtzee", "庄园十三骰"],
    ["tetris", "俄罗斯方块"], ["snake", "贪吃蛇"], ["hockey", "桌面冰球"], ["mines", "庄园排雷"], ["match3", "秘石连消"]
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
const editModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
  ? MiniArcadeA11y.bindModal(el("editPanel"))
  : { open: () => el("editPanel").classList.remove("hidden"), close: () => el("editPanel").classList.add("hidden") };

el("editBtn").addEventListener("click", () => {
  if (!profile) return;
  el("editName").value = profile.displayName;
  el("editMotto").value = profile.motto || "";
  el("editMsg").textContent = "";
  el("nameHint").textContent = cooldown.allowed
    ? "昵称每 30 分钟可修改一次，现在可以修改"
    : "昵称冷却中，本次只能修改宣言";
  el("editName").disabled = !cooldown.allowed;
  editModal.open(el("editBtn"));
});

el("cancelEditBtn").addEventListener("click", () => {
  editModal.close(true);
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

    editModal.close(true);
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

  // 行动代号：双阵营词盘推理
  if (g.game === "codenames") {
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const mine = rows.find((r) => r && r.uid === (profile && profile.uid)) || null;
    const won = !!mine && !!mine.isWinner;
    badge.className = "recent-result " + (won ? "win" : "lose");
    badge.textContent = won ? "胜" : "负";
    const teamTxt = mine ? (mine.team === "red" ? "红队" : "蓝队") : (g.winner === 1 ? "红队胜" : "蓝队胜");
    l1.textContent = `行动代号 · ${teamTxt}${mine && mine.delta ? ` · 积分 ${mine.delta > 0 ? "+" : ""}${mine.delta}` : ""}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count || 0} 条记录 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "行动代号";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "结算面板";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 霓虹桌面冰球：2 人物理对决
  if (g.game === "hockey") {
    const mySeat = g.black_user_id === (profile && profile.userId) ? 1
      : g.white_user_id === (profile && profile.userId) ? 2 : 0;
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const s1 = rows[0]?.score ?? 0;
    const s2 = rows[1]?.score ?? 0;
    const won = Number(g.winner) > 0 && Number(g.winner) === mySeat;
    const draw = Number(g.winner) === 0;
    badge.className = "recent-result " + (draw ? "draw" : (won ? "win" : "lose"));
    badge.textContent = draw ? "平" : (won ? "胜" : "负");
    const opp = mySeat === 1 ? g.white_name : g.black_name;
    l1.textContent = `桌面冰球 · ${s1} : ${s2} 对 ${opp || "对手"}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "桌面冰球";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "结算面板";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 黑白棋：8×8 翻转策略棋，支持完整逐手回放
  if (g.game === "reversi") {
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const s1 = rows[0]?.score;
    const s2 = rows[1]?.score;
    const scorePart = (typeof s1 === "number" && typeof s2 === "number") ? ` · ${s1}:${s2}` : "";
    l1.textContent = `黑白棋 · ${isBlack ? "执黑" : "执白"} 对 ${oppName || "对手"}${scorePart}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count} 手 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "黑白棋";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 庄园排雷：2–8 人同图竞速，展示排名与结算面板
  if (g.game === "mines") {
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const mine = rows.find((r) => r && !r.isBot && r.uid === (profile && profile.uid)) || null;
    const rank = mine ? Number(mine.rank) || 0 : 0;
    const won = !!mine && !!mine.isWinner;
    badge.className = "recent-result " + (won ? "win" : "lose");
    badge.textContent = won ? "胜" : (rank ? `第${rank}` : "局");
    const progTxt = mine ? (mine.finishMs > 0 ? ` · 用时 ${(mine.finishMs / 1000).toFixed(1)}s` : ` · 进度 ${mine.pct || 0}%`) : "";
    l1.textContent = `庄园排雷 · ${rows.length || 2} 人竞速${progTxt}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count || 0} 雷 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "庄园排雷";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "结算面板";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 海战奇谋：1v1 隐藏舰队，支持完整逐炮回放
  if (g.game === "battleship") {
    const mySeat = g.black_user_id === (profile && profile.userId) ? 1
      : g.white_user_id === (profile && profile.userId) ? 2 : 0;
    const won = Number(g.winner) > 0 && Number(g.winner) === mySeat;
    badge.className = "recent-result " + (won ? "win" : "lose");
    badge.textContent = won ? "胜" : "负";
    const opp = mySeat === 1 ? g.white_name : g.black_name;
    l1.textContent = `海战奇谋 · ${mySeat === 1 ? "先手" : "后手"} 对 ${opp || "对手"}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count || 0} 炮 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "海战奇谋";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "回放";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 庄园十三骰：2–6 人锁骰竞分
  if (g.game === "yahtzee") {
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const mine = rows.find((r) => r && !r.isBot && r.uid === (profile && profile.uid)) || null;
    const rank = mine ? Number(mine.rank) || 0 : 0;
    const won = !!mine && !!mine.isWinner;
    badge.className = "recent-result " + (won ? "win" : "lose");
    badge.textContent = won ? "胜" : (rank ? `第${rank}` : "局");
    l1.textContent = `庄园十三骰 · ${rows.length || 2} 人局${mine ? ` · ${mine.total || 0} 分` : ""}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "庄园十三骰";
    const replayBtn = document.createElement("button");
    replayBtn.className = "btn btn-ghost btn-small";
    replayBtn.textContent = "结算面板";
    replayBtn.addEventListener("click", () => {
      location.href = "replay.html?id=" + encodeURIComponent(g.game_id);
    });
    row.append(badge, info, tag, replayBtn);
    return row;
  }

  // 秘石连消：2–4 人实时三消对决
  if (g.game === "match3") {
    let rows = [];
    try { rows = JSON.parse(g.score_json || "[]"); } catch (e) { rows = []; }
    const mine = rows.find((r) => r && !r.isBot && r.uid === (profile && profile.uid)) || null;
    const rank = mine ? Number(mine.rank) || 0 : 0;
    const won = !!mine && !!mine.isWinner;
    badge.className = "recent-result " + (won ? "win" : "lose");
    badge.textContent = won ? "胜" : (rank ? `第${rank}` : "局");
    l1.textContent = `秘石连消 · ${rows.length || 2} 人对决${mine ? ` · ${mine.score || 0} 分（${mine.maxChain || 0}×连锁）` : ""}`;
    l2.textContent = `${fmtTime(g.played_at)} · ${g.move_count || 0} 次交换 · ${fmtDur(g.duration_ms)}`;
    info.append(l1, l2);
    const tag = document.createElement("span");
    tag.className = "recent-tag";
    tag.textContent = "秘石连消";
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
const scoreModal = window.MiniArcadeA11y && MiniArcadeA11y.bindModal
  ? MiniArcadeA11y.bindModal(el("scorePanel"))
  : { open: () => el("scorePanel").classList.remove("hidden"), close: () => el("scorePanel").classList.add("hidden") };

function openScorePanel(rows, mine) {
  MiniArcadeScoreboard.render(el("scoreRows"), el("scoreSummary"), rows, {
    mySeat: mine ? mine.seat : 0,
    myUid: viewer && viewer.uid,
    title: "UNO 对局"
  });
  scoreModal.open(document.activeElement);
}
el("closeScoreBtn").addEventListener("click", () => scoreModal.close(true));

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
      t.tabIndex = on ? 0 : -1;
    });
    Object.entries(panels).forEach(([k, p]) => {
      if (p) p.classList.toggle("hidden", k !== targetKey);
    });
    achTabActive = targetKey === "achievements";
    if (achTabActive && achGridDirty && cachedAchList.length) paintAchievements();
  };

  tabs.forEach((t) => {
    t.addEventListener("click", () => {
      activate(t.dataset.pfTab);
      if (history.replaceState) history.replaceState(null, "", location.pathname + location.search + "#" + t.dataset.pfTab);
    });
  });

  const tabBar = document.querySelector(".pf-tabs");
  if (tabBar && window.MiniArcadeA11y && MiniArcadeA11y.bindTablist) {
    MiniArcadeA11y.bindTablist(tabBar, (t) => {
      activate(t.dataset.pfTab);
      if (history.replaceState) history.replaceState(null, "", location.pathname + location.search + "#" + t.dataset.pfTab);
    });
  }

  const hash = (location.hash || "").replace(/^#/, "");
  if (hash && panels[hash] && (hash !== "friends" || (isSelf && viewer && !viewer.isGuest))) {
    activate(hash);
  } else {
    activate("overview");
  }

  // 成就搜索框
  const searchEl = el("achSearch");
  if (searchEl) {
    searchEl.addEventListener("input", () => {
      achSearchQuery = searchEl.value || "";
      paintAchievements();
    });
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
