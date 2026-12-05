// ===== T3 AI 复盘教练：前端只做展示，不产生任何数字 =====
// 报告全部来自服务端 /api/review（预计算 + 缓存），这里只负责把关键手列表、
// 双方优劣区间与一句总结渲染出来，并让"当前步"高亮——面板只渲染一次，
// 播放时每一步只切换一个 class，回放不会卡顿。
const MiniArcadeReview = (() => {
  const NOTE = "轻量估算，不是真实胜率真值";

  function mk(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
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

  function stepText(from, to) {
    const a = Number(from) || 0;
    const b = Number(to) || 0;
    if (a === 0 && b === 0) return "开局";
    if (a === b) return `第 ${a} 步`;
    return `第 ${a === 0 ? "开局" : a}–${b} 步`;
  }

  function evidenceText(key) {
    const ev = key.evidence || {};
    const bits = [];
    if (ev.winBefore !== null && ev.winBefore !== undefined
      && ev.winAfter !== null && ev.winAfter !== undefined) {
      bits.push(`T6 估算胜率 ${fmtPct(ev.winBefore)} → ${fmtPct(ev.winAfter)}`
        + `（Δ ${fmtDelta(ev.delta)}，方法 ${ev.method || "—"}${ev.degraded ? "，已降级" : ""}）`);
    } else {
      bits.push("这一步没有 T6 胜率记录");
    }
    if (key.ai) {
      bits.push(`AI 首选 ${key.ai.aiLabel}${key.ai.same ? "（与实际一致）" : ""}`
        + `（${key.ai.aiSource || "AI 只读调用"}，难度 ${key.ai.aiLevel || "—"}）`);
    }
    const types = (ev.events || []).map((e) => e.type).filter(Boolean);
    if (types.length) bits.push("T0 事件：" + [...new Set(types)].join(" / "));
    return bits.join(" · ");
  }

  // report = /api/review 的响应体；onJump(ply) 由回放页提供（点关键手跳到那一步）
  function mount(host, report, opts = {}) {
    if (!host) return null;
    host.textContent = "";
    if (!report || typeof report !== "object") {
      host.classList.add("hidden");
      return null;
    }
    host.classList.remove("hidden");

    const head = mk("div", "review-head");
    head.appendChild(mk("h2", "review-title", "AI 复盘教练"));
    const keys = Array.isArray(report.keys) ? report.keys : [];
    const meta = mk("p", "review-meta");
    if (report.status === "unsupported") {
      meta.textContent = "暂不支持";
    } else if (!keys.length) {
      meta.textContent = "这局暂无关键手";
    } else {
      meta.textContent = `评估 ${report.evaluated} 个关键手（上限 ${report.maxKeyMoves} 个）`
        + ` · AI 只读调用 ${report.aiCalls} 次`
        + (report.truncated ? " · 因 AI 预算用尽提前收尾" : "")
        + (report.cached ? " · 读取缓存" : " · 本次生成");
    }
    head.appendChild(meta);
    host.appendChild(head);

    if (report.status === "unsupported") {
      host.appendChild(mk("p", "review-empty", `暂不支持：${report.reason || "这局没有可用于复盘的数据"}`));
      host.appendChild(mk("p", "review-note", `${report.note || NOTE} · ${report.aiNote || ""}`));
      return { setStep() {} };
    }
    if (!keys.length) {
      host.appendChild(mk("p", "review-empty", "这局暂无关键手"));
      host.appendChild(mk("p", "review-note",
        `${report.reason || "没有达到关键手阈值的步"} · ${report.note || NOTE}`));
      return { setStep() {} };
    }

    const list = mk("ol", "review-keys");
    const nodes = [];
    for (const key of keys) {
      const item = mk("li", "review-key");
      const btn = mk("button", "review-key-head");
      btn.type = "button";
      btn.textContent = `第 ${key.ply} 手 · ${key.seatName} · 实际 ${key.action}`;
      btn.addEventListener("click", () => {
        if (typeof opts.onJump === "function") opts.onJump(key.ply);
      });
      item.appendChild(btn);
      item.appendChild(mk("p", "review-key-comment", key.comment || ""));
      item.appendChild(mk("p", "review-key-evidence", "依据：" + evidenceText(key)));
      list.appendChild(item);
      nodes.push({ ply: Number(key.ply) || 0, node: item });
    }
    host.appendChild(list);

    const ranges = Array.isArray(report.ranges) ? report.ranges : [];
    if (ranges.length) {
      const box = mk("div", "review-ranges");
      box.appendChild(mk("h3", "review-sub", "双方优劣区间"));
      const ul = mk("ul", "review-range-list");
      for (const r of ranges) {
        ul.appendChild(mk("li", "review-range",
          `${stepText(r.from, r.to)}：${r.name}占优（估算均值 ${fmtPct(r.avg)}）`));
      }
      box.appendChild(ul);
      host.appendChild(box);
    }

    if (report.summary) host.appendChild(mk("p", "review-summary", report.summary));
    host.appendChild(mk("p", "review-note", `${report.note || NOTE} · ${report.aiNote || ""}`));

    let current = -1;
    return {
      setStep(step) {
        const s = Number(step) || 0;
        if (s === current) return;
        current = s;
        for (const n of nodes) n.node.classList.toggle("is-current", n.ply === s);
      }
    };
  }

  return { mount, NOTE, fmtPct, fmtDelta, evidenceText };
})();

// 顶层 const 不会成为 window 属性，显式挂载供各页面脚本使用
window.MiniArcadeReview = MiniArcadeReview;
