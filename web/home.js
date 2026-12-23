// ===== 首页：账号状态 + 排行榜 =====
const lbEl = document.getElementById("leaderboard");
const accountBar = document.getElementById("accountBar");

// 账号状态与游戏入口拦截（强制登录）
let currentUser = null;
async function initAccount() {
  try {
    const res = await fetch("/api/me");
    const data = await res.json();
    currentUser = data.user || null;
    if (data.user) {
      const initial = [...String(data.user.displayName || "玩")][0] || "玩";
      const upgradeHtml = data.user.isGuest
        ? '<a class="acct-btn acct-btn-primary" href="auth.html?mode=upgrade&next=index.html">保存账号</a>'
        : "";
      accountBar.innerHTML = `<a class="acct-user" href="profile.html"><span class="acct-avatar" id="acctAvatar"></span><b id="acctName"></b>${data.user.isGuest ? '<span class="acct-guest-tag">游客</span>' : ""}</a>${upgradeHtml}<button id="logoutBtn" class="acct-btn" type="button">退出</button>`;
      document.getElementById("acctAvatar").textContent = initial;
      document.getElementById("acctName").textContent = data.user.displayName;
      document.getElementById("logoutBtn").addEventListener("click", async () => {
        await fetch("/api/logout", { method: "POST" });
        location.reload();
      });
    } else {
      accountBar.innerHTML = '<button id="homeGuestBtn" class="acct-btn" type="button">游客试玩</button><a class="acct-btn acct-btn-primary" href="auth.html">登录 / 注册</a>';
      const guestBtn = document.getElementById("homeGuestBtn");
      if (guestBtn) {
        guestBtn.addEventListener("click", async () => {
          guestBtn.disabled = true;
          guestBtn.textContent = "进入中…";
          try {
            const r = await fetch("/api/auth/guest", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
            if (r.ok) { location.reload(); return; }
          } catch (e) { /* 忽略 */ }
          guestBtn.disabled = false;
          guestBtn.textContent = "游客试玩";
          showHomeNotice("试玩入口暂时不可用，请重试");
        });
      }
      // 联机版引导登录/试玩；单机版无需账号（胜场仍存本地）
      const ONLINE_PAGES = new Set([
        "multiplayer.html", "uno.html", "ludo.html", "go-online.html",
        "chess.html", "reversi.html", "battleship.html", "draw.html", "tetris.html", "doudizhu.html",
        "snake.html", "codenames.html", "hockey.html", "mines.html", "yahtzee.html", "match3.html"
      ]);
      document.addEventListener("click", (e) => {
        const link = e.target.closest(".game-card-link");
        if (!link) return;
        const target = link.getAttribute("href") || "";
        const page = target.split("?")[0].replace(/^\//, "");
        if (!ONLINE_PAGES.has(page)) return;
        e.preventDefault();
        location.href = "auth.html?next=" + encodeURIComponent(target);
      });
    }
    maybeAutoQuickMatch();
    if (currentUser && !currentUser.isGuest) {
      loadHomeFriends();
      startInvitePoll();
    }
  } catch (e) {
    accountBar.innerHTML = '<span>账号状态获取失败</span>';
  }
}

let currentGame = "gomoku";
let lbReqSeq = 0;   // 排行榜请求序号：只认最后一次请求的响应，避免切页签/轮询乱序覆盖
let lbLastData = null;
let lbLastGame = "";

const LB_HEAD = ["排名", "玩家", "积分", "胜", "负", "平", "胜率", "对局"];

function lbWatchPage(game) {
  return game === "uno" ? "uno.html"
    : game === "ludo" ? "ludo.html"
    : game === "go" ? "go-online.html"
    : game === "chess" ? "chess.html"
    : game === "drawguess" ? "draw.html"
    : game === "tetris" ? "tetris.html"
    : game === "doudizhu" ? "doudizhu.html"
    : game === "snake" ? "snake.html"
    : game === "codenames" ? "codenames.html"
    : game === "hockey" ? "hockey.html"
    : game === "reversi" ? "reversi.html"
    : game === "mines" ? "mines.html"
    : game === "battleship" ? "battleship.html"
    : game === "yahtzee" ? "yahtzee.html"
    : game === "match3" ? "match3.html"
    : "multiplayer.html";
}

// 名字列：昵称可点进主页；是否附带 #UID 由设置决定（重名玩家可手动打开）。
// 全部用 textContent / createTextNode，不拼 HTML，昵称里的尖括号不会被当成标签。
function lbNameNodes(p) {
  const showUid = !window.MiniArcadeSettings || MiniArcadeSettings.get("showUid");
  if (!p.uid) return [document.createTextNode(String(p.name || ""))];
  const a = document.createElement("a");
  a.className = "lb-name-link";
  a.href = "profile.html?uid=" + encodeURIComponent(p.uid);
  a.appendChild(document.createTextNode(String(p.name || "")));
  if (showUid) {
    const uid = document.createElement("span");
    uid.className = "lb-uid";
    uid.textContent = "#" + p.uid;
    a.appendChild(uid);
  }
  return [a];
}

// 末列：正在对局给出"观战"入口，点进去实时看。
// 用本次响应的 game（而不是全局 currentGame），避免快速切页签时把观战链接指到别的游戏。
function lbLiveNodes(p, game) {
  if (!p.active_room) {
    const idle = document.createElement("span");
    idle.className = "lb-idle";
    idle.textContent = "—";
    return [idle];
  }
  const a = document.createElement("a");
  a.className = "lb-live-btn";
  a.href = lbWatchPage(game) + "?room=" + encodeURIComponent(p.active_room);
  const dot = document.createElement("span");
  dot.className = "lb-live-dot";
  a.append(dot, document.createTextNode("观战"));
  return [a];
}

function lbBuildTable() {
  const table = document.createElement("table");
  table.className = "lb-table";
  const tr = table.createTHead().insertRow();
  LB_HEAD.forEach((t, i) => {
    const th = document.createElement("th");
    if (i === 0) th.className = "lb-rank";
    th.textContent = t;
    tr.appendChild(th);
  });
  table.createTBody();
  return table;
}

function lbBuildRow() {
  const tr = document.createElement("tr");
  for (let i = 0; i < LB_HEAD.length; i++) tr.insertCell();
  return tr;
}

// 逐格更新：只改变化的内容，不整块重绘。轮询 15 秒一次，鼠标悬停与键盘焦点不会被打断。
function lbUpdateRow(tr, p, i, game) {
  const total = p.wins + p.losses + (p.draws || 0);
  const rate = total > 0 ? Math.round(p.wins / total * 100) : 0;
  const rankClass = i === 0 ? "lb-first" : i === 1 ? "lb-second" : i === 2 ? "lb-third" : "";
  const c = tr.cells;
  c[0].className = "lb-rank " + rankClass;
  c[0].textContent = String(i + 1);
  c[1].replaceChildren(...lbNameNodes(p));
  c[2].className = "lb-rating";
  c[2].textContent = String(p.rating ?? 1000);
  c[3].className = "lb-win";
  c[3].textContent = String(p.wins);
  c[4].className = "lb-loss";
  c[4].textContent = String(p.losses);
  c[5].textContent = String(p.draws || 0);
  c[6].textContent = rate + "%";
  c[7].replaceChildren(...lbLiveNodes(p, game));
}

function lbEmptyNode() {
  const box = document.createElement("div");
  box.className = "lb-empty";
  // 纯静态图标与文案，不含任何用户数据
  box.innerHTML = `
        <span class="lb-empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
            stroke-linecap="round" stroke-linejoin="round">
            <path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3"/>
            <path d="M7 5H4v2a3 3 0 0 0 3 3"/><path d="M12 13v4"/><path d="M8.5 20h7"/>
          </svg>
        </span>
        <p class="lb-empty-title">这个项目还没有战绩</p>
        <p class="lb-empty-sub">开一局，赢下第一场就会出现在这里</p>`;
  return box;
}

function renderLeaderboardData(data, game) {
  if (!Array.isArray(data) || data.length === 0) {
    lbEl.replaceChildren(lbEmptyNode());
    return;
  }
  // 表格只建一次；之后每次轮询或切换 UID 展示都复用同一张表、同一批行，逐格更新
  let table = lbEl.querySelector("table.lb-table");
  if (!table) {
    table = lbBuildTable();
    lbEl.replaceChildren(table);
  }
  const tbody = table.tBodies[0];
  data.forEach((p, i) => {
    let tr = tbody.rows[i];
    if (!tr) { tr = lbBuildRow(); tbody.appendChild(tr); }
    lbUpdateRow(tr, p, i, game);
  });
  while (tbody.rows.length > data.length) tbody.deleteRow(-1);
}

async function loadLeaderboard(game = currentGame) {
  currentGame = game;
  const reqId = ++lbReqSeq;
  try {
    const res = await fetch("/api/leaderboard?game=" + encodeURIComponent(game));
    const data = await res.json();
    // 期间又发起了新的请求（切了页签或轮询）：这份响应已经过期，直接丢弃
    if (reqId !== lbReqSeq) return;
    lbLastData = Array.isArray(data) ? data : [];
    lbLastGame = game;
    renderLeaderboardData(lbLastData, game);
  } catch (e) {
    if (reqId !== lbReqSeq) return;   // 过期请求的失败不该盖掉最新一次的结果
    const tip = document.createElement("p");
    tip.className = "lb-empty";
    tip.textContent = "排行榜加载失败，请刷新重试";
    lbEl.replaceChildren(tip);
  }
}

// 站点聚合数据：只显示总量，不含个人信息
async function loadStats() {
  const box = document.getElementById("siteStats");
  if (!box) return;
  try {
    const res = await fetch("/api/stats");
    const d = await res.json();
    box.innerHTML = "";
    const items = [
      [d.users || 0, "注册玩家"],
      [d.games || 0, "累计对局"],
      [d.gamesToday || 0, "今日对局"]
    ];
    for (const [n, label] of items) {
      const item = document.createElement("div");
      item.className = "site-stat";
      const num = document.createElement("b");
      num.textContent = n;
      const cap = document.createElement("span");
      cap.textContent = label;
      item.append(num, cap);
      box.appendChild(item);
    }
  } catch (e) {
    box.textContent = "";
  }
}

// 排行榜游戏切换：tablist 语义要同步 aria-selected / tabindex / 面板的 aria-labelledby，
// 并支持左右方向键在页签间移动（键盘用户不必 Tab 穿过四个按钮）
const lbTabs = [...document.querySelectorAll(".lb-tab")];
const lbPanel = document.getElementById("leaderboard");
function selectLbTab(tab) {
  lbTabs.forEach((t) => {
    const on = t === tab;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.tabIndex = on ? 0 : -1;
  });
  if (lbPanel && tab.id) lbPanel.setAttribute("aria-labelledby", tab.id);
  loadLeaderboard(tab.dataset.game);
}
lbTabs.forEach((tab, i) => {
  tab.addEventListener("click", () => selectLbTab(tab));
  tab.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = lbTabs[(i + step + lbTabs.length) % lbTabs.length];
    next.focus();
    selectLbTab(next);
  });
});

