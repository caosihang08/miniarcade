// ===== 首页：加载排行榜 =====
const lbEl = document.getElementById("leaderboard");

async function loadLeaderboard() {
  try {
    const res = await fetch("/api/leaderboard");
    const data = await res.json();

    if (!Array.isArray(data) || data.length === 0) {
      lbEl.innerHTML = '<p class="lb-empty">还没有战绩，去联机五子棋赢一局吧</p>';
      return;
    }

    let html = '<table class="lb-table"><thead><tr>' +
      '<th class="lb-rank">排名</th><th>玩家</th><th>胜</th><th>负</th><th>胜率</th>' +
      '</tr></thead><tbody>';

    data.forEach((p, i) => {
      const total = p.wins + p.losses;
      const rate = total > 0 ? Math.round(p.wins / total * 100) : 0;
      const rankClass = i === 0 ? "lb-first" : i === 1 ? "lb-second" : i === 2 ? "lb-third" : "";
      html += `<tr>
        <td class="lb-rank ${rankClass}">${i + 1}</td>
        <td>${escapeHtml(p.name)}</td>
        <td class="lb-win">${p.wins}</td>
        <td class="lb-loss">${p.losses}</td>
        <td>${rate}%</td>
      </tr>`;
    });

    html += "</tbody></table>";
    lbEl.innerHTML = html;
  } catch (e) {
    lbEl.innerHTML = '<p class="lb-empty">排行榜加载失败，请刷新重试</p>';
  }
}

// 简单的 HTML 转义，防止昵称里的特殊字符破坏页面
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[c]));
}

loadLeaderboard();
