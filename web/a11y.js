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

  return { focusables, trapFocus, restoreFocus, menuKeys };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本使用
window.MiniArcadeA11y = MiniArcadeA11y;