// 新手横幅：只读本机指引进度，不依赖登录状态，所以页面脚本一执行就渲染。
// 放在 initAccount() 之后才渲染的话，等 /api/me 返回时横幅才插进来，会把下面的游戏卡片整体顶下去
// （Lighthouse 模拟节流下实测 CLS 0.147 → 0.002）。
(function renderBannerNow() {
  const mount = document.getElementById("guideBannerMount");
  if (mount && window.MiniArcadeGuide) MiniArcadeGuide.renderBanner(mount);
})();

initAccount().then(() => {
  // 站点级分步引导只在"每次进入"模式下自动播放；首次访问走横幅入口，避免双重弹窗
  if (window.MiniArcadeGuide && window.MiniArcadeSettings
    && MiniArcadeSettings.get("guideAuto") === "always") {
    MiniArcadeGuide.maybeTour("site", { delay: 1200 });
  }
});
loadLeaderboard("gomoku");
loadStats();
loadHomeDaily();

// 设置变化后同步首页：UID 展示（复用本地缓存重绘，避免启动期重复拉取接口）、新手横幅
if (window.MiniArcadeSettings) {
  MiniArcadeSettings.subscribe((key) => {
    if ((key === "showUid" || key === "*") && lbLastData && lbLastGame === currentGame) {
      renderLeaderboardData(lbLastData, lbLastGame);
    }
    const mount = document.getElementById("guideBannerMount");
    if (mount && window.MiniArcadeGuide) MiniArcadeGuide.renderBanner(mount);
  });
}

