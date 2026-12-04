// 老北京飞行棋 · 棋盘与美术（游戏页 / 回放页共用）
// 几何全部来自 /api/ludo/rules，前端不复制坐标；这里只负责"画出来"。
// 设计：灰砖胡同底 + 四校营地 + 彩色环路 + 归家道 + 中央地道门楼。
const MiniArcadeLudoBoard = (() => {
  const CAMPUS = {
    qinghua: { place: "清华园", motto: "自强不息" },
    beida: { place: "未名湖", motto: "兼容并包" },
    renda: { place: "明德楼", motto: "实事求是" },
    beili: { place: "魏公村", motto: "德以明理" }
  };
  // 四校地标小徽记：二校门 / 博雅塔 / 明德楼 / 校门盾
  const CAMP_ICON = {
    qinghua: '<path d="M5 17h22M7 17V9h18v8M11 17v-5a3 3 0 0 1 6 0v5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4 9l12-5 12 5z" fill="none" stroke="currentColor" stroke-width="1.4"/>',
    beida: '<path d="M6 19h20M9 19v-4h14v4M11 15V9h10v6M13 9V4h6v5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M16 2v2" stroke="currentColor" stroke-width="1.4"/>',
    renda: '<path d="M5 18h22M7 18V8h18v10M10 18v-7M14 18v-7M18 18v-7M22 18v-7" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M5 8h22" stroke="currentColor" stroke-width="1.6"/>',
    beili: '<path d="M16 3l11 5v9c0 5-5 9-11 11C10 26 5 22 5 17V8z" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M11 16h10M16 11v10" stroke="currentColor" stroke-width="1.2"/>'
  };
  const YEAR = ["大一", "大二", "大三", "大四"];
  const YEAR_MARK = ["一", "二", "三", "四"];

  const factionOf = (data, f) => (data && data.factions && data.factions[f]) || { name: "", color: "#888", light: "#ccc", dark: "#333", key: "" };
  const campusOf = (data, f) => CAMPUS[factionOf(data, f).key] || { place: factionOf(data, f).name, motto: "" };

  // ===== 四校大运小人：32×40，逐年增加辨识特征 =====
  // mood: march（行进，默认）/ idle（校门待发，招手）/ cheer（进了地道，举手欢呼）
  function personSvg(data, faction, year, size, mood) {
    const f = factionOf(data, faction);
    const y = Math.max(0, Math.min(3, Number(year) || 0));
    const s = size || 30;
    const skin = "#f0c9a6";
    const hair = "#2a201a";
    const prop = y === 0
      // 大一：双肩包
      ? `<path d="M9 26h14v9a3 3 0 0 1-3 3h-8a3 3 0 0 1-3-3z" fill="${f.dark}" opacity=".85"/>
         <path d="M12 25v-3M20 25v-3" stroke="${f.light}" stroke-width="1.6" stroke-linecap="round"/>`
      : y === 1
        // 大二：耳机
        ? `<path d="M9.5 15a6.5 6.5 0 0 1 13 0" fill="none" stroke="#dfe7ef" stroke-width="1.8"/>
           <rect x="7.4" y="14" width="3" height="5" rx="1.5" fill="#dfe7ef"/>
           <rect x="21.6" y="14" width="3" height="5" rx="1.5" fill="#dfe7ef"/>`
        : y === 2
          // 大三：抱着书
          ? `<rect x="20.5" y="26" width="6" height="8" rx="1" fill="#f2cc60" stroke="#8a6a1f" stroke-width=".8"/>
             <path d="M22.5 26v8" stroke="#8a6a1f" stroke-width=".8"/>`
          : // 大四：学士帽 + 流苏
            `<path d="M8.5 10.5 16 7l7.5 3.5L16 14z" fill="#1b2230" stroke="#0d1117" stroke-width=".8"/>
             <path d="M16 14v3" stroke="#f2cc60" stroke-width="1.4"/>
             <circle cx="16" cy="17.4" r="1.1" fill="#f2cc60"/>`;
    let arms;
    if (mood === "cheer") {
      // 双手高举：肩膀 → 斜上方，再补一个手掌，像在欢呼
      arms = `<path d="M9.4 25.6 5.4 20.4M22.6 25.6l4-5.2" stroke="${skin}" stroke-width="2.3" stroke-linecap="round"/>
        <circle cx="5" cy="19.6" r="1.7" fill="${skin}"/>
        <circle cx="27" cy="19.6" r="1.7" fill="${skin}"/>
        <path d="M4.4 20.6 1.8 16.8M27.6 20.6l2.6-3.8" stroke="${f.light}" stroke-width="1.1" stroke-linecap="round" opacity=".8"/>`;
    } else if (mood === "idle") {
      // 待发：一只手扶着背包带，另一只手朝外招一下
      arms = `<path d="M9.2 25.8 6.8 30.2M22.8 25.8l3.4-3.2" stroke="${skin}" stroke-width="2.2" stroke-linecap="round"/>
        <circle cx="27" cy="21.8" r="1.5" fill="${skin}"/>`;
    } else {
      arms = `<path d="M9.2 25.8 6.6 30.4M22.8 25.8l2.6 4.6" stroke="${skin}" stroke-width="2.2" stroke-linecap="round"/>`;
    }
    const sparkles = mood === "cheer"
      ? `<g class="person-spark">
           <path d="M4.2 7.6l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z" fill="#ffe9a3"/>
           <path d="M27.4 10.4l.55 1.5 1.5.55-1.5.55-.55 1.5-.55-1.5-1.5-.55 1.5-.55z" fill="#ffe9a3"/>
           <circle cx="8.4" cy="4.2" r=".9" fill="#f2cc60"/>
         </g>`
      : "";

    return `<svg class="ludo-person" viewBox="0 0 32 40" width="${s}" height="${s * 1.25}" role="img" aria-label="${f.name}${YEAR[y]}">
      <ellipse cx="16" cy="37.4" rx="9.5" ry="2.1" fill="rgba(0,0,0,.26)"/>
      <path d="M12.5 33.5h3v4.2h-3zM16.5 33.5h3v4.2h-3z" fill="#222b38"/>
      <path d="M9 25.5c0-2 1.6-3.6 3.6-3.6h6.8c2 0 3.6 1.6 3.6 3.6v7.4H9z" fill="${f.color}" stroke="${f.dark}" stroke-width="1"/>
      <path d="M12 22v11.5M20 22v11.5" stroke="${f.dark}" stroke-width=".8" opacity=".45"/>
      <path d="M13.6 22.4h4.8l-1 4h-2.8z" fill="#f4f7fb" opacity=".92"/>
      <circle cx="16" cy="15.6" r="6.2" fill="${skin}"/>
      <path d="M9.6 15.2a6.4 6.4 0 0 1 12.8 0c0-4.6-2.5-7-6.4-7s-6.4 2.4-6.4 7z" fill="${hair}"/>
      <circle cx="13.9" cy="16" r=".85" fill="#2a201a"/>
      <circle cx="18.1" cy="16" r=".85" fill="#2a201a"/>
      ${mood === "cheer"
        ? `<ellipse cx="16" cy="18.7" rx="1.9" ry="1.5" fill="#8c4231"/><path d="M14.6 19.2c.9.6 1.9.6 2.8 0" fill="#e2807a"/>`
        : `<path d="M14.2 18.4c1.1.9 2.5.9 3.6 0" stroke="#b9755a" stroke-width=".9" fill="none" stroke-linecap="round"/>`}
      <circle cx="16" cy="28.6" r="2.4" fill="#fff" opacity=".95"/>
      <text x="16" y="30.4" text-anchor="middle" font-size="3.6" font-weight="800" fill="${f.dark}">${YEAR_MARK[y]}</text>
      ${arms}
      ${mood === "cheer" ? sparkles : ""}
      ${prop}
    </svg>`;
  }

  // ===== 大运重卡：96×44，厢体写"大运"，车头带校色 =====
  function truckSvg(data, faction, scale) {
    const f = factionOf(data, faction);
    const k = scale || 1;
    return `<svg class="ludo-truck" viewBox="0 0 96 46" width="${82 * k}" height="${40 * k}" aria-hidden="true">
      <path d="M4 14h50a4 4 0 0 1 4 4v16H4z" fill="${f.color}" stroke="${f.dark}" stroke-width="1.6"/>
      <path d="M8 18h42v9H8z" fill="rgba(255,255,255,.16)"/>
      <text x="29" y="25.6" text-anchor="middle" font-size="9.5" font-weight="800" fill="#fff" letter-spacing="1.5">大运</text>
      <path d="M60 17h15l11 9v8H60z" fill="${f.dark}"/>
      <path d="M64 20h9l7 6H64z" fill="#a9d7ff" opacity=".9"/>
      <rect x="56" y="13" width="5" height="9" rx="1.6" fill="#f2cc60"/>
      <rect x="86" y="26" width="4" height="4" rx="1" fill="#ffe9a3"/>
      <circle cx="23" cy="37" r="6.2" fill="#10151d" stroke="#8b949e" stroke-width="1.4"/>
      <circle cx="23" cy="37" r="2.2" fill="#c9d1d9"/>
      <circle cx="70" cy="37" r="6.2" fill="#10151d" stroke="#8b949e" stroke-width="1.4"/>
      <circle cx="70" cy="37" r="2.2" fill="#c9d1d9"/>
      <path d="M2 24h-2M2 31h-3" stroke="rgba(255,255,255,.5)" stroke-width="1.6" stroke-linecap="round"/>
      <path d="M6 42h84" stroke="rgba(0,0,0,.35)" stroke-width="2" stroke-linecap="round"/>
    </svg>`;
  }

  // ===== 中央地道门楼：砖拱、匾额、灯笼、台阶 =====
  function gateSvg() {
    return `<svg class="ludo-gate" viewBox="0 0 120 120" width="100%" height="100%" role="img" aria-label="地道">
      <defs>
        <radialGradient id="gateGlow" cx="50%" cy="62%" r="52%">
          <stop offset="0" stop-color="#ffd985" stop-opacity=".55"/>
          <stop offset=".55" stop-color="#f2b84b" stop-opacity=".14"/>
          <stop offset="1" stop-color="#0b0f16" stop-opacity="0"/>
        </radialGradient>
        <linearGradient id="gateStone" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#b9a78b"/><stop offset="1" stop-color="#7d6a4f"/>
        </linearGradient>
        <linearGradient id="gateDark" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#1a1410"/><stop offset="1" stop-color="#07090d"/>
        </linearGradient>
      </defs>
      <circle cx="60" cy="66" r="54" fill="url(#gateGlow)"/>
      <path d="M18 96V60a42 42 0 0 1 84 0v36z" fill="url(#gateStone)" stroke="#5d4a32" stroke-width="2"/>
      <path d="M26 96V61a34 34 0 0 1 68 0v35z" fill="url(#gateDark)" stroke="#4a3a26" stroke-width="1.4"/>
      <path d="M34 96V62a26 26 0 0 1 52 0v34z" fill="#05070a"/>
      <path d="M40 96V63a20 20 0 0 1 40 0v33z" fill="#0d1219"/>
      <path d="M46 96V64a14 14 0 0 1 28 0v32z" fill="#1b2430" opacity=".75"/>
      <g opacity=".55" stroke="#d9c9a8" stroke-width="1">
        <path d="M22 74h12M86 74h12M20 84h14M86 84h14"/>
      </g>
      <path d="M26 96h68l-6 7H32z" fill="#8e7a5c" stroke="#5d4a32" stroke-width="1"/>
      <path d="M31 103h58l-5 6H36z" fill="#a08a68" stroke="#5d4a32" stroke-width="1"/>
      <rect x="38" y="30" width="44" height="15" rx="3" fill="#8f1f2a" stroke="#f2cc60" stroke-width="1.6"/>
      <text x="60" y="41.4" text-anchor="middle" font-size="10.5" font-weight="800" fill="#ffe9a3" letter-spacing="2">地 道</text>
      <g class="gate-lantern">
        <path d="M31 47v6" stroke="#f2cc60" stroke-width="1.2"/>
        <ellipse cx="31" cy="58" rx="5" ry="6" fill="#d93b3b" stroke="#7a1414" stroke-width="1"/>
        <path d="M26 58h10M31 52v12" stroke="#f2cc60" stroke-width=".8" opacity=".8"/>
        <path d="M30 64h2v3h-2z" fill="#f2cc60"/>
      </g>
      <g class="gate-lantern">
        <path d="M89 47v6" stroke="#f2cc60" stroke-width="1.2"/>
        <ellipse cx="89" cy="58" rx="5" ry="6" fill="#d93b3b" stroke="#7a1414" stroke-width="1"/>
        <path d="M84 58h10M89 52v12" stroke="#f2cc60" stroke-width=".8" opacity=".8"/>
        <path d="M88 64h2v3h-2z" fill="#f2cc60"/>
      </g>
      <g opacity=".85">
        <path d="M52 8h16l-8 6z" fill="#8f1f2a"/>
        <path d="M60 14v8" stroke="#f2cc60" stroke-width="1.4"/>
      </g>
    </svg>`;
  }

  // 大运站台小卡：贴在专属站台格，提示"这里能直达"
  function truckStopSvg(data, faction) {
    const f = factionOf(data, faction);
    return `<svg viewBox="0 0 24 16" width="100%" height="100%" aria-hidden="true">
      <rect x="1" y="4" width="12" height="8" rx="1.6" fill="${f.color || "#f2cc60"}" stroke="rgba(0,0,0,.4)" stroke-width=".8"/>
      <path d="M14 6h4l3 3v3h-7z" fill="rgba(255,255,255,.65)"/>
      <circle cx="5.5" cy="13" r="1.8" fill="#131922"/><circle cx="17.5" cy="13" r="1.8" fill="#131922"/>
    </svg>`;
  }

  // 校门口小标：拱门 + 盾牌，提示"只有本校大运能停在这里"
  function gateCellSvg() {
    return `<svg viewBox="0 0 20 20" aria-hidden="true">
      <path d="M3.4 18V9.4a6.6 6.6 0 0 1 13.2 0V18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>
      <path d="M10 7.6l3.6 1.2v2.6c0 1.9-1.5 3.1-3.6 3.6-2.1-.5-3.6-1.7-3.6-3.6V8.8z" fill="currentColor"/>
    </svg>`;
  }

  function typeOf(data, r, c) {
    const at = (p) => p && p[0] === r && p[1] === c;
    if (at(data.center)) return { type: "center" };
    for (let f = 0; f < 4; f++) {
      if ((data.bases[f] || []).some(at)) return { type: "base", f };
      if ((data.lanes[f] || []).some(at)) return { type: "lane", f };
      if (at((data.gates || [])[f])) return { type: "gate", f };
    }
    const idx = (data.track || []).findIndex(at);
    if (idx >= 0) return { type: "track", idx };
    return { type: "empty" };
  }

  function mount(root, data, opts = {}) {
    root.textContent = "";
    root.style.gridTemplateColumns = "repeat(15, minmax(0, 1fr))";
    root.style.gridTemplateRows = "repeat(15, minmax(0, 1fr))";
    const cells = new Map();
    const camps = {};
    let homeStage = null;

    // 1) 四块营地底板：先画，压在格子下面
    for (let f = 0; f < 4; f++) {
      const pts = data.bases[f] || [];
      if (!pts.length) continue;
      const rows = pts.map((p) => p[0]);
      const cols = pts.map((p) => p[1]);
      const r0 = Math.min(...rows), r1 = Math.max(...rows);
      const c0 = Math.min(...cols), c1 = Math.max(...cols);
      // 营地向外扩一格，填满棋盘四角，而不是浮在中间留一圈黑边
      const er0 = Math.max(0, r0 - 1), ec0 = Math.max(0, c0 - 1);
      const er1 = Math.min(14, r1 + 1), ec1 = Math.min(14, c1 + 1);
      const camp = document.createElement("div");
      camp.className = "ludo-camp camp-" + f + (opts.flat ? " flat" : "");
      camp.style.gridArea = `${er0 + 1} / ${ec0 + 1} / ${er1 + 2} / ${ec1 + 2}`;
      const meta = campusOf(data, f);
      const emblem = CAMP_ICON[factionOf(data, f).key] || "";
      camp.innerHTML = `<span class="camp-mark">${(meta.place || "校")[0]}</span>
        <span class="camp-emblem"><svg viewBox="0 0 32 32" width="100%" height="100%" aria-hidden="true">${emblem}</svg></span>
        <span class="camp-text"><b>${meta.place}</b><small>${meta.motto}</small></span>
        <span class="camp-cheer" aria-hidden="true"></span>`;
      camp.querySelector(".camp-cheer").dataset.f = String(f);
      camps[f] = camp.querySelector(".camp-cheer");
      root.appendChild(camp);
    }

    // 2) 225 个格子（空格透明，只留航路/营地/归家道）
    for (let r = 0; r < 15; r++) {
      for (let c = 0; c < 15; c++) {
        const t = typeOf(data, r, c);
        const d = document.createElement("div");
        d.className = "ludo-cell";
        d.dataset.r = String(r);
        d.dataset.c = String(c);
        // 每个格子显式定位，避免中央 3×3 占据网格后把后续格子挤到隐式行列
        if (t.type === "center") d.style.gridArea = "7 / 7 / 10 / 10";
        else {
          d.style.gridRow = String(r + 1);
          d.style.gridColumn = String(c + 1);
        }
        if (t.type === "track") {
          d.classList.add("track", "track-" + t.idx, "tone-" + (t.idx % 4));
          if ((data.starts || []).includes(t.idx)) {
            d.classList.add("is-start");
            d.dataset.label = "起";
          }
          if ((data.truckCells || []).includes(t.idx)) {
            d.classList.add("truck-stop");
            d.innerHTML = `<span class="truck-mark">${truckStopSvg(data, t.idx % 4)}</span>`;
            d.title = "大运站台 · 停在这里直达 12 格";
          }
          const next = data.track[(t.idx + 1) % data.track.length];
          const ang = Math.atan2(next[0] - r, next[1] - c) * 180 / Math.PI;
          const arrow = document.createElement("span");
          arrow.className = "track-arrow";
          arrow.style.setProperty("--rot", ang.toFixed(0) + "deg");
          arrow.innerHTML = `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.6 7.4 5 3 8.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
          d.appendChild(arrow);
        } else if (t.type === "lane") {
          d.classList.add("lane", "lane-" + t.f, "tone-" + t.f);
          const ang = Math.atan2((data.center?.[0] ?? 7) - r, (data.center?.[1] ?? 7) - c) * 180 / Math.PI;
          const arrow = document.createElement("span");
          arrow.className = "track-arrow lane-arrow";
          arrow.style.setProperty("--rot", ang.toFixed(0) + "deg");
          arrow.innerHTML = `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.6 7.4 5 3 8.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
          d.appendChild(arrow);
        } else if (t.type === "base") {
          d.classList.add("base", "base-" + t.f, "tone-" + t.f);
          d.innerHTML = `<span class="base-pad"></span>`;
        } else if (t.type === "gate") {
          // 校门口：营地与本方起飞点之间的专属格，不在外圈上，别人走不到也吃不到
          d.classList.add("gate", "gate-" + t.f, "tone-" + t.f);
          d.innerHTML = `<span class="gate-mark">${gateCellSvg()}</span>`;
          d.title = "校门口 · 只有本校大运能停在这里，别家棋子进不来";
        } else if (t.type === "center") {
          d.classList.add("center");
          d.innerHTML = gateSvg() + `<div class="ludo-home-stage"></div>`;
          homeStage = d.querySelector(".ludo-home-stage");
        } else {
          d.classList.add("empty");
        }
        root.appendChild(d);
        cells.set(r + "," + c, d);
      }
    }

    function cellAt(pos, faction) {
      let coords = null;
      if (!pos) return null;
      if (pos.z === "track") coords = data.track[pos.i];
      else if (pos.z === "lane") coords = data.lanes[faction] && data.lanes[faction][pos.i];
      else if (pos.z === "base") coords = data.bases[faction] && data.bases[faction][pos.i];
      else if (pos.z === "gate") coords = (data.gates || [])[faction];
      else if (pos.z === "home") coords = data.center;
      return coords ? cells.get(coords[0] + "," + coords[1]) || null : null;
    }

    return { cells, cellAt, camps, homeStage };
  }

  return { personSvg, truckSvg, gateSvg, mount, campusOf, YEAR };
})();

window.MiniArcadeLudoBoard = MiniArcadeLudoBoard;
