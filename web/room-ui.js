// 房间 UI 小工具：座位网格、房主候选、手牌渲染
// 五子棋 / UNO / 回放页共用，避免每处各写一套 DOM
const MiniArcadeRoomUI = (() => {
  const FACE = { skip: "⊘", rev: "⇄", d2: "+2", wild: "W", w4: "+4" };

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function cardTitle(card) {
    if (!card) return "";
    if (card.c === "w") return card.v === "w4" ? "+4 万能" : "万能";
    const color = { r: "红", y: "黄", g: "绿", b: "蓝" }[card.c] || "";
    const value = { skip: "跳过", rev: "反转", d2: "+2" }[card.v] || card.v;
    return `${color} ${value}`;
  }

  function cardNode(card) {
    const tone = card.c === "w" ? "w" : card.c;
    const div = h("div", `uno-card card-${tone} small`);
    div.appendChild(h("span", "card-value", FACE[card.v] || card.v));
    div.appendChild(h("span", "card-corner", FACE[card.v] || card.v));
    div.title = cardTitle(card);
    return div;
  }

  function hand(container, cards, emptyText) {
    if (!container) return;
    container.textContent = "";
    if (!Array.isArray(cards) || cards.length === 0) {
      container.appendChild(h("p", "replay-hand-empty", emptyText || "没有手牌"));
      return;
    }
    for (const card of cards) container.appendChild(cardNode(card));
  }

  // opts: { maxSeats, players, mySeat, isHost, locked, onSit, onProfile, onPeek, onAddBot, onRemoveBot }
  function levelName(key) {
    if (window.MiniArcadeAI && MiniArcadeAI.profile) return MiniArcadeAI.profile(key).name;
    return key || "电脑";
  }

  function seatGrid(container, opts) {
    if (!container) return;
    container.textContent = "";
    const players = opts.players || [];
    const maxSeats = opts.maxSeats || 2;
    const botLocked = opts.botLocked !== undefined ? opts.botLocked : opts.locked;
    container.classList.toggle("two", maxSeats <= 2);
    for (let n = 1; n <= maxSeats; n++) {
      const p = players.find((x) => x.player === n);
      const slot = h("button", "seat-slot " + (p ? "taken" : "empty"));
      slot.type = "button";
      if (n === opts.mySeat) slot.classList.add("mine");
      if (p && p.isHost) slot.classList.add("host");
      if (p && p.isBot) slot.classList.add("bot");

      const no = h("span", "seat-no", String(n));
      if (p) {
        const avatar = h("span", "seat-avatar" + (p.isBot ? " bot" : ""),
          p.isBot ? "AI" : (p.name || "?").slice(0, 1));
        const name = h("span", "seat-name", p.name);
        if (p.isHost) name.appendChild(h("i", "seat-host", "房主"));
        const tag = h("span", "seat-tag",
          p.isBot
            ? `电脑 · ${levelName(p.botLevel)}`
            : `${p.connected === false ? "掉线 · " : ""}${typeof p.cards === "number" ? `${p.cards} 张手牌` : "对局玩家"}`);
        slot.append(no, avatar, name, tag);
      } else {
        slot.append(no, h("span", "seat-plus", "+"), h("span", "seat-tag", "点击入座"));
      }

      if (p) {
        if (p.isBot) {
          if (opts.isHost && !botLocked && opts.onAddBot) {
            slot.classList.add("clickable");
            slot.title = "更换电脑难度 / 移除电脑";
            slot.addEventListener("click", () => {
              openBotPicker({
                seat: n, level: p.botLevel,
                onPick: (level) => opts.onAddBot(n, level),
                onRemove: opts.onRemoveBot ? () => opts.onRemoveBot(n) : null
              });
            });
          }
        } else if (p.uid) {
          slot.classList.add("clickable");
          slot.title = "查看 " + p.name + " 的主页";
          slot.addEventListener("click", () => { if (opts.onProfile) opts.onProfile(p.uid); });
        }
        if (!p.isBot && opts.mySeat === 0 && opts.onPeek && p.connected !== false) {
          const peek = h("span", "seat-peek", "看手牌");
          peek.setAttribute("role", "button");
          peek.addEventListener("click", (e) => {
            e.stopPropagation();
            opts.onPeek(n);
          });
          slot.appendChild(peek);
        }
      } else if (opts.onSit && !opts.locked) {
        slot.addEventListener("click", () => opts.onSit(n));
        if (opts.isHost && !opts.locked && opts.onAddBot) {
          const add = h("span", "seat-bot-add", "＋电脑");
          add.setAttribute("role", "button");
          add.tabIndex = 0;
          const pick = (e) => {
            e.stopPropagation();
            openBotPicker({
              seat: n,
              onPick: (level) => opts.onAddBot(n, level)
            });
          };
          add.addEventListener("click", pick);
          add.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(e); }
          });
          slot.appendChild(add);
        }
      } else {
        slot.disabled = true;
      }
      container.appendChild(slot);
    }

    // 观战席：不设上限，用一张占满整行的位置卡表示
    const specCount = (opts.players || []).filter((x) => x.player === 0).length;
    const spec = h("button", "seat-slot spectator" + (opts.mySeat === 0 ? " mine" : ""));
    spec.type = "button";
    spec.append(
      h("span", "seat-no", "观"),
      h("span", "seat-name", "观战席"),
      h("span", "seat-tag", `${specCount} 人在看 · 不限人数${opts.mySeat === 0 ? " · 你在这里" : ""}`)
    );
    if (opts.mySeat !== 0 && opts.onSpectate && !opts.locked) {
      spec.addEventListener("click", opts.onSpectate);
    } else {
      spec.disabled = true;
    }
    container.appendChild(spec);
  }

  // ===== 电脑难度选择器（全站共用，点空位上的"＋电脑"或电脑座位打开）=====
  let picker = null;

  function closeBotPicker() {
    if (!picker) return;
    picker.classList.add("hidden");
    picker.dataset.open = "";
  }

  function ensurePicker() {
    if (picker) return picker;
    picker = h("div", "bot-picker hidden");
    picker.setAttribute("role", "dialog");
    picker.setAttribute("aria-modal", "true");
    const card = h("div", "bot-picker-card");
    const head = h("div", "bot-picker-head");
    const title = h("h2", "bot-picker-title", "安排电脑");
    const close = h("button", "link-btn", "关闭");
    close.type = "button";
    close.addEventListener("click", closeBotPicker);
    head.append(title, close);
    const hint = h("p", "bot-picker-hint", "选择难度后立即入座；电脑只陪你练手，不计积分。");
    const list = h("div", "bot-picker-levels");
    const foot = h("div", "bot-picker-foot");
    const remove = h("button", "btn btn-ghost btn-small", "移除这台电脑");
    remove.type = "button";
    remove.addEventListener("click", () => {
      if (picker._onRemove) picker._onRemove();
      closeBotPicker();
    });
    foot.appendChild(remove);
    card.append(head, hint, list, foot);
    picker.appendChild(card);
    picker.addEventListener("click", (e) => { if (e.target === picker) closeBotPicker(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeBotPicker(); });
    document.body.appendChild(picker);
    return picker;
  }

  function openBotPicker({ seat, level, onPick, onRemove }) {
    const el = ensurePicker();
    el._onRemove = onRemove || null;
    el.querySelector(".bot-picker-title").textContent = `座位 ${seat} · 安排电脑`;
    const list = el.querySelector(".bot-picker-levels");
    list.textContent = "";
    const keys = window.MiniArcadeAI ? MiniArcadeAI.LEVEL_KEYS : ["easy", "normal", "hard"];
    for (const key of keys) {
      const p = window.MiniArcadeAI ? MiniArcadeAI.profile(key) : { name: key, desc: "" };
      const b = h("button", "bot-level-option" + (key === level ? " active" : ""));
      b.type = "button";
      b.append(h("b", null, p.name), h("span", null, p.desc || ""));
      b.addEventListener("click", () => {
        onPick(key);
        closeBotPicker();
      });
      list.appendChild(b);
    }
    const foot = el.querySelector(".bot-picker-foot");
    foot.classList.toggle("hidden", !onRemove);
    el.classList.remove("hidden");
    el.dataset.open = "1";
  }

  // 房主离开时选择继任者；返回候选数量
  function candidateList(container, players, myUid) {
    if (!container) return 0;
    container.textContent = "";
    let first = true;
    for (const p of players) {
      if (p.player === 0 || !p.uid || p.uid === myUid) continue;
      const b = h("button", "host-candidate" + (first ? " active" : ""), p.name);
      b.type = "button";
      b.dataset.uid = p.uid;
      b.addEventListener("click", () => {
        container.querySelectorAll(".host-candidate").forEach((x) => {
          x.classList.toggle("active", x === b);
        });
      });
      container.appendChild(b);
      first = false;
    }
    return container.querySelectorAll(".host-candidate").length;
  }

  function selectedCandidate(container) {
    const el = container ? container.querySelector(".host-candidate.active") : null;
    return el ? el.dataset.uid || "" : "";
  }

  return { cardNode, hand, seatGrid, candidateList, selectedCandidate, openBotPicker, closeBotPicker };
})();

window.MiniArcadeRoomUI = MiniArcadeRoomUI;
