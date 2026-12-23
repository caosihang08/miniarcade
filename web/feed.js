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
    tetris_lock: '<rect x="5" y="13" width="14" height="7" rx="1.5"/><path d="M5 17h14M12 13v7"/>',
    tetris_clear: '<path d="M4 7h16M4 12h16M4 17h16"/><path d="M9 4l3 3-3 3M15 14l3 3-3 3"/>',
    tetris_garbage: '<path d="M4 20h16"/><path d="M6 20v-5h4v5M14 20v-8h4v8"/><path d="M12 3v6M9.5 6.5L12 9l2.5-2.5"/>',
    tetris_ko: '<path d="M12 21V6M6 12l6-6 6 6"/><path d="M5 21h14"/>',
    tetris_pc: '<path d="M12 3l2.6 5.6 6 .8-4.4 4.2 1.1 6L12 16.8 6.7 19.6l1.1-6L3.4 9.4l6-.8z"/>',
    tetris_hold: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M8 12h8M12 8v8"/>',
    doudizhu_play: '<rect x="6" y="4" width="12" height="16" rx="2.5"/><path d="M9 9h6M9 13h4"/>',
    doudizhu_bid: '<path d="M12 4v20M7 9h10M8 15h8"/>',
    doudizhu_landlord: '<path d="M4 18h16l-2-9-6 5-6-5z"/><path d="M4 21h16"/>',
    doudizhu_bomb: '<circle cx="12" cy="14" r="6"/><path d="M12 8V5M12 5l3-2"/>',
    doudizhu_rocket: '<path d="M12 3l4 6v8l-4 4-4-4V9z"/><path d="M12 9v5"/>',
    doudizhu_spring: '<path d="M24 38s-11-7-11-15a6 6 0 0 1 11-3 6 6 0 0 1 11 3c0 8-11 15-11 15z" transform="scale(.6) translate(8 8)"/><circle cx="12" cy="10" r="2"/>',
    doudizhu_win: '<path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M7 5H4v2a3 3 0 0 0 3 3M17 5h3v2a3 3 0 0 1-3 3"/><path d="M12 13v4M8.5 20h7"/>',
    snake_eat: '<circle cx="12" cy="12" r="5"/><path d="M12 7V4M12 20v-3M7 12H4M20 12h-3"/>',
    snake_gold: '<circle cx="12" cy="12" r="6"/><path d="M12 6l1.5 3 3 .5-2.2 2.2.5 3-2.8-1.5-2.8 1.5.5-3L7.5 9.5l3-.5z"/>',
    snake_dead: '<path d="M6 6l12 12M18 6L6 18"/>',
    snake_win: '<path d="M7 4h10v4a5 5 0 0 1-10 0z"/><path d="M12 13v4M8.5 20h7"/>',
    reversi_flip: '<circle cx="9" cy="12" r="5" fill="currentColor"/><circle cx="16" cy="12" r="5"/>',
    reversi_pass: '<circle cx="12" cy="12" r="8"/><path d="M8 12h8"/>',
    mines_clear: '<path d="M5 13l4 4L19 7"/><circle cx="12" cy="12" r="9" opacity=".35"/>',
    mines_boom: '<circle cx="12" cy="12" r="4"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
    battleship_sink: '<path d="M3 16h18l-2 4H5zM7 16V9h10v7M11 9V5h2v4"/>',
    yahtzee_five: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="9" cy="9" r="1.3"/><circle cx="15" cy="9" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="9" cy="15" r="1.3"/><circle cx="15" cy="15" r="1.3"/>',
    match3_chain: '<polygon points="12,3 20,12 12,21 4,12"/>',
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
    tetris_lock: { tone: "gray", label: "落块" },
    tetris_clear: { tone: "blue", label: "消行" },
    tetris_garbage: { tone: "red", label: "送垃圾" },
    tetris_ko: { tone: "gold", label: "KO" },
    tetris_pc: { tone: "gold", label: "全消" },
    tetris_hold: { tone: "gray", label: "存块" },
    doudizhu_play: { tone: "gray", label: "出牌" },
    doudizhu_bid: { tone: "blue", label: "叫分" },
    doudizhu_landlord: { tone: "gold", label: "定地主" },
    doudizhu_bomb: { tone: "red", label: "炸弹" },
    doudizhu_rocket: { tone: "gold", label: "王炸" },
    doudizhu_spring: { tone: "violet", label: "春天" },
    doudizhu_win: { tone: "gold", label: "获胜" },
    snake_eat: { tone: "green", label: "吃到食物" },
    snake_gold: { tone: "gold", label: "金食" },
    snake_dead: { tone: "red", label: "出局" },
    snake_win: { tone: "gold", label: "吃鸡" },
    reversi_flip: { tone: "green", label: "翻子" },
    reversi_pass: { tone: "gray", label: "跳过" },
    mines_clear: { tone: "gold", label: "清雷" },
    mines_boom: { tone: "red", label: "触雷" },
    battleship_sink: { tone: "red", label: "击沉" },
    yahtzee_five: { tone: "gold", label: "五连星" },
    match3_chain: { tone: "violet", label: "秘石连锁" },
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
      fold.setAttribute("aria-label", folded ? "展开战报" : "收起战报");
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
