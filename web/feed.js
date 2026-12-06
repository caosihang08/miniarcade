// 战报栏：三款游戏共用的事件展示组件
// 只负责"把重要事件记下来并好看地展示"，不参与任何规则判定。
// 用法：const feed = MiniArcadeFeed.create(el); feed.push("capture", "张三 撞下 李四 的大运");
(function () {
  "use strict";

  const ICONS = {
    capture: '<path d="M4 20 20 4M14 4h6v6"/><path d="M4 4l16 16" opacity=".55"/>',
    six: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><circle cx="8.5" cy="8.5" r="1.4"/><circle cx="15.5" cy="8.5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="8.5" cy="15.5" r="1.4"/><circle cx="15.5" cy="15.5" r="1.4"/>',
    uno: '<rect x="6" y="3" width="12" height="18" rx="2.5"/><path d="M9.5 8.5h5l-2.5 4h2.5l-5 4 1.5-3.5H9z" fill="currentColor" stroke="none"/>',
    call: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M17 8.5a5 5 0 0 1 0 7"/>',
    penalty: '<path d="M12 3 3 20h18z"/><path d="M12 9v5M12 17v.5"/>',
    home: '<path d="M5 21V4M5 4h9l-1.5 3L14 10H5"/>',
    truck: '<path d="M2 16V7h10v9"/><path d="M12 10h4l3 4v2h-7"/><circle cx="6" cy="18" r="1.8"/><circle cx="16" cy="18" r="1.8"/>',
    win: '<path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M7 5H4v2a3 3 0 0 0 3 3M17 5h3v2a3 3 0 0 1-3 3"/><path d="M12 13v4M8.5 20h7"/>',
    start: '<path d="M6 4l14 8-14 8z"/>',
    undo: '<path d="M4 12a8 8 0 1 0 3-6.2"/><path d="M4 4v5h5"/>',
    resign: '<path d="M5 21V4M5 4h9l-1.5 3L14 10H5"/><path d="M15 15l6 6M21 15l-6 6"/>',
    timeout: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    four: '<path d="M5 19V6M9 19V6M13 19V6M17 19V6"/><path d="M3 10h18"/>',
    check: '<path d="M12 3 4 7v6c0 4 3.4 6.8 8 8 4.6-1.2 8-4 8-8V7z"/><path d="M12 8v5M12 16v.5"/>',
    mate: '<path d="M4 18h16"/><path d="M6 18V9l3 3 3-6 3 6 3-3v9"/><circle cx="12" cy="4" r="1.2"/>',
    round_start: '<path d="M4 20h16"/><path d="M6 16c1.5-4 3-6 4.5-6S13 12 14 12s2-1 2.5-3"/><path d="M17 4l3 3-3 3"/>',
    guessed: '<path d="M4 12.5l5 5L20 6.5"/>',
    round_end: '<path d="M5 4h14v11H5z"/><path d="M8 20h8M12 15v5"/><path d="M9 9.5l2 2 4-4"/>',
    info: '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8v.5"/>'
  };

  // 事件等级：major 会高亮并短暂闪一下，minor 只留一行灰字
  const KIND = {
    capture: { tone: "warm", label: "吃子" },
    six: { tone: "gold", label: "掷出 6" },
    uno: { tone: "green", label: "UNO" },
    call: { tone: "green", label: "喊 UNO" },
    penalty: { tone: "red", label: "罚牌" },
    home: { tone: "gold", label: "进地道" },
    truck: { tone: "violet", label: "大运直达" },
    win: { tone: "gold", label: "获胜" },
    start: { tone: "blue", label: "开局" },
    undo: { tone: "gray", label: "悔棋" },
    resign: { tone: "red", label: "认输" },
    timeout: { tone: "red", label: "超时" },
    four: { tone: "blue", label: "连四" },
    check: { tone: "red", label: "将军" },
    mate: { tone: "gold", label: "将死" },
    round_start: { tone: "blue", label: "新回合" },
    guessed: { tone: "gold", label: "猜对" },
    round_end: { tone: "violet", label: "揭晓" },
    info: { tone: "gray", label: "" }
  };

  const FOLD_KEY = "miniarcade_feed_folded";
  const LIMIT = 60;

  function mk(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function iconSvg(kind) {
    const path = ICONS[kind] || ICONS.info;
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
  }

  function create(container, opts) {
    if (!container) return null;
    const options = opts || {};
    const visible = Math.max(2, options.visible || 6);
    let items = [];
    let expanded = false;

    container.classList.add("feed");
    container.textContent = "";

    const head = mk("div", "feed-head");
    const title = mk("h2", "feed-title", options.title || "战报");
    const count = mk("span", "feed-count", "0");
    const fold = mk("button", "feed-fold");
    fold.type = "button";
    fold.setAttribute("aria-expanded", "true");
    fold.title = "收起 / 展开战报";
    fold.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
    head.append(title, count, fold);

    const body = mk("div", "feed-body");
    const more = mk("button", "feed-more hidden");
    more.type = "button";
    const list = mk("ol", "feed-list");
    list.setAttribute("role", "log");
    list.setAttribute("aria-live", "polite");
    list.setAttribute("aria-relevant", "additions");
    const empty = mk("p", "feed-empty",
      options.empty || "开局后，吃子、UNO、掷出 6 这些关键时刻会记在这里");
    body.append(more, list, empty);
    container.append(head, body);

    function applyFold(folded, persist) {
      container.classList.toggle("is-collapsed", folded);
      fold.setAttribute("aria-expanded", String(!folded));
      if (persist) {
        try { localStorage.setItem(FOLD_KEY, folded ? "1" : "0"); } catch (e) { /* 隐私模式 */ }
      }
    }

    let folded = false;
    try { folded = localStorage.getItem(FOLD_KEY) === "1"; } catch (e) { /* 忽略 */ }
    applyFold(folded, false);

    fold.addEventListener("click", () => {
      applyFold(!container.classList.contains("is-collapsed"), true);
    });

    function refresh() {
      const total = items.length;
      const cutoff = expanded ? 0 : Math.max(0, total - visible);
      items.forEach((it, i) => it.node.classList.toggle("is-hidden", i < cutoff));
      const older = cutoff;
      more.classList.toggle("hidden", older === 0 && !expanded);
      more.textContent = expanded ? "收起更早的" : `展开更早 ${older} 条`;
      count.textContent = String(total);
      empty.classList.toggle("hidden", total > 0);
    }

    more.addEventListener("click", () => {
      expanded = !expanded;
      refresh();
      if (!expanded) {
        const firstVisible = items[items.length - visible];
        if (firstVisible && firstVisible.node.scrollIntoView) {
          firstVisible.node.scrollIntoView({ block: "nearest" });
        }
      }
    });

    function push(kind, text, extra) {
      if (!text) return;
      const meta = KIND[kind] || KIND.info;
      const node = mk("li", "feed-item feed-" + (kind || "info") + " tone-" + meta.tone);
      node.dataset.kind = kind || "info";
      const ic = mk("span", "feed-ic");
      ic.innerHTML = iconSvg(kind);
      const tx = mk("span", "feed-tx", text);
      node.append(ic, tx);
      if (extra && extra.tag) {
        node.appendChild(mk("b", "feed-tag", extra.tag));
      }
      node.classList.add("is-new");
      setTimeout(() => node.classList.remove("is-new"), 900);

      const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
      list.appendChild(node);
      items.push({ node, kind });
      if (items.length > LIMIT) {
        const old = items.shift();
        old.node.remove();
      }
      refresh();
      // 新消息默认把最底部露出来；只想看最新一条时不打扰正在向上翻的人
      if (stick || !expanded) list.scrollTop = list.scrollHeight;
    }

    function clear() {
      items = [];
      list.textContent = "";
      refresh();
    }

    refresh();
    return { push, clear, element: container };
  }

  window.MiniArcadeFeed = { create };
})();
