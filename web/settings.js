// 设置面板 + 对外门面：window.MiniArcadeSettings 的 API 保持不变。
// 数据与同步在 prefs.js；这里只负责把面板画出来、把用户操作写回数据层。
const MiniArcadeSettings = (() => {
  const P = window.MiniArcadePrefs;
  const { KEY, DEFAULTS, get, set, reset, subscribe, apply, soundScale, tapConfirm,
          pushPrefs, syncPrefs, sync, isDirty, isLocalDirty } = P;

  // ===== 设置面板 =====
  let overlay = null;
  let bodyEl = null;
  let opener = null;
  let releaseTrap = null;   // 焦点陷阱的解绑函数
  let suppressRender = false;
  let rangeDragging = false;   // 正在拖滑块：期间不重建面板，否则滑块元素被替换、拖动被打断

  function h(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function switchRow(key, label, desc, disabled) {
    const row = h("div", "settings-row");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const btn = h("button", "switch");
    btn.type = "button";
    btn.setAttribute("role", "switch");
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-checked", get(key) ? "true" : "false");
    btn.dataset.key = key;
    if (disabled) btn.disabled = true;
    if (get(key)) btn.classList.add("on");
    btn.addEventListener("click", () => set(key, !get(key)));
    row.append(text, btn);
    return row;
  }

  function rangeRow(key, label, desc, disabled) {
    const row = h("div", "settings-row settings-row-stack");
    const head = h("div", "settings-row-head");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const value = h("span", "settings-value", get(key) + "%");
    head.append(text, value);

    const input = document.createElement("input");
    input.type = "range";
    input.min = "0";
    input.max = "100";
    input.step = "5";
    input.value = String(get(key));
    input.className = "settings-range";
    input.setAttribute("aria-label", label);
    if (disabled) input.disabled = true;
    input.addEventListener("input", () => {
      value.textContent = input.value + "%";
      // 拖拽过程中不重建面板，否则滑块会失去焦点
      suppressRender = true;
      rangeDragging = true;
      set(key, Number(input.value));
      suppressRender = false;
    });
    // 松手 / 取消 / 失焦后解除拖拽锁并补一次状态刷新
    const finishDrag = () => {
      if (!rangeDragging) return;
      rangeDragging = false;
      rerenderIfOpen();
    };
    input.addEventListener("change", finishDrag);
    input.addEventListener("pointerup", finishDrag);
    input.addEventListener("pointercancel", finishDrag);
    input.addEventListener("blur", finishDrag);
    row.append(head, input);
    return row;
  }

  function segmentRow(key, label, desc, options, disabled) {
    const row = h("div", "settings-row settings-row-stack");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const seg = h("div", "segmented");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", label);
    for (const [value, name] of options) {
      const b = h("button", "segment" + (get(key) === value ? " active" : ""), name);
      b.type = "button";
      b.setAttribute("aria-pressed", get(key) === value ? "true" : "false");
      if (disabled) b.disabled = true;
      b.addEventListener("click", () => set(key, value));
      seg.appendChild(b);
    }
    row.append(text, seg);
    return row;
  }

  function actionRow(label, desc, actions) {
    const row = h("div", "settings-row");
    const text = h("div", "settings-text");
    text.append(h("span", "settings-label", label), h("span", "settings-desc", desc));
    const box = h("div", "settings-actions");
    for (const a of actions) {
      const b = h("button", "btn btn-ghost btn-small", a.text);
      b.type = "button";
      b.addEventListener("click", a.onClick);
      box.appendChild(b);
    }
    row.append(text, box);
    return row;
  }

  function group(title, desc) {
    const g = h("section", "settings-group");
    const head = h("div", "settings-group-head");
    head.append(h("h3", null, title));
    if (desc) head.append(h("p", null, desc));
    g.appendChild(head);
    return g;
  }

  function progressText(key) {
    if (!window.MiniArcadeGuide) return "—";
    const p = window.MiniArcadeGuide.progress(key);
    return p && p.seen ? "已看过" : "未看过";
  }

  // 当前页面对应的分步引导 key：必须与 guide.js 的 TOURS 一一对应，
  // 否则「重看」会因为找不到路线而静默失效（历史上 UNO 就踩过这个坑）。
  const PAGE_TOURS = {
    home: ["site", "首页"],
    gomoku: ["gomoku", "单机五子棋"],
    multiplayer: ["multiplayerLobby", "联机五子棋"],
    go: ["go", "单机围棋"],
    goOnline: ["goLobby", "联机围棋"],
    uno: ["unoLobby", "联机 UNO"],
    ludo: ["ludoLobby", "老北京飞行棋"],
    chess: ["chess", "单机中国象棋"],
    chessOnline: ["chessLobby", "联机中国象棋"],
    draw: ["drawLobby", "你画我猜"],
    tetris: ["tetrisLobby", "俄罗斯方块对战"],
    doudizhu: ["doudizhuLobby", "斗地主"],
    snake: ["snakeLobby", "12 人贪吃蛇"],
    codenames: ["codenamesLobby", "行动代号"],
    hockey: ["hockeyLobby", "霓虹桌面冰球"],
    reversi: ["reversiLobby", "黑白棋"],
    mines: ["minesLobby", "庄园排雷"],
    battleship: ["battleshipLobby", "海战奇谋"],
    yahtzee: ["yahtzeeLobby", "庄园十三骰"],
    match3: ["match3Lobby", "秘石连消"]
  };
  function pageTour() {
    const nav = document.querySelector(".top-nav[data-nav]");
    const name = nav ? nav.dataset.nav : "";
    return PAGE_TOURS[name] || ["site", "本站"];
  }

  function syncRow() {
    const row = h("div", "settings-row");
    const text = h("div", "settings-text");
    const label = h("span", "settings-label");
    const desc = h("span", "settings-desc");
    const dot = h("span", "sync-dot");
    label.appendChild(dot);

    if (sync.busy) {
      label.appendChild(document.createTextNode("正在同步…"));
      desc.textContent = "正在读取账号里的设置与指引进度";
      dot.className = "sync-dot busy";
    } else if (!sync.loggedIn) {
      label.appendChild(document.createTextNode("未登录 · 仅保存在本机"));
      desc.textContent = "登录后会把本机设置和指引进度上传到账号，换设备也能恢复。";
      dot.className = "sync-dot off";
    } else if (sync.error) {
      label.appendChild(document.createTextNode("已登录 · 等待同步"));
      desc.textContent = sync.error;
      dot.className = "sync-dot warn";
    } else {
      label.appendChild(document.createTextNode("已登录 · 跟随账号"));
      desc.textContent = "修改会自动保存到账号，换设备登录后自动恢复。";
      dot.className = "sync-dot on";
    }
    text.append(label, desc);

    const actions = h("div", "settings-actions");
    if (!sync.loggedIn) {
      const go = h("button", "link-btn", "去登录");
      go.type = "button";
      go.addEventListener("click", () => { location.href = "auth.html"; });
      actions.appendChild(go);
    } else if (sync.error) {
      const retry = h("button", "link-btn", "重试");
      retry.type = "button";
      retry.addEventListener("click", () => syncPrefs());
      actions.appendChild(retry);
    }
    row.append(text, actions);
    return row;
  }

  // 音效自检：显示真实 AudioContext 状态，并用兼容模式兜底发声
  function audioTestRow() {
    const row = h("div", "settings-row settings-row-stack");
    const head = h("div", "settings-row-head");
    const text = h("div", "settings-text");
    text.append(
      h("span", "settings-label", "音效自检"),
      h("span", "settings-desc", "播放一段测试音，确认手机没有静音或浏览器拦截")
    );
    const btn = h("button", "btn btn-ghost btn-small", "播放测试音");
    btn.type = "button";
    const status = h("p", "audio-status");

    const describe = (r) => {
      if (!r) return "音效模块未加载";
      if (r.state === "running") {
        return "Web Audio 正常（running）。若仍听不到，请检查侧边静音键与媒体音量。";
      }
      if (r.state === "suspended") {
        return "浏览器把音频挂起了，已用兼容模式播放；请再点一次，或检查静音键。";
      }
      if (r.state === "none") return "当前浏览器不支持 Web Audio，已用兼容模式播放。";
      return "音频状态：" + r.state;
    };

    const label = { running: "running（正常）", suspended: "suspended（被挂起）", closed: "closed", none: "未初始化" };
    const cur = window.MiniArcadeSound ? MiniArcadeSound.state() : null;
    status.textContent = cur
      ? `当前状态：${label[cur.state] || cur.state}${cur.unlocked ? " · 已解锁" : ""}`
      : "当前状态：音效模块未加载，请刷新页面后再试";

    btn.addEventListener("click", async () => {
      // 所有页面都直接引入了 sound.js，这里不会有"还在加载"的状态
      if (!window.MiniArcadeSound) {
        status.textContent = "音效模块未加载，请刷新页面后再试";
        return;
      }
      const r = await MiniArcadeSound.test();
      if (!status.isConnected) return;
      status.textContent = describe(r);
    });

    head.append(text, btn);
    row.append(head, status);
    return row;
  }

  function rerenderIfOpen() {
    // 正在拖滑块 / 正在处理滑块事件时不重建面板，否则滑块元素被替换、拖动被打断
    if (suppressRender || rangeDragging) return;
    if (overlay && !overlay.classList.contains("hidden")) render();
  }

  function render() {
    if (!bodyEl) return;
    const keepScroll = bodyEl.scrollTop;
    bodyEl.textContent = "";
    const guide = get("guide");

    // 账号同步状态：让“设置到底跟不跟账号”一眼可见
    const g0 = group("账号", "设置与指引进度会存到账号，换设备登录后自动恢复");
    g0.appendChild(syncRow());
    bodyEl.appendChild(g0);

    // 通用
    const g1 = group("通用", "外观主题、音效、动效与操作手感");
    g1.append(
      segmentRow("theme", "庄园主题配色", "四套复古庄园与侦探手记配色，随时切换并随账号同步", [["dark", "烛夜庄园"], ["light", "手记羊皮"], ["emerald", "湖景雾林"], ["crimson", "红教堂"]]),
      switchRow("sound", "游戏音效", "落子、出牌与胜负提示音；手机静音或震动模式可能屏蔽网页声音"),
      rangeRow("volume", "音量", "70% 为默认音量", !get("sound")),
      segmentRow("motion", "动画效果", "减弱后关闭大部分过渡与胜利动画", [["full", "完整"], ["reduced", "减弱"]]),
      switchRow("haptics", "触感震动反馈", "手机端落子、消行、吃子与获胜时给予轻微短震动"),
      switchRow("tapConfirm", "触屏二次确认", "手机上同一格点两次才落子，防止误触；桌面鼠标不受影响")
    );
    g1.append(audioTestRow());
    bodyEl.appendChild(g1);

    // 游戏
    const g2 = group("游戏", "建房与对局时的默认行为");
    g2.append(
      switchRow("autoPublic", "建房默认公开", "新建房间默认出现在首页房间列表；仍可每次手动取消"),
      switchRow("chatBubble", "局内快捷语气泡", "关闭后不再显示飘出的文字气泡，快捷语面板仍可打开"),
      switchRow("showUid", "排行榜显示 UID", "昵称后附带 #UID，方便区分重名玩家"),
      switchRow("unoSort", "UNO 自动整理手牌", "按颜色与点数排序，摸牌后也会自动归位"),
      segmentRow("snakeControl", "贪吃蛇触屏操控", "可在方向按钮与画布滑动摇杆间切换", [["buttons", "方向按钮"], ["joystick", "滑动摇杆"]]),
      switchRow("tetrisGesture", "方块画布手势", "手机上可在方块画布直接左右滑动平移、轻点旋转、下滑硬降、上滑存块"),
      switchRow("pingBadge", "实时延迟显示", "联机对局房间顶栏显示当前网络 RTT（毫秒）与信号状态"),
      switchRow("oddsBar", "对局胜率提示", "联机对局里显示「本步胜率变化」一行小字（服务端轻量估算，不是真实胜率）"),
      switchRow("cheerBar", "观战应援条", "联机对局里显示观战者的应援条与大事件应援按钮；关闭后整条隐藏"),
      switchRow("danmaku", "应援轻弹幕", "收到观战应援时在顶部安全区轻柔飘过，不遮挡棋盘且不拦截点击")
    );
    bodyEl.appendChild(g2);

    // 新手指引（独立子目录）
    const g3 = group("新手指引", "局外基础说明、局内提示与说明书");
    g3.append(switchRow("guide", "新手模式", "总开关。关闭后不再自动弹引导、不显示规则提示"));
    g3.append(switchRow("guideBanner", "首页新手横幅", "首次访问时在首页显示「30 秒上手」入口", !guide));
    g3.append(segmentRow("guideAuto", "进入游戏自动引导", "分步高亮讲解，随时可跳过", [["first", "仅首次"], ["always", "每次"], ["off", "关闭"]], !guide));
    g3.append(switchRow("guideHints", "局内规则提示", "第一次遇到关键规则时弹一条小贴士（如 UNO 的 +4、喊 UNO）", !guide));

    const [tourKey, tourName] = pageTour();
    g3.append(actionRow("本页分步引导", `${tourName}：${progressText(tourKey)}`, [
      { text: "重看", onClick: () => runTour(tourKey) }
    ]));
    g3.append(actionRow("说明书", "随时查询基础规则、每张牌的作用、流程与常见超时", [
      { text: "基础", onClick: () => openManual("site") },
      { text: "五子棋", onClick: () => openManual("gomoku") },
      { text: "围棋", onClick: () => openManual("go") },
      { text: "UNO", onClick: () => openManual("uno") },
      { text: "飞行棋", onClick: () => openManual("ludo") },
      { text: "象棋", onClick: () => openManual("chess") },
      { text: "你画我猜", onClick: () => openManual("drawguess") },
      { text: "俄罗斯方块", onClick: () => openManual("tetris") },
      { text: "斗地主", onClick: () => openManual("doudizhu") },
      { text: "贪吃蛇", onClick: () => openManual("snake") },
      { text: "行动代号", onClick: () => openManual("codenames") },
      { text: "桌面冰球", onClick: () => openManual("hockey") },
      { text: "黑白棋", onClick: () => openManual("reversi") },
      { text: "庄园排雷", onClick: () => openManual("mines") },
      { text: "海战奇谋", onClick: () => openManual("battleship") },
      { text: "庄园十三骰", onClick: () => openManual("yahtzee") },
      { text: "秘石连消", onClick: () => openManual("match3") },
      { text: "超时", onClick: () => openManual("limits") }
    ]));
    g3.append(actionRow("指引进度", "清除已看记录，下次进入会重新引导", [
      {
        text: "重置",
        onClick: () => {
          if (window.MiniArcadeGuide) window.MiniArcadeGuide.resetAll();
          render();
        }
      }
    ]));
    bodyEl.appendChild(g3);

    // 数据
    const g4 = group("数据", "只影响本机浏览器，不会改动账号战绩");
    g4.append(actionRow("恢复默认设置", "音效、动效、引导等全部回到初始状态", [
      {
        text: "恢复",
        onClick: () => {
          if (!window.confirm("把所有设置恢复为默认值？账号与战绩不受影响。")) return;
          reset();
        }
      }
    ]));
    bodyEl.appendChild(g4);
    bodyEl.scrollTop = keepScroll;
  }

  function runTour(key) {
    if (!window.MiniArcadeGuide) return;
    close();
    window.MiniArcadeGuide.startTour(key, { force: true });
  }

  function openManual(game) {
    if (!window.MiniArcadeGuide) return;
    close();
    window.MiniArcadeGuide.openManual(game);
  }

  function build() {
    overlay = h("div", "settings-overlay hidden");
    overlay.id = "maSettings";
    const sheet = h("aside", "settings-sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-modal", "true");
    sheet.setAttribute("aria-label", "设置");

    const head = h("header", "settings-head");
    const titleBox = h("div", "settings-title");
    titleBox.append(
      h("h2", null, "设置"),
      h("p", null, "登录后自动跟随账号；未登录时只保存在本机")
    );
    const closeBtn = h("button", "sheet-close", "✕");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "关闭设置");
    closeBtn.addEventListener("click", close);
    head.append(titleBox, closeBtn);

    bodyEl = h("div", "settings-body");

    const foot = h("footer", "settings-foot");
    const done = h("button", "btn", "完成");
    done.type = "button";
    done.addEventListener("click", close);
    foot.appendChild(done);

    sheet.append(head, bodyEl, foot);
    overlay.appendChild(sheet);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }

  function open() {
    if (!overlay) build();
    try { window.dispatchEvent(new CustomEvent("miniarcade:settings-open")); } catch (e) { /* 忽略 */ }
    opener = document.activeElement;
    render();
    bodyEl.scrollTop = 0;
    overlay.classList.remove("hidden");
    document.documentElement.classList.add("sheet-open");
    if (window.MiniArcadeA11y) releaseTrap = MiniArcadeA11y.trapFocus(overlay);
    const btn = overlay.querySelector(".sheet-close");
    if (btn && btn.focus) btn.focus({ preventScroll: true });
  }

  function close() {
    if (!overlay) return;
    overlay.classList.add("hidden");
    document.documentElement.classList.remove("sheet-open");
    if (releaseTrap) { releaseTrap(); releaseTrap = null; }
    if (opener && opener.focus) { try { opener.focus({ preventScroll: true }); } catch (e) { /* 忽略 */ } }
  }

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (overlay && !overlay.classList.contains("hidden")) close();
  });

  // 设置变化后同步面板（例如从其他位置改了音效；拖拽滑块期间跳过重建）
  subscribe(() => {
    rerenderIfOpen();
  });

  // 任意页面只要放了 [data-open-settings] 按钮，就能打开设置
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-open-settings]").forEach((btn) => {
      btn.addEventListener("click", (e) => { e.preventDefault(); open(); });
    });
  });

  return {
    DEFAULTS, get, set, reset, subscribe, apply,
    soundScale, tapConfirm, open, close, pushPrefs, syncPrefs,
    syncInfo: P.syncInfo,
    isOpen: () => !!overlay && !overlay.classList.contains("hidden")
  };
})();

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本与页面检测
window.MiniArcadeSettings = MiniArcadeSettings;
