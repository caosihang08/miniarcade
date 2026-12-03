// ===== 新手指引 / 说明书 =====
// 三层设计：
//   1. 局外：首页新手横幅 + 站点分步引导（登录、选游戏、公开房、排行榜、设置）
//   2. 局内：进入游戏时的一次性分步高亮，以及"第一次遇到某条规则"的小贴士
//   3. 说明书：任意页面打开，按 基础 / 五子棋 / UNO / 超时 分类，可搜索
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

  // ===== 说明书内容 =====
  const MANUAL = {
    site: {
      name: "基础",
      intro: "第一次来？先记住三件事：登录、选游戏、进房间。其余规则可以在对局中慢慢熟悉。",
      sections: [
        {
          title: "账号与身份",
          body: [
            "注册并登录后才能联机、记录战绩。UID 是终身不变的公开身份号，昵称可以改，UID 不会变。",
            { list: [
              "昵称每 30 分钟可修改一次。",
              "同一账号在新窗口进入同一房间，会顶掉旧窗口，避免一人多开。",
              "忘记密码时可用注册时保存的恢复码重置。"
            ] }
          ]
        },
        {
          title: "房间与邀请",
          body: [
            "联机游戏都使用 6 位数字房间号。建房时可以选公开或私密。",
            { list: [
              "公开房会出现在首页「公开房间」，任何人可直接进入。",
              "私密房不进列表，只能凭房间号或邀请链接进入。",
              "房间空置约 65 秒后自动回收，房间号随之失效。",
              "掉线后有 60 秒宽限，刷新页面可回到原座位；超时后座位释放，进行中的对局作废。"
            ] }
          ]
        },
        {
          title: "人机对战",
          body: [
            "五子棋单机页、联机五子棋、UNO 与老北京飞行棋的进入页都有「人机对战」开关，勾选后选难度即可开一局。",
            { list: [
              "轻松拿捏：走法随性、会漏机会，适合热身和教人。",
              "旗鼓相当：会算两步、会挡威胁，认真打才有胜算。",
              "无法反制：深搜 + 算杀 / 记牌 / 概率评估，尽量不给反击机会。",
              "人机房的 bot 不写排行榜；邀请链接会保留人机难度设置。"
            ] }
          ]
        },
        {
          title: "积分与排行榜",
          body: [
            "每个游戏单独计分：初始 1000 分，最低 100 分。前 10 局 K=36，30 局内 K=24，之后 K=16，新手期分数变化更快。",
            "五子棋只按胜负结算；UNO 按终局名次与表现综合结算，一局内所有人加减守恒。"
          ]
        },
        {
          title: "留言与快捷语",
          body: [
            "个人主页有公开留言板，每人每天对同一个人最多 10 条。",
            "局内只能发预设快捷语与表情：1.5 秒冷却、每分钟最多 12 条，避免刷屏。"
          ]
        },
        {
          title: "设置放在哪",
          body: [
            "首页右上角「设置」可以调音效、动画、触屏确认、气泡、默认公开房、手牌整理，以及全部新手指引选项。",
            "登录后设置会跟随账号，换设备登录自动恢复；未登录时只保存在当前浏览器。"
          ]
        }
      ]
    },
    gomoku: {
      name: "五子棋",
      intro: "15×15 棋盘，黑棋先手，横、竖、斜任意方向先连成五子的一方获胜。本站采用自由规则，没有禁手。",
      sections: [
        {
          title: "怎么下",
          body: [
            "点击棋盘交叉点落子，黑白轮流。桌面鼠标单击即可；手机或平板默认需要点同一格两次确认，防止误触。",
            "满盘仍未分出胜负时判平局。"
          ]
        },
        {
          title: "单机模式",
          body: [
            "同一台设备上黑白轮流落子，适合面对面下棋。棋盘下方勾选「人机对战」即可换成人机练习，三档难度任选，也可以选电脑先手。",
            "「重新开始」清空棋盘；两侧面板显示落子数与本地胜场（只存在这台设备）。"
          ]
        },
        {
          title: "联机模式",
          body: [
            "创建房间或输入 6 位房间号加入。座位满后进入观战，有人离开可以「入座」补位。",
            { list: [
              "计时按双方各自的思考时间累计，换手时结算。",
              "悔棋只能悔自己最后一手，并且需要对方同意。",
              "认输需要二次确认，认输方判负。",
              "掉线后 60 秒内刷新页面可回到原座位。"
            ] }
          ]
        },
        {
          title: "观战与复盘",
          body: [
            "点「观战 N 人」可以看到房间里所有人，点昵称进入对方主页。",
            "个人主页的最近对局可以复盘：首步 / 上一步 / 下一步 / 末步，或自动播放。"
          ]
        }
      ]
    },
    uno: {
      name: "UNO",
      intro: "2-12 人，每人 7 张牌，先出完手牌的人获胜。出牌要与当前颜色相同，或与当前牌的数字/功能相同。",
      sections: [
        {
          title: "牌组与目标",
          body: [
            "108 张牌：红黄绿蓝四色，每色有 0-9 数字牌、跳过、反转、+2，另有 4 张万能牌和 4 张 +4 万能牌。",
            "轮到你时打出一张合法牌；打不出就摸一张，摸到能出的可以出，不能出自动过牌。"
          ],
          cards: [
            { tone: "r", face: "7", name: "数字牌", desc: "按面值出。同数字可以跨颜色压牌。" },
            { tone: "y", face: "⊘", name: "跳过", desc: "下家停一轮，轮到你之后的那位。" },
            { tone: "g", face: "⇄", name: "反转", desc: "改变出牌方向；两人局中等于跳过。" },
            { tone: "b", face: "+2", name: "+2", desc: "下家摸 2 张并停一轮。" },
            { tone: "w", face: "W", name: "万能", desc: "任何时候可出，并指定接下来要跟的颜色。" },
            { tone: "w", face: "+4", name: "+4 万能", desc: "手上没有当前颜色时才能出；下家摸 4 张并停一轮。" }
          ]
        },
        {
          title: "出牌限制",
          body: [
            "万能牌可以随时出，但必须选一个新颜色。",
            "+4 采用硬限制：手上还有当前颜色的牌时不能出 +4，不设质疑环节。",
            "牌堆用完会把弃牌堆洗回牌堆，继续对局。"
          ]
        },
        {
          title: "UNO 与抓牌",
          body: [
            "出到只剩 1 张时，点「喊 UNO」。没喊就被别人「抓 UNO」，罚摸 2 张。",
            "抓牌要在你下一次出牌前完成，喊过 UNO 之后就不能再抓。"
          ]
        },
        {
          title: "积分怎么算",
          body: [
            "终局按剩余张数排名（同张数比经典 UNO 手牌分：数字按面值、功能牌 20、万能牌 50）。名次越高，名次分越多。",
            "在名次分之外还有表现分：压制（功能牌/抓 UNO 命中的对手）、效率（少主动摸牌）、纪律（不被抓 UNO）。",
            "一局内所有人加减守恒；冠军至少 +1、末位至少 -1。结算面板会列出每个人的名次、淘汰人数、表现分与积分变化。"
          ]
        },
        {
          title: "人数与观战",
          body: [
            "一桌最多 12 人，至少 2 人开局。座位满后可以观战，观战者只能看到每个人的手牌张数，看不到具体牌面。",
            "点玩家昵称可以查看主页；房间里的观战列表会显示谁在看。"
          ]
        }
      ]
    },
    ludo: {
      name: "老北京飞行棋",
      intro: "清华、北大、人大、北理四校大运同台，各带大一到大四四位小人。规则与传统飞行棋一致，只是飞机换成大运小人，远途飞行改成重卡驶过，终点叫地道。",
      sections: [
        {
          title: "目标与阵营",
          body: [
            "2-4 人开局，按入座顺序分配清华（紫）、北大（红）、人大（蓝）、北理（绿）。",
            "每人 4 枚棋子，分别代表大一、大二、大三、大四。把四位都送进中央「地道」的人获胜，其余按剩余进度排名。"
          ]
        },
        {
          title: "起飞与行棋",
          body: [
            "掷出 6 才能让一枚棋子从校门出发，并额外再掷一次；掷出 6 且吃子也能连掷。",
            "棋子沿外圈 52 格顺时针前进。点数必须够精确进入归家道，进地道点数超出会原路回弹。",
            "没棋可走时点「过牌」，轮到下一位。"
          ]
        },
        {
          title: "同色跳与大运直达",
          body: [
            "落在本校颜色的格子上，再往前跳 4 格。",
            "落在本校专属的「大运站台」（金色虚线圈），重卡直接开 12 格，替代传统飞行棋的远途飞行。"
          ]
        },
        {
          title: "吃子与地道",
          body: [
            "大运停在同一格且对方也在外圈，就把对方送回校门，并额外掷一次。",
            "全员进地道时播放「地地道道地道~」。若浏览器不支持中文语音，会自动用合成音代替。"
          ]
        },
        {
          title: "积分与观战",
          body: [
            "按完成顺序结算名次分，两两 Elo 累加，所有人加减守恒；赢至少 +1，末位至少 -1。",
            "观战席不限人数，观战者能看到每家大运的位置与掷骰结果。"
          ]
        }
      ]
    }
  };

  // 常见超时 / 限额速查
  const LIMITS = [
    { label: "掉线重连宽限", value: "60 秒", note: "刷新页面可回到原座位，超时座位释放、对局作废" },
    { label: "空房自动回收", value: "约 65 秒", note: "最后一人离开后开始计时，房间号随之失效" },
    { label: "快捷语冷却", value: "1.5 秒", note: "每分钟最多 12 条，服务端校验" },
    { label: "登录失败限流", value: "15 分钟 8 次", note: "按 IP + 账号精确计数，另有 IP 兜底" },
    { label: "注册限流", value: "30 个 / IP / 小时", note: "聚会集中注册也够用" },
    { label: "留言限额", value: "10 条 / 天 / 人", note: "对同一个人计，第二天自动恢复" },
    { label: "昵称修改", value: "30 分钟一次", note: "UID 终身不变" },
    { label: "排行榜在局标记", value: "2 小时", note: "超过后不再显示「观战」按钮" }
  ];

  // ===== 分步引导 =====
  const TOURS = {
    site: {
      game: "site",
      title: "30 秒认识 MiniArcade",
      steps: [
        { target: "#accountBar", title: "先登录", text: "登录后才有 UID、战绩和排行榜。没账号时点这里注册，30 秒搞定。" },
        { target: ".game-grid", title: "挑一个游戏", text: "五子棋可以单机或联机；UNO 支持 2-12 人。卡片上的标签会写明玩法。" },
        { target: ".rooms-section", title: "直接进别人的房", text: "公开房间会实时出现在这里，点一下就能加入或观战，不用先加好友。" },
        { target: ".leaderboard-section", title: "积分与观战", text: "排行榜按积分排序；正在对局的人可以直接点「观战」。" },
        { target: ".top-nav", title: "菜单与快捷入口", text: "左上角菜单能去首页、个人主页、指南和设置；右侧三个图标是同样的快捷入口。" }
      ]
    },
    gomoku: {
      game: "gomoku",
      title: "五子棋怎么玩",
      steps: [
        { target: ".top-nav", title: "菜单与设置", text: "左上角菜单里有首页、个人主页、指南和设置；右侧图标可以一键打开指南或设置。" },
        { target: "#board", title: "落子", text: "点击交叉点落子，黑棋先手。横、竖、斜先连成五子获胜；手机默认点两次确认。" },
        { target: "#panelBlack", title: "看局势", text: "两侧面板显示落子数和本地胜场，方便面对面轮流下。" },
        { target: ".bot-bar", title: "人机练习", text: "勾选「人机对战」，难度从轻松拿捏到无法反制；默认你执黑先手，也能改成电脑先手。" },
        { target: ".controls", title: "重开与音效", text: "「重新开始」清空棋盘；音效可以在这里快速开关，也会同步到全局设置。" }
      ]
    },
    multiplayerLobby: {
      game: "gomoku",
      title: "联机五子棋",
      steps: [
        { target: "#lobby .lobby-card", title: "建房或加入", text: "创建房间会得到 6 位房间号；也可以输入朋友的房间号直接加入。" },
        { target: "#publicRoom", title: "公开还是私密", text: "公开房会出现在首页列表；取消勾选就是私密房，只能凭房间号或邀请链接进入。" },
        { target: ".top-nav", title: "先看说明书", text: "不熟悉规则时，点右上角的书本图标，看五子棋的悔棋、认输、计时和观战说明。" }
      ]
    },
    ludoLobby: {
      game: "ludo",
      title: "老北京飞行棋",
      steps: [
        { target: "#lobby .lobby-card", title: "开一桌大运", text: "创建房间会得到 6 位房间号，也可以输入朋友的房间号加入；最多 4 人。" },
        { target: ".bot-row", title: "要不要电脑陪练", text: "勾选「人机对战」后，创建一个带 bot 的房间；难度会随邀请链接保留，bot 不写排行榜。" },
        { target: "#publicRoom", title: "公开还是私密", text: "公开房会出现在首页；只想和熟人玩就取消勾选。" },
        { target: ".top-nav", title: "先看说明书", text: "点右上角书本图标，能查起飞、同色跳、大运直达和进地道的完整规则。" }
      ]
    },
    ludoRoom: {
      game: "ludo",
      title: "牌桌怎么操作",
      steps: [
        { target: "#dice", title: "掷骰发车", text: "轮到你时点「掷骰子」；掷出 6 才能派一位大运从校门出发，还能再掷一次。" },
        { target: "#board", title: "选大运", text: "骰子点数出来后，点亮的小人可点击走棋；同色格跳 4，站台大运直达 12 格。" },
        { target: "#myFleet", title: "看进度", text: "这里显示你四位大运的位置；全员进地道就赢，还会听到「地地道道地道~」。" }
      ]
    },
    multiplayerRoom: {
      game: "gomoku",
      title: "进房之后",
      steps: [
        { target: "#board", title: "开始落子", text: "黑棋先手。手机点一次是预览，再点同一格才落子；桌面单击即可。" },
        { target: ".controls", title: "对局操作", text: "悔棋需要对方同意；认输要二次确认；掉线 60 秒内刷新可以回到原座位。" },
        { target: "#chatBtn", title: "快捷语", text: "只能发预设内容，1.5 秒冷却。不喜欢气泡可以在设置里关掉。" }
      ]
    },
    unoLobby: {
      game: "uno",
      title: "联机 UNO",
      steps: [
        { target: "#lobby .lobby-card", title: "开一桌", text: "创建房间或输入房间号。一桌 2-12 人，人齐后任意一位点「开始游戏」。" },
        { target: "#publicRoom", title: "公开还是私密", text: "聚会用公开房最方便；只想和熟人玩就取消勾选，把链接发给他。" },
        { target: ".top-nav", title: "牌型速查", text: "不熟规则就点右上角的书本图标，里面有每张功能牌的说明和积分算法。" }
      ]
    },
    unoRoom: {
      game: "uno",
      title: "牌桌上手",
      steps: [
        { target: "#mySeat .hand", title: "你的手牌", text: "点牌打出。要跟当前颜色或数字/功能相同；万能牌会先弹选色。开启「自动整理手牌」后会按颜色排序。" },
        { target: ".uno-center", title: "牌堆与颜色", text: "左边是摸牌堆，右边是弃牌堆。牌堆下方的圆点表示当前要跟的颜色。" },
        { target: ".uno-actions", title: "操作按钮", text: "打不出就摸牌，摸完可以出或过牌。剩 1 张时记得「喊 UNO」，别人没喊你可以抓他。" },
        { target: "#playersBar", title: "对手与观战", text: "点昵称看主页，点「观战 N 人」看谁在观战。观战者只能看到手牌张数。" }
      ]
    }
  };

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
    document.documentElement.classList.remove("guide-open");
  }

  function stopTour(markCurrentSeen) {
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
    document.documentElement.classList.add("guide-open");

    window.addEventListener("resize", relayoutCurrent);
    window.addEventListener("scroll", relayoutCurrent, true);

    showStep(0);
    return true;
  }

  // 自动触发：first = 只第一次；always = 每次都播；off = 不播
  function maybeTour(key, opts = {}) {
    if (!enabled()) return;
    const mode = sg("guideAuto", "first");
    if (mode === "off") return;
    if (mode === "first" && progress(key) && progress(key).seen) return;
    const delay = opts.delay === undefined ? 420 : opts.delay;
    setTimeout(() => startTour(key, opts), delay);
  }

  // ===== 说明书 =====
  let manual = null;
  let manualBody = null;
  let manualTabs = null;
  let searchInput = null;
  let activeTab = "site";

  function manualText(section) {
    const parts = [section.title];
    for (const item of section.body || []) {
      if (typeof item === "string") parts.push(item);
      else if (item.list) parts.push(item.list.join(" "));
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
    box.dataset.search = manualText(section);
    return box;
  }

  function renderLimits() {
    const box = h("div", "manual-limits");
    for (const row of LIMITS) {
      const item = h("div", "manual-limit");
      const main = h("div", "manual-limit-main");
      main.append(h("span", "manual-limit-label", row.label), h("span", "manual-limit-value", row.value));
      item.append(main, h("span", "manual-limit-note", row.note));
      item.dataset.search = (row.label + row.value + row.note).toLowerCase();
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
        const limitHits = LIMITS.filter((r) => (r.label + r.value + r.note).toLowerCase().includes(q));
        if (!matched.length && !limitHits.length) continue;
        hits += matched.length + limitHits.length;
        const wrap = h("div", "manual-search-group");
        wrap.appendChild(h("h3", "manual-search-title", guide.name));
        for (const s of matched) wrap.appendChild(renderSection(s));
        if (limitHits.length) {
          const mini = h("div", "manual-limits");
          for (const r of limitHits) {
            const item = h("div", "manual-limit");
            const main = h("div", "manual-limit-main");
            main.append(h("span", "manual-limit-label", r.label), h("span", "manual-limit-value", r.value));
            item.append(main, h("span", "manual-limit-note", r.note));
            mini.appendChild(item);
          }
          wrap.appendChild(h("h4", "manual-sub", "超时与限额"));
          wrap.appendChild(mini);
        }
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
      ["uno", "UNO"],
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
      const key = activeTab === "site" || activeTab === "limits" ? "site" : activeTab;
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
    if (tour.key) stopTour(false); // 说明书盖在引导之上，先把引导收起来
    activeTab = game === "limits" ? "limits" : (MANUAL[game] ? game : "site");
    if (!opts.keepSearch) searchInput.value = "";
    syncTabs();
    renderManual();
    manual.classList.remove("hidden");
    document.documentElement.classList.add("manual-open");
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
