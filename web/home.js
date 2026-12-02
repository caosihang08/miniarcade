// ===== 首页：账号状态 + 排行榜 =====
const lbEl = document.getElementById("leaderboard");
const accountBar = document.getElementById("accountBar");

// 账号状态与游戏入口拦截（强制登录）
async function initAccount() {
  try {
    const res = await fetch("/api/me");
    const data = await res.json();
    if (data.user) {
      accountBar.innerHTML = '<a class="link-btn" href="profile.html">个人主页</a><span>你好，<b id="acctName"></b></span><button id="logoutBtn" class="link-btn">退出</button>';
      document.getElementById("acctName").textContent = data.user.displayName;
      document.getElementById("logoutBtn").addEventListener("click", async () => {
        await fetch("/api/logout", { method: "POST" });
        location.reload();
      });
    } else {
      accountBar.innerHTML = '<span>未登录</span><a class="link-btn" href="auth.html">登录 / 注册</a>';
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

async function loadLeaderboard() {
  try {
    const res = await fetch("/api/leaderboard");
    const data = await res.json();

    if (!Array.isArray(data) || data.length === 0) {
      lbEl.innerHTML = '<p class="lb-empty">还没有战绩，去联机五子棋赢一局吧</p>';
      return;
    }

    let html = '<table class="lb-table"><thead><tr>' +
      '<th class="lb-rank">排名</th><th>玩家</th><th>胜</th><th>负</th><th>平</th><th>胜率</th>' +
      '</tr></thead><tbody>';

    data.forEach((p, i) => {
      const total = p.wins + p.losses + (p.draws || 0);
      const rate = total > 0 ? Math.round(p.wins / total * 100) : 0;
      const rankClass = i === 0 ? "lb-first" : i === 1 ? "lb-second" : i === 2 ? "lb-third" : "";
      // 昵称#UID：重名玩家也能区分
      const label = p.uid ? `${escapeHtml(p.name)}<span class="lb-uid">#${escapeHtml(p.uid)}</span>` : escapeHtml(p.name);
      html += `<tr>
        <td class="lb-rank ${rankClass}">${i + 1}</td>
        <td>${label}</td>
        <td class="lb-win">${p.wins}</td>
        <td class="lb-loss">${p.losses}</td>
        <td>${p.draws || 0}</td>
        <td>${rate}%</td>
      </tr>`;
    });

    html += "</tbody></table>";
    lbEl.innerHTML = html;
  } catch (e) {
    lbEl.innerHTML = '<p class="lb-empty">排行榜加载失败，请刷新重试</p>';
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

initAccount();
loadLeaderboard();
