// 无障碍小工具：焦点陷阱、焦点还原、菜单方向键导航。
// 所有页面在 settings.js 之前加载，供设置面板、说明书与导航菜单共用。
const MiniArcadeA11y = (() => {
  const FOCUSABLE = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type=hidden])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])"
  ].join(",");

  // 容器里当前真的能聚焦的元素（排除隐藏、禁用、aria-hidden）
  function focusables(root) {
    return [...root.querySelectorAll(FOCUSABLE)].filter((el) => {
      if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") return false;
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      return el.offsetParent !== null || style.position === "fixed";
    });
  }

  // 让 Tab / Shift+Tab 在容器内循环，焦点不会跑到后面的页面内容上；返回解绑函数。
  // 每次按键都重新取一次可聚焦元素：面板内容会被重绘，缓存列表会失效。
  function trapFocus(container) {
    const onKey = (e) => {
      if (e.key !== "Tab") return;
      const list = focusables(container);
      if (!list.length) { e.preventDefault(); return; }
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      const inside = container.contains(active);
      if (e.shiftKey && (!inside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }

  // 关闭浮层后把焦点还给打开它的元素
  function restoreFocus(el) {
    if (!el || typeof el.focus !== "function") return;
    try { el.focus({ preventScroll: true }); } catch (e) { /* 元素可能已卸载 */ }
  }

  // role="menu" 的键盘操作：上下移动、Home/End 跳首尾、Tab 关闭（不阻止默认行为，焦点自然往下走）
  function menuKeys(container, onClose) {
    const onKey = (e) => {
      const items = focusables(container);
      if (!items.length) return;
      const i = items.indexOf(document.activeElement);
      const move = (n) => {
        e.preventDefault();
        items[((n % items.length) + items.length) % items.length].focus();
      };
      if (e.key === "ArrowDown") move(i < 0 ? 0 : i + 1);
      else if (e.key === "ArrowUp") move(i <= 0 ? -1 : i - 1);
      else if (e.key === "Home") move(0);
      else if (e.key === "End") move(items.length - 1);
      else if (e.key === "Tab" && onClose) onClose();
    };
    container.addEventListener("keydown", onKey);
    return () => container.removeEventListener("keydown", onKey);
  }

  // 统一弹窗无障碍包装：ARIA 角色、焦点陷阱、Escape / 点击遮罩关闭、关闭后焦点还原
  function bindModal(overlayEl, onClose) {
    if (!overlayEl) return { open() {}, close() {} };
    if (!overlayEl.hasAttribute("role")) overlayEl.setAttribute("role", "dialog");
    overlayEl.setAttribute("aria-modal", "true");
    let releaseTrap = null;
    let triggerEl = null;
    let onKey = null;

    const cleanup = (restore) => {
      if (releaseTrap) { releaseTrap(); releaseTrap = null; }
      if (onKey) { document.removeEventListener("keydown", onKey); onKey = null; }
      const back = triggerEl;
      triggerEl = null;
      if (restore && back) restoreFocus(back);
    };

    const close = (restore = true) => {
      if (overlayEl.classList.contains("hidden")) { cleanup(false); return; }
      overlayEl.classList.add("hidden");
      cleanup(restore);
      if (typeof onClose === "function") { try { onClose(); } catch (e) { /* 忽略 */ } }
    };

    const open = (trigger) => {
      triggerEl = trigger || document.activeElement;
      overlayEl.classList.remove("hidden");
      cleanup(false);
      triggerEl = trigger || triggerEl;
      releaseTrap = trapFocus(overlayEl);
      onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); close(true); } };
      document.addEventListener("keydown", onKey);
      const first = focusables(overlayEl)[0];
      if (first) { try { first.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
    };

    overlayEl.addEventListener("click", (e) => {
      if (e.target === overlayEl) close(true);
    });

    return { open, close };
  }

  // role="tablist" 键盘方向键导航与 roving tabindex（ArrowLeft/ArrowRight/Home/End）
  function bindTablist(tablistEl, onActivate) {
    if (!tablistEl) return () => {};
    const visibleTabs = () => [...tablistEl.querySelectorAll('[role="tab"]')].filter((t) => {
      if (t.classList.contains("hidden") || t.hasAttribute("disabled")) return false;
      const st = getComputedStyle(t);
      return st.display !== "none" && st.visibility !== "hidden";
    });
    const syncTabindex = (activeTab) => {
      const list = visibleTabs();
      list.forEach((t) => {
        const on = activeTab ? t === activeTab : t.getAttribute("aria-selected") === "true";
        t.tabIndex = on ? 0 : -1;
      });
    };
    const onKey = (e) => {
      const list = visibleTabs();
      if (!list.length) return;
      const i = list.indexOf(document.activeElement);
      if (i < 0) return;
      let nextIdx = -1;
      if (e.key === "ArrowRight") nextIdx = (i + 1) % list.length;
      else if (e.key === "ArrowLeft") nextIdx = (i - 1 + list.length) % list.length;
      else if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = list.length - 1;
      if (nextIdx < 0) return;
      e.preventDefault();
      const target = list[nextIdx];
      syncTabindex(target);
      try { target.focus(); } catch (err) { /* 忽略 */ }
      if (typeof onActivate === "function") onActivate(target);
      else target.click();
    };
    syncTabindex();
    tablistEl.addEventListener("keydown", onKey);
    return () => tablistEl.removeEventListener("keydown", onKey);
  }

  return { focusables, trapFocus, restoreFocus, menuKeys, bindModal, bindTablist };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本使用
window.MiniArcadeA11y = MiniArcadeA11y;
