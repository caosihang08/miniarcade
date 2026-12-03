// 前端静态检查：设置与新手引导有没有正确接进每个页面
// 纯读文件，不依赖服务器，几毫秒跑完
import fs from "node:fs";
import path from "node:path";
import { check } from "./lib.mjs";

const read = (p) => fs.readFileSync(p, "utf8");
const htmlFiles = fs.readdirSync("web").filter((f) => f.endsWith(".html"));

function settingsKeys() {
  const src = read("web/settings.js");
  const block = src.slice(src.indexOf("const DEFAULTS = {"));
  const body = block.slice(0, block.indexOf("};"));
  return new Set([...body.matchAll(/^\s{4}([a-zA-Z]+):/gm)].map((m) => m[1]));
}

function manualKeys() {
  const src = read("web/guide.js");
  const block = src.slice(src.indexOf("const MANUAL = {"));
  const end = block.indexOf("const LIMITS");
  const body = block.slice(0, end);
  return new Set([...body.matchAll(/^\s{4}([a-zA-Z]+): \{/gm)].map((m) => m[1]));
}

export default async function run() {
  console.log("\n[设置与新手指引]");

  const pages = {
    "index.html": { guide: true, script: "home.js" },
    "gomoku.html": { guide: true, script: "game.js" },
    "multiplayer.html": { guide: true, script: "multiplayer.js" },
    "uno.html": { guide: true, script: "uno.js" },
    "ludo.html": { guide: true, script: "ludo.js" },
    "profile.html": { guide: true, script: "profile.js" },
    "replay.html": { guide: true, script: "replay.js" },
    "auth.html": { guide: true, script: "auth.js" }
  };

  // 1) 每个页面都加载了设置；游戏/内容页还加载了引导，且顺序正确
  let missingSettings = [];
  let missingGuide = [];
  let orderProblems = [];
  for (const [file, opts] of Object.entries(pages)) {
    if (!htmlFiles.includes(file)) { missingSettings.push(file + "(缺文件)"); continue; }
    const src = read(path.join("web", file));
    if (!src.includes("settings.js")) missingSettings.push(file);
    if (opts.guide) {
      if (!src.includes("guide.js")) missingGuide.push(file);
      const si = src.indexOf("settings.js");
      const gi = src.indexOf("guide.js");
      const pi = src.indexOf(opts.script);
      if (si < 0 || gi < 0 || pi < 0 || !(si < gi && gi < pi)) orderProblems.push(file);
    }
  }
  check("所有页面都加载了 settings.js", missingSettings.length === 0, missingSettings.join("；"));
  check("所有页面都加载了 guide.js", missingGuide.length === 0, missingGuide.join("；"));
  check("脚本顺序：settings → guide → 页面脚本", orderProblems.length === 0, orderProblems.join("；"));

  // 2) 引用完整性 + 重复 id + 版本号统一
  let badRefs = [];
  let dupIds = [];
  const versions = new Set();
  for (const file of htmlFiles) {
    const src = read(path.join("web", file));
    for (const m of src.matchAll(/(?:src|href)="([^"?#]+\.(?:js|css))[^"]*"/g)) {
      if (!fs.existsSync(path.join("web", m[1]))) badRefs.push(file + " → " + m[1]);
    }
    const ids = [...src.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
    const dup = ids.filter((x, i) => ids.indexOf(x) !== i);
    if (dup.length) dupIds.push(file + " → " + dup.join(","));
    for (const m of src.matchAll(/\?v=([0-9a-z]+)/g)) versions.add(m[1]);
  }
  check("页面引用的 js/css 都存在", badRefs.length === 0, badRefs.join("；"));
  check("页面没有重复 id", dupIds.length === 0, dupIds.join("；"));
  check("静态资源版本号全站一致", versions.size === 1, [...versions].join(","));

  // 3) 设置项与代码里读取的 key 必须一一对应，避免"假开关"
  const keys = settingsKeys();
  check("设置默认值至少覆盖通用/游戏/引导三类",
    keys.has("sound") && keys.has("motion") && keys.has("tapConfirm")
    && keys.has("autoPublic") && keys.has("unoSort")
    && keys.has("guide") && keys.has("guideAuto") && keys.has("guideHints"),
    [...keys].join(","));

  const used = new Set();
  for (const file of fs.readdirSync("web").filter((f) => f.endsWith(".js"))) {
    const src = read(path.join("web", file));
    for (const m of src.matchAll(/(?:MiniArcadeSettings|settings)\.get\("([a-zA-Z]+)"\)/g)) used.add(m[1]);
    for (const m of src.matchAll(/\bsg\("([a-zA-Z]+)"/g)) used.add(m[1]);
  }
  const unknown = [...used].filter((k) => !keys.has(k));
  check("代码读取的设置项都在默认值里", unknown.length === 0, unknown.join(","));
  check("设置项确实被页面/逻辑读取（不是摆设）", used.size >= 8, [...used].join(","));

  // 4) 说明书覆盖三款内容 + 超时速查
  const guideSrc = read("web/guide.js");
  const manuals = manualKeys();
  check("说明书包含基础/五子棋/UNO", manuals.has("site") && manuals.has("gomoku") && manuals.has("uno"),
    [...manuals].join(","));
  const required = [
    ["五子棋 15×15", guideSrc.includes("15×15")],
    ["UNO +4 限制", guideSrc.includes("+4") && guideSrc.includes("没有当前颜色")],
    ["UNO 喊 UNO / 抓 UNO", guideSrc.includes("喊 UNO") && guideSrc.includes("抓 UNO")],
    ["掉线 60 秒宽限", guideSrc.includes("60 秒")],
    ["空房 65 秒回收", guideSrc.includes("65 秒")],
    ["积分与名次说明", guideSrc.includes("名次分") && guideSrc.includes("表现分")]
  ];
  check("说明书覆盖关键规则", required.every((x) => x[1]),
    required.filter((x) => !x[1]).map((x) => x[0]).join("；"));

  // 5) 每个页面都有统一的图标导航（左上角菜单 + 指南/设置/个人主页图标）
  const navPages = ["index.html", "gomoku.html", "multiplayer.html", "uno.html", "ludo.html", "profile.html", "replay.html", "auth.html"];
  const missingNav = navPages.filter((f) => {
    const src = read(path.join("web", f));
    return !src.includes('class="top-nav"') || !src.includes("nav.js");
  });
  check("所有页面都接入图标导航", missingNav.length === 0, missingNav.join("；"));
  const navSrc = read("web/nav.js");
  const navBits = [
    ["菜单按钮", 'nav-menu-toggle'],
    ["个人主页入口", 'href="profile.html"'],
    ["指南入口", "data-nav-guide"],
    ["设置入口", "data-nav-settings"],
    ["图标为内联 SVG", "viewBox=\"0 0 24 24\""],
    ["外点/Esc 关闭", 'e.key === "Escape"']
  ];
  check("导航含菜单、主页、指南、设置且为图标",
    navBits.every((x) => navSrc.includes(x[1])),
    navBits.filter((x) => !navSrc.includes(x[1])).map((x) => x[0]).join("；"));
  const textLinks = navPages.filter((f) => /class="(nav-tool|tool-pill|back-link)"/.test(read(path.join("web", f))));
  check("导航不再使用文字按钮/文字返回链", textLinks.length === 0, textLinks.join("；"));

  // 6) 新手指引子目录包含承诺的选项
  const settingsSrc = read("web/settings.js");
  check("设置里有独立的「新手指引」分组",
    settingsSrc.includes('group("新手指引"') && settingsSrc.includes("首页新手横幅")
    && settingsSrc.includes("进入游戏自动引导") && settingsSrc.includes("局内规则提示")
    && settingsSrc.includes("重置"));

  // 7) 顶层 const 不会成为 window 属性，模块必须显式挂载
  check("设置与引导模块显式挂到 window",
    /window\.MiniArcadeSettings = MiniArcadeSettings/.test(settingsSrc)
    && /window\.MiniArcadeGuide = MiniArcadeGuide/.test(read("web/guide.js")));

  // 8) 使用 el("id") 的脚本必须自己定义 el（曾因此让联机页建房报错）
  const badEl = fs.readdirSync("web").filter((f) => f.endsWith(".js")).filter((f) => {
    const src = read(path.join("web", f));
    return /\bel\("/.test(src) && !/const el = \(id\) => document\.getElementById/.test(src);
  });
  check("使用 el() 的脚本都定义了 el", badEl.length === 0, badEl.join(","));

  // 9) 关键样式存在，避免面板"裸奔"
  const css = read("web/style.css");
  const needCss = [".settings-sheet", ".manual-sheet", ".guide-tour-card", ".guide-hint", ".guide-banner"];
  check("设置/说明书/引导样式齐全", needCss.every((c) => css.includes(c)),
    needCss.filter((c) => !css.includes(c)).join(","));

  // 10) 设置跟随账号：客户端有同步逻辑，服务端有对应接口
  check("设置模块包含账号同步逻辑",
    settingsSrc.includes("/api/prefs") && settingsSrc.includes("syncPrefs")
    && settingsSrc.includes("pushPrefs"));
  check("未登录时的本地改动会被记住并补传",
    settingsSrc.includes("miniarcade_prefs_dirty") && settingsSrc.includes("markDirty")
    && settingsSrc.includes("登录后会把本机设置"));
  check("设置面板显示账号同步状态",
    settingsSrc.includes("已登录 · 跟随账号") && settingsSrc.includes("未登录 · 仅保存在本机")
    && settingsSrc.includes("syncInfo"));
  const authSrc = read("worker/auth-routes.js");
  check("服务端提供 /api/prefs 读写",
    authSrc.includes('pathname === "/api/prefs"') && authSrc.includes('request.method === "PUT"'));
  const schema = read("schema.sql");
  check("数据库结构：有 user_prefs、无遗留 players 表",
    schema.includes("user_prefs") && !/CREATE TABLE IF NOT EXISTS players/.test(schema));

  // 11) 音效只保留一份实现；设置里的「音效自检」在任何页面都能用
  const audioPages = ["index.html", "gomoku.html", "multiplayer.html", "uno.html", "ludo.html", "profile.html", "replay.html", "auth.html"];
  check("所有页面都加载了 sound.js（自检处处可用）",
    audioPages.every((f) => read(path.join("web", f)).includes("sound.js")), audioPages.join(","));
  const dupAudio = fs.readdirSync("web").filter((f) => f.endsWith(".js") && f !== "sound.js")
    .filter((f) => read(path.join("web", f)).includes("createOscillator"));
  check("音效实现没有重复拷贝", dupAudio.length === 0, dupAudio.join(","));
  const soundSrc = read("web/sound.js");
  check("音效在首次手势里同步解锁（不 await）",
    soundSrc.includes("function unlock") && soundSrc.includes("pointerdown")
    && soundSrc.includes("src.start(0)") && soundSrc.includes("ctx.resume()")
    && !soundSrc.includes("await ctx.resume()") && !soundSrc.includes("resume().then(() => run"));
  check("音效设置 iOS 播放通道并带 <audio> 兜底",
    soundSrc.includes("navigator.audioSession") && soundSrc.includes("\"playback\"")
    && soundSrc.includes("function wavData") && soundSrc.includes("new Audio()"));
  check("设置面板提供音效自检", settingsSrc.includes("播放测试音") && settingsSrc.includes("MiniArcadeSound.test()"));

  // 12) 座位 / 看牌 / 回放的结构接入
  const seatPages = ["multiplayer.html", "uno.html", "replay.html"];
  check("房间与回放页加载 room-ui.js",
    seatPages.every((f) => read(path.join("web", f)).includes("room-ui.js")), seatPages.join(","));
  check("数据库包含完整回放字段", schema.includes("replay_json"));

  // 13) 老北京飞行棋接入
  const ludoHtml = read("web/ludo.html");
  const homeHtml = read("web/index.html");
  const workerIndex = read("worker/index.js");
  const wrangler = read("wrangler.jsonc");
  const ludoSrc = read("web/ludo.js");
  check("飞行棋页面加载棋盘脚本与共享模块",
    ludoHtml.includes("ludo.js") && ludoHtml.includes("room-ui.js") && ludoHtml.includes("sound.js"));
  check("首页有飞行棋入口与排行榜页签",
    homeHtml.includes("ludo.html") && homeHtml.includes('data-game="ludo"')
    && homeHtml.includes("card-icon-ludo"));
  check("服务端注册飞行棋 DO、路由与迁移",
    workerIndex.includes("LudoRoom") && workerIndex.includes("/api/ludo/rules")
    && wrangler.includes("LUDO_ROOM") && wrangler.includes("v3"));
  check("说明书含飞行棋章节",
    read("web/guide.js").includes('ludo: {') && read("web/guide.js").includes("地地道道地道"));
  check("回放页支持飞行棋完整回放",
    read("web/replay.html").includes("ludoReplay")
    && read("web/replay.js").includes("buildLudoStates"));
  check("飞行棋音效与地道语音已接入",
    soundSrc.includes("dice()") && soundSrc.includes("truck()")
    && soundSrc.includes("capture()") && soundSrc.includes("didao()")
    && soundSrc.includes("speechSynthesis") && soundSrc.includes("地地道道地道"));
  // 14) 人机对战入口与共享 AI 内核
  const aiSrc = read("web/ai-core.js");
  const botPages = ["gomoku.html", "multiplayer.html", "uno.html", "ludo.html"];
  check("四个游戏页都提供人机开关与三档难度",
    botPages.every((f) => {
      const src = read(path.join("web", f));
      return src.includes('id="vsBot"') && src.includes('id="botLevel"')
        && src.includes("轻松拿捏") && src.includes("旗鼓相当") && src.includes("无法反制")
        && src.includes("ai-core.js");
    }), botPages.join("；"));
  check("AI 内核含三款游戏决策器与难度配置",
    ["easy", "normal", "hard"].every((k) => aiSrc.includes(k + ":"))
    && aiSrc.includes("function gomokuMove") && aiSrc.includes("function unoMove")
    && aiSrc.includes("function ludoMove") && aiSrc.includes("function makeRng"));
  check("三个联机 DO 都接入 bot 座位与调度",
    ["game-room.js", "uno-room.js", "ludo-room.js"].every((f) => {
      const src = read(path.join("worker", f));
      return src.includes("ensureBot") && src.includes("kickBot") || (f === "game-room.js" && src.includes("scheduleBotMove"));
    }));
  check("房间表记录人机难度并注入 WS",
    read("schema.sql").includes("bot_level") && read("migrate-v12.sql").includes("bot_level")
    && workerIndex.includes("X-Bot-Level"));
  check("回放与说明书不含旧文案", !read("web/guide.js").includes("偏好保存在本机浏览器"));
  const ludoBoardSrc = read("web/ludo-board.js");
  check("飞行棋前端从服务端取棋盘几何",
    ludoSrc.includes("/api/ludo/rules") && ludoBoardSrc.includes("personSvg")
    && ludoBoardSrc.includes("truckSvg") && ludoBoardSrc.includes("gateSvg")
    && ludoSrc.includes("MiniArcadeLudoBoard.mount"));
  // 战报栏：三款游戏 + 单机五子棋共用同一份实现
  const feedSrc = read("web/feed.js");
  check("战报栏实现完整（折叠早期消息 + 分级高亮）",
    feedSrc.includes("MiniArcadeFeed") && feedSrc.includes("展开更早")
    && feedSrc.includes("is-collapsed") && feedSrc.includes("push"));
  const feedPages = ["web/gomoku.html", "web/multiplayer.html", "web/uno.html", "web/ludo.html"]
    .filter((p) => !read(p).includes("feed.js"));
  check("四个对局页都引入战报栏", feedPages.length === 0, feedPages.join(","));
  const feedHosts = ["web/gomoku.html", "web/multiplayer.html", "web/uno.html", "web/ludo.html"]
    .filter((p) => !read(p).includes('id="feed"'));
  check("四个对局页都有战报容器", feedHosts.length === 0, feedHosts.join(","));

  const ludoBoard = read("web/ludo-board.js");
  check("飞行棋棋子有欢呼/待发两套姿态",
    ludoBoard.includes('mood === "cheer"') && ludoBoard.includes('mood === "idle"')
    && ludoBoard.includes("camp-cheer") && ludoBoard.includes("ludo-home-stage"));
  check("飞行棋进地道后按回合收回营地",
    read("worker/ludo-room.js").includes("state.homeShow")
    && read("web/ludo.js").includes("homeShowTurns")
    && read("web/ludo.js").includes("renderCampCheer"));

  const profileJs = read("web/profile.js");
  check("个人主页回放统一跳到 replay.html",
    profileJs.includes('replay.html?id=') && !profileJs.includes("openReplay("));

  // 房间解散：三个页面都回主页；服务端解散前清"在局"标记
  const closedPages = ["web/multiplayer.js", "web/uno.js", "web/ludo.js"]
    .filter((f) => !read(f).includes('location.replace("/?closed=1")'));
  check("房间解散后三页都回主页", closedPages.length === 0, closedPages.join(","));
  check("解散前清掉排行榜观战标记",
    read("worker/room-host.js").includes("clearLive")
    && read("worker/ludo-room.js").includes("DELETE FROM rooms WHERE room_id"));
  check("首页会校验观战入口并轮询排行榜",
    read("web/home.js").includes('"/api/room/check?room="')
    && read("web/home.js").includes("setInterval(() => { if (!document.hidden) loadLeaderboard(); }"));

  // 机器人互动：重开 + 快捷语回复表
  check("机器人有快捷语回复表与自动重开",
    read("worker/ai-bot.js").includes("REPLY_BY_TEXT")
    && read("worker/ai-bot.js").includes("scheduleBotReply")
    && read("worker/ai-bot.js").includes("botRematchLine")
    && read("worker/game-room.js").includes("othersAllBots(state, player)")
    && read("worker/uno-room.js").includes("handleRematch")
    && read("worker/ludo-room.js").includes("handleRematch"));
  check("三个对局页都有再来一局入口",
    ["web/multiplayer.js", "web/uno.js", "web/ludo.js"]
      .every((f) => read(f).includes('type: "rematch"') || read(f).includes('type: "restartRequest"')));
  check("飞行棋也有快捷发言",
    read("web/ludo.html").includes('id="chatPanel"')
    && read("web/ludo.js").includes("loadChatOptions")
    && read("worker/ludo-room.js").includes("async handleSay"));

  // _headers：每条路径必须紧跟自己的响应头，否则 wrangler 视为空规则、页面被缓存
  const headerBlocks = read("web/_headers").replace(/\r\n/g, "\n")
    .split(/\n{2,}/).map((b) => b.split("\n").filter((l) => l && !l.startsWith("#")));
  const emptyRules = headerBlocks.filter((b) => b.length && !b.slice(1).some((l) => l.startsWith("  ")));
  check("_headers 没有空规则（每条路径都带响应头）", emptyRules.length === 0,
    emptyRules.map((b) => b[0]).join(","));
  const noCache = read("web/_headers").replace(/\r\n/g, "\n");
  const missing = htmlFiles
    .map((f) => (f === "index.html" ? "/" : "/" + f.replace(/\.html$/, "")))
    .filter((route) => {
      const at = noCache.indexOf("\n" + route + "\n");
      if (at < 0) return true;
      const rest = noCache.slice(at + route.length + 2).split("\n").filter(Boolean);
      return !String(rest[0] || "").trim().startsWith("Cache-Control: no-cache");
    });
  check("每个页面的无后缀路由都不缓存", missing.length === 0, missing.join(","));
}
