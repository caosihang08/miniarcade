// T2 周赛制前端：首页「本周赛事」入口 + 周榜 / 往期周榜。
// 只展示服务端给的数字：主题、周 ID、剩余时间、名次、分数全部来自 /api/seasons，
// 这里不产生任何分数、不判定任何胜负、不上报任何成绩；换周由服务端计算。
// 同源脚本、无框架、无内联脚本；所有用户数据都走 textContent，不拼 HTML。
(function () {
  const section = document.getElementById("seasonSection");
  if (!section) return;

  const el = (id) => document.getElementById(id);
  const titleEl = el("seasonTitle");
  const descEl = el("seasonDesc");
  const ruleEl = el("seasonRule");
  const meEl = el("seasonMe");
  const countdownEl = el("seasonCountdown");
  const goEl = el("seasonGo");
  const toggleEl = el("seasonToggle");
  const boardEl = el("seasonBoard");
  const listEl = el("seasonList");
  const hintEl = el("seasonBoardHint");
  const weekEl = el("seasonWeek");
  const backEl = el("seasonBack");

  let current = null;      // 本周数据
  let viewing = null;      // 正在看的周（null = 本周）
  let lastData = null;     // 最近渲染的榜单数据（设置变更时直接重绘，不发网络请求）
  let deadline = 0;        // 本地倒计时终点（performance.now 基准，只用于显示）
  let tickTimer = 0;
  let rolloverTimer = 0;
  let rolloverRetries = 0;
  let lastWeekId = "";
  let reqSeq = 0;

  const showUid = () => !window.MiniArcadeSettings || MiniArcadeSettings.get("showUid");

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  // 剩余时间：按服务端给的 remaining_ms 递减显示；到点后按退避间隔重试拉取，防止 0ms 紧循环打爆接口
  function renderCountdown() {
    if (!current || !countdownEl || document.hidden) return;
    const left = Math.max(0, deadline - performance.now());
    const totalMin = Math.floor(left / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    countdownEl.textContent = current.ended
      ? "本周赛事已结束"
      : `剩余 ${days} 天 ${pad(hours)} 小时 ${pad(mins)} 分`;
    if (left <= 0 && !current.ended) {
      clearInterval(tickTimer);
      tickTimer = 0;
      if (!rolloverTimer && rolloverRetries < 3) {
        const delays = [2000, 5000, 15000];
        const waitMs = delays[rolloverRetries] || 15000;
        rolloverRetries += 1;
        rolloverTimer = setTimeout(() => {
          rolloverTimer = 0;
          load(null);
        }, waitMs);
      }
    }
  }

  function renderMe(data) {
    if (!meEl) return;
    const me = data && data.me;
    const unit = (data && data.theme && data.theme.unit) || "";
    if (!me) {
      meEl.textContent = "登录后可以看到自己的名次";
      return;
    }
    if (!me.onBoard) {
      meEl.textContent = `我的名次：未上榜（本周还没有得分）`;
      return;
    }
    meEl.textContent = `我的名次：第 ${me.rank} 名 · ${me.score} ${unit}`;
  }

  function renderTheme(data) {
    const t = (data && data.theme) || {};
    if (titleEl) titleEl.textContent = t.title || "本周赛事";
    if (descEl) descEl.textContent = t.desc || "";
    if (ruleEl) ruleEl.textContent = t.rule ? `计分口径：${t.rule}` : "";
    if (goEl) {
      const page = t.page || "";
      goEl.classList.toggle("hidden", !page);
      // 未登录时联机页会被拦回登录页：直接给登录入口，带上 next
      goEl.href = data && data.me === null
        ? `auth.html?next=${encodeURIComponent(page)}`
        : page;
    }
  }

  function boardRow(row, unit) {
    const li = document.createElement("li");
    li.className = "season-row";
    const rank = document.createElement("span");
    rank.className = "season-rank" + (row.rank <= 3 ? ` season-rank-${row.rank}` : "");
    rank.textContent = String(row.rank);
    const name = document.createElement("span");
    name.className = "season-name";
    name.textContent = String(row.name || "玩家");
    if (row.uid && showUid()) {
      const uid = document.createElement("span");
      uid.className = "season-uid";
      uid.textContent = "#" + row.uid;
      name.appendChild(uid);
    }
    const score = document.createElement("span");
    score.className = "season-score";
    score.textContent = `${row.score} ${unit}`;
    li.append(rank, name, score);
    return li;
  }

  function renderBoard(data) {
    if (!listEl || !hintEl) return;
    const unit = (data && data.theme && data.theme.unit) || "";
    const board = (data && data.board) || [];
    listEl.replaceChildren();
    if (!board.length) {
      const li = document.createElement("li");
      li.className = "season-row season-empty";
      li.textContent = data && data.current
        ? "本周还没有人得分，去开一局吧"
        : "这一期没有人在榜上";
      listEl.appendChild(li);
    } else {
      for (const row of board) listEl.appendChild(boardRow(row, unit));
    }
    const total = Number(data && data.total) || 0;
    hintEl.textContent = `${data.week_id} · 共 ${total} 人上榜` + (data.current ? "（本周）" : "（往期）");
    if (backEl) backEl.classList.toggle("hidden", !!(data && data.current));
  }

  function renderHistory(base, selected) {
    if (!weekEl || !base) return;
    const history = base.history || [];
    weekEl.replaceChildren();
    const now = document.createElement("option");
    now.value = "";
    now.textContent = `${base.week_id}（本周）`;
    weekEl.appendChild(now);
    for (const h of history) {
      if (!h.week_id || h.week_id === base.week_id) continue;
      const opt = document.createElement("option");
      opt.value = h.week_id;
      opt.textContent = h.week_id;
      weekEl.appendChild(opt);
    }
    weekEl.value = selected || "";
  }

  async function load(week) {
    const reqId = ++reqSeq;
    try {
      const url = "/api/seasons" + (week ? `?week=${encodeURIComponent(week)}` : "");
      const res = await fetch(url, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (reqId !== reqSeq) return;   // 期间又发起了新的请求：这份响应已过期
      viewing = week || null;
      if (!week) {
        if (data.week_id && data.week_id !== lastWeekId) {
          lastWeekId = data.week_id;
          rolloverRetries = 0;
        }
        current = data;
        deadline = performance.now() + Math.max(0, Number(data.remaining_ms) || 0);
        renderTheme(data);
        renderMe(data);
        renderCountdown();
        if (!tickTimer) tickTimer = setInterval(renderCountdown, 30000);
      }
      renderHistory(current || data, viewing);
      lastData = data;
      renderBoard(data);
      section.classList.remove("hidden");
    } catch (e) {
      if (reqId !== reqSeq) return;
      if (!week) {
        // 本周数据都拉不到：整块隐藏，不留一个空壳入口
        section.classList.add("hidden");
      } else if (hintEl) {
        hintEl.textContent = "这一期没有赛事记录，或周榜读取失败";
      }
    }
  }

  if (toggleEl && boardEl) {
    toggleEl.addEventListener("click", () => {
      const open = boardEl.classList.toggle("hidden") === false;
      toggleEl.setAttribute("aria-expanded", open ? "true" : "false");
      toggleEl.textContent = open ? "收起周榜" : "查看周榜";
    });
  }
  if (weekEl) {
    weekEl.addEventListener("change", () => load(weekEl.value || null));
  }
  if (backEl) {
    backEl.addEventListener("click", () => {
      if (weekEl) weekEl.value = "";
      load(null);
    });
  }

  if (window.MiniArcadeSettings && typeof MiniArcadeSettings.subscribe === "function") {
    MiniArcadeSettings.subscribe((key) => {
      if ((key === "showUid" || key === "*") && lastData) renderBoard(lastData);
    });
  }

  load(null);
})();
