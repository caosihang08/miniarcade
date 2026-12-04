// ===== 首页：账号状态 + 排行榜 =====
const lbEl = document.getElementById("leaderboard");
const accountBar = document.getElementById("accountBar");

// 账号状态与游戏入口拦截（强制登录）
async function initAccount() {
  try {
    const res = await fetch("/api/me");
    const data = await res.json();
    if (data.user) {
      accountBar.innerHTML = '<span class="acct-dot"></span><span>你好，<b id="acctName"></b></span><button id="logoutBtn" class="acct-btn">退出</button>';
      document.getElementById("acctName").textContent = data.user.displayName;
      document.getElementById("logoutBtn").addEventListener("click", async () => {
        await fetch("/api/logout", { method: "POST" });
        location.reload();
      });
    } else {
      accountBar.innerHTML = '<span class="acct-dot off"></span><span>未登录</span><a class="acct-btn" href="auth.html">登录 / 注册</a>';
      // 联机版强制登录；单机版无需账号（胜场仍存本地）
      document.querySelectorAll(".game-card-link").forEach(link => {
        const target = link.getAttribute("href");
        if (target.indexOf("multiplayer") !== 0) return;
        link.addEventListener("click", (e) => {
          e.preventDefault();
          location.href = "auth.html?next=" + encodeURIComponent(target);
        });
      });
    }
  } catch (e) {
    accountBar.innerHTML = '<span>账号状态获取失败</span>';
  }
}

let currentGame = "gomoku";
let lastLbHtml = "";
let lbReqSeq = 0;   // 排行榜请求序号：只认最后一次请求的响应，避免切页签/轮询乱序覆盖

async function loadLeaderboard(game = currentGame) {
  currentGame = game;
  const reqId = ++lbReqSeq;
  try {
    const res = await fetch("/api/leaderboard?game=" + encodeURIComponent(game));
    const data = await res.json();
    // 期间又发起了新的请求（切了页签或轮询）：这份响应已经过期，直接丢弃
    if (reqId !== lbReqSeq) return;

    if (!Array.isArray(data) || data.length === 0) {
      // 空榜也要更新 lastLbHtml，否则切回有数据的项目时会被判定为"没变化"而不再渲染
      lastLbHtml = "";
      lbEl.innerHTML = `
        <div class="lb-empty">
          <span class="lb-empty-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
              stroke-linecap="round" stroke-linejoin="round">
              <path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3"/>
              <path d="M7 5H4v2a3 3 0 0 0 3 3"/><path d="M12 13v4"/><path d="M8.5 20h7"/>
            </svg>
          </span>
          <p class="lb-empty-title">这个项目还没有战绩</p>
          <p class="lb-empty-sub">开一局，赢下第一场就会出现在这里</p>
        </div>`;
      return;
    }

    let html = '<table class="lb-table"><thead><tr>' +
      '<th class="lb-rank">排名</th><th>玩家</th><th>积分</th><th>胜</th><th>负</th><th>平</th><th>胜率</th><th>对局</th>' +
      '</tr></thead><tbody>';

    data.forEach((p, i) => {
      const total = p.wins + p.losses + (p.draws || 0);
      const rate = total > 0 ? Math.round(p.wins / total * 100) : 0;
      const rankClass = i === 0 ? "lb-first" : i === 1 ? "lb-second" : i === 2 ? "lb-third" : "";
      // 昵称可点进主页；是否附带 #UID 由设置决定（重名玩家可手动打开）
      const showUid = !window.MiniArcadeSettings || MiniArcadeSettings.get("showUid");
      const label = p.uid
        ? `<a class="lb-name-link" href="profile.html?uid=${encodeURIComponent(p.uid)}">${escapeHtml(p.name)}${showUid ? `<span class="lb-uid">#${escapeHtml(p.uid)}</span>` : ""}</a>`
        : escapeHtml(p.name);
      // 正在对局：右侧给出"观战"入口，点进去实时看
      // 用本次响应的 game（而不是全局 currentGame），避免快速切页签时把观战链接指到别的游戏
      const watchPage = game === "uno" ? "uno.html" : game === "ludo" ? "ludo.html" : game === "go" ? "go-online.html" : "multiplayer.html";
      const live = p.active_room
        ? `<a class="lb-live-btn" href="${watchPage}?room=${encodeURIComponent(p.active_room)}"><span class="lb-live-dot"></span>观战</a>`
        : `<span class="lb-idle">—</span>`;
      html += `<tr>
        <td class="lb-rank ${rankClass}">${i + 1}</td>
        <td>${label}</td>
        <td class="lb-rating">${p.rating ?? 1000}</td>
        <td class="lb-win">${p.wins}</td>
        <td class="lb-loss">${p.losses}</td>
        <td>${p.draws || 0}</td>
        <td>${rate}%</td>
        <td>${live}</td>
      </tr>`;
    });

    html += "</tbody></table>";
    if (html !== lastLbHtml) {
      lastLbHtml = html;
      lbEl.innerHTML = html;
    }
  } catch (e) {
    if (reqId !== lbReqSeq) return;   // 过期请求的失败不该盖掉最新一次的结果
    // 失败时必须清掉渲染缓存：否则网络恢复后若榜单内容与失败前相同，
    // "内容没变就不重绘"的判断会让这句错误提示一直挂到数据真的变化为止
    lastLbHtml = "";
    lbEl.innerHTML = '<p class="lb-empty">排行榜加载失败，请刷新重试</p>';
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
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

// 设置变化后同步首页：UID 展示、新手横幅
if (window.MiniArcadeSettings) {
  MiniArcadeSettings.subscribe((key) => {
    if (key === "showUid" || key === "*") loadLeaderboard(currentGame);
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
      box.innerHTML = '<p class="rooms-empty">现在没有公开房间，创建一个等朋友来吧</p>';
      if (hint) hint.textContent = "";
      return;
    }
    if (hint) hint.textContent = `${list.length} 个公开房间`;
    box.innerHTML = "";
    for (const r of list) box.appendChild(roomRow(r));
  } catch (e) {
    box.innerHTML = '<p class="rooms-empty">房间列表加载失败，请刷新重试</p>';
  }
}

function roomRow(r) {
  const page = r.game === "uno" ? "uno.html" : r.game === "ludo" ? "ludo.html" : r.game === "go" ? "go-online.html" : "multiplayer.html";
  const row = document.createElement("a");
  row.className = "room-row";
  row.href = page + "?room=" + encodeURIComponent(r.room_id);

  const game = document.createElement("span");
  game.className = "room-game " + (r.game === "uno" ? "uno" : r.game === "ludo" ? "ludo" : r.game === "go" ? "go" : "gomoku");
  game.textContent = r.game === "uno" ? "UNO" : r.game === "ludo" ? "飞行棋" : r.game === "go" ? "围棋" : "五子棋";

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
  cta.textContent = r.phase === "playing" ? "观战 →" : "进入 →";

  row.append(game, main, cta);
  return row;
}

// 每 20 秒刷新一次房间列表，页面回到前台也刷新
loadRooms();
setInterval(loadRooms, 20000);
// 排行榜里的"观战"必须在房间解散后立刻消失，单独 15 秒轮询一次
setInterval(() => { if (!document.hidden) loadLeaderboard(); }, 15000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) { loadRooms(); loadLeaderboard(); }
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
    if (res.status === 401) { location.href = "/auth"; return; }
    const data = await res.json();
    if (data && data.exists) {
      location.href = link.href;
      return;
    }
  } catch (err) { /* 网络失败时按房间已结束处理 */ }
  showHomeNotice("这局已经结束了，观战入口已关闭");
  loadLeaderboard();
});