// ===== 公开房间列表 =====
const PHASE_TEXT = { waiting: "等待中", playing: "对局中", finished: "已结束" };

async function loadRooms() {
  const box = document.getElementById("roomList");
  const hint = document.getElementById("roomsHint");
  if (!box) return;
  try {
    const res = await fetch("/api/rooms", { cache: "no-store" });
    const list = await res.json();
    if (!Array.isArray(list) || list.length === 0) {
      box.innerHTML = '<div class="rooms-empty-box">'
        + '<p class="rooms-empty">暂无公开房间</p>'
        + '<p class="rooms-empty-sub">选一款游戏建房，公开房会自动出现在这里</p>'
        + '<div class="rooms-quick">'
        + '<a class="rooms-quick-btn game-card-link" href="multiplayer.html">五子棋</a>'
        + '<a class="rooms-quick-btn game-card-link" href="doudizhu.html">斗地主</a>'
        + '<a class="rooms-quick-btn game-card-link" href="snake.html">贪吃蛇</a>'
        + '<a class="rooms-quick-btn game-card-link" href="tetris.html">俄罗斯方块</a>'
        + '</div></div>';
      if (hint) hint.textContent = "0 房在线";
      return;
    }
    if (hint) hint.textContent = `${list.length} 个房间在线`;
    box.innerHTML = "";
    for (const r of list) box.appendChild(roomRow(r));
  } catch (e) {
    box.innerHTML = '<p class="rooms-empty">房间列表加载失败，请刷新重试</p>';
  }
}

