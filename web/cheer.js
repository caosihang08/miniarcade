// ===== T4 观战应援：前端只做展示与一键发送，不产生任何判定 =====
// 应援条：轻量一行 + 可展开的最近几条，默认折叠；设置里可整条关掉；整条不拦截点击，不挡棋盘操作。
// 大事件应援按钮：服务端推 cheerPrompt（事件源是 T0）时出现，点一下发 { type:"cheer", id, to, trigger }。
// 观战者用现有快捷语面板发言时，服务端会把 say 改走应援通道，同样落到这条应援条里。
const MiniArcadeCheer = (() => {
  const PREF_KEY = "cheerBar";
  const MAX_ROWS = 6;
  const PROMPT_MS = 8000;

  let bar = null;
  let lineEl = null;
  let toggleBtn = null;
  let listEl = null;
  let promptEl = null;
  let rows = [];
  let collapsed = true;
  let sender = null;
  let promptTimer = null;
  let danmakuStage = null;
  let danmakuLane = 0;

  function spawnDanmaku(text) {
    try {
      if (!document.body || typeof document.body.appendChild !== "function") return;
      const P = window.MiniArcadePrefs;
      if (P && (P.get("danmaku") === false || P.get("motion") === "reduced")) return;
      if (!danmakuStage) {
        danmakuStage = document.createElement("div");
        danmakuStage.className = "cheer-danmaku-stage";
        danmakuStage.setAttribute("aria-hidden", "true");
        document.body.appendChild(danmakuStage);
      }
      while (danmakuStage.children && danmakuStage.children.length >= 3) {
        const first = danmakuStage.firstChild || danmakuStage.children[0];
        if (first && typeof first.remove === "function") first.remove();
        else break;
      }
      const item = document.createElement("span");
      item.className = "cheer-danmaku-item";
      if (item.style) item.style.top = (8 + (danmakuLane++ % 3) * 34) + "px";
      item.textContent = String(text || "").slice(0, 40);
      danmakuStage.appendChild(item);
      if (typeof item.remove === "function") {
        setTimeout(() => { try { item.remove(); } catch (e) { /* 忽略 */ } }, 5200);
      }
    } catch (e) { /* 忽略 */ }
  }

  function prefsOn() {
    try {
      const P = window.MiniArcadePrefs;
      return P ? P.get(PREF_KEY) !== false : true;
    } catch (e) {
      return true;
    }
  }

  function ensureBar() {
    if (bar) return bar;
    const host = document.getElementById("notice") || document.getElementById("status");
    bar = document.createElement("div");
    bar.className = "cheer-bar hidden";
    bar.setAttribute("aria-live", "polite");

    const line = document.createElement("div");
    line.className = "cheer-bar-line";
    lineEl = document.createElement("span");
    lineEl.className = "cheer-bar-text";
    toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "cheer-bar-toggle";
    toggleBtn.setAttribute("aria-expanded", "false");
    toggleBtn.addEventListener("click", () => {
      collapsed = !collapsed;
      render();
    });
    line.append(lineEl, toggleBtn);

    listEl = document.createElement("ul");
    listEl.className = "cheer-list hidden";

    promptEl = document.createElement("div");
    promptEl.className = "cheer-prompt hidden";

    bar.append(line, listEl, promptEl);
    if (host && host.parentNode) host.parentNode.insertBefore(bar, host.nextSibling);
    else document.body.appendChild(bar);
    return bar;
  }

  function bodyOf(msg) {
    return msg.kind === "emoji" ? String(msg.emoji || "") : String(msg.text || "");
  }

  function render() {
    if (!bar) return;
    const promptOn = promptEl && !promptEl.classList.contains("hidden");
    if (!prefsOn() || (!rows.length && !promptOn)) {
      bar.classList.add("hidden");
      return;
    }
    bar.classList.remove("hidden");
    const latest = rows[rows.length - 1];
    lineEl.textContent = latest ? "应援：" + latest : "应援：点下面的按钮为这一手应援";
    toggleBtn.textContent = collapsed ? "展开（" + rows.length + "）" : "收起";
    toggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
    listEl.classList.toggle("hidden", collapsed || !rows.length);
    listEl.textContent = "";
    for (const row of rows) {
      const li = document.createElement("li");
      li.className = "cheer-row";
      li.textContent = row;
      listEl.appendChild(li);
    }
  }

  function hidePrompt() {
    if (promptTimer) {
      clearTimeout(promptTimer);
      promptTimer = null;
    }
    if (promptEl) {
      promptEl.classList.add("hidden");
      promptEl.textContent = "";
    }
    render();
  }

  // 对局页：WS 收到 { type:"cheer", name, kind, text, emoji, toName } 时调用
  function onMessage(msg) {
    if (!msg || msg.type !== "cheer") return;
    const who = String(msg.name || "观众");
    const to = msg.toName ? " → " + String(msg.toName) : "";
    rows.push(who + to + "：" + bodyOf(msg));
    if (rows.length > MAX_ROWS) rows = rows.slice(-MAX_ROWS);
    ensureBar();
    render();
    spawnDanmaku(who + "：" + bodyOf(msg));
  }

  // 对局页：WS 收到 { type:"cheerPrompt", event, label, seat, name, options } 时调用（服务端只发给观战者）
  function onPrompt(msg) {
    if (!msg || msg.type !== "cheerPrompt") return;
    const options = Array.isArray(msg.options) ? msg.options : [];
    if (!options.length) return;
    ensureBar();
    promptEl.textContent = "";
    const label = document.createElement("span");
    label.className = "cheer-prompt-label";
    label.textContent = (msg.name ? String(msg.name) : "对局者") + " " + String(msg.label || "大事件") + "，应援：";
    promptEl.appendChild(label);
    for (const opt of options) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cheer-prompt-btn";
      btn.textContent = String((opt && opt.text) || "");
      btn.addEventListener("click", () => {
        if (typeof sender !== "function") return;
        sender({ type: "cheer", id: opt.id, to: msg.seat, trigger: msg.event });
        hidePrompt();
      });
      promptEl.appendChild(btn);
    }
    promptEl.classList.remove("hidden");
    if (promptTimer) clearTimeout(promptTimer);
    promptTimer = setTimeout(hidePrompt, PROMPT_MS);
    render();
  }

  // 新一局开始时清掉上一局的应援条
  function reset() {
    rows = [];
    hidePrompt();
  }

  function setSender(fn) {
    sender = typeof fn === "function" ? fn : null;
  }

  try {
    if (window.MiniArcadePrefs && MiniArcadePrefs.subscribe) {
      MiniArcadePrefs.subscribe((key) => {
        if (key === PREF_KEY || key === "*") render();
      });
    }
  } catch (e) { /* 设置模块没加载时按默认开启 */ }

  return {
    PREF_KEY, MAX_ROWS, PROMPT_MS,
    onMessage, onPrompt, setSender, reset, render,
    isEnabled: prefsOn
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供各页面脚本使用
window.MiniArcadeCheer = MiniArcadeCheer;
