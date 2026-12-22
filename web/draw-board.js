// ===== 你画我猜画板（Canvas 程序化绘制，不引外部库 / 不引外部素材）=====
// 约定：
//  1. 坐标一律归一化到 0–1，只同步「笔画事件」，不传图片；
//  2. 画者：本地即时绘制，并把笔画按 ≤120 点一批通过 onStroke 交给页面发给服务端；
//  3. 猜者 / 观战者：收到服务端广播的 stroke 事件后重放；断线重连用 strokes 快照整体重放；
//  4. 回放页复用同一个模块（interactive: false），按笔画事件流重演。
// 本文件不含任何用户文本渲染（不拼 HTML、不用 innerHTML），因此不存在 XSS 面。
const MiniArcadeDrawBoard = (() => {
  const REF_WIDTH = 800;        // 画笔粗细的参考画布宽度（CSS 像素），保证各端粗细比例一致
  const MAX_POINTS = 120;       // 单条笔画事件的点数上限（与 worker/draw-rules.js 的 MAX_POINTS_PER_EVENT 对齐）
  const FLUSH_MS = 30;          // 本地笔画分批发送间隔（30ms≈33包/秒，连贯且相对服务端 60 条上限留足近 2 倍余量）
  const MIN_WIDTH = 1;
  const MAX_WIDTH = 40;
  const DEFAULT_COLOR = "#1f2937";
  const DEFAULT_WIDTH = 4;
  const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

  function clamp01(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return null;
    if (v < 0) return 0;
    if (v > 1) return 1;
    return Math.round(v * 10000) / 10000;
  }

  // 归一化点列：[[x,y],...]；非法点直接丢弃（服务端同样会拒）
  function normPoints(points) {
    if (!Array.isArray(points)) return [];
    const out = [];
    for (const p of points) {
      let x = null;
      let y = null;
      if (Array.isArray(p)) { x = clamp01(p[0]); y = clamp01(p[1]); }
      else if (p && typeof p === "object") { x = clamp01(p.x); y = clamp01(p.y); }
      if (x === null || y === null) continue;
      out.push([x, y]);
    }
    return out;
  }

  function normColor(color) {
    const c = String(color == null ? "" : color);
    return COLOR_RE.test(c) ? c : DEFAULT_COLOR;
  }

  function normWidth(width) {
    const w = Math.round(Number(width));
    if (!Number.isFinite(w) || w <= 0) return DEFAULT_WIDTH;
    return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, w));
  }

  // opts: { interactive, onStroke(ev), color, width }
  function create(canvas, opts = {}) {
    if (!canvas || typeof canvas.getContext !== "function") return null;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;

    let interactive = !!opts.interactive;
    let tool = {
      mode: "draw",
      color: normColor(opts.color),
      width: normWidth(opts.width)
    };
    let log = [];          // 本回合已生效的笔画事件（尺寸变化后按它重画）
    let pending = [];      // 正在画、还没发出去的一批点
    let drawing = false;
    let last = null;
    let flushTimer = null;
    let cssW = 0;
    let cssH = 0;
    const onStroke = typeof opts.onStroke === "function" ? opts.onStroke : null;

    function deviceScale() {
      return cssW > 0 ? canvas.width / cssW : 1;
    }

    function paint(ev) {
      const op = String((ev && ev.op) || "");
      if (op === "clear") {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        return;
      }
      const pts = normPoints(ev && ev.points);
      if (!pts.length) return;
      const lineW = Math.max(1, (normWidth(ev && ev.width) / REF_WIDTH) * cssW * deviceScale());
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = lineW;
      if (op === "erase") {
        ctx.globalCompositeOperation = "destination-out";
        ctx.strokeStyle = "rgba(0,0,0,1)";
        ctx.fillStyle = "rgba(0,0,0,1)";
      } else {
        ctx.globalCompositeOperation = "source-over";
        const color = normColor(ev && ev.color);
        ctx.strokeStyle = color;
        ctx.fillStyle = color;
      }
      const X = (p) => p[0] * canvas.width;
      const Y = (p) => p[1] * canvas.height;
      ctx.beginPath();
      if (pts.length === 1) {
        ctx.arc(X(pts[0]), Y(pts[0]), lineW / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.moveTo(X(pts[0]), Y(pts[0]));
        for (let i = 1; i < pts.length; i++) ctx.lineTo(X(pts[i]), Y(pts[i]));
        ctx.stroke();
      }
      ctx.restore();
    }

    function redraw() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const ev of log) paint(ev);
    }

    function resize() {
      const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
      if (!rect) return false;
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      if (rect.width <= 0 || rect.height <= 0) return false;   // 面板还藏着，等下次再量
      const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
      const pxW = Math.round(w * dpr);
      const pxH = Math.round(h * dpr);
      if (w === cssW && h === cssH && canvas.width === pxW && canvas.height === pxH) return true;
      cssW = w;
      cssH = h;
      canvas.width = pxW;
      canvas.height = pxH;
      redraw();
      return true;
    }

    function flush() {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (!pending.length) return;
      const points = pending;
      pending = [];
      const ev = { op: tool.mode === "erase" ? "erase" : "draw", points, width: tool.width };
      if (ev.op === "draw") ev.color = tool.color;
      log.push(ev);
      if (onStroke) onStroke(ev);
    }

    function scheduleFlush() {
      if (flushTimer) return;
      flushTimer = setTimeout(() => { flushTimer = null; flush(); }, FLUSH_MS);
    }

    function pointOf(e) {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = clamp01((e.clientX - rect.left) / rect.width);
      const y = clamp01((e.clientY - rect.top) / rect.height);
      if (x === null || y === null) return null;
      return [x, y];
    }

    function onDown(e) {
      if (!interactive) return;
      if (e.button !== undefined && e.button !== 0) return;
      const p = pointOf(e);
      if (!p) return;
      e.preventDefault();
      drawing = true;
      last = p;
      pending = [p];
      paint({ op: tool.mode === "erase" ? "erase" : "draw", points: [p], color: tool.color, width: tool.width });
      if (canvas.setPointerCapture && e.pointerId !== undefined) {
        try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 某些浏览器不支持 */ }
      }
      scheduleFlush();
    }

    function onMove(e) {
      if (!interactive || !drawing) return;
      const p = pointOf(e);
      if (!p) return;
      e.preventDefault();
      if (last && last[0] === p[0] && last[1] === p[1]) return;
      const from = last || p;
      paint({ op: tool.mode === "erase" ? "erase" : "draw", points: [from, p], color: tool.color, width: tool.width });
      // 每批 30ms 刷新后衔接上一批终点，防止慢网/高速运笔时猜词端与回放出现线段断口
      if (pending.length === 0 && last) pending.push(last);
      pending.push(p);
      last = p;
      if (pending.length >= MAX_POINTS) flush();
      else scheduleFlush();
    }

    function onUp() {
      if (!drawing) return;
      drawing = false;
      last = null;
      flush();
    }

    function onLeave() {
      if (drawing) onUp();
    }

    // 应用一条服务端笔画事件（seq 去重由调用方负责）
    function applyEvent(ev) {
      if (!ev || typeof ev !== "object") return false;
      const op = String(ev.op || "");
      if (op === "clear") {
        log = [];
        paint({ op: "clear" });
        return true;
      }
      if (op !== "draw" && op !== "erase") return false;
      const points = normPoints(ev.points);
      if (!points.length) return false;
      const kept = { op, points, color: ev.color, width: ev.width };
      log.push(kept);
      paint(kept);
      return true;
    }

    canvas.addEventListener("pointerdown", onDown);
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onUp);
    canvas.addEventListener("pointerleave", onLeave);

    return {
      resize,
      // 清空画板与事件日志（换回合 / 快照重放前调用）
      reset() {
        pending = [];
        drawing = false;
        last = null;
        log = [];
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      },
      apply: applyEvent,
      // 断线重连：整体重放服务端补发的当前回合笔画序列
      replay(events) {
        log = [];
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        let n = 0;
        for (const ev of Array.isArray(events) ? events : []) {
          if (applyEvent(ev)) n++;
        }
        return n;
      },
      // 画者点「清空」：本地立即清空 + 通知页面发 {op:"clear"}
      clear() {
        pending = [];
        log = [];
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (onStroke) onStroke({ op: "clear", points: [] });
      },
      setInteractive(v) {
        interactive = !!v;
        if (!interactive) { drawing = false; last = null; pending = []; }
      },
      isInteractive() { return interactive; },
      setTool(next) {
        const t = next || {};
        tool = {
          mode: t.mode === "erase" ? "erase" : "draw",
          color: normColor(t.color !== undefined ? t.color : tool.color),
          width: normWidth(t.width !== undefined ? t.width : tool.width)
        };
        return { ...tool };
      },
      getTool() { return { ...tool }; },
      stats() {
        let points = 0;
        for (const ev of log) points += Array.isArray(ev.points) ? ev.points.length : 0;
        return { events: log.length, points, width: cssW, height: cssH, pending: pending.length };
      },
      destroy() {
        canvas.removeEventListener("pointerdown", onDown);
        canvas.removeEventListener("pointermove", onMove);
        canvas.removeEventListener("pointerup", onUp);
        canvas.removeEventListener("pointercancel", onUp);
        canvas.removeEventListener("pointerleave", onLeave);
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      }
    };
  }

  return {
    create,
    MAX_POINTS,
    REF_WIDTH,
    DEFAULT_COLOR,
    DEFAULT_WIDTH,
    MIN_WIDTH,
    MAX_WIDTH,
    clamp01,
    normPoints,
    normColor,
    normWidth
  };
})();

window.MiniArcadeDrawBoard = MiniArcadeDrawBoard;