function roomRow(r) {
  const page = r.game === "uno" ? "uno.html"
    : r.game === "ludo" ? "ludo.html"
    : r.game === "go" ? "go-online.html"
    : r.game === "chess" ? "chess.html"
    : r.game === "drawguess" ? "draw.html"
    : r.game === "tetris" ? "tetris.html"
    : r.game === "doudizhu" ? "doudizhu.html"
    : r.game === "snake" ? "snake.html"
    : r.game === "codenames" ? "codenames.html"
    : r.game === "hockey" ? "hockey.html"
    : r.game === "reversi" ? "reversi.html"
    : r.game === "mines" ? "mines.html"
    : r.game === "battleship" ? "battleship.html"
    : r.game === "yahtzee" ? "yahtzee.html"
    : r.game === "match3" ? "match3.html"
    : "multiplayer.html";
  const row = document.createElement("a");
  row.className = "room-row";
  row.href = page + "?room=" + encodeURIComponent(r.room_id);

  const game = document.createElement("span");
  game.className = "room-game " + (r.game === "uno" ? "uno"
    : r.game === "ludo" ? "ludo"
    : r.game === "go" ? "go"
    : r.game === "chess" ? "chess"
    : r.game === "drawguess" ? "draw"
    : r.game === "tetris" ? "tetris"
    : r.game === "doudizhu" ? "doudizhu"
    : r.game === "snake" ? "snake"
    : r.game === "codenames" ? "codenames"
    : r.game === "hockey" ? "hockey"
    : r.game === "reversi" ? "reversi"
    : r.game === "mines" ? "mines"
    : r.game === "battleship" ? "battleship"
    : r.game === "yahtzee" ? "yahtzee"
    : r.game === "match3" ? "match3"
    : "gomoku");
  game.textContent = r.game === "uno" ? "UNO"
    : r.game === "ludo" ? "飞行棋"
    : r.game === "go" ? "围棋"
    : r.game === "chess" ? "中国象棋"
    : r.game === "drawguess" ? "你画我猜"
    : r.game === "tetris" ? "俄罗斯方块"
    : r.game === "doudizhu" ? "斗地主"
    : r.game === "snake" ? "贪吃蛇"
    : r.game === "codenames" ? "行动代号"
    : r.game === "hockey" ? "桌面冰球"
    : r.game === "reversi" ? "黑白棋"
    : r.game === "mines" ? "庄园排雷"
    : r.game === "battleship" ? "海战奇谋"
    : r.game === "yahtzee" ? "庄园十三骰"
    : r.game === "match3" ? "秘石连消"
    : "五子棋";

  const main = document.createElement("div");
  main.className = "room-main";
  const host = document.createElement("div");
  host.className = "room-host";
  host.textContent = (r.host_name || "匿名") + " 的房间";
  const meta = document.createElement("div");
  meta.className = "room-meta";
  const phase = PHASE_TEXT[r.phase] || "等待中";
  meta.textContent = `${phase} · ${r.player_count || 0}/${r.max_players || 2} 人 · 房间号 ${r.room_id}`;
  main.append(host, meta);

  const cta = document.createElement("span");
  cta.className = "room-cta";
  cta.textContent = r.phase === "playing" ? "观战" : "加入";

  row.append(game, main, cta);
  return row;
}

// ===== 首页游戏分类筛选 =====
const catTabs = document.getElementById("catTabs");
if (catTabs) {
  catTabs.addEventListener("click", (e) => {
    const btn = e.target.closest(".cat-tab");
    if (!btn) return;
    const cat = btn.dataset.cat || "all";
    catTabs.querySelectorAll(".cat-tab").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll("#gameGrid .game-card").forEach((card) => {
      card.classList.toggle("hidden", cat !== "all" && card.dataset.cat !== cat);
    });
  });
}

// 每 20 秒刷新一次房间列表，页面回到前台也刷新
loadRooms();
setInterval(() => { if (!document.hidden) loadRooms(); }, 20000);
// 排行榜里的"观战"必须在房间解散后立刻消失，单独 15 秒轮询一次
setInterval(() => { if (!document.hidden) loadLeaderboard(); }, 15000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { loadRooms(); loadLeaderboard(); pollInvitesOnce(); }
});

// ===== 首页提示：房间解散/失效后回到主页时告知原因 =====
function showHomeNotice(text) {
  let node = document.getElementById("homeToast");
  if (!node) {
    node = document.createElement("div");
    node.id = "homeToast";
    node.className = "home-toast";
    node.setAttribute("role", "status");
    document.body.appendChild(node);
  }
  node.textContent = text;
  node.classList.add("show");
  clearTimeout(showHomeNotice.timer);
  showHomeNotice.timer = setTimeout(() => node.classList.remove("show"), 4200);
}

