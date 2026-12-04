// ===== 站点设置：统一读写 localStorage，并作用到所有页面 =====
// 设计原则：
//  1. 每个开关都必须真的改变某个行为，不做"摆设设置"。
//  2. 默认值尽量跟随系统偏好（如 prefers-reduced-motion）。
//  3. 面板由本文件动态生成，四个页面共用，避免复制 HTML。
const MiniArcadeSettings = (() => {
  const KEY = "miniarcade_settings_v1";
  const PENDING_KEY = "miniarcade_prefs_pending";
  // dirty 与 pending 的区别：
  //   dirty   = 本机有尚未上传的改动（哪怕还没登录也记着，登录后补传）
  //   pending = 已经发出过请求但没收到成功响应（下次先用本地覆盖服务器）
  const DIRTY_KEY = "miniarcade_prefs_dirty";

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

  // 触屏二次确认：这里只返回用户开关，"是不是触屏设备"由调用方用 IS_COARSE_POINTER 判断
  function tapConfirm() {
    return !!state.tapConfirm;
  }

  // ===== 账号同步：服务器为准，localStorage 只做即时缓存 =====
  let accountId = null;
  let localDirty = false;
  let pushTimer = null;
  // 每次本机改动 +1：应答回来时用它判断"发出之后是否又有新改动"，
  // 否则旧请求的成功回调会把新改动的脏标记清掉，导致最后一次改动静默丢失。
  let changeSeq = 0;
  const sync = { loggedIn: false, busy: true, lastSyncAt: 0, error: "" };

  function markDirty(on) {
    try {
      if (on) localStorage.setItem(DIRTY_KEY, "1");
      else localStorage.removeItem(DIRTY_KEY);
    } catch (e) { /* 隐私模式忽略 */ }
  }

  function isDirty() {
    try { return localStorage.getItem(DIRTY_KEY) === "1"; } catch (e) { return false; }
  }

  function buildPayload() {
    const payload = { settings: state };
    if (window.MiniArcadeGuide && MiniArcadeGuide.exportProgress) {
      payload.guide = MiniArcadeGuide.exportProgress();
    }
    return payload;
  }

  function pushPrefs() {
    changeSeq++;
    localDirty = true;
    markDirty(true);          // 未登录也记下来，登录后第一次同步会补传
    if (!accountId) {
      sync.loggedIn = false;
      rerenderIfOpen();
      return;
    }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => { flushPrefs(); }, 600);
  }

  // 立即上传；页面关闭时用 keepalive 尽最大努力送达
  function flushPrefs() {
    if (!accountId || !localDirty) return;
    const body = JSON.stringify(buildPayload());
    const seqAtSend = changeSeq;
    localDirty = false;
    // 先标记 pending：即使页面立刻关闭、请求没回来，下次也会以本地为准重传
    try { localStorage.setItem(PENDING_KEY, "1"); } catch (e) { /* 忽略 */ }
    fetch("/api/prefs", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true
    }).then((res) => {
      if (res.status === 401) {
        // 登录已过期：不能当成网络故障无限重试。保留脏标记，重新登录后会自动补传
        accountId = null;
        sync.loggedIn = false;
        sync.error = "登录已过期，改动已暂存，重新登录后会自动补传";
        localDirty = true;
        markDirty(true);
        try { localStorage.removeItem(PENDING_KEY); } catch (e) { /* 忽略 */ }
        rerenderIfOpen();
        return;
      }
      if (!res.ok) throw new Error("save failed");
      if (changeSeq === seqAtSend) {
        // 发出之后没有新改动：这次上传就是最新的，可以清脏标记
        localDirty = false;
        markDirty(false);
        try { localStorage.removeItem(PENDING_KEY); } catch (e) { /* 忽略 */ }
      } else {
        // 发出之后又改了：保持脏标记，交给去抖定时器 / pagehide 补传
        localDirty = true;
        markDirty(true);
      }
      sync.error = "";
      sync.lastSyncAt = Date.now();
      rerenderIfOpen();
    }).catch(() => {
      localDirty = true;
      markDirty(true);
      sync.error = "网络异常，改动已暂存，联网后自动重试";
      rerenderIfOpen();
    });
  }

  async function syncPrefs() {
    sync.busy = true;
    rerenderIfOpen();
    try {
      const res = await fetch("/api/prefs", { cache: "no-store" });
      if (!res.ok) throw new Error("bad status " + res.status);
      const d = await res.json();
      if (!d || !d.loggedIn) {
        // 未登录：设置只留在本机，但保留 dirty 标记，登录后自动补传
        accountId = null;
        sync.loggedIn = false;
        sync.busy = false;
        rerenderIfOpen();
        return;
      }
      accountId = d.userId;
      sync.loggedIn = true;
      let pending = false;
      try { pending = localStorage.getItem(PENDING_KEY) === "1"; } catch (e) { /* 忽略 */ }
      // 本机有改动 / 上次没传成功 / 服务器还没有记录：以本机为准上传
      if (localDirty || pending || isDirty() || !d.updatedAt) {
        sync.busy = false;
        pushPrefs();
        rerenderIfOpen();
        return;
      }
      // 否则以服务器为准（换设备时靠这一步恢复）
      if (d.settings) {
        state = sanitize(d.settings);
        save();
        apply();
        markDirty(false);
      }
      // 先落地设置再导入引导，横幅渲染时就能拿到正确的开关
      if (d.guide && window.MiniArcadeGuide && MiniArcadeGuide.importProgress) {
        MiniArcadeGuide.importProgress(d.guide);
      }
      emit("*");
      localDirty = false;
      sync.busy = false;
      sync.lastSyncAt = Date.now();
      sync.error = "";
      rerenderIfOpen();
    } catch (e) {
      // 离线：继续用本地缓存，下次再同步
      sync.busy = false;
      sync.error = "暂时无法连接服务器，设置会在联网后同步";
      rerenderIfOpen();
    }
  }

  // ===== 设置面板 =====
  let overlay = null;
  let bodyEl = null;
  let opener = null;
  let suppressRender = false;
  let rangeDragging = false;   // 正在拖滑块：期间不重建面板，否则滑块元素被替换、拖动被打断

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
      rangeDragging = true;
      set(key, Number(input.value));
      suppressRender = false;
    });
    // 松手（键盘调整也会触发 change）之后再补一次状态刷新
    input.addEventListener("change", () => {
      rangeDragging = false;
      rerenderIfOpen();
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

  // 当前页面对应的分步引导 key：必须与 guide.js 的 TOURS 一一对应，
  // 否则「重看」会因为找不到路线而静默失效（历史上 UNO 就踩过这个坑）。
  const PAGE_TOURS = {
    home: ["site", "首页"],
    gomoku: ["gomoku", "单机五子棋"],
    multiplayer: ["multiplayerLobby", "联机五子棋"],
    go: ["go", "单机围棋"],
    goOnline: ["goLobby", "联机围棋"],
    uno: ["unoLobby", "联机 UNO"],
    ludo: ["ludoLobby", "老北京飞行棋"]
  };
  function pageTour() {
    const nav = document.querySelector(".top-nav[data-nav]");
    const name = nav ? nav.dataset.nav : "";
    return PAGE_TOURS[name] || ["site", "本站"];
  }

  function syncRow() {
    const row = h("div", "settings-row");
    const text = h("div", "settings-text");
    const label = h("span", "settings-label");
    const desc = h("span", "settings-desc");
    const dot = h("span", "sync-dot");
    label.appendChild(dot);

    if (sync.busy) {
      label.appendChild(document.createTextNode("正在同步…"));
      desc.textContent = "正在读取账号里的设置与指引进度";
      dot.className = "sync-dot busy";
    } else if (!sync.loggedIn) {
      label.appendChild(document.createTextNode("未登录 · 仅保存在本机"));
      desc.textContent = "登录后会把本机设置和指引进度上传到账号，换设备也能恢复。";
      dot.className = "sync-dot off";
    } else if (sync.error) {
      label.appendChild(document.createTextNode("已登录 · 等待同步"));
      desc.textContent = sync.error;
      dot.className = "sync-dot warn";
    } else {
      label.appendChild(document.createTextNode("已登录 · 跟随账号"));
      desc.textContent = "修改会自动保存到账号，换设备登录后自动恢复。";
      dot.className = "sync-dot on";
    }
    text.append(label, desc);

    const actions = h("div", "settings-actions");
    if (!sync.loggedIn) {
      const go = h("button", "link-btn", "去登录");
      go.type = "button";
      go.addEventListener("click", () => { location.href = "auth.html"; });
      actions.appendChild(go);
    } else if (sync.error) {
      const retry = h("button", "link-btn", "重试");
      retry.type = "button";
      retry.addEventListener("click", () => syncPrefs());
      actions.appendChild(retry);
    }
    row.append(text, actions);
    return row;
  }

  // 有些页面（首页、个人主页）历史上没引入 sound.js；这里做一次懒加载兜底，
  // 保证“音效自检”在任何页面都可用。已加载的页面走同步路径，不破坏手势解锁。
  let soundLoading = null;
  function ensureSound() {
    if (window.MiniArcadeSound) return Promise.resolve(window.MiniArcadeSound);
    if (soundLoading) return soundLoading;
    soundLoading = new Promise((resolve) => {
      const self = [...document.scripts].find((s) => /settings\.js/.test(s.src || ""));
      const qs = self && self.src.includes("?") ? self.src.slice(self.src.indexOf("?")) : "";
      const tag = document.createElement("script");
      tag.src = "sound.js" + qs;
      tag.onload = () => resolve(window.MiniArcadeSound || null);
      tag.onerror = () => resolve(null);
      document.head.appendChild(tag);
    });
    return soundLoading;
  }

  // 音效自检：显示真实 AudioContext 状态，并用兼容模式兜底发声
  function audioTestRow() {
    const row = h("div", "settings-row settings-row-stack");
    const head = h("div", "settings-row-head");
    const text = h("div", "settings-text");
    text.append(
      h("span", "settings-label", "音效自检"),
      h("span", "settings-desc", "播放一段测试音，确认手机没有静音或浏览器拦截")
    );
    const btn = h("button", "btn btn-ghost btn-small", "播放测试音");
    btn.type = "button";
    const status = h("p", "audio-status");

    const describe = (r) => {
      if (!r) return "音效模块未加载";
      if (r.state === "running") {
        return "Web Audio 正常（running）。若仍听不到，请检查侧边静音键与媒体音量。";
      }
      if (r.state === "suspended") {
        return "浏览器把音频挂起了，已用兼容模式播放；请再点一次，或检查静音键。";
      }
      if (r.state === "none") return "当前浏览器不支持 Web Audio，已用兼容模式播放。";
      return "音频状态：" + r.state;
    };

    const label = { running: "running（正常）", suspended: "suspended（被挂起）", closed: "closed", none: "未初始化" };
    const cur = window.MiniArcadeSound ? MiniArcadeSound.state() : null;
    if (cur) {
      status.textContent = `当前状态：${label[cur.state] || cur.state}${cur.unlocked ? " · 已解锁" : ""}`;
    } else {
      status.textContent = "当前状态：正在加载音效模块…";
      ensureSound().then((snd) => {
        if (!status.isConnected) return;
        status.textContent = snd
          ? "当前状态：已就绪，点「播放测试音」试试"
          : "音效模块加载失败，请刷新页面后再试";
      });
    }

    btn.addEventListener("click", async () => {
      // 还没加载好：先加载，提示再点一次（保证下一次点击仍在手势同步栈里）
      if (!window.MiniArcadeSound) {
        status.textContent = "正在加载音效模块，请再点一次…";
        ensureSound().then((snd) => {
          if (!status.isConnected) return;
          status.textContent = snd
            ? "音效模块已加载，请再点一次「播放测试音」"
            : "音效模块加载失败，请刷新页面后再试";
        });
        return;
      }
      const r = await MiniArcadeSound.test();
      if (!status.isConnected) return;
      status.textContent = describe(r);
    });

    head.append(text, btn);
    row.append(head, status);
    return row;
  }

  function rerenderIfOpen() {
    // 正在拖滑块 / 正在处理滑块事件时不重建面板，否则滑块元素被替换、拖动被打断
    if (suppressRender || rangeDragging) return;
    if (overlay && !overlay.classList.contains("hidden")) render();
  }

  function render() {
    if (!bodyEl) return;
    const keepScroll = bodyEl.scrollTop;
    bodyEl.textContent = "";
    const guide = state.guide;

    // 账号同步状态：让“设置到底跟不跟账号”一眼可见
    const g0 = group("账号", "设置与指引进度会存到账号，换设备登录后自动恢复");
    g0.appendChild(syncRow());
    bodyEl.appendChild(g0);

    // 通用
    const g1 = group("通用", "音效、动效与操作手感");
    g1.append(
      switchRow("sound", "游戏音效", "落子、出牌与胜负提示音；手机静音或震动模式可能屏蔽网页声音"),
      rangeRow("volume", "音量", "70% 为默认音量", !state.sound),
      segmentRow("motion", "动画效果", "减弱后关闭大部分过渡与胜利动画", [["full", "完整"], ["reduced", "减弱"]]),
      switchRow("tapConfirm", "触屏二次确认", "手机上同一格点两次才落子，防止误触；桌面鼠标不受影响")
    );
    g1.append(audioTestRow());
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

    const [tourKey, tourName] = pageTour();
    g3.append(actionRow("本页分步引导", `${tourName}：${progressText(tourKey)}`, [
      { text: "重看", onClick: () => runTour(tourKey) }
    ]));
    g3.append(actionRow("说明书", "随时查询基础规则、每张牌的作用、流程与常见超时", [
      { text: "基础", onClick: () => openManual("site") },
      { text: "五子棋", onClick: () => openManual("gomoku") },
      { text: "围棋", onClick: () => openManual("go") },
      { text: "UNO", onClick: () => openManual("uno") },
      { text: "飞行棋", onClick: () => openManual("ludo") },
      { text: "超时", onClick: () => openManual("limits") }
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
    titleBox.append(
      h("h2", null, "设置"),
      h("p", null, "登录后自动跟随账号；未登录时只保存在本机")
    );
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
    // 本机还有没上传的改动时不能让别的标签页覆盖：否则这份改动会在内存和服务器两边都消失
    if (localDirty || isDirty()) { pushPrefs(); return; }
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

  // 切回标签页时补一次同步：在另一台设备改过设置，回来就能看到
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (Date.now() - sync.lastSyncAt < 30000) return;
    // 本机有未上传改动时：不能被服务器覆盖，但要把改动补传上去（上次上传失败也算）
    if (localDirty || isDirty()) { pushPrefs(); return; }
    syncPrefs();
  });

  // 网络恢复后自动补传一次
  window.addEventListener("online", () => { if (localDirty || isDirty()) pushPrefs(); });

  // 关页面前把没发出去的改动尽量送达
  window.addEventListener("pagehide", flushPrefs);

  return {
    DEFAULTS, get, set, reset, subscribe, apply,
    soundScale, tapConfirm, open, close, pushPrefs, syncPrefs,
    syncInfo: () => ({ loggedIn: sync.loggedIn, busy: sync.busy, error: sync.error, dirty: isDirty() }),
    isOpen: () => !!overlay && !overlay.classList.contains("hidden")
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本与页面检测
window.MiniArcadeSettings = MiniArcadeSettings;
