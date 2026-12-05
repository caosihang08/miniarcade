// ===== T6 服务端实时胜率：前端只做展示，不做任何计算 =====
// 对局页：收到服务端的 odds 消息后，在状态栏下方显示一行小字「本步胜率变化 +X%/−X%」，
//         默认折叠（点「详情」才展开方法与耗时），设置里可以整条关掉，不挡棋盘操作。
// 回放页：按 game_id 拉整条时序画成折线，并标出当前步。
// 所有百分比都来自服务端 /api/odds 与 WS 的 odds 消息，前端不产生任何数字。
const MiniArcadeOdds = (() => {
  const PREF_KEY = "oddsBar";
  const NOTE = "轻量估算，不是真实胜率真值";
  const SVG_NS = "http://www.w3.org/2000/svg";
  const COLORS = ["#b51f2e", "#1f5eb5", "#1f8a5b", "#7b3fb5", "#e08a1e", "#0e7490"];

  let bar = null;
  let lineEl = null;
  let detailEl = null;
  let toggleBtn = null;
  let labels = {};
  let expanded = false;
  let last = null;

  function prefsOn() {
    try {
      const P = window.MiniArcadePrefs;
      return P ? P.get(PREF_KEY) !== false : true;
    } catch (e) {
      return true;
    }
  }

  function labelOf(seat) {
    return labels[String(seat)] || ("座位 " + seat);
  }

  function fmtPct(p) {
    const v = Math.round((Number(p) || 0) * 1000) / 10;
    return v.toFixed(1) + "%";
  }

  function fmtDelta(d) {
    const v = Math.round((Number(d) || 0) * 1000) / 10;
    if (v > 0) return "+" + v.toFixed(1) + "%";
    if (v < 0) return "−" + Math.abs(v).toFixed(1) + "%";
    return "±0.0%";
  }

  function ensureBar() {
    if (bar) return bar;
    const host = document.getElementById("notice") || document.getElementById("status");
    bar = document.createElement("div");
    bar.className = "odds-bar hidden";
    bar.setAttribute("aria-live", "polite");

    const row = document.createElement("div");
    row.className = "odds-bar-line";
    lineEl = document.createElement("span");
    lineEl.className = "odds-bar-text";
    toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "odds-bar-toggle";
    toggleBtn.textContent = "详情";
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.addEventListener("click", () => {
      expanded = !expanded;
      toggleBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
      render();
    });
    row.append(lineEl, toggleBtn);

    detailEl = document.createElement("div");
    detailEl.className = "odds-bar-detail hidden";
    bar.append(row, detailEl);

    if (host && host.parentNode) host.parentNode.insertBefore(bar, host.nextSibling);
    else document.body.appendChild(bar);
    return bar;
  }

  function render() {
    if (!bar) return;
    if (!prefsOn() || !last) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    const seats = Array.isArray(last.seats) ? last.seats : [];
    const parts = seats.map((s) => labelOf(s.seat) + " " + fmtDelta(s.delta));
    lineEl.textContent = "本步胜率变化：" + (parts.join(" · ") || "—") + "（估算）";
    detailEl.classList.toggle("hidden", !expanded);
    if (expanded) {
      const cur = seats.map((s) => labelOf(s.seat) + " " + fmtPct(s.winProb)).join(" · ");
      detailEl.textContent = "第 " + last.ply + " 步 · 当前 " + cur
        + " · 方法 " + (last.method || "—") + (last.degraded ? "（已降级）" : "")
        + " · 耗时 " + (last.computeMs === undefined ? "—" : last.computeMs) + "ms · " + NOTE;
    }
  }

  // 对局页：WS 收到 { type: "odds", ply, method, seats:[{seat, winProb, delta}] } 时调用
  function onMessage(msg) {
    if (!msg || msg.type !== "odds") return;
    last = msg;
    ensureBar();
    render();
  }

  // 新一局开始时清掉上一局的那行字
  function reset() {
    last = null;
    if (bar) bar.classList.add("hidden");
  }

  function setLabels(map) {
    labels = map || {};
  }

  // 回放页：rows = [{ ply, seat, win_prob, delta, method, compute_ms }]
  // 折线只画一次，之后每一步只移动竖线与说明文字，播放时不会卡顿。
  function mountCurve(host, rows) {
    if (!host) return null;
    host.textContent = "";
    if (!Array.isArray(rows) || !rows.length) {
      host.classList.add("hidden");
      return null;
    }
    host.classList.remove("hidden");

    const seats = [...new Set(rows.map((r) => Number(r.seat)))].sort((a, b) => a - b);
    const maxPly = Math.max(1, ...rows.map((r) => Number(r.ply) || 0));
    const W = 100;
    const H = 40;
    const xOf = (ply) => 2 + (Math.max(0, Math.min(maxPly, Number(ply) || 0)) / maxPly) * (W - 4);
    const yOf = (p) => 2 + (1 - Math.max(0, Math.min(1, Number(p) || 0))) * (H - 4);

    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("class", "odds-curve-svg");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "服务端估算胜率曲线");

    const mid = document.createElementNS(SVG_NS, "line");
    mid.setAttribute("x1", "0");
    mid.setAttribute("x2", String(W));
    mid.setAttribute("y1", String(yOf(0.5)));
    mid.setAttribute("y2", String(yOf(0.5)));
    mid.setAttribute("class", "odds-curve-mid");
    svg.appendChild(mid);

    seats.forEach((seat, i) => {
      const pts = rows
        .filter((r) => Number(r.seat) === seat)
        .map((r) => xOf(r.ply).toFixed(2) + "," + yOf(r.win_prob).toFixed(2));
      if (pts.length < 2) return;
      const poly = document.createElementNS(SVG_NS, "polyline");
      poly.setAttribute("points", pts.join(" "));
      poly.setAttribute("fill", "none");
      poly.setAttribute("stroke", COLORS[i % COLORS.length]);
      poly.setAttribute("stroke-width", "1.6");
      poly.setAttribute("vector-effect", "non-scaling-stroke");
      svg.appendChild(poly);
    });

    const marker = document.createElementNS(SVG_NS, "line");
    marker.setAttribute("y1", "0");
    marker.setAttribute("y2", String(H));
    marker.setAttribute("class", "odds-curve-marker");
    svg.appendChild(marker);

    const caption = document.createElement("p");
    caption.className = "odds-curve-caption";
    host.append(svg, caption);

    const byPly = new Map();
    for (const r of rows) {
      const k = Number(r.ply) || 0;
      if (!byPly.has(k)) byPly.set(k, []);
      byPly.get(k).push(r);
    }

    return {
      rows,
      setStep(step) {
        const s = Number(step) || 0;
        marker.setAttribute("x1", xOf(s).toFixed(2));
        marker.setAttribute("x2", xOf(s).toFixed(2));
        const at = byPly.get(s) || [];
        caption.textContent = at.length
          ? "第 " + s + " 步：" + at.map((r) => labelOf(r.seat) + " " + fmtPct(r.win_prob)
            + "（" + fmtDelta(r.delta) + "）").join(" · ") + " · " + NOTE
          : "第 " + s + " 步：这一步没有胜率记录";
      }
    };
  }

  try {
    if (window.MiniArcadePrefs && MiniArcadePrefs.subscribe) {
      MiniArcadePrefs.subscribe((key) => {
        if (key === PREF_KEY || key === "*") render();
      });
    }
  } catch (e) { /* 设置模块没加载时按默认开启 */ }

  return {
    PREF_KEY, NOTE, onMessage, reset, setLabels, render, mountCurve,
    isEnabled: prefsOn, fmtPct, fmtDelta
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供各页面脚本使用
window.MiniArcadeOdds = MiniArcadeOdds;
