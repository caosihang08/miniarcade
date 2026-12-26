// M3.2 纯 Canvas 9:16 战绩海报生成器（零外部依赖、内置二维码编码器、支持深炭/暖纸双主题）
// 供回放页（replay.html）与对局结算一键导出高清 720×1280 竖版战绩卡，支持下载 PNG 与复制剪贴板。
const MiniArcadePoster = (() => {
  // ===== 轻量 QR 码编码器（Byte 模式，自动选 Version 2–5，EC Level L，标准可扫码，最多 106 字节）=====
  const QR_SPEC = {
    2: { size: 25, dataCw: 34, ecCw: 10, align: [18] },
    3: { size: 29, dataCw: 55, ecCw: 15, align: [22] },
    4: { size: 33, dataCw: 80, ecCw: 20, align: [26] },
    5: { size: 37, dataCw: 108, ecCw: 26, align: [30] }
  };
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
    }
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  })();
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

  function rsGenPoly(ecLen) {
    let p = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(p.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < p.length; j++) {
        next[j] ^= p[j];
        next[j + 1] ^= gfMul(p[j], factor);
      }
      p = next;
    }
    return p;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenPoly(ecLen);
    const out = new Uint8Array(data.length + ecLen);
    out.set(data);
    for (let i = 0; i < data.length; i++) {
      const coef = out[i];
      if (!coef) continue;
      for (let j = 1; j < gen.length; j++) {
        out[i + j] ^= gfMul(gen[j], coef);
      }
    }
    return out.slice(data.length);
  }

  function encodeQrMatrix(text) {
    const fallback = (typeof location !== "undefined" && location.origin && location.origin !== "null")
      ? location.origin
      : "MiniArcade";
    const bytes = new TextEncoder().encode(String(text || fallback));
    const ver = bytes.length <= 32 ? 2 : bytes.length <= 53 ? 3 : bytes.length <= 78 ? 4 : 5;
    const spec = QR_SPEC[ver];
    const trimmed = bytes.slice(0, spec.dataCw - 2);
    const bits = [];
    const pushBits = (val, n) => {
      for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(trimmed.length, 8);
    for (const b of trimmed) pushBits(b, 8);
    pushBits(0, Math.min(4, spec.dataCw * 8 - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);
    const data = new Uint8Array(spec.dataCw);
    for (let i = 0; i < bits.length / 8; i++) {
      let v = 0;
      for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
      data[i] = v;
    }
    const padBytes = [0xec, 0x11];
    for (let i = bits.length / 8, p = 0; i < spec.dataCw; i++, p++) data[i] = padBytes[p & 1];
    const ec = rsEncode(data, spec.ecCw);
    const all = new Uint8Array(data.length + ec.length);
    all.set(data);
    all.set(ec, data.length);

    const N = spec.size;
    const grid = Array.from({ length: N }, () => new Int8Array(N).fill(-1));
    const fixed = Array.from({ length: N }, () => new Uint8Array(N));

    const setMod = (r, c, v, isFixed) => {
      if (r < 0 || c < 0 || r >= N || c >= N) return;
      grid[r][c] = v ? 1 : 0;
      if (isFixed) fixed[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= N || c >= N) continue;
          const on = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
            && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setMod(r, c, on, true);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, N - 7);
    drawFinder(N - 7, 0);

    for (const a of spec.align) {
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const on = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setMod(a + dr, a + dc, on, true);
        }
      }
    }
    for (let i = 8; i < N - 8; i++) {
      setMod(6, i, (i & 1) === 0, true);
      setMod(i, 6, (i & 1) === 0, true);
    }
    setMod(N - 8, 8, 1, true);
    // 预留格式信息位（EC L + Mask 0 => 0x77c4）
    const fmt = 0x77c4;
    const fmtCoords1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
    ];
    const fmtCoords2 = [
      [N - 1, 8], [N - 2, 8], [N - 3, 8], [N - 4, 8], [N - 5, 8], [N - 6, 8], [N - 7, 8],
      [8, N - 8], [8, N - 7], [8, N - 6], [8, N - 5], [8, N - 4], [8, N - 3], [8, N - 2], [8, N - 1]
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> (14 - i)) & 1;
      setMod(fmtCoords1[i][0], fmtCoords1[i][1], bit, true);
      setMod(fmtCoords2[i][0], fmtCoords2[i][1], bit, true);
    }

    // 蛇形填充数据位 + Mask 0 ((r + c) % 2 === 0)
    let bitIdx = 0;
    const totalBits = all.length * 8;
    let up = true;
    for (let col = N - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < N; i++) {
        const r = up ? N - 1 - i : i;
        for (let dx = 0; dx < 2; dx++) {
          const c = col - dx;
          if (fixed[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (all[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          if (((r + c) & 1) === 0) bit ^= 1;
          grid[r][c] = bit;
        }
      }
      up = !up;
    }
    return grid;
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function wrapLines(ctx, text, maxW, maxLines) {
    const chars = [...String(text || "")];
    const lines = [];
    let cur = "";
    for (const ch of chars) {
      if (ch === "\n") {
        lines.push(cur);
        cur = "";
        if (lines.length >= maxLines) break;
        continue;
      }
      if (ctx.measureText(cur + ch).width > maxW && cur) {
        lines.push(cur);
        cur = ch;
        if (lines.length >= maxLines) break;
      } else {
        cur += ch;
      }
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    return lines;
  }

  function drawMiniSnapshot(ctx, x, y, w, h, snap, palette) {
    roundRect(ctx, x, y, w, h, 20);
    ctx.fillStyle = palette.panel;
    ctx.fill();
    ctx.strokeStyle = palette.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    if (snap && snap.canvas) {
      const pad = 20;
      const bw = w - pad * 2;
      const bh = h - pad * 2;
      const ratio = Math.min(bw / snap.canvas.width, bh / snap.canvas.height);
      const dw = snap.canvas.width * ratio;
      const dh = snap.canvas.height * ratio;
      ctx.drawImage(snap.canvas, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
      return;
    }

    if (snap && snap.gomokuBoard) {
      const size = snap.gomokuBoard.length || 15;
      const side = Math.min(w, h) - 48;
      const ox = x + (w - side) / 2;
      const oy = y + (h - side) / 2;
      roundRect(ctx, ox - 12, oy - 12, side + 24, side + 24, 14);
      ctx.fillStyle = "#c99752";
      ctx.fill();
      const step = side / (size - 1);
      ctx.strokeStyle = "rgba(92,58,18,0.55)";
      ctx.lineWidth = 1.2;
      for (let i = 0; i < size; i++) {
        ctx.beginPath();
        ctx.moveTo(ox, oy + i * step);
        ctx.lineTo(ox + side, oy + i * step);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(ox + i * step, oy);
        ctx.lineTo(ox + i * step, oy + side);
        ctx.stroke();
      }
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const v = snap.gomokuBoard[r][c];
          if (!v) continue;
          ctx.beginPath();
          ctx.arc(ox + c * step, oy + r * step, step * 0.42, 0, Math.PI * 2);
          ctx.fillStyle = v === 1 ? "#18181b" : "#f7f5f0";
          ctx.fill();
          ctx.strokeStyle = v === 1 ? "#000" : "#b5aa99";
          ctx.lineWidth = 1;
          ctx.stroke();
        }
      }
      return;
    }

    if (snap && snap.battleshipShots) {
      const size = 8;
      const side = Math.min(w, h) - 48;
      const ox = x + (w - side) / 2;
      const oy = y + (h - side) / 2;
      roundRect(ctx, ox - 10, oy - 10, side + 20, side + 20, 14);
      ctx.fillStyle = "#102030";
      ctx.fill();
      const cell = side / size;
      ctx.strokeStyle = "rgba(130,175,215,0.28)";
      ctx.lineWidth = 1.1;
      for (let i = 0; i <= size; i++) {
        ctx.beginPath(); ctx.moveTo(ox, oy + i * cell); ctx.lineTo(ox + side, oy + i * cell); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(ox + i * cell, oy); ctx.lineTo(ox + i * cell, oy + side); ctx.stroke();
      }
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const v = snap.battleshipShots[r][c];
          if (!v) continue;
          const cx = ox + c * cell + cell / 2;
          const cy = oy + r * cell + cell / 2;
          ctx.beginPath();
          ctx.arc(cx, cy, cell * (v === 1 ? 0.16 : 0.34), 0, Math.PI * 2);
          ctx.fillStyle = v === 1 ? "#7cb0d8" : v === 2 ? "#cf3f38" : "#e0b25c";
          ctx.fill();
        }
      }
      return;
    }

    if (snap && snap.reversiBoard) {
      const size = 8;
      const side = Math.min(w, h) - 48;
      const ox = x + (w - side) / 2;
      const oy = y + (h - side) / 2;
      roundRect(ctx, ox - 10, oy - 10, side + 20, side + 20, 14);
      ctx.fillStyle = "#173a2f";
      ctx.fill();
      const cell = side / size;
      ctx.strokeStyle = "rgba(212,163,85,0.35)";
      ctx.lineWidth = 1.2;
      for (let i = 0; i <= size; i++) {
        ctx.beginPath(); ctx.moveTo(ox, oy + i * cell); ctx.lineTo(ox + side, oy + i * cell); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(ox + i * cell, oy); ctx.lineTo(ox + i * cell, oy + side); ctx.stroke();
      }
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          const v = snap.reversiBoard[r][c];
          if (!v) continue;
          ctx.beginPath();
          ctx.arc(ox + (c + 0.5) * cell, oy + (r + 0.5) * cell, cell * 0.39, 0, Math.PI * 2);
          ctx.fillStyle = v === 1 ? "#161618" : "#f5f1e8";
          ctx.fill();
          ctx.strokeStyle = v === 1 ? "#3a3630" : "#b9ad99";
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
      }
      return;
    }

    if (snap && snap.goBoard && snap.goSize) {
      const N = snap.goSize;
      const side = Math.min(w, h) - 48;
      const ox = x + (w - side) / 2;
      const oy = y + (h - side) / 2;
      roundRect(ctx, ox - 12, oy - 12, side + 24, side + 24, 14);
      ctx.fillStyle = "#d1a360";
      ctx.fill();
      const step = side / (N - 1);
      ctx.strokeStyle = "rgba(80,50,15,0.55)";
      ctx.lineWidth = 1;
      for (let i = 0; i < N; i++) {
        ctx.beginPath(); ctx.moveTo(ox, oy + i * step); ctx.lineTo(ox + side, oy + i * step); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(ox + i * step, oy); ctx.lineTo(ox + i * step, oy + side); ctx.stroke();
      }
      for (let i = 0; i < snap.goBoard.length; i++) {
        const v = snap.goBoard[i];
        if (!v) continue;
        const r = Math.floor(i / N), c = i % N;
        ctx.beginPath();
        ctx.arc(ox + c * step, oy + r * step, step * 0.43, 0, Math.PI * 2);
        ctx.fillStyle = v === 1 ? "#161618" : "#f7f5f0";
        ctx.fill();
      }
      return;
    }

    if (snap && Array.isArray(snap.scoreboard) && snap.scoreboard.length) {
      const rows = snap.scoreboard.slice(0, 6);
      ctx.fillStyle = palette.muted;
      ctx.font = "600 20px system-ui, -apple-system, sans-serif";
      ctx.fillText("本局名次与积分", x + 28, y + 46);
      const rowH = Math.min(54, (h - 80) / Math.max(1, rows.length));
      rows.forEach((r, idx) => {
        const ry = y + 72 + idx * rowH;
        roundRect(ctx, x + 24, ry, w - 48, rowH - 10, 12);
        ctx.fillStyle = idx === 0 ? palette.accentSoft : palette.bg;
        ctx.fill();
        ctx.fillStyle = idx === 0 ? palette.accent : palette.text;
        ctx.font = "700 22px system-ui, -apple-system, sans-serif";
        ctx.fillText(`#${idx + 1}  ${String(r.name || "玩家").slice(0, 12)}`, x + 42, ry + rowH * 0.56);
        const val = r.score != null ? `${r.score} 分` : (r.delta != null ? `${r.delta >= 0 ? "+" : ""}${r.delta}` : "");
        if (val) {
          ctx.textAlign = "right";
          ctx.fillText(val, x + w - 42, ry + rowH * 0.56);
          ctx.textAlign = "left";
        }
      });
      return;
    }

    // 兜底：展示关键数据卡
    ctx.fillStyle = palette.muted;
    ctx.font = "600 22px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("MINIARCADE · 实时对局档案", x + w / 2, y + h / 2 - 10);
    ctx.fillStyle = palette.text;
    ctx.font = "700 28px system-ui, -apple-system, sans-serif";
    ctx.fillText(String((snap && snap.fallbackText) || "零延迟 · 打开即战"), x + w / 2, y + h / 2 + 34);
    ctx.textAlign = "left";
  }

  function renderCanvas(opts) {
    const W = 720;
    const H = 1280;
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext("2d");

    const theme = document.documentElement.dataset.theme || "dark";
    const PALETTES = {
      light: {
        bg: "#ede5d4",
        card: "#faf5e9",
        panel: "#f0e8d7",
        text: "#231b14",
        muted: "#5a4b3c",
        accent: "#a8382d",
        accentSoft: "rgba(168,56,45,0.12)",
        border: "rgba(88,66,40,0.16)"
      },
      emerald: {
        bg: "#0d1616",
        card: "#132121",
        panel: "#1a2c2b",
        text: "#ebf4f0",
        muted: "#a5beb9",
        accent: "#d4a04c",
        accentSoft: "rgba(212,160,76,0.16)",
        border: "rgba(124,198,184,0.16)"
      },
      crimson: {
        bg: "#170f13",
        card: "#23161b",
        panel: "#2e1e24",
        text: "#f7eee8",
        muted: "#c4afb4",
        accent: "#d44d52",
        accentSoft: "rgba(212,77,82,0.18)",
        border: "rgba(226,182,114,0.17)"
      },
      dark: {
        bg: "#14110e",
        card: "#1d1814",
        panel: "#26201a",
        text: "#f4ecdc",
        muted: "#b9ad99",
        accent: "#c9513f",
        accentSoft: "rgba(201,81,63,0.16)",
        border: "rgba(214,178,124,0.16)"
      }
    };
    const pal = PALETTES[theme] || PALETTES.dark;

    // 背景
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, W, H);

    // 顶部暖橙装饰细条
    ctx.fillStyle = pal.accent;
    ctx.fillRect(0, 0, W, 8);

    // 品牌栏
    ctx.fillStyle = pal.accent;
    roundRect(ctx, 48, 52, 36, 36, 9);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = "800 22px system-ui, -apple-system, sans-serif";
    ctx.fillText("M", 57, 78);

    ctx.fillStyle = pal.text;
    ctx.font = "800 30px system-ui, -apple-system, sans-serif";
    ctx.fillText("MiniArcade", 98, 80);

    // 游戏标签胶囊
    const badgeText = String(opts.gameLabel || "实时对局");
    ctx.font = "700 20px system-ui, -apple-system, sans-serif";
    const bw = ctx.measureText(badgeText).width + 32;
    roundRect(ctx, W - 48 - bw, 52, bw, 38, 19);
    ctx.fillStyle = pal.accentSoft;
    ctx.fill();
    ctx.fillStyle = pal.accent;
    ctx.fillText(badgeText, W - 48 - bw + 16, 78);

    // 主卡片
    roundRect(ctx, 44, 118, W - 88, 860, 28);
    ctx.fillStyle = pal.card;
    ctx.fill();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    // 标题与对阵
    ctx.fillStyle = pal.muted;
    ctx.font = "600 20px system-ui, -apple-system, sans-serif";
    ctx.fillText(String(opts.dateText || ""), 78, 166);

    ctx.fillStyle = pal.text;
    ctx.font = "800 38px system-ui, -apple-system, sans-serif";
    const titleLines = wrapLines(ctx, opts.headline || "精彩对局战报", W - 156, 2);
    titleLines.forEach((ln, i) => ctx.fillText(ln, 78, 220 + i * 48));

    ctx.fillStyle = pal.accent;
    ctx.font = "700 24px system-ui, -apple-system, sans-serif";
    const subLines = wrapLines(ctx, opts.subline || "", W - 156, 1);
    if (subLines[0]) ctx.fillText(subLines[0], 78, 224 + titleLines.length * 48);

    // 核心棋盘/战绩快照区
    const snapY = 342;
    const snapH = 420;
    drawMiniSnapshot(ctx, 78, snapY, W - 156, snapH, opts.snapshot || {}, pal);

    // 统计数据条 + AI 复盘短评
    const stats = Array.isArray(opts.stats) ? opts.stats.slice(0, 3) : [];
    const statY = snapY + snapH + 26;
    if (stats.length) {
      const sw = (W - 156 - (stats.length - 1) * 16) / stats.length;
      stats.forEach((st, idx) => {
        const sx = 78 + idx * (sw + 16);
        roundRect(ctx, sx, statY, sw, 82, 16);
        ctx.fillStyle = pal.panel;
        ctx.fill();
        ctx.fillStyle = pal.text;
        ctx.font = "800 26px system-ui, -apple-system, sans-serif";
        ctx.fillText(String(st.value || "—"), sx + 18, statY + 38);
        ctx.fillStyle = pal.muted;
        ctx.font = "500 18px system-ui, -apple-system, sans-serif";
        ctx.fillText(String(st.label || ""), sx + 18, statY + 66);
      });
    }

    if (opts.quote) {
      ctx.fillStyle = pal.muted;
      ctx.font = "500 20px system-ui, -apple-system, sans-serif";
      const qLines = wrapLines(ctx, "“" + opts.quote + "”", W - 156, 2);
      qLines.forEach((ln, i) => ctx.fillText(ln, 78, statY + 118 + i * 28));
    }

    // 底部二维码与裂变号召
    const footY = 1018;
    roundRect(ctx, 44, footY, W - 88, 214, 24);
    ctx.fillStyle = pal.card;
    ctx.fill();
    ctx.strokeStyle = pal.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    const qrUrl = String(opts.shareUrl || location.origin);
    const mat = encodeQrMatrix(qrUrl);
    const qrBox = 160;
    const qrX = W - 44 - 28 - qrBox;
    const qrY = footY + 27;
    roundRect(ctx, qrX - 8, qrY - 8, qrBox + 16, qrBox + 16, 12);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    const cell = qrBox / mat.length;
    ctx.fillStyle = "#121110";
    for (let r = 0; r < mat.length; r++) {
      for (let c = 0; c < mat.length; c++) {
        if (mat[r][c] === 1) {
          ctx.fillRect(qrX + c * cell, qrY + r * cell, Math.ceil(cell), Math.ceil(cell));
        }
      }
    }

    ctx.fillStyle = pal.text;
    ctx.font = "800 30px system-ui, -apple-system, sans-serif";
    ctx.fillText("扫码加入战局", 78, footY + 76);
    ctx.fillStyle = pal.muted;
    ctx.font = "500 21px system-ui, -apple-system, sans-serif";
    ctx.fillText("零延迟实时棋牌与街机对战", 78, footY + 116);
    ctx.fillText("支持游客秒玩 · 手机电脑随时开打", 78, footY + 150);
    ctx.fillStyle = pal.accent;
    ctx.font = "600 18px system-ui, -apple-system, sans-serif";
    ctx.fillText(qrUrl.replace(/^https?:\/\//, "").slice(0, 36), 78, footY + 186);

    return cv;
  }

  function openModal(opts) {
    const existing = document.getElementById("posterModal");
    if (existing) existing.remove();

    const cv = renderCanvas(opts || {});
    const dataUrl = cv.toDataURL("image/png");

    const mask = document.createElement("div");
    mask.id = "posterModal";
    mask.className = "edit-panel poster-modal";
    mask.setAttribute("role", "dialog");
    mask.setAttribute("aria-modal", "true");
    mask.setAttribute("aria-label", "战绩海报预览");

    const card = document.createElement("div");
    card.className = "poster-card";

    const head = document.createElement("div");
    head.className = "replay-head";
    const h2 = document.createElement("h2");
    h2.textContent = "战绩海报（9:16）";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "link-btn";
    closeBtn.textContent = "关闭";
    head.append(h2, closeBtn);

    const imgWrap = document.createElement("div");
    imgWrap.className = "poster-preview-wrap";
    const img = document.createElement("img");
    img.className = "poster-preview-img";
    img.src = dataUrl;
    img.alt = "MiniArcade 战绩海报";
    imgWrap.appendChild(img);

    const status = document.createElement("p");
    status.className = "section-hint poster-status";
    status.textContent = "高清 PNG · 长按或点击下方按钮保存分享";

    const actions = document.createElement("div");
    actions.className = "poster-actions";

    const dlBtn = document.createElement("a");
    dlBtn.className = "btn btn-small";
    dlBtn.href = dataUrl;
    dlBtn.download = `miniarcade-${(opts && opts.filename) || "poster"}.png`;
    dlBtn.textContent = "下载 PNG";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-ghost btn-small";
    copyBtn.textContent = "复制图片";
    copyBtn.addEventListener("click", async () => {
      try {
        if (!navigator.clipboard || !window.ClipboardItem) throw new Error("unsupported");
        const blob = await new Promise((res) => cv.toBlob(res, "image/png"));
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
        status.textContent = "已复制到剪贴板，可直接粘贴发送！";
      } catch (e) {
        status.textContent = "当前浏览器不支持直接复制图片，请点击「下载 PNG」";
      }
    });

    actions.append(dlBtn, copyBtn);
    card.append(head, imgWrap, status, actions);
    mask.appendChild(card);

    const prevFocus = document.activeElement;
    let releaseTrap = null;
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); close(); }
    };
    const close = () => {
      if (releaseTrap) { releaseTrap(); releaseTrap = null; }
      document.removeEventListener("keydown", onKey);
      mask.remove();
      if (window.MiniArcadeA11y && prevFocus) MiniArcadeA11y.restoreFocus(prevFocus);
    };
    closeBtn.addEventListener("click", close);
    mask.addEventListener("click", (e) => { if (e.target === mask) close(); });
    document.addEventListener("keydown", onKey);
    document.body.appendChild(mask);
    if (window.MiniArcadeA11y) releaseTrap = MiniArcadeA11y.trapFocus(mask);
    try { closeBtn.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ }
  }

  return { renderCanvas, openModal, encodeQrMatrix };
})();

window.MiniArcadePoster = MiniArcadePoster;