(function readHomeNotice() {
  const params = new URLSearchParams(location.search);
  let text = "";
  if (params.get("closed")) text = "房间已解散，已回到主页";
  else if (params.get("gone")) text = "这个房间已经结束或不存在了";
  if (!text) return;
  showHomeNotice(text);
  // 去掉参数，刷新页面不会重复提示
  history.replaceState(null, "", location.pathname + location.hash);
})();

// 观战按钮：先确认房间还在，再跳转；已结束就当场提示并刷新榜单
lbEl.addEventListener("click", async (e) => {
  const link = e.target.closest(".lb-live-btn");
  if (!link) return;
  e.preventDefault();
  const room = new URL(link.href, location.href).searchParams.get("room") || "";
  try {
    const res = await fetch("/api/room/check?room=" + encodeURIComponent(room));
    if (res.status === 401) {
      location.href = "auth.html?next=" + encodeURIComponent(link.getAttribute("href") || (location.pathname + location.search));
      return;
    }
    const data = await res.json();
    if (data && data.exists) {
      location.href = link.href;
      return;
    }
  } catch (err) { /* 网络失败时按房间已结束处理 */ }
  showHomeNotice("这局已经结束了，观战入口已关闭");
  loadLeaderboard();
});

// ===== 一键快速匹配（M1.3）=====
const qmGameEl = document.getElementById("qmGame");
const qmStartBtn = document.getElementById("qmStartBtn");
const qmStatusEl = document.getElementById("qmStatus");
const qmTextEl = document.getElementById("qmText");
const qmFallbackBtn = document.getElementById("qmFallbackBtn");
const qmCancelBtn = document.getElementById("qmCancelBtn");
let qmTicket = "";
let qmGame = "";
let qmTimer = null;
let qmStartedAt = 0;
let qmPolling = false;

function stopQuickMatchUI() {
  if (qmTimer) { clearInterval(qmTimer); qmTimer = null; }
  qmPolling = false;
  qmTicket = "";
  if (qmStartBtn) { qmStartBtn.disabled = false; qmStartBtn.textContent = "快速开打"; }
  if (qmGameEl) qmGameEl.disabled = false;
  if (qmStatusEl) qmStatusEl.classList.add("hidden");
  if (qmFallbackBtn) qmFallbackBtn.classList.add("hidden");
}
window.addEventListener("pagehide", () => {
  if (qmTimer) { clearInterval(qmTimer); qmTimer = null; }
});

function goMatchedRoom(game, room) {
  stopQuickMatchUI();
  location.href = lbWatchPage(game) + "?room=" + encodeURIComponent(room);
}

async function startQuickMatch(game) {
  if (!currentUser) {
    location.href = "auth.html?next=" + encodeURIComponent("index.html?quick=" + encodeURIComponent(game));
    return;
  }
  stopQuickMatchUI();
  qmGame = game;
  qmStartedAt = Date.now();
  if (qmStartBtn) { qmStartBtn.disabled = true; qmStartBtn.textContent = "匹配中…"; }
  if (qmGameEl) qmGameEl.disabled = true;
  if (qmStatusEl) qmStatusEl.classList.remove("hidden");
  const label = (qmGameEl && qmGameEl.options[qmGameEl.selectedIndex]?.textContent) || game;
  if (qmTextEl) qmTextEl.textContent = `正在为「${label}」寻找对局…`;
  try {
    const res = await fetch("/api/match/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ game })
    });
    if (res.status === 401) {
      stopQuickMatchUI();
      location.href = "auth.html?next=" + encodeURIComponent("index.html?quick=" + encodeURIComponent(game));
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      stopQuickMatchUI();
      showHomeNotice(data.error || "匹配暂时不可用，请重试");
      return;
    }
    if (data.matched && data.room) {
      goMatchedRoom(data.game || game, data.room);
      return;
    }
    qmTicket = data.ticket || "";
    const updateWait = (queued, need) => {
      const sec = Math.max(0, Math.floor((Date.now() - qmStartedAt) / 1000));
      if (qmTextEl) qmTextEl.textContent = `排队中 · ${label}（${queued}/${need} 人 · ${sec}s）`;
      if (sec >= 10 && qmFallbackBtn) qmFallbackBtn.classList.remove("hidden");
    };
    updateWait(data.queued || 1, data.need || 2);
    qmTimer = setInterval(async () => {
      if (!qmTicket || document.hidden || qmPolling) return;
      qmPolling = true;
      try {
        const r = await fetch("/api/match/status?ticket=" + encodeURIComponent(qmTicket));
        const st = await r.json();
        if (st.matched && st.room) {
          goMatchedRoom(st.game || qmGame, st.room);
          return;
        }
        if (st.status === "expired") {
          stopQuickMatchUI();
          showHomeNotice("匹配队列已过期，请重新点击匹配");
          return;
        }
        updateWait(st.queued || 1, st.need || 2);
      } catch (e) { /* 忽略单次网络波动 */ }
      finally { qmPolling = false; }
    }, 1500);
  } catch (e) {
    stopQuickMatchUI();
    showHomeNotice("网络异常，匹配失败");
  }
}

