// 全站统一顶部导航：左上角菜单 + 右侧图标入口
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
    cards: '<rect x="3.2" y="6.2" width="10.4" height="14" rx="2"/><path d="M6.8 3.4h9.4a2 2 0 0 1 2 2v10.4"/>'
  };

  const icon = (name) =>
    `<svg class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"`
    + ` stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;

  // data-* 里的值虽然现在全是静态字面量，但拼进 innerHTML 前统一转义：
  // 以后任何页面改成从 URL 参数填充都不会变成注入点（CSP 拦不住 innerHTML 注入的 HTML）
  const esc = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  function build(nav) {
    const guide = nav.dataset.guide || "site";
    const back = nav.dataset.back || "";
    // auto：按来源判断回上一页，静态兜底回首页
    const backHref = back === "auto" ? "index.html" : back;
    const backLabel = nav.dataset.backLabel || "返回";
    const current = nav.dataset.nav || "";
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
          <span class="nav-logo">M</span>
          <span class="nav-brand-text">MiniArcade</span>
        </a>
      </div>
      <div class="nav-right">
        ${back ? `<a class="nav-icon-btn nav-back" href="${esc(backHref)}" title="${esc(backLabel)}" aria-label="${esc(backLabel)}">${icon("back")}</a>` : ""}
        <a class="nav-icon-btn${current === "profile" ? " is-current" : ""}" href="profile.html"
          title="个人主页" aria-label="个人主页">${icon("user")}</a>
        <button type="button" class="nav-icon-btn" data-nav-guide title="新手指南"
          aria-label="新手指南">${icon("book")}</button>
        <button type="button" class="nav-icon-btn" data-nav-settings title="设置"
          aria-label="设置">${icon("gear")}</button>
      </div>
      <div class="nav-panel hidden" id="siteNavPanel" role="menu" aria-label="站点菜单">
        <p class="nav-panel-label">导航</p>
        <a class="nav-panel-item${current === "home" ? " is-current" : ""}" role="menuitem" href="index.html">
          <span class="nav-item-icon">${icon("home")}</span>
          <span class="nav-item-text"><b>游戏首页</b><small>全部游戏、公开房间与排行榜</small></span>
        </a>
        <a class="nav-panel-item${current === "profile" ? " is-current" : ""}" role="menuitem" href="profile.html">
          <span class="nav-item-icon">${icon("user")}</span>
          <span class="nav-item-text"><b>个人主页</b><small>资料、战绩、对局回放与留言板</small></span>
        </a>
        <button type="button" class="nav-panel-item" role="menuitem" data-nav-guide>
          <span class="nav-item-icon">${icon("book")}</span>
          <span class="nav-item-text"><b>新手指南</b><small>规则、牌型与常见超时</small></span>
        </button>
        <button type="button" class="nav-panel-item" role="menuitem" data-nav-settings>
          <span class="nav-item-icon">${icon("gear")}</span>
          <span class="nav-item-text"><b>设置</b><small>音效、动效、触屏确认与引导</small></span>
        </button>
        <p class="nav-panel-foot">MiniArcade · 打开就能玩</p>
      </div>
    `;

    const toggle = nav.querySelector(".nav-menu-toggle");
    const panel = nav.querySelector(".nav-panel");
    let releaseMenuKeys = null;
    const openPanel = () => {
      panel.classList.remove("hidden");
      nav.classList.add("menu-open");
      toggle.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-label", "收起菜单");
      // role="menu" 的键盘操作：打开后焦点进菜单，上下键移动，Tab 关闭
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
    // document 级监听必须可重复绑定：rebuild() 再跑一次时先解绑，否则监听会叠加
    if (nav._docClick) document.removeEventListener("click", nav._docClick);
    if (nav._docKey) document.removeEventListener("keydown", nav._docKey);
    nav._docClick = (e) => {
      if (!nav.contains(e.target)) closePanel();
    };
    nav._docKey = (e) => {
      // 只在菜单开着时响应；关闭后把焦点还给菜单按钮
      if (e.key === "Escape" && !panel.classList.contains("hidden")) closePanel(true);
    };
    document.addEventListener("click", nav._docClick);
    document.addEventListener("keydown", nav._docKey);

    // data-back="auto"：从站内其他页面进来时回上一页，直接打开则回首页
    const backLink = nav.querySelector(".nav-back");
    if (back && back === "auto" && backLink) {
      let ref = null;
      try { ref = document.referrer ? new URL(document.referrer) : null; } catch (e) { ref = null; }
      const same = !!ref && ref.origin === location.origin;
      // auth 页会主动跳回，回退会形成死循环，排除掉
      const fromAuth = same && /\/auth(\.html)?$/.test(ref.pathname);
      if (same && !fromAuth) {
        backLink.addEventListener("click", (e) => {
          e.preventDefault();
          history.back();
        });
      }
    }

    // 指南 / 设置：直接调用共享模块，避免依赖 data 属性的绑定时机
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

  return { rebuild: () => document.querySelectorAll(".top-nav").forEach(build) };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本检测
window.MiniArcadeNav = MiniArcadeNav;
