// ===== 新手指引 / 说明书 =====
// 三层设计：
//   1. 局外：首页新手横幅 + 站点分步引导（登录、选游戏、公开房、排行榜、设置）
//   2. 局内：进入游戏时的一次性分步高亮，以及"第一次遇到某条规则"的小贴士
//   3. 说明书：任意页面打开，按 基础 / 五子棋 / 围棋 / UNO / 飞行棋 / 超时 分类，可搜索
// 进度存在本机 localStorage，设置面板可重置。
const MiniArcadeGuide = (() => {
  const PROGRESS_KEY = "miniarcade_guide_v1";

  const settings = window.MiniArcadeSettings || null;
  const sg = (key, fallback) => (settings ? settings.get(key) : fallback);
  const enabled = () => sg("guide", true);
  const reducedMotion = () => sg("motion", "full") === "reduced";

  // ===== 进度 =====
  let progressState = loadProgress();
  let suppressPush = false;

  function loadProgress() {
    try {
      const raw = JSON.parse(localStorage.getItem(PROGRESS_KEY) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch (e) { return {}; }
  }

  function saveProgress() {
    try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(progressState)); } catch (e) { /* 忽略 */ }
    // 引导进度也跟账号走；importProgress 写入时不回推，避免循环
    if (!suppressPush && window.MiniArcadeSettings && MiniArcadeSettings.pushPrefs) {
      MiniArcadeSettings.pushPrefs();
    }
  }

  function exportProgress() {
    try { return JSON.parse(JSON.stringify(progressState)); } catch (e) { return {}; }
  }

  function importProgress(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    suppressPush = true;
    progressState = data;
    saveProgress();
    suppressPush = false;
    const mount = document.getElementById("guideBannerMount");
    if (mount) renderBanner(mount);
  }

  function progress(key) {
    return progressState[key] || null;
  }

  function markSeen(key) {
    progressState[key] = { ...(progressState[key] || {}), seen: true, at: Date.now() };
    saveProgress();
    try { window.dispatchEvent(new CustomEvent("miniarcade:guide-seen", { detail: { key } })); } catch (e) { /* 忽略 */ }
  }

  function resetAll() {
    progressState = {};
    saveProgress();
    try { window.dispatchEvent(new CustomEvent("miniarcade:guide-reset")); } catch (e) { /* 忽略 */ }
  }

  // 说明书 / 超时速查 / 分步引导的内容数据在 guide-data.js（纯数据，改文案不用碰机制）
  const { MANUAL, LIMITS, TOURS } = window.MiniArcadeGuideData;

  // ===== 通用 DOM 工具 =====
  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  // ===== 局内小贴士 =====
  let hintRoot = null;

  function ensureHintRoot() {
    if (hintRoot) return hintRoot;
    hintRoot = h("div", "guide-hint-root");
    document.body.appendChild(hintRoot);
    return hintRoot;
  }

  function hint(text) {
    if (!enabled() || !sg("guideHints", true)) return;
    if (tour.key) return; // 引导进行中不叠加
    const root = ensureHintRoot();
    while (root.children.length >= 1) root.removeChild(root.firstChild);
    const box = h("div", "guide-hint");
    const tag = h("span", "guide-hint-tag", "小贴士");
    const body = h("span", "guide-hint-text", text);
    const close = h("button", "guide-hint-close", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "关闭提示");
    let timer = null;
    const hide = () => {
      clearTimeout(timer);
      box.classList.remove("show");
      setTimeout(() => box.remove(), 260);
    };
    close.addEventListener("click", hide);
    box.append(tag, body, close);
    root.appendChild(box);
    requestAnimationFrame(() => box.classList.add("show"));
    timer = setTimeout(hide, 7000);
  }

  // 只在第一次遇到时提示（按 game:id 记录）
  function hintOnce(game, id, text) {
    if (!enabled() || !sg("guideHints", true)) return;
    if (tour.key) return;
    const key = game + ":" + id;
    progressState.hints = progressState.hints || {};
    if (progressState.hints[key]) return;
    progressState.hints[key] = Date.now();
    saveProgress();
    hint(text);
  }

  // ===== 分步引导 =====
  const tour = { key: null, steps: [], index: 0, root: null, spot: null, card: null, onDone: null };

  function clearTourDom() {
    if (tour.root) {
      tour.root.remove();
      tour.root = null;
      tour.spot = null;
      tour.card = null;
    }
  }

  function stopTour(markCurrentSeen) {
    cancelPendingTour();
    if (!tour.key) return;
    const key = tour.key;
    clearTourDom();
    tour.key = null;
    tour.steps = [];
    tour.index = 0;
    const cb = tour.onDone;
    tour.onDone = null;
    window.removeEventListener("resize", relayoutCurrent);
    window.removeEventListener("scroll", relayoutCurrent, true);
    if (markCurrentSeen !== false) markSeen(key);
    if (typeof cb === "function") { try { cb(); } catch (e) { /* 忽略 */ } }
  }

  function relayoutCurrent() {
    if (!tour.key) return;
    const step = tour.steps[tour.index];
    if (!step || !step.target) return;
    const el = document.querySelector(step.target);
    if (el && isVisible(el)) layout(el);
  }

  function layout(el) {
    if (!tour.spot || !tour.card) return;
    const pad = 8;
    const r = el.getBoundingClientRect();
    tour.spot.style.top = Math.max(4, r.top - pad) + "px";
    tour.spot.style.left = Math.max(4, r.left - pad) + "px";
    tour.spot.style.width = Math.min(window.innerWidth - 8, r.width + pad * 2) + "px";
    tour.spot.style.height = Math.min(window.innerHeight - 8, r.height + pad * 2) + "px";
    tour.spot.style.opacity = "1";

    tour.card.style.visibility = "hidden";
    const cw = Math.min(360, window.innerWidth - 32);
    tour.card.style.width = cw + "px";
    const myIndex = tour.index;
    requestAnimationFrame(() => {
      if (!tour.card || tour.index !== myIndex) return;
      const ch = tour.card.offsetHeight;
      const vw = window.innerWidth, vh = window.innerHeight;
      let left = r.left + r.width / 2 - cw / 2;
      left = Math.max(16, Math.min(vw - cw - 16, left));
      let top = r.bottom + 16;
      if (top + ch > vh - 16) top = r.top - ch - 16;
      if (top < 16) top = Math.max(16, vh - ch - 16);
      tour.card.style.left = left + "px";
      tour.card.style.top = top + "px";
      tour.card.style.visibility = "visible";
    });
  }

  function buildTourCard() {
    const card = h("div", "guide-tour-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-live", "polite");
    return card;
  }

  function showStep(index) {
    if (!tour.key) return;
    const steps = tour.steps;
    if (index < 0) index = 0;
    if (index >= steps.length) { stopTour(true); return; }
    tour.index = index;
    const step = steps[index];

    const card = tour.card;
    card.textContent = "";

    const head = h("div", "guide-tour-head");
    const stepNo = h("span", "guide-tour-step", `${index + 1} / ${steps.length}`);
    const skip = h("button", "guide-tour-skip", "跳过");
    skip.type = "button";
    skip.addEventListener("click", () => stopTour(true));
    head.append(stepNo, skip);

    const title = h("h3", "guide-tour-title", step.title || "");
    const text = h("p", "guide-tour-text", step.text || "");

    const dots = h("div", "guide-tour-dots");
    steps.forEach((_, i) => {
      const d = h("span", "guide-dot" + (i === index ? " active" : ""));
      dots.appendChild(d);
    });

    const foot = h("div", "guide-tour-foot");
    const prev = h("button", "btn btn-ghost btn-small", "上一步");
    prev.type = "button";
    prev.disabled = index === 0;
    prev.addEventListener("click", () => showStep(index - 1));
    const next = h("button", "btn btn-small", index === steps.length - 1 ? "完成" : "下一步");
    next.type = "button";
    next.addEventListener("click", () => showStep(index + 1));
    foot.append(prev, dots, next);

    card.append(head, title, text, foot);

    if (!step.target) {
      if (tour.spot) tour.spot.style.opacity = "0";
      card.classList.add("is-center");
      card.style.left = "50%";
      card.style.top = "50%";
      card.style.transform = "translate(-50%, -50%)";
      card.style.visibility = "visible";
      return;
    }

    card.classList.remove("is-center");
    card.style.transform = "none";
    const el = document.querySelector(step.target);
    if (!el) { showStep(index + 1); return; }
    try { el.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" }); } catch (e) { el.scrollIntoView(); }
    // 等滚动稳定后再测量；引导层本身不拦截点击，避免挡住高亮对象
    setTimeout(() => {
      if (!tour.key || tour.index !== index) return;
      const now = document.querySelector(step.target);
      if (now) layout(now);
    }, reducedMotion() ? 40 : 320);
  }

  function startTour(key, opts = {}) {
    if (!opts.force && !enabled()) return false;
    const def = TOURS[key];
    if (!def) return false;
    if (tour.key) stopTour(false);
    const steps = def.steps.filter((s) => !s.target || isVisible(document.querySelector(s.target)));
    if (!steps.length) return false;

    tour.key = key;
    tour.steps = steps;
    tour.index = 0;
    tour.onDone = opts.onDone || null;

    const root = h("div", "guide-tour");
    const spot = h("div", "guide-spotlight");
    const card = buildTourCard();
    root.append(spot, card);
    document.body.appendChild(root);

    tour.root = root;
    tour.spot = spot;
    tour.card = card;

    window.addEventListener("resize", relayoutCurrent);
    window.addEventListener("scroll", relayoutCurrent, true);

    showStep(0);
    return true;
  }

  // 自动触发：first = 只第一次；always = 每次都播；off = 不播
  let tourTimer = null;   // maybeTour 的延时句柄：打开设置/说明书时必须能取消，否则引导会盖在浮层上面

  function cancelPendingTour() {
    if (tourTimer) { clearTimeout(tourTimer); tourTimer = null; }
  }

  function maybeTour(key, opts = {}) {
    if (!enabled()) return;
    const mode = sg("guideAuto", "first");
    if (mode === "off") return;
    if (mode === "first" && progress(key) && progress(key).seen) return;
    const delay = opts.delay === undefined ? 420 : opts.delay;
    cancelPendingTour();
    tourTimer = setTimeout(() => {
      tourTimer = null;
      startTour(key, opts);
    }, delay);
  }

  // ===== 说明书 =====
  let manual = null;
  let manualOpener = null;        // 打开说明书前的焦点元素，关闭时还原
  let releaseManualTrap = null;   // 焦点陷阱的解绑函数
  let manualBody = null;
  let manualTabs = null;
  let searchInput = null;
  let activeTab = "site";

  function manualText(section) {
    const parts = [section.title];
    for (const item of section.body || []) {
      if (typeof item === "string") parts.push(item);
      else if (item.list) parts.push(item.list.join(" "));
      else if (item.steps) parts.push(item.steps.join(" "));
      else if (item.note) parts.push(item.note);
    }
    for (const c of section.cards || []) parts.push(c.name + " " + c.desc);
    return parts.join(" ").toLowerCase();
  }

  function renderSection(section) {
    const box = h("section", "manual-section");
    box.appendChild(h("h3", null, section.title));
    for (const item of section.body || []) {
      if (typeof item === "string") {
        box.appendChild(h("p", null, item));
      } else if (item.list) {
        const ul = h("ul", "manual-list");
        for (const li of item.list) ul.appendChild(h("li", null, li));
        box.appendChild(ul);
      } else if (item.steps) {
        const ol = h("ol", "manual-steps");
        for (const li of item.steps) ol.appendChild(h("li", null, li));
        box.appendChild(ol);
      } else if (item.note) {
        box.appendChild(h("p", "manual-note", item.note));
      }
    }
    if (section.cards) {
      const grid = h("div", "manual-cards");
      for (const c of section.cards) {
        const card = h("div", "manual-card");
        const face = h("span", "manual-card-face tone-" + (c.tone || "w"), c.face);
        const info = h("div", "manual-card-info");
        info.append(h("b", null, c.name), h("span", null, c.desc));
        card.append(face, info);
        grid.appendChild(card);
      }
      box.appendChild(grid);
    }
    return box;
  }

  function renderLimits() {
    const box = h("div", "manual-limits");
    for (const row of LIMITS) {
      const item = h("div", "manual-limit");
      const main = h("div", "manual-limit-main");
      main.append(h("span", "manual-limit-label", row.label), h("span", "manual-limit-value", row.value));
      item.append(main, h("span", "manual-limit-note", row.note));
      box.appendChild(item);
    }
    return box;
  }

  function renderManual() {
    if (!manualBody) return;
    manualBody.textContent = "";
    const q = (searchInput.value || "").trim().toLowerCase();

    if (q) {
      let hits = 0;
      for (const key of Object.keys(MANUAL)) {
        const guide = MANUAL[key];
        const matched = guide.sections.filter((s) => manualText(s).includes(q));
        if (!matched.length) continue;
        hits += matched.length;
        const wrap = h("div", "manual-search-group");
        wrap.appendChild(h("h3", "manual-search-title", guide.name));
        for (const s of matched) wrap.appendChild(renderSection(s));
        manualBody.appendChild(wrap);
      }
      const limitHits = LIMITS.filter((r) => (r.label + r.value + r.note).toLowerCase().includes(q));
      if (limitHits.length) {
        hits += limitHits.length;
        const wrap = h("div", "manual-search-group");
        wrap.appendChild(h("h3", "manual-search-title", "超时与限额"));
        const mini = h("div", "manual-limits");
        for (const r of limitHits) {
          const item = h("div", "manual-limit");
          const main = h("div", "manual-limit-main");
          main.append(h("span", "manual-limit-label", r.label), h("span", "manual-limit-value", r.value));
          item.append(main, h("span", "manual-limit-note", r.note));
          mini.appendChild(item);
        }
        wrap.appendChild(mini);
        manualBody.appendChild(wrap);
      }
      if (!hits) {
        const empty = h("p", "manual-empty", "没有找到匹配内容，换个词试试（例如「+4」「掉线」「积分」）。");
        manualBody.appendChild(empty);
      }
      return;
    }

    if (activeTab === "limits") {
      manualBody.appendChild(h("p", "manual-intro", "所有会「等一等」的规则都在这里：超时、冷却与每日限额。"));
      manualBody.appendChild(renderLimits());
      return;
    }

    const guide = MANUAL[activeTab];
    if (!guide) return;
    manualBody.appendChild(h("p", "manual-intro", guide.intro));
    for (const section of guide.sections) manualBody.appendChild(renderSection(section));
  }

  function syncTabs() {
    if (!manualTabs) return;
    for (const b of manualTabs.querySelectorAll(".manual-tab")) {
      const on = b.dataset.tab === activeTab && !(searchInput.value || "").trim();
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    }
  }

  function buildManual() {
    manual = h("div", "guide-overlay hidden");
    manual.id = "maGuide";
    const sheet = h("div", "manual-sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-label", "新手指南与说明书");

    const head = h("header", "manual-head");
    const titleBox = h("div", "manual-title");
    titleBox.append(h("h2", null, "新手指南"), h("p", null, "规则、超时、牌型与设置，一页查完"));
    const close = h("button", "sheet-close", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "关闭说明书");
    close.addEventListener("click", closeManual);
    head.append(titleBox, close);

    const tools = h("div", "manual-tools");
    searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "manual-search";
    searchInput.placeholder = "搜索：+4、掉线、积分、观战…";
    searchInput.setAttribute("aria-label", "搜索说明书");
    searchInput.addEventListener("input", () => { syncTabs(); renderManual(); });
    tools.appendChild(searchInput);

    manualTabs = h("div", "manual-tabs");
    manualTabs.setAttribute("role", "tablist");
    const tabs = [
      ["site", "基础"],
      ["gomoku", "五子棋"],
      ["go", "围棋"],
      ["uno", "UNO"],
      ["ludo", "飞行棋"],
      ["chess", "中国象棋"],
      ["drawguess", "你画我猜"],
      ["tetris", "俄罗斯方块"],
      ["doudizhu", "斗地主"],
      ["snake", "贪吃蛇"],
      ["codenames", "行动代号"],
      ["hockey", "桌面冰球"],
      ["reversi", "黑白棋"],
      ["mines", "庄园排雷"],
      ["battleship", "海战奇谋"],
      ["yahtzee", "庄园十三骰"],
      ["match3", "秘石连消"],
      ["limits", "超时"]
    ];
    for (const [key, name] of tabs) {
      const b = h("button", "manual-tab" + (key === activeTab ? " active" : ""), name);
      b.type = "button";
      b.dataset.tab = key;
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", key === activeTab ? "true" : "false");
      b.addEventListener("click", () => {
        activeTab = key;
        searchInput.value = "";
        syncTabs();
        renderManual();
        manualBody.scrollTop = 0;
      });
      manualTabs.appendChild(b);
    }

    manualBody = h("div", "manual-body");

    const foot = h("footer", "manual-foot");
    const tourBtn = h("button", "btn btn-ghost btn-small", "看一遍分步引导");
    tourBtn.type = "button";
    tourBtn.addEventListener("click", () => {
      // 页签 → 路线：说明书页签名与 TOURS 的 key 不同名（uno→unoLobby 等）
      const map = { site: "site", limits: "site", gomoku: "gomoku", go: "go", uno: "unoLobby", ludo: "ludoLobby", chess: "chess", drawguess: "drawLobby", tetris: "tetrisLobby", doudizhu: "doudizhuLobby", snake: "snakeLobby", codenames: "codenamesLobby", hockey: "hockeyLobby" };
      const key = map[activeTab] || "site";
      closeManual();
      setTimeout(() => startTour(key, { force: true }), 120);
    });
    const settingsBtn = h("button", "btn btn-small", "打开设置");
    settingsBtn.type = "button";
    settingsBtn.addEventListener("click", () => {
      closeManual();
      if (settings && settings.open) settings.open();
    });
    foot.append(tourBtn, settingsBtn);

    sheet.append(head, tools, manualTabs, manualBody, foot);
    manual.appendChild(sheet);
    manual.addEventListener("click", (e) => { if (e.target === manual) closeManual(); });
    document.body.appendChild(manual);
  }

  function openManual(game, opts = {}) {
    if (!manual) buildManual();
    cancelPendingTour();        // 说明书盖在引导之上：连还没开始的延时引导一起取消
    if (tour.key) stopTour(false); // 说明书盖在引导之上，先把引导收起来
    activeTab = game === "limits" ? "limits" : (MANUAL[game] ? game : "site");
    if (!opts.keepSearch) searchInput.value = "";
    syncTabs();
    renderManual();
    manual.classList.remove("hidden");
    document.documentElement.classList.add("manual-open");
    manualOpener = document.activeElement;
    if (window.MiniArcadeA11y) releaseManualTrap = MiniArcadeA11y.trapFocus(manual);
    manualBody.scrollTop = 0;
    // 手机上聚焦搜索框会弹键盘挡住内容，只在宽屏自动聚焦
    if (window.innerWidth > 720) {
      setTimeout(() => { try { searchInput.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }, 60);
    }
  }

  function closeManual() {
    if (!manual) return;
    manual.classList.add("hidden");
    document.documentElement.classList.remove("manual-open");
    if (releaseManualTrap) { releaseManualTrap(); releaseManualTrap = null; }
    if (window.MiniArcadeA11y) MiniArcadeA11y.restoreFocus(manualOpener);
    manualOpener = null;
  }

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (tour.key) { stopTour(true); return; }
    if (manual && !manual.classList.contains("hidden")) closeManual();
  });

  // ===== 首页新手横幅 =====
  function renderBanner(mount) {
    if (!mount) return;
    mount.textContent = "";
    if (!enabled() || !sg("guideBanner", true)) return;
    const p = progress("site");
    if (p && (p.seen || p.bannerDismissed)) return;

    const bar = h("div", "guide-banner");
    const icon = h("span", "guide-banner-icon", "?");
    const text = h("div", "guide-banner-text");
    text.append(
      h("b", null, "第一次来？30 秒上手"),
      h("span", null, "看看登录、选游戏、进房间和积分怎么运作；不熟规则也能随时查说明书。")
    );
    const actions = h("div", "guide-banner-actions");
    const start = h("button", "btn btn-small", "开始引导");
    start.type = "button";
    start.addEventListener("click", () => startTour("site", { force: true, onDone: () => renderBanner(mount) }));
    const read = h("button", "btn btn-ghost btn-small", "看说明书");
    read.type = "button";
    read.addEventListener("click", () => openManual("site"));
    const close = h("button", "guide-banner-close", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "不再显示");
    close.addEventListener("click", () => {
      progressState.site = { ...(progressState.site || {}), bannerDismissed: true };
      saveProgress();
      renderBanner(mount);
    });
    actions.append(start, read, close);
    bar.append(icon, text, actions);
    mount.appendChild(bar);
  }

  // 打开设置时收起引导，避免两个浮层叠在一起
  window.addEventListener("miniarcade:settings-open", () => {
    cancelPendingTour();
    if (tour.key) stopTour(false);
  });

  window.addEventListener("miniarcade:guide-seen", (e) => {
    if (!e.detail || e.detail.key !== "site") return;
    const mount = document.getElementById("guideBannerMount");
    if (mount) renderBanner(mount);
  });

  // 重置指引进度后，首页横幅重新出现
  window.addEventListener("miniarcade:guide-reset", () => {
    const mount = document.getElementById("guideBannerMount");
    if (mount) renderBanner(mount);
  });

  // 任意页面只要放了 [data-open-guide="game"] 按钮，就能打开对应说明书
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-open-guide]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        openManual(btn.getAttribute("data-open-guide") || "site");
      });
    });
  });

  return {
    progress, resetAll, startTour, maybeTour, hint, hintOnce,
    openManual, closeManual, renderBanner,
    exportProgress, importProgress,
    tours: Object.keys(TOURS)
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本与页面检测
window.MiniArcadeGuide = MiniArcadeGuide;