if (qmStartBtn && qmGameEl) {
  qmStartBtn.addEventListener("click", () => startQuickMatch(qmGameEl.value));
}
if (qmCancelBtn) {
  qmCancelBtn.addEventListener("click", async () => {
    stopQuickMatchUI();
    try { await fetch("/api/match/cancel", { method: "POST" }); } catch (e) { /* 忽略 */ }
  });
}
if (qmFallbackBtn) {
  qmFallbackBtn.addEventListener("click", async () => {
    const game = qmGame || (qmGameEl && qmGameEl.value) || "snake";
    qmFallbackBtn.disabled = true;
    try {
      const res = await fetch("/api/match/fallback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ game })
      });
      const data = await res.json();
      if (res.ok && data.room) {
        goMatchedRoom(data.game || game, data.room);
        return;
      }
      showHomeNotice(data.error || "开房失败，请重试");
    } catch (e) {
      showHomeNotice("网络异常，开房失败");
    }
    qmFallbackBtn.disabled = false;
  });
}
function maybeAutoQuickMatch() {
  const params = new URLSearchParams(location.search);
  const q = params.get("quick");
  if (!q || !currentUser || !qmGameEl) return;
  if ([...qmGameEl.options].some((o) => o.value === q)) qmGameEl.value = q;
  history.replaceState(null, "", location.pathname + location.hash);
  startQuickMatch(qmGameEl.value);
}


// ===== M3.1 首页每日一题摘要 =====
async function loadHomeDaily() {
  const badge = document.getElementById("homeDailyBadge");
  const desc = document.getElementById("homeDailyDesc");
  if (!badge || !desc) return;
  try {
    const res = await fetch("/api/daily");
    if (!res.ok) return;
    const d = await res.json();
    const done = (d.quests || []).filter((q) => q.progress >= q.target).length;
    const pTitle = d.puzzle ? d.puzzle.title : "今日残局";
    badge.textContent = d.streak > 0 ? `全勤 ${d.streak} 天 · ${done}/3` : `任务 ${done}/3`;
    desc.textContent = `《${pTitle}》${d.solvedToday ? " · 已通关" : " · 去破局"}`;
  } catch (e) { /* 忽略 */ }
}

// ===== M3.3 首页好友动态 + 房内邀请浮条 =====
let invitePollTimer = null;
const dismissedInvites = new Set();

async function loadHomeFriends() {
  const panel = document.getElementById("friendsPanel");
  const reqBox = document.getElementById("friendRequests");
  const listBox = document.getElementById("friendsList");
  const hint = document.getElementById("friendsHint");
  if (!panel || !reqBox || !listBox) return;
  try {
    const res = await fetch("/api/friends");
    if (!res.ok) return;
    const d = await res.json();
    if (d.isGuest) return;
    const friends = d.friends || [];
    const incoming = d.incoming || [];
    if (!friends.length && !incoming.length) {
      panel.classList.add("hidden");
      return;
    }
    panel.classList.remove("hidden");
    if (hint) hint.textContent = `${friends.length} 位好友`;

    reqBox.textContent = "";
    for (const r of incoming) {
      const row = document.createElement("div");
      row.className = "friend-req-row";
      const txt = document.createElement("span");
      txt.textContent = `${r.displayName}#${r.uid} 申请加好友`;
      const okBtn = document.createElement("button");
      okBtn.type = "button";
      okBtn.className = "btn btn-small";
      okBtn.textContent = "同意";
      okBtn.onclick = async () => {
        await fetch("/api/friends/respond", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: r.uid, action: "accept" }) });
        loadHomeFriends();
      };
      const noBtn = document.createElement("button");
      noBtn.type = "button";
      noBtn.className = "btn btn-ghost btn-small";
      noBtn.textContent = "忽略";
      noBtn.onclick = async () => {
        await fetch("/api/friends/respond", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ uid: r.uid, action: "decline" }) });
        loadHomeFriends();
      };
      row.append(txt, okBtn, noBtn);
      reqBox.appendChild(row);
    }

    listBox.textContent = "";
    if (!friends.length) {
      const empty = document.createElement("p");
      empty.className = "rooms-empty";
      empty.textContent = "还没有好友，输入对方 UID 或在个人主页点击加好友";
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
        right.className = "friend-right";
        if (f.inGame && f.activeRoom) {
          const go = document.createElement("a");
          go.className = "lb-live-btn";
          go.href = lbWatchPage(f.activeGame) + "?room=" + encodeURIComponent(f.activeRoom);
          go.textContent = "● 对局中 · 进入";
          right.appendChild(go);
        } else {
          const st = document.createElement("span");
          st.className = "section-hint";
          st.textContent = "空闲";
          right.appendChild(st);
        }
        row.append(left, right);
        listBox.appendChild(row);
      }
    }
  } catch (e) { /* 忽略 */ }
}

