// 前端静态检查：设置与新手引导有没有正确接进每个页面
// 纯读文件，不依赖服务器，几毫秒跑完
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { check } from "./lib.mjs";
import { immutableFiles, versionedRefs, md5, readManifest, MANIFEST_PATH } from "../tools/bump-version.mjs";

const read = (p) => fs.readFileSync(p, "utf8");
const htmlFiles = fs.readdirSync("web").filter((f) => f.endsWith(".html"));

function settingsKeys() {
  const src = read("web/prefs.js");
  const block = src.slice(src.indexOf("const DEFAULTS = {"));
  const body = block.slice(0, block.indexOf("};"));
  return new Set([...body.matchAll(/^\s{4}([a-zA-Z]+):/gm)].map((m) => m[1]));
}

function manualKeys() {
  const src = read("web/guide-data.js");
  const block = src.slice(src.indexOf("const MANUAL = {"));
  const end = block.indexOf("const LIMITS");
  const body = block.slice(0, end);
  return new Set([...body.matchAll(/^\s{4}([a-zA-Z0-9]+): \{/gm)].map((m) => m[1]));
}

export default async function run() {
  console.log("\n[设置与新手指引]");

  const pages = {
    "index.html": { guide: true, script: "home.js" },
    "gomoku.html": { guide: true, script: "game.js" },
    "multiplayer.html": { guide: true, script: "multiplayer.js" },
    "go.html": { guide: true, script: "go.js" },
    "go-online.html": { guide: true, script: "go-online.js" },
    "uno.html": { guide: true, script: "uno.js" },
    "ludo.html": { guide: true, script: "ludo.js" },
    "chess.html": { guide: true, script: "chess.js" },
    "chess-solo.html": { guide: true, script: "chess-solo.js" },
    "draw.html": { guide: true, script: "draw.js" },
    "tetris.html": { guide: true, script: "tetris.js" },
    "doudizhu.html": { guide: true, script: "doudizhu.js" },
    "snake.html": { guide: true, script: "snake.js" },
    "codenames.html": { guide: true, script: "codenames.js" },
    "hockey.html": { guide: true, script: "hockey.js" },
    "reversi.html": { guide: true, script: "reversi.js" },
    "mines.html": { guide: true, script: "mines.js" },
    "battleship.html": { guide: true, script: "battleship.js" },
    "yahtzee.html": { guide: true, script: "yahtzee.js" },
    "match3.html": { guide: true, script: "match3.js" },
    "daily.html": { guide: true, script: "daily.js" },
    "challenge.html": { guide: true, script: "challenge.js" },
    "profile.html": { guide: true, script: "profile.js" },
    "replay.html": { guide: true, script: "replay.js" },
    "auth.html": { guide: true, script: "auth.js" },
    "admin.html": { guide: true, script: "admin.js" }
  };
  const uncoveredHtml = htmlFiles.filter((f) => !(f in pages));
  check("页面检查清单覆盖 web/ 全部 HTML 文件", uncoveredHtml.length === 0, uncoveredHtml.join(","));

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
  const guideData = read("web/guide-data.js");
  const guideAll = guideSrc + "\n" + guideData;   // 内容类断言：机制与数据一起看
  // 说明书数据独立成文件：纯数据、不含逻辑，且必须早于 guide.js 加载
  const dataOrder = htmlFiles.filter((f) => {
    const s = read(path.join("web", f));
    const di = s.indexOf("guide-data.js");
    const gi = s.indexOf('src="guide.js');
    return !(di > 0 && gi > 0 && di < gi);
  });
  check("说明书数据独立成 guide-data.js（纯数据、早于 guide.js 加载）",
    dataOrder.length === 0 && !/function\s*\(/.test(guideData)
    && guideSrc.includes("window.MiniArcadeGuideData") && read("web/_headers").includes("/guide-data.js"),
    dataOrder.join(","));
  const manuals = manualKeys();
  check("说明书包含基础/五子棋/UNO", manuals.has("site") && manuals.has("gomoku") && manuals.has("uno"),
    [...manuals].join(","));
  const required = [
    ["五子棋 15×15", guideAll.includes("15×15")],
    ["UNO +4 限制", guideAll.includes("+4") && guideAll.includes("没有当前颜色")],
    ["UNO 喊 UNO / 抓 UNO", guideAll.includes("喊 UNO") && guideAll.includes("抓 UNO")],
    ["掉线 60 秒宽限", guideAll.includes("60 秒")],
    ["空房 65 秒回收", guideAll.includes("65 秒")],
    ["积分与名次说明", guideAll.includes("名次分") && guideAll.includes("表现分")]
  ];
  check("说明书覆盖关键规则", required.every((x) => x[1]),
    required.filter((x) => !x[1]).map((x) => x[0]).join("；"));

  // 5) 每个页面都有统一的图标导航（左上角菜单 + 指南/设置/个人主页图标）
  const navPages = htmlFiles;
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
  const prefsSrc = read("web/prefs.js");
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
    prefsSrc.includes("/api/prefs") && prefsSrc.includes("syncPrefs")
    && prefsSrc.includes("pushPrefs"));
  check("未登录时的本地改动会被记住并补传",
    prefsSrc.includes("miniarcade_prefs_dirty") && prefsSrc.includes("markDirty")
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
  const audioPages = htmlFiles;
  check("所有页面都加载了 sound.js（自检处处可用）",
    audioPages.every((f) => read(path.join("web", f)).includes("sound.js")), audioPages.join(","));
  const soundFiles = ["sound.js", "sound-synth.js", "sound-files.js"];
  const dupAudio = fs.readdirSync("web").filter((f) => f.endsWith(".js") && !soundFiles.includes(f))
    .filter((f) => read(path.join("web", f)).includes("createOscillator"));
  check("音效实现没有重复拷贝",
    dupAudio.length === 0
    && !read("web/sound.js").includes("createOscillator")
    && !read("web/sound-files.js").includes("createOscillator"),
    dupAudio.join(","));
  // 音效拆成三个文件后，内容类断言把三份合起来看（门面 + 引擎 + 文件与 BGM）
  const soundSrc = ["web/sound.js", "web/sound-synth.js", "web/sound-files.js"].map(read).join("\n");
  const soundOrder = htmlFiles.filter((f) => {
    const s = read(path.join("web", f));
    const a = s.indexOf("sound-synth.js");
    const b = s.indexOf("sound-files.js");
    const c = s.indexOf('src="sound.js');
    return !(a > 0 && b > a && c > b);
  });
  check("音效拆成引擎 / 文件与 BGM / 门面三层且按序加载",
    soundOrder.length === 0
    && read("web/_headers").includes("/sound-synth.js") && read("web/_headers").includes("/sound-files.js"),
    soundOrder.join(","));

  // 模块接线冒烟：把拆分出来的模块放进最小浏览器桩里依次加载。
  // 纯字符串断言查不出"跨模块引用了别人内部函数"这类错误（拆分时真的踩到过一次），这里能拦住。
  const noop = () => {};
  const stubEl = () => ({
    style: {}, dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop, removeAttribute: noop, appendChild: noop,
    addEventListener: noop, removeEventListener: noop,
    querySelector: () => null, querySelectorAll: () => [], focus: noop, contains: () => false
  });
  const loadInStub = (files) => {
    const win = {
      addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
      navigator: { audioSession: undefined },
      document: {
        addEventListener: noop, removeEventListener: noop,
        querySelector: () => null, querySelectorAll: () => [],
        documentElement: stubEl(), head: stubEl(), body: stubEl(), createElement: stubEl, scripts: []
      },
      localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      getComputedStyle: () => ({ display: "block", visibility: "visible" }),
      location: { href: "http://stub/", origin: "http://stub", pathname: "/" },
      setTimeout, clearTimeout, setInterval, clearInterval, console
    };
    win.window = win;
    const ctx = vm.createContext(win);
    for (const f of files) vm.runInContext(read(path.join("web", f)), ctx, { filename: f });
    return win;
  };
  let stubWin = null;
  let stubErr = "";
  try {
    stubWin = loadInStub(["a11y.js", "prefs.js", "settings.js", "guide-data.js", "sound-synth.js", "sound-files.js", "sound.js"]);
  } catch (e) { stubErr = String((e && e.message) || e); }
  check("拆分出的模块能在最小浏览器桩里依次加载并挂上全局",
    !!stubWin && !stubErr
    && !!stubWin.MiniArcadeA11y && !!stubWin.MiniArcadeGuideData
    && !!stubWin.MiniArcadePrefs && !!stubWin.MiniArcadeSettings
    && !!stubWin.MiniArcadeSynth && !!stubWin.MiniArcadeSoundFiles && !!stubWin.MiniArcadeSound
    && typeof stubWin.MiniArcadeSound.stone === "function"
    && typeof stubWin.MiniArcadeSound.bgmStart === "function"
    && typeof stubWin.MiniArcadeSound.test === "function"
    && typeof stubWin.MiniArcadeSettings.get === "function"
    && typeof stubWin.MiniArcadeSettings.open === "function"
    && typeof stubWin.MiniArcadeSettings.syncInfo === "function",
    stubErr);
  check("音效在首次手势里同步解锁（不 await）",
    soundSrc.includes("function unlock") && soundSrc.includes("pointerdown")
    && soundSrc.includes("src.start(0)") && soundSrc.includes("ctx.resume()")
    && !soundSrc.includes("await ctx.resume()") && !soundSrc.includes("resume().then(() => run"));
  check("音效设置 iOS 播放通道并带 <audio> 兜底",
    soundSrc.includes("navigator.audioSession") && soundSrc.includes("\"playback\"")
    && soundSrc.includes("function wavData") && soundSrc.includes("new Audio()"));
  check("设置面板提供音效自检", settingsSrc.includes("播放测试音") && settingsSrc.includes("MiniArcadeSound.test()"));

  // 12) 座位 / 看牌 / 回放的结构接入
  const seatPages = ["multiplayer.html", "go-online.html", "uno.html", "chess.html", "draw.html", "replay.html"];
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
    guideAll.includes('ludo: {') && guideAll.includes("地地道道地道"));
  check("回放页支持飞行棋完整回放",
    read("web/replay.html").includes("ludoReplay")
    && read("web/replay.js").includes("buildLudoStates"));
  check("飞行棋音效与地道语音已接入",
    soundSrc.includes("dice()") && soundSrc.includes("truck()")
    && soundSrc.includes("capture()") && soundSrc.includes("didao()")
    && soundSrc.includes("speechSynthesis") && soundSrc.includes("地地道道"));
  // 地道语音：录音文件优先，其次浏览器语音，最后合成音兜底；背景音乐可循环播放
  check("地道语音走「录音文件 → 语音合成 → 合成音」三级兜底",
    /didao: "audio\/didao\.wav(\?v=[0-9a-z]+)?"/.test(soundSrc) && soundSrc.includes("playFile(\"didao\"")
    && soundSrc.includes("speechSynthesis") && soundSrc.includes('arp(ctx, [523, 659, 523]'));
  check("飞行棋背景音乐接入（循环 + 跟随设置音量 + 多音源兜底）",
    /"audio\/ludo-bgm\.m4a(\?v=[0-9a-z]+)?"/.test(soundSrc) && soundSrc.includes("bgmStart")
    && soundSrc.includes("bgmStop") && soundSrc.includes("loop = true")
    && read("web/ludo.js").includes('bgmStart("ludo")') && read("web/ludo.js").includes("bgmStop()"));
  check("背景音乐被自动播放策略拦截时会在下一次手势重试",
    soundSrc.includes("onNextGesture") && soundSrc.includes("NotAllowedError")
    && soundSrc.includes("bgmState") && read("web/ludo.js").includes("syncBgm"));
  check("地道语音被拦截或解码失败时自动降级",
    soundSrc.includes("fallbackOnce") && soundSrc.includes('addEventListener("error"'));
  check("地道语音文件与背景音乐文件已就位",
    fs.existsSync("web/audio/didao.wav") && fs.existsSync("web/audio/ludo-bgm.m4a")
    && fs.existsSync("web/audio/ludo-bgm.mp3")
    && read("web/_headers").includes("/audio/*"));
  // 贴图：只给大面积元素（棋盘灰砖 / 地道门楼 / 首页背景 / UNO 牌面），棋子图标按钮仍是 SVG/CSS
  const imgFiles = ["board-brick.jpg", "ludo-gate.jpg", "home-bg.jpg",
    "card-face-r.jpg", "card-face-y.jpg", "card-face-g.jpg", "card-face-b.jpg", "card-face-w.jpg"];
  const missingImg = imgFiles.filter((f) => !fs.existsSync(path.join("web/img", f)));
  check("贴图文件齐全", missingImg.length === 0, missingImg.join(","));
  const artCss = read("web/style.css");
  check("贴图已接入样式（棋盘 / 门楼 / 首页 / 五种牌面）",
    imgFiles.every((f) => artCss.includes(`img/${f}`))
    && artCss.includes(".ludo-board") && artCss.includes(".cell.center") && artCss.includes("body.home")
    && read("web/index.html").includes('<body class="home">')
    && read("web/_headers").includes("/img/*"));
  // 14) 人机对战入口与共享 AI 内核
  const aiSrc = read("web/ai-core.js");
  const lobbyPages = ["multiplayer.html", "uno.html", "ludo.html", "draw.html"];
  const lobbyWithBot = lobbyPages.filter((f) => {
    const src = read(path.join("web", f));
    return src.includes('id="vsBot"') || src.includes('id="botLevel"') || src.includes("bot-row");
  });
  check("四个联机大厅不再有建房人机选项", lobbyWithBot.length === 0, lobbyWithBot.join(","));
  check("单机五子棋页保留人机开关与三档难度",
    read("web/gomoku.html").includes("人机对战") && read("web/gomoku.html").includes('id="vsBot"')
    && read("web/gomoku.html").includes('id="botLevel"') && read("web/gomoku.html").includes("ai-core.js")
    && read("web/game.js").includes("vsBotEl") && read("web/game.js").includes("setBotConfig"));
  check("联机大厅 JS 不再拼 bot 建房参数",
    ["multiplayer.js", "uno.js", "ludo.js", "draw.js"].every((f) => {
      const src = read(path.join("web", f));
      return !src.includes("vsBotEl") && !src.includes("botLevelEl") && !/botPart/.test(src);
    }));
  check("AI 内核含三款游戏决策器与难度配置",
    ["easy", "normal", "hard"].every((k) => aiSrc.includes(k + ":"))
    && aiSrc.includes("function gomokuMove") && aiSrc.includes("function unoMove")
    && aiSrc.includes("function ludoMove") && aiSrc.includes("function makeRng"));
  check("三个联机 DO 都支持房间内补电脑与调度",
    ["game-room.js", "uno-room.js", "ludo-room.js"].every((f) => {
      const src = read(path.join("worker", f));
      const hasBot = src.includes("addBot") && src.includes("removeBot");
      const hasKick = src.includes("kickBot") || src.includes("scheduleBotMove");
      return hasBot && hasKick && !src.includes("ensureBot") && !src.includes("levelFromHeaders");
    }));
  check("服务端不再注入人机难度（bot_level 列保留兼容）",
    read("schema.sql").includes("bot_level") && read("migrate-v12.sql").includes("bot_level")
    && !workerIndex.includes("X-Bot-Level") && !workerIndex.includes("botLevel")
    && !read("worker/ai-bot.js").includes("ensureBot"));
  check("回放与说明书不含旧文案", !guideAll.includes("偏好保存在本机浏览器"));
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
  const feedPages = ["web/gomoku.html", "web/multiplayer.html", "web/go.html", "web/go-online.html", "web/uno.html", "web/ludo.html", "web/chess.html", "web/chess-solo.html", "web/draw.html"]
    .filter((p) => !read(p).includes("feed.js"));
  check("所有对局页都引入战报栏", feedPages.length === 0, feedPages.join(","));
  const feedHosts = ["web/gomoku.html", "web/multiplayer.html", "web/go.html", "web/go-online.html", "web/uno.html", "web/ludo.html", "web/chess.html", "web/chess-solo.html", "web/draw.html"]
    .filter((p) => !read(p).includes('id="feed"'));
  check("所有对局页都有战报容器", feedHosts.length === 0, feedHosts.join(","));

  const ludoBoard = read("web/ludo-board.js");
  check("飞行棋棋子有欢呼/待发两套姿态",
    ludoBoard.includes('mood === "cheer"') && ludoBoard.includes('mood === "idle"')
    && ludoBoard.includes("camp-cheer") && ludoBoard.includes("ludo-home-stage"));
  check("飞行棋进地道后按回合收回营地",
    read("worker/ludo-room.js").includes("state.homeShow")
    && read("web/ludo.js").includes("homeShowTurns")
    && read("web/ludo.js").includes("renderCampCheer"));
  check("飞行棋同一回合多枚进地道能同时庆祝",
    read("worker/ludo-room.js").includes("addHomeShow")
    && read("worker/ludo-room.js").includes("Array.isArray(state.homeShow)")
    && read("web/ludo.js").includes("stageItems")
    && read("web/ludo.js").includes("home-crowd")
    && read("web/replay.js").includes("stageItems"));

  const profileJs = read("web/profile.js");
  check("个人主页回放统一跳到 replay.html",
    profileJs.includes('replay.html?id=') && !profileJs.includes("openReplay("));

  // ===== 围棋接入 =====
  const goHtml = read("web/go.html");
  const goOnlineHtml = read("web/go-online.html");
  const goCore = read("web/go-core.js");
  const goRoom = read("worker/go-room.js");
  const goJs = read("web/go.js");
  const goOnlineJs = read("web/go-online.js");
  check("围棋页面加载内核、棋盘与共享模块",
    goHtml.includes("go-core.js") && goHtml.includes("go-board.js") && goHtml.includes("ai-core.js")
    && goHtml.includes("sound.js") && goHtml.includes("feed.js")
    && goOnlineHtml.includes("go-core.js") && goOnlineHtml.includes("go-board.js")
    && goOnlineHtml.includes("room-ui.js") && goOnlineHtml.includes("feed.js"));
  check("首页有围棋入口与排行榜页签",
    homeHtml.includes("go.html") && homeHtml.includes("go-online.html")
    && homeHtml.includes('data-game="go"') && homeHtml.includes("card-icon-go"));
  const roomDbSrc = read("worker/room-db.js");
  check("服务端注册围棋 DO、路由与迁移",
    workerIndex.includes("GoRoom") && roomDbSrc.includes("GO_ROOM")
    && roomDbSrc.includes('"go"') && workerIndex.includes("VALID_GAMES") && wrangler.includes("GO_ROOM") && wrangler.includes('"v4"'));
  check("围棋内核含规则、数子与人机",
    goCore.includes("function tryPlay") && goCore.includes("function scoreState")
    && goCore.includes("function aiMove") && goCore.includes("function estimateDead")
    && goCore.includes("打劫") && goCore.includes("禁入点"));
  check("单机围棋页保留人机开关、路数与让子",
    goHtml.includes("人机对战") && goHtml.includes('id="vsBot"') && goHtml.includes('id="botLevel"')
    && goHtml.includes('id="boardSize"') && goHtml.includes('id="handicap"')
    && goJs.includes("setBotConfig") && goJs.includes("go-worker.js")
    && goJs.includes('maybeTour("go"'));
  check("联机围棋房间支持落子、虚手、设置与补电脑",
    goRoom.includes("handleMove") && goRoom.includes("handlePass") && goRoom.includes("handleConfig")
    && goRoom.includes("addBot") && goRoom.includes("scheduleBotMove")
    && goOnlineJs.includes('maybeTour("goLobby"') && goOnlineJs.includes('maybeTour("goRoom"'));
  check("说明书含围棋章节、页签与引导",
    guideAll.includes("go: {") && guideSrc.includes('["go", "围棋"]')
    && guideAll.includes("goLobby") && guideAll.includes("goRoom")
    && guideAll.includes("子空皆地"));
  check("回放页支持围棋完整回放",
    read("web/replay.html").includes("goReplay") && read("web/replay.html").includes("go-core.js")
    && read("web/replay.js").includes("buildGoStates") && read("web/replay.js").includes("renderGo"));
  check("围棋音效已接入",
    soundSrc.includes("take()") && soundSrc.includes("pass()") && soundSrc.includes("count()")
    && goJs.includes("MiniArcadeSound.take()") && goJs.includes("MiniArcadeSound.pass()"));
  check("个人主页、排行榜与设置接入围棋",
    profileJs.includes('["go", "围棋"]') && read("web/home.js").includes("go-online.html")
    && roomDbSrc.includes('"go"') && read("worker/auth-routes.js").includes("ALL_GAMES")
    && read("worker/social-routes.js").includes("ALL_GAMES")
    && read("worker/rating.js").includes("goDeltas")
    && settingsSrc.includes('openManual("go")') && settingsSrc.includes('goOnline:'));

  // ===== 中国象棋接入（第五款）=====
  const chessHtml = read("web/chess.html");
  const chessSoloHtml = read("web/chess-solo.html");
  const chessJs = read("web/chess.js");
  const chessSoloJs = read("web/chess-solo.js");
  const chessBoardSrc = read("web/chess-board.js");
  const chessCoreSrc = read("web/chess-core.js");
  check("象棋页面加载内核、棋盘与共享模块",
    chessHtml.includes("ai-core.js") && chessHtml.includes("chess-core.js") && chessHtml.includes("chess-board.js")
    && chessHtml.includes("room-ui.js") && chessHtml.includes("feed.js") && chessHtml.includes("odds.js")
    && chessHtml.includes("cheer.js") && chessHtml.includes("sound.js")
    && chessSoloHtml.includes("ai-core.js") && chessSoloHtml.includes("chess-core.js")
    && chessSoloHtml.includes("chess-board.js") && chessSoloHtml.includes("feed.js")
    && chessSoloHtml.includes("sound.js"));
  check("棋盘是内联 SVG：不引外部图片、棋子带中文汉字",
    chessBoardSrc.includes("document.createElementNS(SVG_NS, tag)")
    && chessBoardSrc.includes("svgEl(\"svg\", \"chess-svg\")")
    && chessBoardSrc.includes("楚河") && chessBoardSrc.includes("汉界")
    && chessBoardSrc.includes("帅") && chessBoardSrc.includes("将")
    && !/https?:\/\//.test(chessBoardSrc.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, ""))
    && !/\.(png|jpe?g|gif|webp|svg)"/i.test(chessBoardSrc));
  check("浏览器端规则门面只读复用 ai-core 内核（不另写一套走法生成）",
    chessCoreSrc.includes("MiniArcadeAI._internal.chess")
    && chessCoreSrc.includes("k.legal(") && chessCoreSrc.includes("k.inCheck(")
    && !/function\s+xGen|function\s+genKnight/.test(chessCoreSrc));
  check("首页有象棋入口（单机 + 联机）与排行榜页签",
    homeHtml.includes("chess.html") && homeHtml.includes("chess-solo.html")
    && homeHtml.includes('data-game="chess"') && homeHtml.includes("card-icon-chess"));
  check("房间跳转映射两处都加了象棋（否则会落到五子棋页）",
    read("web/home.js").split('"chess.html"').length - 1 >= 2
    && read("web/home.js").includes('r.game === "chess" ? "chess.html"'));
  check("个人主页接入象棋（分游戏战绩 + 最近对局回放）",
    profileJs.includes('["chess", "中国象棋"]') && profileJs.includes('g.game === "chess"')
    && profileJs.includes('p.activeGame === "chess" ? "chess.html"'));
  check("说明书含象棋章节、引导与关键规则词",
    guideAll.includes("chess: {") && guideAll.includes("蹩马腿") && guideAll.includes("塞象眼")
    && guideAll.includes("长将") && guideAll.includes("困毙")
    && guideSrc.includes('["chess", "中国象棋"]'));
  check("回放页支持象棋完整回放",
    read("web/replay.html").includes("chessReplay") && read("web/replay.html").includes("chess-board.js")
    && read("web/replay.js").includes("buildChessStates") && read("web/replay.js").includes("renderChess")
    && read("web/replay.js").includes('gameType === "chess"'));
  check("战报栏有象棋的将军 / 将死图标与文案",
    feedSrc.includes("check:") && feedSrc.includes("mate:") && feedSrc.includes("将军") && feedSrc.includes("将死"));
  check("单机象棋页保留人机开关与三档难度，联机大厅不拼 bot 建房参数",
    chessSoloHtml.includes("人机对战") && chessSoloHtml.includes('id="vsBot"')
    && chessSoloHtml.includes('id="botLevel"') && chessSoloHtml.includes('id="botSide"')
    && chessSoloJs.includes("setBotConfig") && chessSoloJs.includes("chess-worker.js")
    && chessSoloJs.includes('maybeTour("chess"')
    && !chessJs.includes("vsBotEl") && !chessJs.includes("botLevelEl") && !/botPart/.test(chessJs));
  check("联机象棋页走子只发服务端权威消息（不带 promotion）",
    chessJs.includes('type: "chess_move"') && !chessJs.includes("promotion"));
  check("象棋棋盘样式齐全且移动端按视口宽度收缩（不溢出）",
    read("web/style.css").includes(".chess-board-wrap") && read("web/style.css").includes("aspect-ratio: 9.1 / 10.1")
    && read("web/style.css").includes("width: min(96vw, 520px)"));

  // ===== 你画我猜接入（第六款）=====
  const drawHtml = read("web/draw.html");
  const drawJs = read("web/draw.js");
  const drawBoardSrc = read("web/draw-board.js");
  const drawRoomSrc = read("worker/draw-room.js");
  check("你画我猜页面加载画板、座位、战报、应援与共享模块",
    drawHtml.includes("draw-board.js") && drawHtml.includes("draw.js") && drawHtml.includes("room-ui.js")
    && drawHtml.includes("feed.js") && drawHtml.includes("cheer.js") && drawHtml.includes("sound.js")
    && drawHtml.includes("guide-data.js") && drawHtml.includes("nav.js"));
  check("画板是 Canvas 程序化绘制：不引外部库 / 外部素材，坐标归一化到 0–1",
    drawHtml.includes('<canvas id="board"') && drawBoardSrc.includes('getContext("2d")')
    && drawBoardSrc.includes("clamp01") && drawBoardSrc.includes("MAX_POINTS = 120")
    && !/https?:\/\//.test(drawBoardSrc)
    && !/\.(png|jpe?g|gif|webp|svg)"/i.test(drawBoardSrc));
  check("画板只同步笔画事件：画者发 stroke、其他人重放 stroke / strokes 快照，并按 seq 去重丢旧帧",
    drawJs.includes('type: "stroke"') && drawJs.includes('case "strokes"') && drawJs.includes('case "stroke"')
    && drawJs.includes("boardSeq") && drawJs.includes("if (seq <= boardSeq) return"));
  check("猜词走独立受限通道（≤20 字、仅中英数），判定只发服务端权威消息",
    drawJs.includes('type: "guess"') && drawJs.includes("MAX_GUESS_LEN = 20")
    && drawJs.includes("GUESS_CLEAN_RE") && drawHtml.includes('maxlength="20"')
    && drawHtml.includes('id="guessInput"'));
  check("前端不加载词库、也不从任何接口取答案（答案只来自 {type:word} 与回合结束揭晓）",
    !/src="draw-words/.test(drawHtml) && !/src="draw-words/.test(read("web/replay.html"))
    && !/src="draw-words/.test(read("web/index.html"))
    && !/draw-words\.js["']/.test(drawJs) && !/draw-words\.js["']/.test(drawBoardSrc)
    && !/draw-words\.js["']/.test(read("web/replay.js"))
    && !/MiniArcadeDrawWords/.test(drawJs) && !/MiniArcadeDrawWords/.test(drawBoardSrc)
    && !/MiniArcadeDrawWords/.test(read("web/replay.js")) && !/MiniArcadeDrawWords/.test(read("web/home.js"))
    && drawJs.includes('case "word"') && drawJs.includes("revealWord"));
  check("你画我猜页面与画板都不拼 HTML（用户输入一律 textContent，无 XSS）",
    !/innerHTML\s*=/.test(drawJs) && !/insertAdjacentHTML/.test(drawJs)
    && !/innerHTML\s*=/.test(drawBoardSrc) && !/insertAdjacentHTML/.test(drawBoardSrc)
    && drawJs.includes("textContent"));
  check("服务端状态快照永远不含答案（答案只走 {type:word} 单发给画者）",
    (() => {
      const at = drawRoomSrc.indexOf("snapshotFor(state) {");
      if (at < 0) return false;
      const body = drawRoomSrc.slice(at, drawRoomSrc.indexOf("\n  }", at));
      return !/\bword:/.test(body) && body.includes("wordLen") && body.includes("revealWord")
        && drawRoomSrc.includes('type: "word"');
    })());
  check("首页有你画我猜入口与排行榜页签",
    homeHtml.includes("draw.html") && homeHtml.includes('data-game="drawguess"') && homeHtml.includes("card-icon-draw"));
  check("房间跳转映射两处都加了你画我猜（否则会落到五子棋页）",
    read("web/home.js").split('"draw.html"').length - 1 >= 2
    && read("web/home.js").includes('r.game === "drawguess" ? "draw.html"'));
  check("个人主页接入你画我猜（分游戏战绩 + 最近对局回合回放 + 观战入口）",
    profileJs.includes('["drawguess", "你画我猜"]') && profileJs.includes('g.game === "drawguess"')
    && profileJs.includes('p.activeGame === "drawguess" ? "draw.html"')
    && roomDbSrc.includes('"drawguess"') && read("worker/auth-routes.js").includes("ALL_GAMES")
    && read("worker/social-routes.js").includes("ALL_GAMES"));
  check("说明书含你画我猜章节、引导与关键规则词",
    guideAll.includes("drawguess: {") && guideAll.includes("受限输入") && guideAll.includes("回合回放")
    && guideSrc.includes('["drawguess", "你画我猜"]')
    && guideAll.includes("drawLobby") && guideAll.includes("drawRoom"));
  check("回放页支持你画我猜回合回放（不做 AI 评价）",
    read("web/replay.html").includes("drawReplay") && read("web/replay.html").includes("draw-board.js")
    && read("web/replay.js").includes("buildDrawStates") && read("web/replay.js").includes("renderDraw")
    && read("web/replay.js").includes('gameType === "drawguess"')
    && read("web/replay.js").includes('gameType !== "drawguess"'));
  check("战报栏有你画我猜的回合 / 猜对 / 揭晓图标与文案",
    feedSrc.includes("round_start:") && feedSrc.includes("guessed:") && feedSrc.includes("round_end:")
    && feedSrc.includes("新回合") && feedSrc.includes("猜对") && feedSrc.includes("揭晓"));
  check("你画我猜样式齐全且移动端不溢出（画板按视口收缩 + 侧栏换行 + 触控可用）",
    read("web/style.css").includes(".draw-board-wrap") && read("web/style.css").includes("aspect-ratio: 4 / 3")
    && read("web/style.css").includes("width: min(100%, 720px)")
    && read("web/style.css").includes(".draw-main { flex: 1 1 560px; min-width: 0; max-width: 760px; }")
    && read("web/style.css").includes(".draw-side { flex: 1 1 100%; width: 100%; }")
    && read("web/style.css").includes("touch-action: none"));

  // ===== 俄罗斯方块接入（第七款）=====
  {
    const tetrisHtml = read("web/tetris.html");
    const tetrisJs = read("web/tetris.js");
    const tetrisCore = read("web/tetris-core.js");
    const tetrisRules = read("worker/tetris-rules.js");
    check("俄罗斯方块页面加载共享模块与规则引擎",
      tetrisHtml.includes("tetris.js") && tetrisHtml.includes("room-ui.js") && tetrisHtml.includes("feed.js")
      && tetrisHtml.includes("odds.js") && tetrisHtml.includes("cheer.js") && tetrisHtml.includes("sound.js")
      && tetrisHtml.includes("guide-data.js") && tetrisHtml.includes("nav.js")
      && tetrisJs.includes('import("/tetris-core.js'));
    check("前端规则引擎与 worker/tetris-rules.js 逐字节一致（不另写一份规则）",
      md5(path.join("web", "tetris-core.js")) === md5(path.join("worker", "tetris-rules.js")),
      "MD5 不一致：改了规则引擎必须同步 web/tetris-core.js");
    check("盘面是 Canvas 程序化绘制：DPR 限 2、不引外部库与外部素材",
      tetrisHtml.includes('<canvas id="board"') && tetrisJs.includes("getContext(\"2d\")")
      && tetrisJs.includes("Math.min(2, window.devicePixelRatio")
      && !/https?:\/\//.test(tetrisJs) && !/\.(png|jpe?g|gif|webp|svg)"/i.test(tetrisJs));
    check("客户端只发意图：操作全部走服务端权威消息，且带 seq",
      tetrisJs.includes('type: "move"') && tetrisJs.includes('type: "rotate"') && tetrisJs.includes('type: "softdrop"')
      && tetrisJs.includes('type: "harddrop"') && tetrisJs.includes('type: "hold"') && tetrisJs.includes("seq: actSeq")
      && !/lines:|attack:/.test(tetrisJs.slice(0, 200)));
    check("键盘与触屏两套输入齐全，触屏按钮高度 ≥ 48px",
      tetrisJs.includes("ArrowLeft") && tetrisJs.includes("ArrowUp") && tetrisJs.includes("ArrowDown")
      && tetrisJs.includes('" "') && tetrisJs.includes("Shift")
      && tetrisHtml.includes('data-op="left"') && tetrisHtml.includes('data-op="drop"')
      && read("web/style.css").includes("min-height: 48px"));
    check("对手盘面只画缩略图（服务端不下发完整 40×10 矩阵）",
      tetrisJs.includes("foeCanvas") && tetrisJs.includes(".rows") && !/foe\.board/.test(tetrisJs));
    check("首页有俄罗斯方块入口与排行榜页签",
      homeHtml.includes("tetris.html") && homeHtml.includes('data-game="tetris"') && homeHtml.includes("card-icon-tetris"));
    check("房间跳转映射两处都加了俄罗斯方块（否则会落到五子棋页）",
      read("web/home.js").split('"tetris.html"').length - 1 >= 2
      && read("web/home.js").includes('r.game === "tetris" ? "tetris.html"'));
    check("个人主页接入俄罗斯方块（分游戏战绩 + 最近对局回放 + 观战入口）",
      profileJs.includes('["tetris", "俄罗斯方块"]') && profileJs.includes('g.game === "tetris"')
      && profileJs.includes('p.activeGame === "tetris" ? "tetris.html"')
      && roomDbSrc.includes('"tetris"') && read("worker/auth-routes.js").includes("ALL_GAMES")
      && read("worker/social-routes.js").includes("ALL_GAMES"));
    check("说明书含俄罗斯方块章节、引导与关键规则词",
      guideAll.includes("tetris: {") && guideAll.includes("垃圾行") && guideAll.includes("顶出")
      && guideAll.includes("连击") && guideAll.includes("B2B") && guideAll.includes("简化旋转")
      && guideAll.includes("tetrisLobby") && guideAll.includes("tetrisRoom"));
    check("回放页支持俄罗斯方块逐步重演（用同一个规则引擎）",
      read("web/replay.html").includes("tetrisReplay") && read("web/replay.js").includes("buildTetrisStates")
      && read("web/replay.js").includes("renderTetris") && read("web/replay.js").includes('gameType === "tetris"')
      && read("web/replay.js").includes('import("/tetris-core.js'));
    check("战报栏有俄罗斯方块的消行 / 垃圾 / 全消 / KO 图标与文案",
      feedSrc.includes("tetris_clear:") && feedSrc.includes("tetris_garbage:") && feedSrc.includes("tetris_pc:")
      && feedSrc.includes("tetris_ko:") && feedSrc.includes("消行") && feedSrc.includes("全消") && feedSrc.includes("KO"));
    check("俄罗斯方块样式齐全且移动端不溢出（盘面按视口收缩 + 按钮够大）",
      read("web/style.css").includes(".tetris-board-wrap") && read("web/style.css").includes(".tetris-touch")
      && read("web/style.css").includes("overflow-x: hidden"));
  }

  // ===== 斗地主接入（第八款）=====
  {
    const ddzHtml = read("web/doudizhu.html");
    const ddzJs = read("web/doudizhu.js");
    check("斗地主页面加载共享模块与规则引擎",
      ddzHtml.includes("doudizhu.js") && ddzHtml.includes("room-ui.js") && ddzHtml.includes("feed.js")
      && ddzHtml.includes("odds.js") && ddzHtml.includes("cheer.js") && ddzHtml.includes("sound.js")
      && ddzHtml.includes("guide-data.js") && ddzHtml.includes("nav.js")
      && ddzJs.includes('import("/doudizhu-core.js'));
    check("前端规则引擎与 worker/doudizhu-rules.js 逐字节一致（不另写一份牌型判定）",
      md5(path.join("web", "doudizhu-core.js")) === md5(path.join("worker", "doudizhu-rules.js")),
      "MD5 不一致：改了规则引擎必须同步 web/doudizhu-core.js");
    check("手牌是 DOM 卡牌（不用 Canvas），牌宽 ≥ 40px、可横向滚动",
      ddzHtml.includes('id="hand"') && ddzJs.includes('className = "ddz-card"')
      && read("web/style.css").includes("min-width: 40px") && read("web/style.css").includes("overflow-x: auto"));
    check("客户端只发意图：出牌 / 不出 / 叫分全部走服务端权威消息，且带 seq",
      ddzJs.includes('type: "play"') && ddzJs.includes('type: "pass"') && ddzJs.includes('type: "bid"')
      && ddzJs.includes("seq: actSeq") && !/isWinner|landlordWon:/.test(ddzJs.slice(0, 400)));
    check("出牌前前端只做提示，最终以服务端为准（被拒要显示原因）",
      ddzJs.includes("D.validatePlay") && ddzJs.includes("服务端会再校验一次")
      && ddzJs.includes('case "error"'));
    check("合规：前端与服务端都不出现涉赌语汇（注释里说明「不做倍数」不算，只查真实字符串与逻辑）",
      (() => {
        const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
        const re = /筹码|下注|倍率|金币|兑换|提现|翻倍/;
        return !re.test(strip(ddzJs)) && !re.test(strip(read("worker/doudizhu-room.js")))
          && !re.test(strip(read("worker/doudizhu-rules.js")));
      })(), "");
    check("首页有斗地主入口与排行榜页签",
      homeHtml.includes("doudizhu.html") && homeHtml.includes('data-game="doudizhu"') && homeHtml.includes("card-icon-doudizhu"));
    check("房间跳转映射两处都加了斗地主（否则会落到五子棋页）",
      read("web/home.js").split('"doudizhu.html"').length - 1 >= 2
      && read("web/home.js").includes('r.game === "doudizhu" ? "doudizhu.html"'));
    check("个人主页接入斗地主（分游戏战绩 + 最近对局回放 + 观战入口）",
      profileJs.includes('["doudizhu", "斗地主"]') && profileJs.includes('g.game === "doudizhu"')
      && profileJs.includes('p.activeGame === "doudizhu" ? "doudizhu.html"')
      && roomDbSrc.includes('"doudizhu"') && read("worker/auth-routes.js").includes("ALL_GAMES")
      && read("worker/social-routes.js").includes("ALL_GAMES"));
    check("说明书含斗地主章节、引导与关键规则词",
      guideAll.includes("doudizhu: {") && guideAll.includes("王炸") && guideAll.includes("四带二")
      && guideAll.includes("春天") && guideAll.includes("叫分") && guideAll.includes("没有倍数")
      && guideAll.includes("doudizhuLobby") && guideAll.includes("doudizhuRoom"));
    check("回放页支持斗地主逐步重演（三家手牌全部可见）",
      read("web/replay.html").includes("ddzReplay") && read("web/replay.js").includes("buildDoudizhuStates")
      && read("web/replay.js").includes("renderDoudizhu") && read("web/replay.js").includes('gameType === "doudizhu"')
      && read("web/replay.js").includes('import("/doudizhu-core.js'));
    check("战报栏有斗地主的叫分 / 定地主 / 炸弹 / 王炸 / 春天 / 获胜图标与文案",
      feedSrc.includes("doudizhu_bid:") && feedSrc.includes("doudizhu_landlord:") && feedSrc.includes("doudizhu_bomb:")
      && feedSrc.includes("doudizhu_rocket:") && feedSrc.includes("doudizhu_spring:") && feedSrc.includes("doudizhu_win:")
      && feedSrc.includes("炸弹") && feedSrc.includes("王炸") && feedSrc.includes("春天"));
  }

  // ===== 贪吃蛇接入（第九款）=====
  {
    const snkHtml = read("web/snake.html");
    const snkJs = read("web/snake.js");
    check("贪吃蛇页面加载共享模块与规则引擎",
      snkHtml.includes("snake.js") && snkHtml.includes("room-ui.js") && snkHtml.includes("feed.js")
      && snkHtml.includes("cheer.js") && snkHtml.includes("sound.js")
      && snkHtml.includes("guide-data.js") && snkHtml.includes("nav.js")
      && snkJs.includes('import("/snake-core.js'));
    check("前端规则引擎与 worker/snake-rules.js 逐字节一致（不另写一份碰撞判定）",
      md5(path.join("web", "snake-core.js")) === md5(path.join("worker", "snake-rules.js")),
      "MD5 不一致：改了规则引擎必须同步 web/snake-core.js");
    check("画布是 Canvas 程序化绘制：DPR 限 2、不引外部库与外部素材",
      snkHtml.includes('<canvas id="board"') && snkJs.includes('getContext("2d")')
      && snkJs.includes("Math.min(2, window.devicePixelRatio")
      && !/https?:\/\//.test(snkJs) && !/\.(png|jpe?g|gif|webp|svg)"/i.test(snkJs));
    check("12 人颜色池按座位号分配（不按 id 哈希），自己的蛇加白色描边",
      snkJs.includes("COLORS[(sn.id - 1) % COLORS.length]") && snkJs.includes('strokeStyle = "#ffffff"')
      && snkJs.includes("sn.id === myPlayer"));
    check("客户端只发意图：转向 / 加速全部走服务端权威消息",
      snkJs.includes('type: "dir"') && snkJs.includes('type: "boost"') && snkJs.includes("seq: lastTick")
      && !/alive:|len:/.test(snkJs.slice(0, 300)));
    check("按帧号丢弃旧帧 + 全身缓冲插值（12 人时不做插值会明显卡顿）",
      snkJs.includes("if (data.t <= lastTick) return;") && snkJs.includes("frameDelayMs")
      && snkJs.includes("function sampleBody") && snkJs.includes("prevHead") && snkJs.includes("requestAnimationFrame(draw)"));
    check("键盘 + 触屏两套输入齐全，触屏按钮高度 ≥ 48px",
      snkJs.includes("ArrowUp") && snkJs.includes("w: 0") && snkJs.includes('e.key === " "')
      && snkHtml.includes('data-dir="0"') && snkHtml.includes('id="boostBtn"')
      && read("web/style.css").includes("min-height: 48px"));
    check("侧栏有实时排名（前 5）+ 自己长度 + 存活人数",
      snkHtml.includes('id="rankList"') && snkHtml.includes('id="myLen"') && snkHtml.includes('id="aliveCount"')
      && snkJs.includes('case "rank"'));
    check("首页有贪吃蛇入口与排行榜页签",
      homeHtml.includes("snake.html") && homeHtml.includes('data-game="snake"') && homeHtml.includes("card-icon-snake"));
    check("房间跳转映射两处都加了贪吃蛇（否则会落到五子棋页）",
      read("web/home.js").split('"snake.html"').length - 1 >= 2
      && read("web/home.js").includes('r.game === "snake" ? "snake.html"'));
    check("个人主页接入贪吃蛇（分游戏战绩 + 结算面板 + 观战入口）",
      profileJs.includes('["snake", "贪吃蛇"]') && profileJs.includes('g.game === "snake"')
      && profileJs.includes('p.activeGame === "snake" ? "snake.html"')
      && roomDbSrc.includes('"snake"') && read("worker/auth-routes.js").includes("ALL_GAMES")
      && read("worker/social-routes.js").includes("ALL_GAMES"));
    check("说明书含贪吃蛇章节、引导与关键规则词",
      guideAll.includes("snake: {") && guideAll.includes("金色食物") && guideAll.includes("加速")
      && guideAll.includes("同归于尽") && guideAll.includes("最长长度")
      && guideAll.includes("snakeLobby") && guideAll.includes("snakeRoom"));
    check("回放页只展示结算面板（不做逐帧重演）",
      read("web/replay.html").includes("snakeReplay") && read("web/replay.js").includes('gameType === "snake"')
      && read("web/replay.js").includes("不做逐帧回放"));
    check("战报栏有贪吃蛇的金食 / 出局 / 吃鸡图标与文案",
      feedSrc.includes("snake_gold:") && feedSrc.includes("snake_dead:") && feedSrc.includes("snake_win:")
      && feedSrc.includes("金食") && feedSrc.includes("出局") && feedSrc.includes("吃鸡"));
    check("确认没有误接胜率与完整复盘（服务端与前端都不写 odds / 逐帧回放）",
      !read("worker/snake-room.js").includes("noteOdds") && !read("worker/snake-room.js").includes("oddsSnapshot")
      && !read("web/snake.js").includes("MiniArcadeOdds") && !snkHtml.includes("odds.js"));
  }

  // 房间解散：各联机页都回主页；服务端解散前清"在局"标记
  const closedPages = ["web/multiplayer.js", "web/uno.js", "web/ludo.js", "web/chess.js", "web/draw.js", "web/tetris.js", "web/doudizhu.js", "web/snake.js", "web/codenames.js", "web/hockey.js", "web/reversi.js", "web/mines.js", "web/battleship.js", "web/yahtzee.js", "web/match3.js"]
    .filter((f) => !read(f).includes('location.replace("/?closed=1")'));
  check("房间解散后十五页都回主页", closedPages.length === 0, closedPages.join(","));
  check("解散前清掉排行榜观战标记",
    read("worker/room-core.js").includes("clearLive")
    && read("worker/room-core.js").includes("DELETE FROM rooms WHERE room_id"));
  const lbSql = read("worker/index.js");
  check("排行榜只取前 20 名真人且过滤人机",
    lbSql.includes("LIMIT 20") && lbSql.includes("NOT LIKE 'bot:%'")
    && read("worker/room-db.js").includes("isBotPid")
    && read("web/index.html").includes("前 20 名真人玩家"));
  const ratingSrc = read("worker/rating.js");
  check("含人机的对局：人机参与计算但不落库",
    ratingSrc.includes("settleWithBots") && ratingSrc.includes("botVirtualRating")
    && read("worker/game-room.js").includes("settleWithBots")
    && read("worker/uno-room.js").includes("settleWithBots")
    && read("worker/ludo-room.js").includes("settleWithBots")
    && read("web/scoreboard.js").includes("表现分"));
  check("每日人机加分上限已接入三个房间",
    ratingSrc.includes("capBotGain") && ratingSrc.includes("BOT_DAILY_GAIN_CAP")
    && read("worker/game-room.js").includes("capBotGain")
    && read("worker/uno-room.js").includes("capBotGain")
    && read("worker/ludo-room.js").includes("capBotGain")
    && fs.existsSync("migrate-v8.sql")
    && read("schema.sql").includes("bot_gain")
    && read("web/scoreboard.js").includes("今日人机加分已达上限"));
  check("人机加分周上限与维护清理已接入",
    ratingSrc.includes("BOT_WEEKLY_GAIN_CAP") && ratingSrc.includes("pruneBotDailyGain")
    && read("schema.sql").includes("bot_daily_gain")
    && fs.existsSync("migrate-v21.sql")
    && read("worker/index.js").includes("pruneFinishedChallenges")
    && read("worker/index.js").includes("pruneBotDailyGain")
    && read("worker/go-room.js").includes("capBotGain")
    && read("tools/odds-calibration.mjs").includes("Brier"));
  // 铁律：人机是"每局临时"的 —— 结算后销毁、新一局补全新电脑；排行榜只可能有真人数据
  const roomFiles = ["worker/game-room.js", "worker/go-room.js", "worker/uno-room.js", "worker/ludo-room.js"];
  check("临时人机：结算后销毁、新一局补全新电脑",
    read("worker/ai-bot.js").includes("destroyBots") && read("worker/ai-bot.js").includes("reseatBots")
    && read("worker/ai-bot.js").includes("botSeq")
    && read("worker/room-core.js").includes("destroyBotsAfterSettle")
    && roomFiles.every((f) => read(f).includes("destroyBotsAfterSettle")
      && read(f).includes("reseatBotsForNewGame")));
  check("排行榜只写真人：战绩写入与榜单查询都排除人机",
    read("worker/index.js").includes("NOT LIKE 'bot:%'")
    && roomFiles.every((f) => read(f).includes("isBotPid"))
    && read("worker/room-db.js").includes("isBotPid"));
  check("骰子与洗牌使用 crypto 随机源",
    fs.existsSync("worker/rng.js")
    && read("worker/uno-room.js").includes('from "./rng.js"')
    && read("worker/ludo-room.js").includes('from "./rng.js"')
    && !read("worker/uno-room.js").includes("Math.random")
    && !read("worker/ludo-room.js").includes("% 6")
    && read("worker/matchmaker.js").includes("randomInt"));
  check("校门口格：起飞先停在校门口，别人走不到也吃不到",
    read("worker/ludo-rules.js").includes("GATES") && read("worker/ludo-rules.js").includes('z === "gate"')
    && read("worker/ludo-room.js").includes('{ z: "gate", i: 0 }')
    && !read("worker/ludo-room.js").includes("isSafeCell")
    && !read("worker/ludo-rules.js").includes("SAFE_CELLS")
    && read("web/ludo-board.js").includes("gate-mark")
    && read("web/style.css").includes(".ludo-cell.gate")
    && guideAll.includes("校门口"));
  check("错过喊 UNO 的窗口会在摸牌/过牌时关闭",
    read("worker/uno-room.js").includes("错过喊 UNO 的窗口随之关闭")
    && read("worker/uno-room.js").includes("错过喊 UNO 的窗口关闭"));
  check("首页会校验观战入口并轮询排行榜",
    read("web/home.js").includes('"/api/room/check?room="')
    && read("web/home.js").includes("setInterval(() => { if (!document.hidden) loadLeaderboard(); }"));

  // 排行榜页签的无障碍语义：只有样式没有 aria 时，读屏软件会把按钮当普通按钮
  const lbHtml = read("web/index.html");
  check("排行榜页签有 aria-selected / aria-controls，面板是 tabpanel",
    (lbHtml.match(/role="tab"/g) || []).length === 16
    && (lbHtml.match(/aria-selected="/g) || []).length === 16
    && lbHtml.includes('aria-controls="leaderboard"')
    && lbHtml.includes('role="tabpanel"')
    && read("web/home.js").includes('setAttribute("aria-selected"'));

  // 无障碍：焦点陷阱 / 焦点还原 / 菜单方向键（a11y.js 必须早于 settings.js 加载）
  const a11ySrc = read("web/a11y.js");
  const a11yOrder = htmlFiles.filter((f) => {
    const src = read(path.join("web", f));
    const ai = src.indexOf("a11y.js");
    const si = src.indexOf("settings.js");
    return !(ai > 0 && si > 0 && ai < si);
  });
  check("所有页面都在 settings.js 之前加载 a11y.js", a11yOrder.length === 0, a11yOrder.join(","));
  check("设置面板与说明书装了焦点陷阱，导航菜单有方向键导航",
    a11ySrc.includes("trapFocus") && a11ySrc.includes("menuKeys") && a11ySrc.includes("restoreFocus")
    && read("web/settings.js").includes("MiniArcadeA11y.trapFocus")
    && read("web/guide.js").includes("MiniArcadeA11y.trapFocus")
    && read("web/guide.js").includes("MiniArcadeA11y.restoreFocus")
    && read("web/nav.js").includes("MiniArcadeA11y.menuKeys")
    && read("web/_headers").includes("/a11y.js"));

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
    && read("worker/room-core.js").includes("async handleSay"));

  // _headers：每条路径必须紧跟自己的响应头，否则 wrangler 视为空规则、页面被缓存
  const headerBlocks = read("web/_headers").replace(/\r\n/g, "\n")
    .split(/\n{2,}/).map((b) => b.split("\n").filter((l) => l && !l.startsWith("#")));
  const emptyRules = headerBlocks.filter((b) => b.length && !b.slice(1).some((l) => l.startsWith("  ")));
  check("_headers 没有空规则（每条路径都带响应头）", emptyRules.length === 0,
    emptyRules.map((b) => b[0]).join(","));
  // 静态资源长缓存：CSS 与所有"只在页面里带 ?v= 引用"的 JS 都要有 immutable 长缓存；
  // go-core.js / go-worker.js / chess-worker.js 还会被无版本号加载（Worker / importScripts），必须是 no-cache。
  const headersSrc = read("web/_headers").replace(/\r\n/g, "\n");
  const jsFiles = fs.readdirSync("web").filter((f) => f.endsWith(".js"));
  const noCacheJs = ["go-core.js", "go-worker.js", "chess-worker.js", "sw.js"];
  const missingLong = jsFiles.filter((f) => !noCacheJs.includes(f)
    && !new RegExp(`/${f.replace(/\./g, "\\.")}\\n\\s+Cache-Control: public, max-age=31536000, immutable`).test(headersSrc));
  check("每个页面脚本都有长缓存头（go-core/go-worker/chess-worker 除外）", missingLong.length === 0, missingLong.join(","));
  check("无版本号加载的 go-core/go-worker/chess-worker 保持 no-cache",
    noCacheJs.every((f) => new RegExp(`/${f.replace(/\./g, "\\.")}\\n\\s+Cache-Control: no-cache`).test(headersSrc))
    && headersSrc.includes("/*.css\n  Cache-Control: public, max-age=31536000, immutable"));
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

  // ===== 静态资源版本号与内容指纹同步（防止"改了资源忘了 bump ?v="）=====
  // 长缓存是 immutable：同一 URL 会被浏览器与 Cloudflare 边缘缓存一年，只有 ?v= 变了才会重新下载。
  // 清单覆盖：长缓存资源 + 所有带 ?v= 引用的资源（含 CSS 背景图与音频），所以换图/换录音也必须 bump。
  const immutable = immutableFiles();
  const refs = versionedRefs();
  let manifest = null;
  try { manifest = readManifest(); } catch (e) { manifest = null; }
  check("存在资源指纹清单 tools/asset-manifest.json", !!manifest,
    "运行 node tools/bump-version.mjs <新版本号> 生成");
  const manifestKeys = manifest ? Object.keys(manifest.files).sort() : [];
  const unlisted = immutable.filter((f) => !manifestKeys.includes(f));
  const stale = manifestKeys.filter((f) => !immutable.includes(f) && !refs.includes(f));
  check("清单覆盖全部 immutable 资源", unlisted.length === 0 && stale.length === 0,
    `未登记：${unlisted.join(",")}；已不再被引用：${stale.join(",")}`);
  const untracked = refs.filter((f) => !manifestKeys.includes(f));
  check("所有带 ?v= 的资源都在清单里（含图片与音频）", untracked.length === 0, untracked.join(","));
  const missingFile = manifestKeys.filter((f) => !fs.existsSync(path.join("web", f)));
  check("清单里的资源文件都存在", missingFile.length === 0, missingFile.join(","));
  check("清单版本号与页面 ?v= 一致",
    !!manifest && versions.size === 1 && manifest.version === [...versions][0],
    manifest ? `清单=${manifest.version} 页面=${[...versions].join(",")}` : "清单缺失");
  const changed = manifest
    ? manifestKeys.filter((f) => !missingFile.includes(f) && manifest.files[f] !== md5(path.join("web", f)))
    : [];
  check("清单内资源内容与指纹一致（改了文件必须 bump ?v=）", changed.length === 0,
    changed.length ? `已改动但未 bump：${changed.join(",")} → 运行 node tools/bump-version.mjs <新版本号>` : "");
  const unversioned = immutable.filter((f) => !refs.includes(f));
  check("immutable 资源都带 ?v= 引用（否则会长期跑旧文件）", unversioned.length === 0, unversioned.join(","));

  // ===== 说明书与分步引导的同步性（防止"改了功能忘了改说明 / 引导打不开"）=====
  // guideSrc / settingsSrc 在前面已经声明过，这里直接复用

  // 1) 说明书必须覆盖全部游戏，且页签里都点得到
  const manual = manualKeys();
  const needManual = ["site", "gomoku", "go", "uno", "ludo", "chess", "drawguess", "tetris", "doudizhu", "snake", "codenames", "hockey", "reversi", "mines", "battleship", "yahtzee", "match3"];
  const lackManual = needManual.filter((k) => !manual.has(k));
  check("说明书覆盖基础与全部十六款游戏", lackManual.length === 0, lackManual.join(","));
  check("说明书页签包含全部十六款游戏（否则该章节点不到）",
    guideSrc.includes('["ludo", "飞行棋"]') && guideSrc.includes('["uno", "UNO"]')
    && guideSrc.includes('["go", "围棋"]') && guideSrc.includes('["chess", "中国象棋"]')
    && guideSrc.includes('["drawguess", "你画我猜"]')
    && guideSrc.includes('["tetris", "俄罗斯方块"]')
    && guideSrc.includes('["doudizhu", "斗地主"]')
    && guideSrc.includes('["snake", "贪吃蛇"]')
    && guideSrc.includes('["codenames", "行动代号"]')
    && guideSrc.includes('["hockey", "桌面冰球"]')
    && guideSrc.includes('["reversi", "黑白棋"]')
    && guideSrc.includes('["mines", "庄园排雷"]')
    && guideSrc.includes('["battleship", "海战奇谋"]')
    && guideSrc.includes('["yahtzee", "庄园十三骰"]')
    && guideSrc.includes('["match3", "秘石连消"]'));

  // 2) 每章都要有「完整流程」与「获胜条件 / 常见误区」这类新手要素
  const flowCount = (guideAll.match(/title: "完整流程"/g) || []).length;
  check("三款游戏说明书都有完整流程章节", flowCount >= 3, String(flowCount));
  const ruleWords = ["+4", "喊 UNO", "抓 UNO", "三连", "回弹", "吃子", "大运站台",
    "同色", "归家道", "地道", "悔棋", "认输", "平局", "常见误区", "获胜条件"];
  const lackWords = ruleWords.filter((w) => !guideAll.includes(w));
  check("说明书覆盖关键规则词", lackWords.length === 0, lackWords.join(","));

  // 3) TOURS 的每个路线都必须真的被某个页面调用（历史上飞行棋的引导从未触发）
  const toursBlock = guideData.slice(guideData.indexOf("const TOURS = {"));
  const toursBody = toursBlock.slice(0, toursBlock.indexOf("\n  };"));
  const tourKeys = [...toursBody.matchAll(/^\s{4}([a-zA-Z0-9]+): \{/gm)].map((m) => m[1]);
  const scriptToHtml = {
    "home.js": "index.html", "game.js": "gomoku.html", "multiplayer.js": "multiplayer.html",
    "go.js": "go.html", "go-online.js": "go-online.html",
    "uno.js": "uno.html", "ludo.js": "ludo.html",
    "chess.js": "chess.html", "chess-solo.js": "chess-solo.html",
    "draw.js": "draw.html", "tetris.js": "tetris.html", "doudizhu.js": "doudizhu.html",
    "snake.js": "snake.html", "codenames.js": "codenames.html", "hockey.js": "hockey.html",
    "reversi.js": "reversi.html", "mines.js": "mines.html",
    "battleship.js": "battleship.html", "yahtzee.js": "yahtzee.html", "match3.js": "match3.html"
  };
  const tourCallers = {};
  for (const [js, html] of Object.entries(scriptToHtml)) {
    const src = read(path.join("web", js));
    for (const m of src.matchAll(/maybeTour\(\s*"([a-zA-Z0-9]+)"/g)) {
      (tourCallers[m[1]] = tourCallers[m[1]] || []).push(html);
    }
  }
  const uncalled = tourKeys.filter((k) => !(tourCallers[k] || []).length);
  check("每条分步引导路线都有页面调用", uncalled.length === 0, uncalled.join(","));

  // 4) 设置里出现的引导 key 必须真实存在（历史上「UNO 引导 · 重看」点了没反应）
  const pageTours = settingsSrc.slice(settingsSrc.indexOf("const PAGE_TOURS = {"));
  const pageToursBody = pageTours.slice(0, pageTours.indexOf("};"));
  const settingKeys = [...pageToursBody.matchAll(/\["([a-zA-Z0-9]+)",/g)].map((m) => m[1]);
  const badSettingKeys = settingKeys.filter((k) => !tourKeys.includes(k));
  check("设置里的引导入口都指向真实路线", badSettingKeys.length === 0, badSettingKeys.join(","));
  check("设置里提供全部十六款游戏与超时的说明书入口",
    ["site", "gomoku", "go", "uno", "ludo", "chess", "drawguess", "tetris", "doudizhu", "snake", "codenames", "hockey", "reversi", "mines", "battleship", "yahtzee", "match3", "limits"].every((k) => settingsSrc.includes(`openManual("${k}")`)));

  // 5) 每条引导的每一步选择器，必须能在调用它的页面里找到（否则高亮不到 / 步骤被静默丢掉）
  const selectorExists = (html, sel) => {
    for (const part of sel.trim().split(/\s+/)) {
      if (part.startsWith("#")) {
        if (!html.includes(`id="${part.slice(1)}"`)) return false;
      } else if (part.startsWith(".")) {
        const cls = part.slice(1);
        if (!new RegExp(`class="[^"]*\\b${cls}\\b`).test(html)) return false;
      } else {
        return false;
      }
    }
    return true;
  };
  const badSteps = [];
  for (const key of tourKeys) {
    const seg = toursBody.slice(toursBody.indexOf(`    ${key}: {`));
    const segEnd = seg.indexOf("\n    },");
    const body = seg.slice(0, segEnd > 0 ? segEnd : seg.length);
    const targets = [...body.matchAll(/target: "([^"]+)"/g)].map((m) => m[1]);
    for (const html of tourCallers[key] || []) {
      const src = read(path.join("web", html));
      for (const t of targets) {
        if (!selectorExists(src, t)) badSteps.push(`${key} → ${html} → ${t}`);
      }
    }
  }
  check("引导步骤的选择器在对应页面都存在", badSteps.length === 0, badSteps.join("；"));

  // 6) 静态资源与 Worker 的 CSP 必须一致（两处各写一份，容易改一处漏一处）
  const cspHeader = (read("web/_headers").match(/Content-Security-Policy:\s*(.+)/) || [])[1] || "";
  const secSrc = read("worker/security.js");
  const cspBlock = secSrc.slice(secSrc.indexOf("const CSP = ["));
  const cspBody = cspBlock.slice(0, cspBlock.indexOf("].join"));
  const cspDirectives = [...cspBody.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const cspLack = cspDirectives.filter((d) => !cspHeader.includes(d));
  check("_headers 与 security.js 的 CSP 指令一致", cspLack.length === 0, cspLack.join(" | "));

  // ===== 全站审计防回归守卫（Wave 1-4 P0/P1 根因固化）=====
  // A) 任何加载 chess-core.js 的页面必须先加载 ai-core.js（防止 daily.html 象棋残局 TypeError）
  const badChessOrder = htmlFiles.filter((f) => {
    const s = read(path.join("web", f));
    const ci = s.indexOf("chess-core.js");
    if (ci < 0) return false;
    const ai = s.indexOf("ai-core.js");
    return !(ai > 0 && ai < ci);
  });
  check("所有引用 chess-core.js 的页面均先加载 ai-core.js", badChessOrder.length === 0, badChessOrder.join(","));

  // B) 前端调用的 MiniArcadeSound.<fn>() 与 MiniArcadeHaptics.<fn>() 必须全部存在于导出 API 中
  const badSoundCalls = [];
  const badHapticCalls = [];
  if (stubWin && stubWin.MiniArcadeSound && stubWin.MiniArcadeHaptics) {
    for (const f of jsFiles) {
      const s = read(path.join("web", f));
      for (const m of s.matchAll(/\bMiniArcadeSound\.([A-Za-z0-9_]+)\s*\(/g)) {
        if (typeof stubWin.MiniArcadeSound[m[1]] !== "function") badSoundCalls.push(`${f}:${m[1]}`);
      }
      for (const m of s.matchAll(/\bMiniArcadeHaptics\.([A-Za-z0-9_]+)\s*\(/g)) {
        if (typeof stubWin.MiniArcadeHaptics[m[1]] !== "function") badHapticCalls.push(`${f}:${m[1]}`);
      }
    }
  }
  check("MiniArcadeSound 所有页面调用方法均存在", badSoundCalls.length === 0, badSoundCalls.join(","));
  check("MiniArcadeHaptics 所有页面调用方法均存在", badHapticCalls.length === 0, badHapticCalls.join(","));

  // C) 9 组镜像规则引擎（snake / tetris / doudizhu / hockey / reversi / mines / battleship / yahtzee / match3）全部逐字节一致
  const mirrorPairs = [
    ["worker/snake-rules.js", "web/snake-core.js"],
    ["worker/tetris-rules.js", "web/tetris-core.js"],
    ["worker/doudizhu-rules.js", "web/doudizhu-core.js"],
    ["worker/hockey-rules.js", "web/hockey-core.js"],
    ["worker/reversi-rules.js", "web/reversi-core.js"],
    ["worker/mines-rules.js", "web/mines-core.js"],
    ["worker/battleship-rules.js", "web/battleship-core.js"],
    ["worker/yahtzee-rules.js", "web/yahtzee-core.js"],
    ["worker/match3-rules.js", "web/match3-core.js"]
  ];
  const badMirrors = mirrorPairs.filter(([a, b]) => md5(a) !== md5(b)).map(([a, b]) => `${a} != ${b}`);
  check("九组前后端镜像规则内核逐字节一致", badMirrors.length === 0, badMirrors.join("；"));

  // D) Service Worker OFFLINE_SHELL 覆盖首页与三款单机页的全部带 ?v= 脚本与样式
  const swSrc = read("web/sw.js");
  const missingSw = [];
  for (const page of ["index.html", "gomoku.html", "go.html", "chess-solo.html"]) {
    const s = read(path.join("web", page));
    for (const m of s.matchAll(/(?:src|href)="([^"?#]+\.(?:js|css))\?v=[0-9a-z]+"/g)) {
      const asset = "/" + m[1].replace(/^\//, "");
      if (!swSrc.includes(`"${asset}?v=`)) missingSw.push(`${page}:${asset}`);
    }
  }
  check("sw.js 离线预缓存覆盖首页与三款单机页全部脚本/样式", missingSw.length === 0, [...new Set(missingSw)].join(","));

  // E) PWA 图标清单与 apple-touch-icon 完整性
  const pwaManifest = JSON.parse(read("web/manifest.webmanifest"));
  const pwaIcons = Array.isArray(pwaManifest.icons) ? pwaManifest.icons : [];
  const missingPwaIcons = pwaIcons
    .map((ic) => String(ic.src || "").split("?")[0].replace(/^\//, ""))
    .filter((rel) => !rel || !fs.existsSync(path.join("web", rel)));
  const missingTouchIcon = htmlFiles.filter((f) => !read(path.join("web", f)).includes("apple-touch-icon"));
  check("PWA 图标齐全（含 192/512/maskable PNG）且全站带 apple-touch-icon",
    missingPwaIcons.length === 0 && missingTouchIcon.length === 0
    && pwaIcons.some((i) => i.sizes === "192x192" && i.type === "image/png")
    && pwaIcons.some((i) => i.sizes === "512x512" && i.purpose === "maskable"),
    [...missingPwaIcons, ...missingTouchIcon].join(","));

  // F) 每日一题 60 题与行动代号 320 词库静态合法性
  const { PUZZLES } = await import("../worker/puzzle-data.js");
  const { CODENAMES_WORDS } = await import("../worker/codenames-words.js");
  const uniqueCnWords = new Set(CODENAMES_WORDS.filter((w) => typeof w === "string" && w.trim().length > 0));
  const validPuzzle = (p) => {
    if (!p || !p.id || !p.title || !p.hint || !p.explanation) return false;
    if (p.type === "chess") return typeof p.fen === "string" && p.fen.split("/").length === 10;
    if (p.type === "go") return Number(p.size) === 9 && Number(p.minCaptures) > 0 && Array.isArray(p.stones) && p.stones.length > 0;
    if (p.type === "tetris") return typeof p.piece === "string" && Number(p.goalLines) > 0 && Array.isArray(p.rows) && p.rows.length > 0;
    return false;
  };
  check("每日一题共 60 题且每题结构合法，行动代号词库 320 词零重复",
    Array.isArray(PUZZLES) && PUZZLES.length === 60
    && PUZZLES.every(validPuzzle)
    && CODENAMES_WORDS.length === 320 && uniqueCnWords.size === 320,
    `puzzles=${PUZZLES?.length} words=${CODENAMES_WORDS?.length} unique=${uniqueCnWords.size}`);
}
