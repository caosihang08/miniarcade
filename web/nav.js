// 全站统一顶部导航：左品牌与桌面直达栏 + 右图标控制区 + 移动抽屉菜单
// 页面只需写 <nav class="top-nav" data-nav="home" data-guide="uno" data-back="index.html" data-back-label="返回游戏列表"></nav>
const MiniArcadeNav = (() => {
  // 统一 24×24 线性图标（描边随文字颜色变化）
  const ICONS = {
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    home: '<path d="M3.5 10.6 12 3.4l8.5 7.2"/><path d="M5.5 9.6V20a1 1 0 0 0 1 1h3.7v-5.4h3.6V21h3.7a1 1 0 0 0 1-1V9.6"/>',
    user: '<circle cx="12" cy="8" r="3.9"/><path d="M4.6 20.2a7.4 7.4 0 0 1 14.8 0"/>',
    book: '<path d="M12 6.5c-1.7-1.5-4-2.2-6.5-2.2H3.6v13.4h2.1c2.4 0 4.5.7 6.3 2.1 1.8-1.4 3.9-2.1 6.3-2.1h2.1V4.3h-1.9c-2.5 0-4.8.7-6.5 2.2z"/><path d="M12 6.5v13.3"/>',
    gear: '<circle cx="12" cy="12" r="3.1"/><path d="M19.2 14.9a1.6 1.6 0 0 0 .32 1.77l.06.06a1.94 1.94 0 1 1-2.75 2.75l-.06-.06a1.6 1.6 0 0 0-1.77-.32 1.6 1.6 0 0 0-.97 1.47V21a1.94 1.94 0 1 1-3.88 0v-.1a1.6 1.6 0 0 0-1.05-1.46 1.6 1.6 0 0 0-1.77.32l-.06.06a1.94 1.94 0 1 1-2.75-2.75l.06-.06a1.6 1.6 0 0 0 .32-1.77 1.6 1.6 0 0 0-1.47-.97H3a1.94 1.94 0 1 1 0-3.88h.1a1.6 1.6 0 0 0 1.46-1.05 1.6 1.6 0 0 0-.32-1.77l-.06-.06a1.94 1.94 0 1 1 2.75-2.75l.06.06a1.6 1.6 0 0 0 1.77.32H9a1.6 1.6 0 0 0 .97-1.47V3a1.94 1.94 0 1 1 3.88 0v.1a1.6 1.6 0 0 0 .97 1.46 1.6 1.6 0 0 0 1.77-.32l.06-.06a1.94 1.94 0 1 1 2.75 2.75l-.06.06a1.6 1.6 0 0 0-.32 1.77V9a1.6 1.6 0 0 0 1.47.97H21a1.94 1.94 0 1 1 0 3.88h-.1a1.6 1.6 0 0 0-1.46.97z"/>',
    back: '<path d="M19 12H5.5"/><path d="m11.5 18.5-6.5-6.5 6.5-6.5"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    sword: '<path d="M14.5 3.5 20 3l-.5 5.5-8.6 8.6-4-4z"/><path d="m4.8 15.2 4 4"/><path d="m3.5 20.5 2.4-2.4"/>',
    spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M20.2 14.5A8.2 8.2 0 1 1 9.5 3.8a6.4 6.4 0 0 0 10.7 10.7z"/>',
    brand: '<rect x="3" y="3" width="8" height="8" rx="2" fill="currentColor" stroke="none"/><rect x="13" y="3" width="8" height="8" rx="4" fill="var(--accent, #e06d3b)" stroke="none"/><rect x="3" y="13" width="8" height="8" rx="4" fill="currentColor" opacity="0.35" stroke="none"/><rect x="13" y="13" width="8" height="8" rx="2" fill="currentColor" stroke="none"/>'
  };

  const icon = (name) =>
    `<svg class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"`
    + ` stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  const currentTheme = () => (window.MiniArcadeSettings ? MiniArcadeSettings.get("theme") : "dark");

  const THEME_ORDER = ["dark", "light", "emerald", "crimson"];
  const THEME_NAMES = { dark: "烛夜庄园", light: "手记羊皮", emerald: "湖景雾林", crimson: "红教堂" };
  function syncThemeBtn(btn) {
    if (!btn) return;
    const cur = currentTheme();
    const next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
    btn.innerHTML = icon(cur === "light" ? "moon" : "sun");
    const label = `当前「${THEME_NAMES[cur] || cur}」· 点击切换为「${THEME_NAMES[next]}」`;
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }

  function build(nav) {
    const guide = nav.dataset.guide || "site";
    const back = nav.dataset.back || "";
    const backHref = back === "auto" ? "index.html" : back;
    const backLabel = nav.dataset.backLabel || "返回";
    const current = nav.dataset.nav || "";
    const isChallenge = current === "challenge" || /\/challenge(\.html)?$/i.test(location.pathname);
    const isDaily = current === "daily" || /\/daily(\.html)?$/i.test(location.pathname);
    const isHome = current === "home" && !isChallenge && !isDaily;
    const hero = nav.querySelector(".nav-fallback");
    if (hero) hero.remove();

    nav.classList.add("site-nav");
    nav.innerHTML = `
      <div class="nav-left">
        <button type="button" class="nav-icon-btn nav-menu-toggle" aria-label="打开菜单"
          aria-haspopup="true" aria-expanded="false" aria-controls="siteNavPanel">
          ${icon("menu")}
        </button>
        <a class="nav-brand-link" href="index.html" aria-label="MiniArcade 首页">
          <span class="nav-logo" aria-hidden="true">${icon("brand")}</span>
          <span class="nav-brand-text">MiniArcade</span>
        </a>
        <div class="nav-desktop-links" aria-label="主导航">
          <a class="nav-link${isHome ? " is-active" : ""}"${isHome ? ' aria-current="page"' : ""} href="index.html">大厅</a>
          <a class="nav-link" href="index.html#rooms">公开房</a>
          <a class="nav-link${isDaily ? " is-active" : ""}"${isDaily ? ' aria-current="page"' : ""} href="daily.html">每日一题</a>
          <a class="nav-link${isChallenge ? " is-active" : ""}"${isChallenge ? ' aria-current="page"' : ""} href="challenge.html">挑战书</a>
          <a class="nav-link" href="index.html#leaderboardSection">排行榜</a>
        </div>
      </div>
      <div class="nav-right">
        ${back ? `<a class="nav-icon-btn nav-back" href="${esc(backHref)}" title="${esc(backLabel)}" aria-label="${esc(backLabel)}">${icon("back")}</a>` : ""}
        <button type="button" class="nav-icon-btn" data-nav-theme title="切换主题" aria-label="切换主题"></button>
        <a class="nav-icon-btn${current === "profile" ? " is-current" : ""}"${current === "profile" ? ' aria-current="page"' : ""} href="profile.html"
          title="个人主页" aria-label="个人主页">${icon("user")}</a>
        <button type="button" class="nav-icon-btn" data-nav-guide title="新手指南"
          aria-label="新手指南">${icon("book")}</button>
        <button type="button" class="nav-icon-btn" data-nav-settings title="设置"
          aria-label="设置">${icon("gear")}</button>
      </div>
      <div class="nav-panel hidden" id="siteNavPanel" role="menu" aria-label="站点菜单">
        <p class="nav-panel-label">导航</p>
        <a class="nav-panel-item${current === "home" && !isChallenge ? " is-current" : ""}" role="menuitem" href="index.html">
          <span class="nav-item-icon">${icon("home")}</span>
          <span class="nav-item-text"><b>游戏大厅</b><small>全部游戏、实时公开房与排行榜</small></span>
        </a>
        <a class="nav-panel-item${isDaily ? " is-current" : ""}" role="menuitem" href="daily.html">
          <span class="nav-item-icon">${icon("spark")}</span>
          <span class="nav-item-text"><b>每日一题</b><small>每日残局挑战与 3 项任务</small></span>
        </a>
        <a class="nav-panel-item${isChallenge ? " is-current" : ""}" role="menuitem" href="challenge.html">
          <span class="nav-item-icon">${icon("sword")}</span>
          <span class="nav-item-text"><b>异步挑战书</b><small>离线也能对弈的五子棋与象棋</small></span>
        </a>
        <a class="nav-panel-item${current === "profile" ? " is-current" : ""}" role="menuitem" href="profile.html">
          <span class="nav-item-icon">${icon("user")}</span>
          <span class="nav-item-text"><b>个人主页</b><small>战绩、成就徽章、回放与留言板</small></span>
        </a>
        <button type="button" class="nav-panel-item" role="menuitem" data-nav-guide>
          <span class="nav-item-icon">${icon("book")}</span>
          <span class="nav-item-text"><b>玩法指南</b><small>规则速查、牌型与计时说明</small></span>
        </button>
        <button type="button" class="nav-panel-item" role="menuitem" data-nav-settings>
          <span class="nav-item-icon">${icon("gear")}</span>
          <span class="nav-item-text"><b>偏好设置</b><small>主题外观、音效、触屏确认与引导</small></span>
        </button>
      </div>
    `;

    const themeBtn = nav.querySelector("[data-nav-theme]");
    syncThemeBtn(themeBtn);
    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        const cur = currentTheme();
        const next = THEME_ORDER[(THEME_ORDER.indexOf(cur) + 1) % THEME_ORDER.length];
        if (window.MiniArcadeSettings) MiniArcadeSettings.set("theme", next);
        else document.documentElement.dataset.theme = next;
        syncThemeBtn(themeBtn);
      });
    }

    const toggle = nav.querySelector(".nav-menu-toggle");
    const panel = nav.querySelector(".nav-panel");
    let releaseMenuKeys = null;
    const openPanel = () => {
      panel.classList.remove("hidden");
      nav.classList.add("menu-open");
      toggle.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-label", "收起菜单");
      if (window.MiniArcadeA11y) {
        releaseMenuKeys = MiniArcadeA11y.menuKeys(panel, () => closePanel(false));
        const first = MiniArcadeA11y.focusables(panel)[0];
        if (first) { try { first.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
      }
    };
    const closePanel = (restore) => {
      panel.classList.add("hidden");
      nav.classList.remove("menu-open");
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label", "打开菜单");
      if (releaseMenuKeys) { releaseMenuKeys(); releaseMenuKeys = null; }
      if (restore) { try { toggle.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
    };

    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      if (panel.classList.contains("hidden")) openPanel(); else closePanel();
    });
    nav.querySelectorAll(".nav-panel-item").forEach((item) => {
      item.addEventListener("click", () => closePanel());
    });
    if (nav._docClick) document.removeEventListener("click", nav._docClick);
    if (nav._docKey) document.removeEventListener("keydown", nav._docKey);
    nav._docClick = (e) => {
      if (!nav.contains(e.target)) closePanel();
    };
    nav._docKey = (e) => {
      if (e.key === "Escape" && !panel.classList.contains("hidden")) closePanel(true);
    };
    document.addEventListener("click", nav._docClick);
    document.addEventListener("keydown", nav._docKey);

    const backLink = nav.querySelector(".nav-back");
    if (back && back === "auto" && backLink) {
      let ref = null;
      try { ref = document.referrer ? new URL(document.referrer) : null; } catch (e) { ref = null; }
      const same = !!ref && ref.origin === location.origin;
      const fromAuth = same && /\/auth(\.html)?$/.test(ref.pathname);
      if (same && !fromAuth) {
        backLink.addEventListener("click", (e) => {
          e.preventDefault();
          history.back();
        });
      }
    }

    const openGuide = () => {
      closePanel();
      if (window.MiniArcadeGuide && MiniArcadeGuide.openManual) MiniArcadeGuide.openManual(guide);
    };
    const openSettings = () => {
      closePanel();
      if (window.MiniArcadeSettings && MiniArcadeSettings.open) MiniArcadeSettings.open();
    };
    nav.querySelectorAll("[data-nav-guide]").forEach((b) => b.addEventListener("click", openGuide));
    nav.querySelectorAll("[data-nav-settings]").forEach((b) => b.addEventListener("click", openSettings));
  }

  const nodes = document.querySelectorAll(".top-nav");
  nodes.forEach(build);

  if (window.MiniArcadeSettings && typeof MiniArcadeSettings.subscribe === "function") {
    MiniArcadeSettings.subscribe((key) => {
      if (key !== "theme" && key !== "*") return;
      document.querySelectorAll(".top-nav [data-nav-theme]").forEach(syncThemeBtn);
    });
  }

  // 注册 PWA Service Worker（单机离线秒开 + 版本化静态资源缓存）
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }

  return { rebuild: () => document.querySelectorAll(".top-nav").forEach(build) };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本检测
window.MiniArcadeNav = MiniArcadeNav;