function showInviteToast(inv) {
  if (!inv || dismissedInvites.has(inv.id)) return;
  let bar = document.getElementById("inviteToastBar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "inviteToastBar";
    bar.className = "invite-toast";
    bar.setAttribute("role", "status");
    document.body.appendChild(bar);
  }
  bar.textContent = "";
  const txt = document.createElement("span");
  txt.textContent = `好友 ${inv.fromName} 邀请你加入 ${inv.roomId} 房`;
  const join = document.createElement("a");
  join.className = "btn btn-small";
  join.href = lbWatchPage(inv.game) + "?room=" + encodeURIComponent(inv.roomId);
  join.textContent = "立即加入";
  join.addEventListener("click", () => {
    fetch("/api/invites/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: inv.id }) }).catch(() => {});
  });
  const close = document.createElement("button");
  close.type = "button";
  close.className = "btn btn-ghost btn-small";
  close.textContent = "稍后";
  close.onclick = () => {
    dismissedInvites.add(inv.id);
    bar.remove();
    fetch("/api/invites/dismiss", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: inv.id }) }).catch(() => {});
  };
  bar.append(txt, join, close);
}

async function pollInvitesOnce() {
  if (document.hidden || !currentUser || currentUser.isGuest) return;
  try {
    const res = await fetch("/api/invites/poll");
    if (!res.ok) return;
    const d = await res.json();
    if (Array.isArray(d.invites) && d.invites.length) {
      showInviteToast(d.invites[0]);
    }
  } catch (e) { /* 忽略 */ }
}

function startInvitePoll() {
  if (invitePollTimer) return;
  pollInvitesOnce();
  invitePollTimer = setInterval(pollInvitesOnce, 25000);
}

// ===== M5 首页「今日庄园线索签」趣味占卜 =====
const MANOR_FORTUNES = [
  { seal: "上上签", title: "烛影先机", luck: "宜：先手抢攻 · 忌：犹豫不决", text: "今夜庄园雾散月明，直觉敏锐，适合在词盘推理与快棋里一击制胜。", game: "行动代号", href: "codenames.html" },
  { seal: "奇谋签", title: "楚河暗渡", luck: "宜：弃子谋势 · 忌：贪吃边卒", text: "暗流涌动的一日，布局阶段多算两步，中盘自有卧槽绝杀之机。", game: "中国象棋", href: "chess.html" },
  { seal: "疾风签", title: "霓虹破门", luck: "宜：高速反击 · 忌：死守底线", text: "手速与节奏双双在线，挑一场 60fps 冰球高速碰撞酣畅淋漓。", game: "霓虹桌面冰球", href: "hockey.html" },
  { seal: "鸿运签", title: "连掷双六", luck: "宜：果断出击 · 忌：龟缩营地", text: "今日骰运高涨，航路顺畅无阻，大运直达地道近在咫尺。", game: "老北京飞行棋", href: "ludo.html" },
  { seal: "慧眼签", title: "纹枰收官", luck: "宜：以静制动 · 忌：无理强杀", text: "心境沉稳如古井，适合在黑白纹枰间慢慢铺陈厚势，稳步收官。", game: "围棋", href: "go-online.html" },
  { seal: "狂宴签", title: "王炸定音", luck: "宜：敢叫敢抢 · 忌：拆散连牌", text: "牌桌气场全开，关键时刻保留底牌炸弹，反手一击便能锁定春天。", game: "斗地主", href: "doudizhu.html" },
  { seal: "破阵签", title: "四消清场", luck: "宜：预留右井 · 忌：盲目堆高", text: "空间感绝佳的一天，耐心码齐四层深井，一记长条打出华丽清屏。", game: "俄罗斯方块", href: "tetris.html" },
  { seal: "灵犀签", title: "一笔传神", luck: "宜：抓大放小 · 忌：纠结细节", text: "灵感如泉涌，寥寥几笔便能让全场秒懂，正是派对高光时刻。", game: "你画我猜", href: "draw.html" },
  { seal: "孤狼签", title: "金果长蛇", luck: "宜：借势截杀 · 忌：贪吃贴壁", text: "十二人混战正酣，灵巧绕尾抢食金果，笑到最后方显猎手本色。", game: "12 人贪吃蛇", href: "snake.html" },
  { seal: "妙手签", title: "反转制胜", luck: "宜：留存变色 · 忌：忘喊 UNO", text: "牌局瞬息万变，留一张万能牌掌控节奏，终盘一举清光手牌。", game: "UNO", href: "uno.html" },
  { seal: "连珠签", title: "天元活四", luck: "宜：占尽中腹 · 忌：只守不攻", text: "落子干脆利落，先占天元要津，四三杀机便在谈笑间悄然成型。", game: "五子棋", href: "multiplayer.html" },
  { seal: "逆转签", title: "四角乾坤", luck: "宜：让子夺角 · 忌：贪多露边", text: "黑白棋终盘藏奇变，前期少翻保行动力，一手落角翻盘定胜局。", game: "黑白棋", href: "reversi.html" },
  { seal: "神算签", title: "抽丝排雷", luck: "宜：先标必雷 · 忌：心浮盲点", text: "逻辑链条清晰如镜，借一键展开行云流水，率先清空整片庄园雷区。", game: "庄园排雷", href: "mines.html" },
  { seal: "声呐签", title: "迷雾齐射", luck: "宜：奇偶搜海 · 忌：扎堆布阵", text: "海面迷雾微散，一记精准跨射锁定敌舰中枢，连发齐射直沉旗舰。", game: "海战奇谋", href: "battleship.html" },
  { seal: "吉骰签", title: "五星连珠", luck: "宜：稳凑上区 · 忌：盲追孤顺", text: "五枚象牙骰落盘清脆，三次锁掷见好就收，上区奖励与五连星皆可期。", game: "庄园十三骰", href: "yahtzee.html" },
  { seal: "秘晶签", title: "棱镜共鸣", luck: "宜：先消底部 · 忌：忽略封印", text: "底部一换引发四重连锁，棱镜秘石耀世清屏，石化封印反手制敌。", game: "秘石连消", href: "match3.html" }
];

