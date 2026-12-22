// 设置数据层：默认值、本机缓存（localStorage）、读写与订阅、账号同步。
// 只管数据，不碰设置面板的 DOM——面板在 settings.js，通过 subscribe 重绘。
const MiniArcadePrefs = (() => {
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
    theme: "dark",        // 界面主题：dark（深炭暗色）| light（暖纸浅色）
    sound: true,          // 游戏音效
    volume: 70,           // 音量 0-100（70 为基准）
    motion: prefersReduced ? "reduced" : "full", // full | reduced
    tapConfirm: true,     // 触屏落子二次确认
    haptics: true,        // 触感震动反馈（移动端轻震动）
    snakeControl: "buttons", // buttons（方向按键）| joystick（画布浮动摇杆）
    tetrisGesture: true,  // 俄罗斯方块画布滑动手势
    pingBadge: true,      // 对局房间角落显示实时网络延迟 ms
    chatBubble: true,     // 局内快捷语气泡
    showUid: true,        // 排行榜显示 UID
    autoPublic: true,     // 建房默认公开
    unoSort: true,        // UNO 手牌自动整理
    oddsBar: true,        // 对局页显示「本步胜率变化」一行小字（T6 服务端实时胜率）
    cheerBar: true,       // 对局页显示观战应援条与大事件应援按钮（T4 观战应援）
    danmaku: true,        // 应援飘屏轻弹幕（顶部 15% 安全区，最多 3 条同时显示）
    guide: true,          // 新手模式总开关
    guideBanner: true,    // 首页新手横幅
    guideAuto: "first",   // first | always | off
    guideHints: true      // 局内规则提示
  };

  const OPTIONS = {
    theme: ["dark", "light", "emerald", "crimson"],
    motion: ["full", "reduced"],
    snakeControl: ["buttons", "joystick"],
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

  const THEME_COLORS = {
    dark: "#14110e",
    light: "#ede5d4",
    emerald: "#0d1616",
    crimson: "#170f13"
  };

  function apply() {
    const html = document.documentElement;
    html.dataset.theme = state.theme;
    html.dataset.motion = state.motion;
    html.dataset.bubbles = state.chatBubble ? "1" : "0";
    html.dataset.uid = state.showUid ? "1" : "0";
    html.dataset.tapConfirm = state.tapConfirm ? "1" : "0";
    html.dataset.guide = state.guide ? "1" : "0";
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", THEME_COLORS[state.theme] || THEME_COLORS.dark);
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
      emit("*");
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
        emit("*");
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
      emit("*");
    }).catch(() => {
      localDirty = true;
      markDirty(true);
      sync.error = "网络异常，改动已暂存，联网后自动重试";
      emit("*");
    });
  }

  async function syncPrefs() {
    sync.busy = true;
    emit("*");
    try {
      const res = await fetch("/api/prefs", { cache: "no-store" });
      if (!res.ok) throw new Error("bad status " + res.status);
      const d = await res.json();
      if (!d || !d.loggedIn) {
        // 未登录：设置只留在本机，但保留 dirty 标记，登录后自动补传
        accountId = null;
        sync.loggedIn = false;
        sync.busy = false;
        emit("*");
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
        emit("*");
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
      emit("*");
    } catch (e) {
      // 离线：继续用本地缓存，下次再同步
      sync.busy = false;
      sync.error = "暂时无法连接服务器，设置会在联网后同步";
      emit("*");
    }
  }

  // 初始化：把本机设置落到 documentElement 上
  apply();

  // 多标签页之间同步（首页开着设置、游戏页同时开着的情况）
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    // 本机还有没上传的改动时不能让别的标签页覆盖：否则这份改动会在内存和服务器两边都消失
    if (localDirty || isDirty()) { pushPrefs(); return; }
    state = load();
    apply();
    emit("*");
  });

  // 等所有模块加载完再同步，确保能带上引导进度
  document.addEventListener("DOMContentLoaded", () => { syncPrefs(); });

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
    KEY, DEFAULTS, OPTIONS, get, set, reset, subscribe, apply, emit,
    soundScale, tapConfirm,
    pushPrefs, flushPrefs, syncPrefs, sync, isDirty,
    isLocalDirty: () => localDirty,
    syncInfo: () => ({ loggedIn: sync.loggedIn, busy: sync.busy, error: sync.error, dirty: isDirty() })
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供 settings.js 使用
window.MiniArcadePrefs = MiniArcadePrefs;
