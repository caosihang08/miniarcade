// 站长健康与性能遥测看板（M2.3 · 全量走 textContent，零 innerHTML）
const adminStatus = document.getElementById("adminStatus");
const adminTotals = document.getElementById("adminTotals");
const adminTableWrap = document.getElementById("adminTableWrap");
const adminRefreshBtn = document.getElementById("adminRefreshBtn");

function mk(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = String(text);
  return n;
}

async function loadHealth() {
  if (adminStatus) adminStatus.textContent = "正在加载健康指标…";
  try {
    const res = await fetch("/api/admin/health");
    if (res.status === 401) {
      adminStatus.textContent = "请先登录后再访问站长看板。";
      return;
    }
    if (res.status === 403) {
      adminStatus.textContent = "无访问权限：请在 Cloudflare Secret 配置 ADMIN_UIDS 为站长 UID。";
      return;
    }
    const data = await res.json();
    if (!res.ok) {
      adminStatus.textContent = data.error || "加载失败";
      return;
    }
    adminStatus.textContent = `最近更新：${new Date(data.now || Date.now()).toLocaleString()}`;
    const t = data.totals || {};
    adminTotals.textContent = "";
    for (const [label, val] of [
      ["正式用户", t.users || 0],
      ["临时游客", t.guests || 0],
      ["累计对局", t.games || 0],
      ["活跃房间", t.rooms || 0]
    ]) {
      const card = mk("div", "admin-stat-card");
      card.append(mk("span", "admin-stat-label", label), mk("b", "admin-stat-val", val));
      adminTotals.appendChild(card);
    }
    adminTotals.classList.remove("hidden");

    const rows = Array.isArray(data.metrics) ? data.metrics : [];
    adminTableWrap.textContent = "";
    if (!rows.length) {
      adminTableWrap.appendChild(mk("p", "rooms-empty", "近 14 天暂无遥测样本。"));
    } else {
      const table = mk("table", "lb-table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const col of ["日期", "游戏", "样本", "均值 RTT", "峰值 RTT", "P95 峰值", "掉帧", "重连", "JS 报错"]) {
        htr.appendChild(mk("th", null, col));
      }
      thead.appendChild(htr);
      const tbody = document.createElement("tbody");
      for (const r of rows) {
        const tr = document.createElement("tr");
        for (const v of [
          r.day, r.game, r.samples, `${r.avgRtt}ms`, `${r.maxRtt}ms`, `${r.maxP95}ms`,
          r.fpsDrops, r.reconnects, r.jsErrors
        ]) {
          tr.appendChild(mk("td", null, v));
        }
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      adminTableWrap.appendChild(table);
    }
    adminTableWrap.classList.remove("hidden");
  } catch (e) {
    if (adminStatus) adminStatus.textContent = "网络错误，无法加载看板";
  }
}

if (adminRefreshBtn) adminRefreshBtn.addEventListener("click", loadHealth);
loadHealth();