(() => {
  const seal = document.getElementById("fortuneSeal");
  const title = document.getElementById("fortuneTitle");
  const luck = document.getElementById("fortuneLuck");
  const text = document.getElementById("fortuneText");
  const go = document.getElementById("fortuneGo");
  const drawBtn = document.getElementById("fortuneDrawBtn");
  const box = document.getElementById("manorFortune");
  if (!seal || !title || !go) return;

  const d = new Date();
  let curIdx = (d.getFullYear() * 31 + (d.getMonth() + 1) * 13 + d.getDate()) % MANOR_FORTUNES.length;
  const applyFortune = (idx) => {
    const f = MANOR_FORTUNES[idx % MANOR_FORTUNES.length];
    seal.textContent = f.seal;
    title.textContent = "今日庄园签 · " + f.title;
    if (luck) luck.textContent = f.luck;
    if (text) text.textContent = f.text;
    go.href = f.href;
    go.textContent = "去玩" + f.game;
  };
  applyFortune(curIdx);
  if (drawBtn) {
    drawBtn.addEventListener("click", () => {
      curIdx = (curIdx + 1 + Math.floor(Math.random() * (MANOR_FORTUNES.length - 1))) % MANOR_FORTUNES.length;
      applyFortune(curIdx);
      if (box) {
        box.classList.remove("is-flipped");
        void box.offsetWidth;
        box.classList.add("is-flipped");
      }
      if (window.MiniArcadeSound) MiniArcadeSound.seat();
    });
  }
})();

// ===== 移动端底部直达栏激活态同步 =====
(() => {
  const tabs = [...document.querySelectorAll(".mobile-tabbar .m-tab[href^='#']")];
  if (!tabs.length) return;
  const setActive = (hash) => {
    const target = hash || "#games";
    tabs.forEach((t) => {
      const on = t.getAttribute("href") === target;
      t.classList.toggle("is-active", on);
      if (on) t.setAttribute("aria-current", "location");
      else t.removeAttribute("aria-current");
    });
  };
  tabs.forEach((t) => t.addEventListener("click", () => setActive(t.getAttribute("href"))));
  window.addEventListener("hashchange", () => setActive(location.hash));
  if (location.hash) setActive(location.hash);

  const sections = tabs
    .map((t) => ({ hash: t.getAttribute("href"), el: document.querySelector(t.getAttribute("href")) }))
    .filter((s) => s.el);
  if (sections.length && "IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => {
      const topMost = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (!topMost) return;
      const found = sections.find((s) => s.el === topMost.target);
      if (found) setActive(found.hash);
    }, { rootMargin: "-20% 0px -65% 0px", threshold: 0.05 });
    sections.forEach((s) => io.observe(s.el));
  }
})();
