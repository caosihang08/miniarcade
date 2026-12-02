// ===== 站点设置：统一读写 localStorage，并作用到所有页面 =====
// 设计原则：
//  1. 每个开关都必须真的改变某个行为，不做"摆设设置"。
//  2. 默认值尽量跟随系统偏好（如 prefers-reduced-motion）。
//  3. 面板由本文件动态生成，四个页面共用，避免复制 HTML。
const MiniArcadeSettings = (() => {
  const KEY = "miniarcade_settings_v1";
  const PENDING_KEY = "miniarcade_prefs_pending";

  const prefersReduced = (() => {
    try { return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches; }
    catch (e) { return false; }
  })();

  const DEFAULTS = {
    sound: true,          // 游戏音效
    volume: 70,           // 音量 0-100（70 为基准）
    motion: prefersReduced ? "reduced" : "full", // full | reduced
    tapConfirm: true,     // 触屏落子二次确认
    chatBubble: true,     // 局内快捷语气泡
    showUid: true,        // 排行榜显示 UID
    autoPublic: true,     // 建房默认公开
    unoSort: true,        // UNO 手牌自动整理
    guide: true,          // 新手模式总开关
    guideBanner: true,    // 首页新手横幅
    guideAuto: "first",   // first | always | off
    guideHints: true      // 局内规则提示
  };

  const OPTIONS = {
    motion: ["full", "reduced"],
    guideAuto: ["first", "always", "off"]
  };

  function sanitize(raw) {
    const out = { ...DEFAULTS };
    if (!raw || typeof raw !== "object") return out;
    for (const key of Object.keys(DEFAULTS)) {
      const v = raw[key];
      if (typeof DEFAULTS[key] === "boolean") {
        if (typeof v === "boolean") out[key] = v;
      } else if (key === "volume") {
        const n = Number(v);
        if (Number.isFinite(n)) out.volume = Math.max(0, Math.min(100, Math.round(n)));
      } else if (OPTIONS[key]) {
        if (OPTIONS[key].includes(v)) out[key] = v;
      }
    }
    return out;
  }

  function load() {
    try {
      return sanitize(JSON.parse(localStorage.getItem(KEY) || "null"));
    } catch (e) {
      return { ...DEFAULTS };
    }
  }

  let state = load();
  const listeners = new Set();

  function apply() {
    const html = document.documentElement;
    html.dataset.motion = state.motion;
    html.dataset.bubbles = state.chatBubble ? "1" : "0";
    html.dataset.uid = state.showUid ? "1" : "0";
    html.dataset.tapConfirm = state.tapConfirm ? "1" : "0";
    html.dataset.guide = state.guide ? "1" : "0";
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* 隐私模式忽略 */ }
  }

  function emit(key) {
    for (const fn of listeners) {
      try { fn(key, get()); } catch (e) { /* 单个订阅出错不影响其他 */ }
    }
  }

  function get(key) {
    if (key === undefined) return { ...state };
    return state[key];
  }

  function set(key, value) {
    if (!(key in DEFAULTS)) return;
    const next = sanitize({ ...state, [key]: value });
    if (next[key] === state[key]) return;
    state = next;
    save();
    apply();
    emit(key);
    pushPrefs();
  }

  function reset() {
    state = { ...DEFAULTS };
    save();
    apply();
    emit("*");
    pushPrefs();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  // 音效增益：70 为基准，最高 1.2 倍，关闭时为 0
  function soundScale() {
    if (!state.sound) return 0;
    return Math.min(1.2, state.volume / 70);
  }

  // 触屏确认：只在"粗指针 + 用户开启"时才需要二次确认
  function tapConfirm() {
    return !!state.tapConfirm;
  }

  // ===== 账号同步：服务器为准，localStorage 只做即时缓存 =====
  let accountId = null;
  let localDirty = false;
  let pushTimer = null;

  function buildPayload() {
    const payload = { settings: state };
    if (window.MiniArcadeGuide && MiniArcadeGuide.exportProgress) {
      payload.guide = MiniArcadeGuide.exportProgress();
    }
    return payload;
  }

  function pushPrefs() {
    if (!accountId) return;
    localDirty = true;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { flushPrefs(); }, 700);
  }

  // 立即上传；页面关闭时用 keepalive 尽最大努力送达
  function flushPrefs() {
    if (!accountId || !localDirty) return;
    const body = JSON.stringify(buildPayload());
    localDirty = false;
    // 先标记 pending：即使页面立刻关闭、请求没回来，下次也会以本地为准重传
    try { localStorage.setItem(PENDING_KEY, "1"); } catch (e) { /* 忽略 */ }
    fetch("/api/prefs", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true
    }).then((res) => {
      if (!res.ok) throw new Error("save failed");
      try { localStorage.removeItem(PENDING_KEY); } catch (e) { /* 忽略 */ }
    }).catch(() => {
      localDirty = true;
    });
  }

  async function syncPrefs() {
    try {
      const res = await fetch("/api/prefs", { cache: "no-store" });
      if (!res.ok) return;
      const d = await res.json();
      if (!d || !d.loggedIn) { accountId = null; return; }
      accountId = d.userId;
      let pending = false;
      try { pending = localStorage.getItem(PENDING_KEY) === "1"; } catch (e) { /* 忽略 */ }
      // 本地有改动、或服务器还没有记录：以本地为准上传
      if (localDirty || pending || !d.updatedAt) { pushPrefs(); return; }
      // 否则以服务器为准（换设备时就是靠这一步恢复）
      if (d.settings) {
        state = sanitize(d.settings);
        save();
        apply();
      }
      // 先落地设置再导入引导，横幅渲染时就能拿到正确的开关
      if (d.guide && window.MiniArcadeGuide && MiniArcadeGuide.importProgress) {
        MiniArcadeGuide.importProgress(d.guide);
      }
      emit("*");
      localDirty = false;
    } catch (e) {
      // 离线：继续用本地缓存，下次再同步
    }
  }

  // ===== 设置面板 =====
  let overlay = null;
  let bodyEl = null;
  let opener = null;
  let suppressRender = false;

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function switchRow(key, label, desc, disabled) {
    const row = h("div", "settings-row");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const btn = h("button", "switch");
    btn.type = "button";
    btn.setAttribute("role", "switch");
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-checked", state[key] ? "true" : "false");
    btn.dataset.key = key;
    if (disabled) btn.disabled = true;
    if (state[key]) btn.classList.add("on");
    btn.addEventListener("click", () => set(key, !state[key]));
    row.append(text, btn);
    return row;
  }

  function rangeRow(key, label, desc, disabled) {
    const row = h("div", "settings-row settings-row-stack");
    const head = h("div", "settings-row-head");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const value = h("span", "settings-value", state[key] + "%");
    head.append(text, value);

    const input = document.createElement("input");
    input.type = "range";
    input.min = "0";
    input.max = "100";
    input.step = "5";
    input.value = String(state[key]);
    input.className = "settings-range";
    input.setAttribute("aria-label", label);
    if (disabled) input.disabled = true;
    input.addEventListener("input", () => {
      value.textContent = input.value + "%";
      // 拖拽过程中不重建面板，否则滑块会失去焦点
      suppressRender = true;
      set(key, Number(input.value));
      suppressRender = false;
    });
    row.append(head, input);
    return row;
  }

  function segmentRow(key, label, desc, options, disabled) {
    const row = h("div", "settings-row settings-row-stack");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const seg = h("div", "segmented");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", label);
    for (const [value, name] of options) {
      const b = h("button", "segment" + (state[key] === value ? " active" : ""), name);
      b.type = "button";
      b.setAttribute("aria-pressed", state[key] === value ? "true" : "false");
      if (disabled) b.disabled = true;
      b.addEventListener("click", () => set(key, value));
      seg.appendChild(b);
    }
    row.append(text, seg);
    return row;
  }

  function actionRow(label, desc, actions) {
    const row = h("div", "settings-row");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const box = h("div", "settings-actions");
    for (const a of actions) {
      const b = h("button", "btn btn-ghost btn-small", a.text);
      b.type = "button";
      b.addEventListener("click", a.onClick);
      box.appendChild(b);
    }
    row.append(text, box);
    return row;
  }

  function group(title, desc) {
    const g = h("section", "settings-group");
    const head = h("div", "settings-group-head");
    head.append(h("h3", null, title));
    if (desc) head.append(h("p", null, desc));
    g.appendChild(head);
    return g;
  }

  function progressText(key) {
    if (!window.MiniArcadeGuide) return "—";
    const p = window.MiniArcadeGuide.progress(key);
    return p && p.seen ? "已看过" : "未看过";
  }

  function render() {
    if (!bodyEl) return;
    const keepScroll = bodyEl.scrollTop;
    bodyEl.textContent = "";
    const guide = state.guide;

    // 通用
    const g1 = group("通用", "音效、动效与操作手感");
    g1.append(
      switchRow("sound", "游戏音效", "落子、出牌与胜负提示音"),
      rangeRow("volume", "音量", "70% 为默认音量", !state.sound),
      segmentRow("motion", "动画效果", "减弱后关闭大部分过渡与胜利动画", [["full", "完整"], ["reduced", "减弱"]]),
      switchRow("tapConfirm", "触屏二次确认", "手机上同一格点两次才落子，防止误触；桌面鼠标不受影响")
    );
    bodyEl.appendChild(g1);

    // 游戏
    const g2 = group("游戏", "建房与对局时的默认行为");
    g2.append(
      switchRow("autoPublic", "建房默认公开", "新建房间默认出现在首页房间列表；仍可每次手动取消"),
      switchRow("chatBubble", "局内快捷语气泡", "关闭后不再显示飘出的文字气泡，快捷语面板仍可打开"),
      switchRow("showUid", "排行榜显示 UID", "昵称后附带 #UID，方便区分重名玩家"),
      switchRow("unoSort", "UNO 自动整理手牌", "按颜色与点数排序，摸牌后也会自动归位")
    );
    bodyEl.appendChild(g2);

    // 新手指引（独立子目录）
    const g3 = group("新手指引", "局外基础说明、局内提示与说明书");
    g3.append(switchRow("guide", "新手模式", "总开关。关闭后不再自动弹引导、不显示规则提示"));
    g3.append(switchRow("guideBanner", "首页新手横幅", "首次访问时在首页显示「30 秒上手」入口", !guide));
    g3.append(segmentRow("guideAuto", "进入游戏自动引导", "分步高亮讲解，随时可跳过", [["first", "仅首次"], ["always", "每次"], ["off", "关闭"]], !guide));
    g3.append(switchRow("guideHints", "局内规则提示", "第一次遇到关键规则时弹一条小贴士（如 UNO 的 +4、喊 UNO）", !guide));

    g3.append(actionRow("五子棋引导", `分步引导：${progressText("gomoku")}`, [
      { text: "重看", onClick: () => runTour("gomoku") }
    ]));
    g3.append(actionRow("UNO 引导", `分步引导：${progressText("uno")}`, [
      { text: "重看", onClick: () => runTour("uno") }
    ]));
    g3.append(actionRow("说明书", "随时查询基础规则、牌型与常见超时", [
      { text: "基础", onClick: () => openManual("site") },
      { text: "超时", onClick: () => openManual("limits") },
      { text: "五子棋", onClick: () => openManual("gomoku") },
      { text: "UNO", onClick: () => openManual("uno") }
    ]));
    g3.append(actionRow("指引进度", "清除已看记录，下次进入会重新引导", [
      {
        text: "重置",
        onClick: () => {
          if (window.MiniArcadeGuide) window.MiniArcadeGuide.resetAll();
          render();
        }
      }
    ]));
    bodyEl.appendChild(g3);

    // 数据
    const g4 = group("数据", "只影响本机浏览器，不会改动账号战绩");
    g4.append(actionRow("恢复默认设置", "音效、动效、引导等全部回到初始状态", [
      {
        text: "恢复",
        onClick: () => {
          if (!window.confirm("把所有设置恢复为默认值？账号与战绩不受影响。")) return;
          reset();
        }
      }
    ]));
    bodyEl.appendChild(g4);
    bodyEl.scrollTop = keepScroll;
  }

  function runTour(key) {
    if (!window.MiniArcadeGuide) return;
    close();
    window.MiniArcadeGuide.startTour(key, { force: true });
  }

  function openManual(game) {
    if (!window.MiniArcadeGuide) return;
    close();
    window.MiniArcadeGuide.openManual(game);
  }

  function build() {
    overlay = h("div", "settings-overlay hidden");
    overlay.id = "maSettings";
    const sheet = h("aside", "settings-sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-label", "设置");

    const head = h("header", "settings-head");
    const titleBox = h("div", "settings-title");
    titleBox.append(h("h2", null, "设置"), h("p", null, "偏好保存在本机浏览器，换设备不会同步"));
    const closeBtn = h("button", "sheet-close", "✕");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "关闭设置");
    closeBtn.addEventListener("click", close);
    head.append(titleBox, closeBtn);

    bodyEl = h("div", "settings-body");

    const foot = h("footer", "settings-foot");
    const done = h("button", "btn", "完成");
    done.type = "button";
    done.addEventListener("click", close);
    foot.appendChild(done);

    sheet.append(head, bodyEl, foot);
    overlay.appendChild(sheet);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }

  function open() {
    if (!overlay) build();
    try { window.dispatchEvent(new CustomEvent("miniarcade:settings-open")); } catch (e) { /* 忽略 */ }
    opener = document.activeElement;
    render();
    bodyEl.scrollTop = 0;
    overlay.classList.remove("hidden");
    document.documentElement.classList.add("sheet-open");
    const btn = overlay.querySelector(".sheet-close");
    if (btn && btn.focus) btn.focus({ preventScroll: true });
  }

  function close() {
    if (!overlay) return;
    overlay.classList.add("hidden");
    document.documentElement.classList.remove("sheet-open");
    if (opener && opener.focus) { try { opener.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
  }

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (overlay && !overlay.classList.contains("hidden")) close();
  });

  // 设置变化后同步面板（例如从其他位置改了音效）
  subscribe(() => {
    if (suppressRender) return;
    if (overlay && !overlay.classList.contains("hidden")) render();
  });

  // 多标签页之间同步（首页开着设置、游戏页同时开着的情况）
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    state = load();
    apply();
    emit("*");
  });

  apply();

  // 任意页面只要放了 [data-open-settings] 按钮，就能打开设置
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-open-settings]").forEach((btn) => {
      btn.addEventListener("click", (e) => { e.preventDefault(); open(); });
    });
    // 等所有模块加载完再同步，确保能带上引导进度
    syncPrefs();
  });

  // 关页面前把没发出去的改动尽量送达
  window.addEventListener("pagehide", flushPrefs);

  return {
    DEFAULTS, get, set, reset, subscribe, apply,
    soundScale, tapConfirm, open, close, pushPrefs,
    isOpen: () => !!overlay && !overlay.classList.contains("hidden")
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本与页面检测
window.MiniArcadeSettings = MiniArcadeSettings;
