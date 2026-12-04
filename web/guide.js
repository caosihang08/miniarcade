// ===== 新手指引 / 说明书 =====
// 三层设计：
//   1. 局外：首页新手横幅 + 站点分步引导（登录、选游戏、公开房、排行榜、设置）
//   2. 局内：进入游戏时的一次性分步高亮，以及"第一次遇到某条规则"的小贴士
//   3. 说明书：任意页面打开，按 基础 / 五子棋 / 围棋 / UNO / 飞行棋 / 超时 分类，可搜索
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
  // 写作约定：每一章都按「一句话目标 → 完整流程 → 每个操作/每张牌的作用 → 获胜条件 → 常见误区」组织，
  // 目标是让完全没玩过这类游戏的人也能照着做。body 里支持三种条目：
  //   字符串            → 段落
  //   { list: [...] }   → 无序列表
  //   { steps: [...] }  → 有序步骤（流程）
  //   { note: "..." }   → 高亮提示（常见误区 / 关键提醒）
  const MANUAL = {
    site: {
      name: "基础",
      intro: "第一次来？这一页讲清楚账号、房间、座位、电脑、积分和设置。看完就能进任何一局。",
      sections: [
        {
          title: "三步上手",
          body: [
            { steps: [
              "注册并登录（首页左上角菜单 → 个人主页，或直接点「去登录」）。联机、战绩、排行榜都需要账号。",
              "在首页挑一个游戏：五子棋（可单机）、UNO（2-12 人）、老北京飞行棋（2-4 人）。",
              "创建房间拿到 6 位房间号，把房间号或邀请链接发给朋友；也可以直接点首页「公开房间」里的房间进去。"
            ] }
          ]
        },
        {
          title: "账号与身份",
          body: [
            "注册成功后请务必保存两样东西：UID 和恢复码。",
            { list: [
              "UID 是 8 位数字、终身不变的公开身份号；昵称可以改，UID 不会变，排行榜上用「昵称#UID」区分重名。",
              "昵称每 30 分钟可修改一次；个人宣言随时可改（60 字以内）。",
              "同一账号在新窗口进入同一房间，会把旧窗口顶下线，避免一人多开。",
              "忘记密码时用注册时保存的恢复码重置；重置后旧恢复码与所有旧会话立即作废。"
            ] }
          ]
        },
        {
          title: "房间与邀请",
          body: [
            "三款联机游戏都用 6 位数字房间号。建房时可以选择公开或私密。",
            { list: [
              "公开房：会出现在首页「公开房间」列表，任何人都能直接进入或观战。",
              "私密房：不出现在列表，只能凭房间号或邀请链接进入。",
              "复制邀请链接：进房后点房间号栏的「复制邀请链接」，发给朋友即可。",
              "掉线后有 60 秒宽限，刷新页面能回到原座位；超时座位释放，进行中的对局作废。",
              "房间空置约 65 秒后自动回收，房间号随之失效，需要重新建房。"
            ] }
          ]
        },
        {
          title: "座位、观战与补电脑",
          body: [
            "进房时可以选择「加入对局」或「仅观战」，进房后随时能在房间号栏的「座位」面板里调整。",
            { list: [
              "座位：五子棋 2 个、UNO 12 个、飞行棋 4 个。等待阶段可以换座；一旦开局，座位锁定。",
              "观战席不限人数。观战者不占座，能看到牌局但不能操作。",
              "空位补电脑：房主在「座位」面板里点任意空位上的「＋电脑」，就能放一台人机；每个空位都能单独选难度，可以同时放好几台。",
              "三档难度：轻松拿捏（会漏机会，适合热身）、旗鼓相当（会算几步、会挡威胁）、无法反制（深搜算杀 / 记牌 / 概率评估）。",
              "对局开始后不能新增或移除电脑；已经入座的电脑可以在对局中改难度。",
              "含电脑的对局不结算积分，电脑也不会出现在排行榜上。"
            ] },
            { note: "单机五子棋页（不需要房间）自己带一个「人机对战」开关，可以直接和电脑下。" }
          ]
        },
        {
          title: "房主、转交与解散",
          body: [
            "建房的人是房主。UNO 与飞行棋由房主点「开始游戏」；五子棋两人到齐自动开局。",
            { list: [
              "房主离开时如果房间里还有其他玩家，可以指定继任者；不指定就自动转给最早进房的玩家。",
              "房主离开时没有其他玩家了，房间直接解散：所有人（含观战者）回到首页，排行榜上的观战入口同时消失。",
              "房主掉线走 60 秒宽限，超时后按上面同样的规则转交或解散。",
              "只有房主可以安排或移除电脑。"
            ] }
          ]
        },
        {
          title: "战报栏与回放",
          body: [
            "每个对局页右侧（或下方）有一栏「战报」，自动记录关键事件：掷出 6、吃子、进地道、喊 UNO、罚牌、连四、悔棋、认输、胜负等。",
            { list: [
              "战报默认只显示最近几条，点「展开更早」可以看全部；栏头可以整块收起，并记住你的选择。",
              "个人主页 → 最近对局 → 点「回放」进入回放页：可以拖进度条、上一步 / 下一步、上一回合 / 下一回合、播放 / 暂停、0.5×–2× 变速。",
              "五子棋回放重建棋盘；UNO 回放能看到每家手牌、弃牌堆、牌堆下一张与当前颜色；飞行棋回放能看每一步棋子位置。"
            ] }
          ]
        },
        {
          title: "机器人互动与再来一局",
          body: [
            "电脑不只是会走棋，也会像真人一样回应：",
            { list: [
              "你发快捷语或表情，电脑会按回复表回一句（例如你说「承让」，它也回「承让」）。",
              "开局时电脑会打招呼，终局时赢的电脑说「承让」、输的说「好局，佩服」。",
              "对局结束后点「邀请再来一局」，电脑会自动同意，房间号不变，直接在原房间重开一局。",
              "和真人对局时，再来一局需要对方同意；对方拒绝就继续留在结算页。"
            ] }
          ]
        },
        {
          title: "积分与排行榜",
          body: [
            "每个游戏单独计分：初始 1000 分，最低 100 分。K 值随对局数衰减（10 局内 36、30 局内 24、之后 16），所以新手期分数变化更快。",
            { list: [
              "五子棋：只按胜负结算（胜 +、负 −、平按 0.5 分），赢至少 +1、输至少 −1。",
              "UNO：按终局名次 + 局内表现综合结算，一局内所有人加减守恒。",
              "老北京飞行棋：按名次结算，两两 Elo 累加，同样守恒。",
              "含电脑的对局不计积分。"
            ] },
            "排行榜按积分排序取前 20 名真人玩家；正在对局的人会显示「观战」按钮，点进去就能看（房间解散后按钮会立刻消失）。"
          ]
        },
        {
          title: "留言与快捷语",
          body: [
            "个人主页有公开留言板：登录后可写，每人每天对同一块板最多 10 条；链接、联系方式、广告会被拦下，轻度粗俗会打码后放行。",
            "局内不能自由打字，只能发预设快捷语和表情：1.5 秒冷却、每分钟最多 12 条。不想看飘出的气泡，可以在设置里关掉「局内快捷语气泡」。"
          ]
        },
        {
          title: "设置在哪里",
          body: [
            "任何页面左上角的三横线菜单里都有「设置」，右上角也有齿轮图标；「新手指南」在菜单里或右上角书本图标。",
            { list: [
              "通用：音效开关、音量、动画效果（完整 / 减弱）、触屏二次确认、音效自检。",
              "游戏：建房默认公开、局内快捷语气泡、排行榜显示 UID、UNO 自动整理手牌。",
              "新手指引：新手模式总开关、首页新手横幅、进入游戏自动引导（仅首次 / 每次 / 关闭）、局内规则提示、重看本页引导、说明书、重置指引进度。",
              "登录后设置与指引进度会跟着账号走，换设备登录自动恢复；未登录时只保存在当前浏览器。"
            ] }
          ]
        }
      ]
    },
    gomoku: {
      name: "五子棋",
      intro: "一句话规则：黑棋先手，两人轮流在 15×15 的棋盘上落子，谁先在横、竖、斜任意方向连成五子谁就赢。",
      sections: [
        {
          title: "完整流程",
          body: [
            { steps: [
              "黑棋先落一子，然后白棋落一子，双方交替。",
              "每次只能落一子，并且只能落在空的交叉点上（已有棋子的格子不能再下）。",
              "一方连成五子（或更多）立刻获胜，对局结束。",
              "对局结束后可以点「再来一局」，需要对方同意；也可以悔棋或认输（见下）。"
            ] }
          ]
        },
        {
          title: "获胜条件",
          body: [
            "横、竖、两条斜线，任意一个方向上连续 5 个同色棋子即胜。连成 6 个、7 个同样算赢。",
            { note: "本站采用自由规则：没有禁手（黑棋没有三三、四四、长连禁手），先连成五子的一方直接获胜。" },
            "棋盘 225 个交叉点全部下满仍未分出胜负，判平局。"
          ]
        },
        {
          title: "怎么落子",
          body: [
            "桌面用鼠标：单击交叉点即可落子。",
            "手机 / 平板：默认需要点同一格两次——第一次出现半透明预览子，再点同一格才真正落子，防止误触。",
            "这个「触屏二次确认」可以在设置里关闭；桌面鼠标不受影响。"
          ]
        },
        {
          title: "单机模式",
          body: [
            "同一台设备上黑白轮流落子，适合两个人面对面下。",
            { list: [
              "棋盘下方勾选「人机对战」即可换成和电脑下；三档难度任选，也可以选「我执黑」或电脑先手。",
              "「重新开始」清空棋盘。",
              "两侧面板显示落子数与本地胜场；单机胜场只存在这台设备，不进账号战绩。"
            ] }
          ]
        },
        {
          title: "联机模式",
          body: [
            "创建房间或输入 6 位房间号加入。座位满后自动进入观战，有人离开可以点空位「入座」补位。",
            { list: [
              "两人到齐自动开局；也可以让房主在座位面板给空位「＋电脑」。",
              "计时：服务端分别累计双方的思考时间，换手时结算；面板上的用时只用于展示，判定以服务端为准。",
              "悔棋：只能悔自己刚下的最后一手，且必须对方同意；对方拒绝或已经落子，悔棋请求作废。",
              "认输：点「认输」后需要二次确认，确认即判负。",
              "对局中主动「离开房间」按认输处理。",
              "掉线后 60 秒内刷新页面可回到原座位；超过 60 秒座位释放，未结束的对局作废、棋盘清空。"
            ] }
          ]
        },
        {
          title: "观战与复盘",
          body: [
            "点「观战 N 人」可以看到房间里所有人，点昵称进入对方主页。",
            "个人主页 → 最近对局 → 点「回放」进入回放页，可以拖进度条、上一步 / 下一步、自动播放，看清每一步是怎么赢的。"
          ]
        },
        {
          title: "常见误区",
          body: [
            { note: "「我连了四子是不是就赢了？」不是，必须正好五子或以上。" },
            { note: "「能不能悔两步？」不能，只能悔自己最后一手，而且要对方同意。" },
            { note: "「对手掉线了是不是我赢了？」不是，对手 60 秒内回来可以继续；超时则本局作废，不算胜负、不加积分。" }
          ]
        },
        {
          title: "积分",
          body: [
            "五子棋只按胜负结算：胜方加分、负方扣同样的分（零和），赢至少 +1、输至少 −1；平局双方按 0.5 分结算。",
            "积分初始 1000、最低 100；新手期（10 局内）每局变动更大。含电脑的对局不计积分。"
          ]
        }
      ]
    },
    go: {
      name: "围棋",
      intro: "一句话规则：黑棋先手，双方轮流在交叉点上落子；把对方没有气的棋子提掉，最后谁的「子 + 围空」多谁就赢。",
      sections: [
        {
          title: "完整流程",
          body: [
            { steps: [
              "黑棋先落一子，然后白棋落一子，双方交替，每次一子，只能落在空的交叉点上。",
              "落子后，如果对方某块棋因此没有气了，就把那一块提掉（从棋盘上拿走）。",
              "轮到自己时也可以选择「虚手」（不落子）；双方连续两次虚手，对局结束并自动数子。",
              "数子按中国规则：子 + 自己围住的空点，黑棋贴 7.5 目，多的一方获胜。",
              "对局结束后可以点「再来一局」，需要对方同意；也可以悔棋或认输（见下）。"
            ] }
          ]
        },
        {
          title: "气、提子与禁入点",
          body: [
            "一块相连的同色棋子周围的空点叫「气」。气全部被堵住时，这块棋被提掉。",
            { list: [
              "提子：落子后先提掉没有气的对方棋块，再看自己的棋块有没有气。",
              "禁入点：落下去自己就没气、而且又没有提掉对方的子，这样的点不能下（不能自杀）。",
              "劫：单劫不能立刻回提，必须先在别处落一手，等对方应了再回提。",
              "打吃：让对方一块棋只剩一口气，下一手就能提掉。"
            ] },
            { note: "「我能不能下在对方刚被提掉的那一点？」如果是劫，不行；先在别处走一手再回提。" }
          ]
        },
        {
          title: "终局与数子",
          body: [
            "双方连续两次虚手即终局，系统自动数子：",
            { list: [
              "先自动判定死子：被对方包住、怎么也做不出两只眼的棋块算死子，会在棋盘上标成半透明。",
              "再按中国规则（子空皆地）统计：子数 + 围住的空点，黑棋贴 7.5 目（让子局白棋贴 0.5 目）。",
              "结算表会列出子、围空、贴目与合计，棋盘上用小黑 / 小白方块标出各自的领地。"
            ] },
            { note: "还有没下完的官子或劫材时，请先下完再虚手；提前连续虚手会按当前局面直接数子。" }
          ]
        },
        {
          title: "怎么落子",
          body: [
            "桌面用鼠标：单击交叉点即可落子（鼠标悬停会显示半透明的预览子）。",
            "手机 / 平板：默认需要点同一格两次——第一次出现半透明预览子，再点同一格才真正落子，防止误触。",
            "这个「触屏二次确认」可以在设置里关闭；桌面鼠标不受影响。"
          ]
        },
        {
          title: "单机模式",
          body: [
            "同一台设备上黑白轮流落子，也可以直接和电脑下。",
            { list: [
              "设置条里可以选路数（9 / 13 / 19）、让子（2-9 子）、难度（轻松拿捏 / 旗鼓相当 / 无法反制）以及自己执黑还是执白。",
              "「虚手」不落子直接过一手；「悔棋」撤回上一手（人机局会把电脑刚应的那一手一起撤掉）。",
              "「重新开始」清空棋盘；两侧面板显示提子数、手数与本机胜场（单机胜场只存在这台设备）。"
            ] }
          ]
        },
        {
          title: "联机模式",
          body: [
            "创建房间或输入 6 位房间号加入。建房时选好路数与让子；房主在等待阶段还能在房间里改。",
            { list: [
              "两人到齐自动开局；也可以让房主在座位面板给空位「＋电脑」。",
              "计时：服务端分别累计双方的思考时间，换手时结算；面板上的用时只用于展示。",
              "虚手：点「虚手」过一手；双方连续虚手即终局数子。",
              "悔棋：只能悔自己刚下的最后一手，且必须对方同意；对方拒绝或已经落子，悔棋请求作废。",
              "认输：点「认输」后需要二次确认，确认即判负。对局中主动「离开房间」按认输处理。",
              "掉线后 60 秒内刷新页面可回到原座位；超过 60 秒座位释放，未结束的对局作废、棋盘清空。"
            ] }
          ]
        },
        {
          title: "观战与复盘",
          body: [
            "点「观战 N 人」可以看到房间里所有人，点昵称进入对方主页。",
            "个人主页 → 最近对局 → 点「回放」进入回放页：可以拖进度条、上一步 / 下一步、自动播放，看清每一步是怎么下的。"
          ]
        },
        {
          title: "常见误区",
          body: [
            { note: "「我把对方包住了为什么还没赢？」围棋要下到双方都无处可下（连续虚手）才终局数子，不是包住就立刻赢。" },
            { note: "「能不能连下两手？」不能，每手只能落一子；想连下只能等对方虚手。" },
            { note: "「对手掉线了是不是我赢了？」不是，对手 60 秒内回来可以继续；超时则本局作废，不算胜负、不加积分。" }
          ]
        },
        {
          title: "积分",
          body: [
            "围棋只按胜负结算：胜方加分、负方扣同样的分（零和），赢至少 +1、输至少 −1；和棋双方按 0.5 分结算。",
            "积分初始 1000、最低 100；新手期（10 局内）每局变动更大。含电脑的对局不计积分。"
          ]
        }
      ]
    },
    uno: {
      name: "UNO",
      intro: "一句话规则：每人 7 张牌，轮到你时打出一张「能接上」的牌；谁先把手里牌出完谁赢。",
      sections: [
        {
          title: "完整流程",
          body: [
            { steps: [
              "开局：每人发 7 张牌，牌堆翻出第一张作为「当前牌」，并确定当前要跟的颜色。",
              "轮到你时：要么打出一张能接上的牌，要么点「摸牌」摸一张。",
              "摸牌之后：摸到的牌如果能出，你可以立刻打出，也可以点「过牌」保留它；如果摸到的牌不能出，系统自动帮你过牌，轮到下一位。",
              "一轮只能摸一张牌，不能连续摸。",
              "有人把手里牌全部出完，本局结束，弹出结算面板。"
            ] }
          ]
        },
        {
          title: "什么牌「能接上」",
          body: [
            "只要满足下面任意一条，这张牌就能打出：",
            { list: [
              "颜色相同：牌的颜色等于当前要跟的颜色（弃牌堆上方圆点显示的颜色）。",
              "数字或功能相同：牌的数字 / 功能与当前牌相同，例如当前是「蓝 7」，你手里的「红 7」可以出。",
              "万能牌：万能和 +4 万能任何时候都能出（+4 另有硬限制，见下），打出后由你指定接下来要跟的颜色。"
            ] },
            "点一张不能出的牌，页面会直接告诉你「这张牌有什么用 + 现在要跟什么」，不用等服务端报错。"
          ]
        },
        {
          title: "牌组构成（共 108 张）",
          body: [
            { list: [
              "红、黄、绿、蓝四个颜色，每个颜色 25 张：数字 0 一张；数字 1–9 各两张；跳过、反转、+2 各两张。",
              "万能牌 4 张：可以改成任意颜色。",
              "+4 万能牌 4 张：可以改成任意颜色，并让下家摸 4 张。",
              "合计 4 × 25 + 4 + 4 = 108 张。"
            ] }
          ]
        },
        {
          title: "每张牌的作用",
          body: [
            "下面六类牌就是全部规则，掌握这六条就能开打：",
            { list: [
              "数字牌（0–9）：最普通的一类，只能靠「同色」或「同数字」接上，没有额外效果。",
              "跳过（⊘）：下家这一轮不能出牌，直接轮到再下一位。",
              "反转（⇄）：把出牌方向倒过来（顺时针变逆时针）。两人局里反转等于跳过。",
              "+2：下家摸 2 张牌，并且这一轮不能出牌。",
              "万能（W）：任何时候都能出，出牌后你选一个颜色，接下来大家都必须跟这个颜色（除非也出万能牌）。",
              "+4 万能：下家摸 4 张且这一轮不能出牌，你再选一个颜色。"
            ] },
            { note: "+4 有硬限制：只有当你手里没有任何一张「当前颜色」的牌时才能出 +4。不设质疑环节，系统直接按这条规则判定。" }
          ],
          cards: [
            { tone: "r", face: "7", name: "数字牌", desc: "靠同色或同数字接上，没有额外效果。" },
            { tone: "y", face: "⊘", name: "跳过", desc: "下家停一轮，轮到再下一位。" },
            { tone: "g", face: "⇄", name: "反转", desc: "改变出牌方向；两人局等于跳过。" },
            { tone: "b", face: "+2", name: "+2", desc: "下家摸 2 张并停一轮。" },
            { tone: "w", face: "W", name: "万能", desc: "随时可出，并指定接下来要跟的颜色。" },
            { tone: "w", face: "+4", name: "+4 万能", desc: "手里没有当前颜色时才能出；下家摸 4 张并停一轮。" }
          ]
        },
        {
          title: "开局第一张牌是功能牌",
          body: [
            "第一张翻开的牌如果是万能牌，会被塞回牌堆重新翻一张。如果是功能牌，则按规则影响第一位玩家：",
            { list: [
              "跳过：第一位玩家直接被跳过。",
              "反转：方向立刻反过来。",
              "+2：第一位玩家摸 2 张并被跳过（这张起始牌造成的罚摸不计入任何人的表现分）。"
            ] }
          ]
        },
        {
          title: "喊 UNO 与抓 UNO",
          body: [
            { steps: [
              "当你出牌后手里只剩 1 张时，你进入「可被抓」状态。",
              "这时点「喊 UNO」，别人就不能抓你了。",
              "如果你没喊，其他任何一位玩家都可以在你下一次出牌之前点「抓 UNO」，你被罚摸 2 张。",
              "喊过之后就不能再抓；一旦有人出牌或你被罚摸，这次机会就过去了。"
            ] },
            { note: "只剩 1 张时页面会出现醒目的「喊 UNO」按钮，别忘了点。" }
          ]
        },
        {
          title: "牌堆用完怎么办",
          body: [
            "摸牌堆摸空时，系统会把弃牌堆（除最上面那张）洗回牌堆继续用，万能牌回到牌堆后不保留之前选的颜色。",
            "如果弃牌堆也只有一张，牌堆就是空的：摸牌摸不到任何牌，视为摸 0 张。"
          ]
        },
        {
          title: "常见误区",
          body: [
            { note: "「+4 随时都能出」——错。手里还有当前颜色的牌时不能出 +4。" },
            { note: "「摸到不能出的牌还能再摸一张」——错。一轮只能摸一张，不能出就自动过牌。" },
            { note: "「剩 1 张不喊也没事」——错，会被抓，罚摸 2 张，还会影响你的纪律分。" },
            { note: "「两人局反转只是换个方向」——错，两人局里反转等于跳过对方。" }
          ]
        },
        {
          title: "积分怎么算",
          body: [
            "UNO 不只看谁赢，而是一局里所有人都会有加减，且总和恒为 0：",
            { list: [
              "终局名次：出完牌的人第 1；其余按「剩余张数少者靠前」排，张数相同比经典 UNO 手牌分（数字按面值、功能牌 20、万能牌 50），还相同就按座位号，保证没有并列。",
              "名次分：任意两人之间按名次高低算一次 Elo，再按人数折算，所以人多时加分和扣分都会分散。",
              "表现分：压制（用功能牌 / 抓 UNO 命中了多少不同对手、让人多摸了多少张）、效率（出牌占「出牌 + 主动摸牌」的比例，被罚摸不算失误）、纪律（被抓 UNO 每次扣分）。",
              "保底：冠军至少 +1、末位至少 −1；冠军加分最多、末位扣分最多，中间名次可以靠表现分互相反超。"
            ] },
            "结算面板会列出每个人的名次、淘汰人数、各项表现分与积分变化；个人主页的 UNO 对局也能重新点开看。"
          ]
        },
        {
          title: "人数、观战与看手牌",
          body: [
            "一桌 2–12 人，至少 2 人才能开局。座位满后可以进观战席（不限人数）。",
            { list: [
              "观战者默认只看得到每个人的手牌张数，看不到牌面。",
              "观战者可以点某位玩家的手牌区（或「看手牌」按钮）查看他当前的手牌；玩家自己不能看别人的。",
              "任何人都看不到牌堆顺序和下一张牌。",
              "点玩家昵称可以查看主页；「观战 N 人」列出谁在观战。"
            ] }
          ]
        }
      ]
    },
    ludo: {
      name: "飞行棋",
      intro: "一句话规则：掷出 6 才能让棋子从校门出发，之后沿外圈前进，把自己的 4 枚棋子全部送进中央「地道」的人获胜。",
      sections: [
        {
          title: "阵营与棋子",
          body: [
            "2–4 人开局，按入座顺序分配阵营：清华（紫）、北大（红）、人大（蓝）、北理（绿）。",
            "每人 4 枚棋子，分别代表大一、大二、大三、大四。开局时 4 枚都在自己的校门营地里。"
          ]
        },
        {
          title: "完整流程",
          body: [
            { steps: [
              "轮到你时点「掷骰子」，系统给出 1–6 的点数。",
              "掷出 6：可以让一枚还在校门的棋子起飞；也可以让已经在路上的棋子前进 6 格。",
              "掷出 1–5：只能让已经在路上的棋子前进对应格数。",
              "如果有棋可走，点亮的大运都可以点选；点哪一枚就走哪一枚。",
              "如果没有任何棋可走（例如所有棋子都在校门且没掷出 6），点「过牌」轮到下一位。",
              "4 枚棋子全部进地道的人获胜，本局结束并弹出结算。"
            ] }
          ]
        },
        {
          title: "起飞与连掷",
          body: [
            { list: [
              "只有掷出 6 才能让棋子从校门出发；掷出 6 之后还能再掷一次。",
              "掷出 6 让棋子起飞、或者吃掉了对方的棋子，都会额外再掷一次。",
              "连续掷出三个 6（三连 6）时，本回合作废（不能走棋），直接轮到下一位。",
              "起飞的大运先停在营地门口的「校门格」（带拱门盾牌标）：这一格不在外圈航路上，别家棋子走不到、也吃不到；下一次掷出任意点数都能上路，第 1 步落在标着「起」的起飞点。"
            ] }
          ]
        },
        {
          title: "三种加成：同色跳、大运站台、吃子",
          body: [
            { list: [
              "同色跳：棋子停在本校颜色的格子上，再自动往前跳 4 格。",
              "大运站台：棋盘上每校有一个专属的「站台」（金色圈），停上去重卡直接开 12 格，相当于传统飞行棋的远途飞行。",
              "吃子：棋子停在外圈某一格，而这一格正好有对方的棋子，对方那枚棋子被送回校门，你还能再掷一次。"
            ] },
            { note: "吃子只在外圈生效：归家道、地道和校门口里的棋子都不会被吃；自己的棋子之间也不会互相吃。" }
          ]
        },
        {
          title: "归家道与地道",
          body: [
            "外圈走满一圈后，棋子会拐进本方颜色那一侧的「归家道」（5 格），再往里就是中央的「地道」。",
            { list: [
              "进地道必须点数刚好：比如在归家道第 4 格，需要掷 2 才能进。",
              "点数超出时会原路回弹：多出几步就往回退几步，停在归家道里。",
              "进地道的棋子会在中央门楼欢呼一个回合，然后收回营地显示「凯旋」。",
              "对局中会循环播放背景音乐（音量跟随设置里的音量与音效开关）；对局结束自动停止。",
              "有棋子进地道时会播放「地地道道地道~」；浏览器不支持中文语音时会用合成音代替。"
            ] }
          ]
        },
        {
          title: "常见误区",
          body: [
            { note: "「掷出 6 一定能起飞」——不一定，你也可以选择让路上的棋子走 6 格；如果两样都不想做，是必须走一步的。" },
            { note: "「点数多了就进不去地道」——不是作废，而是回弹到归家道里，等下一次再进。" },
            { note: "「路上有对方棋子会被吃吗？」不会，只有你正好停在对方棋子所在的那一格才会吃。" }
          ]
        },
        {
          title: "积分与观战",
          body: [
            "按名次结算：全员进地道的人第 1，其余按剩余进度排名（已进地道 > 归家道 > 外圈 > 校门）。",
            "名次分由两两 Elo 累加得到，所有人加减守恒；赢至少 +1、末位至少 −1。含电脑的对局不计积分。",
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
    { label: "登录失败限流", value: "15 分钟 8 次", note: "按 IP + 账号精确计数" },
    { label: "登录失败限流（同 IP）", value: "1 小时 80 次", note: "防止同一网络换账号撞库" },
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
        { target: "#roleChoice", title: "加入还是观战", text: "「加入对局」会坐上空位；「仅观战」不占座，可以看别人下。" },
        { target: "#publicRoom", title: "公开还是私密", text: "公开房会出现在首页列表；取消勾选就是私密房，只能凭房间号或邀请链接进入。" },
        { title: "想和电脑下？", text: "进房后点房间号栏的「座位」，在空位上点「＋电脑」即可补一台人机，三档难度任选；也可以真人加电脑混着打。" },
        { target: ".top-nav", title: "先看说明书", text: "不熟悉规则时，点右上角的书本图标，看五子棋的悔棋、认输、计时和观战说明。" }
      ]
    },
    ludoLobby: {
      game: "ludo",
      title: "老北京飞行棋",
      steps: [
        { target: "#lobby .lobby-card", title: "开一桌大运", text: "创建房间会得到 6 位房间号，也可以输入朋友的房间号加入；最多 4 人。" },
        { target: "#roleChoice", title: "加入还是观战", text: "「加入对局」会坐上空位；「仅观战」不占座，可以看别人打。" },
        { target: "#publicRoom", title: "公开还是私密", text: "公开房会出现在首页；只想和熟人玩就取消勾选。" },
        { title: "想和电脑打？", text: "进房后点房间号栏的「座位」，在任意空位上点「＋电脑」补人机；每个空位都能单独选难度。" },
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
    go: {
      game: "go",
      title: "围棋怎么玩",
      steps: [
        { target: ".top-nav", title: "菜单与设置", text: "左上角菜单里有首页、个人主页、指南和设置；右侧图标可以一键打开指南或设置。" },
        { target: "#board", title: "落子", text: "点击交叉点落子，黑棋先手。把对方没气的棋提掉，双方连续虚手后自动数子。" },
        { target: "#panelBlack", title: "看局势", text: "两侧面板显示提子数、手数与本机胜场。" },
        { target: ".go-setup", title: "路数与难度", text: "可以选 9 / 13 / 19 路、让子数、难度和自己执黑还是执白；改完立刻重开一局。" },
        { target: ".controls", title: "虚手与重开", text: "「虚手」过一手，「悔棋」撤回上一手，「重新开始」清空棋盘。" }
      ]
    },
    goLobby: {
      game: "go",
      title: "联机围棋",
      steps: [
        { target: "#lobby .lobby-card", title: "建房或加入", text: "创建房间会得到 6 位房间号；也可以输入朋友的房间号直接加入。" },
        { target: "#roleChoice", title: "加入还是观战", text: "「加入对局」会坐上空位；「仅观战」不占座，可以看别人下。" },
        { target: "#lobbySize", title: "路数与让子", text: "建房时先选好 9 / 13 / 19 路和让子数；进房后房主还能在等待阶段改。" },
        { title: "想和电脑下？", text: "进房后点房间号栏的「座位」，在空位上点「＋电脑」即可补一台人机，三档难度任选。" },
        { target: ".top-nav", title: "先看说明书", text: "不熟悉规则时，点右上角的书本图标，看提子、劫争、虚手与数子的完整说明。" }
      ]
    },
    goRoom: {
      game: "go",
      title: "进房之后",
      steps: [
        { target: "#board", title: "开始落子", text: "黑棋先手。手机点一次是预览，再点同一格才落子；桌面单击即可。" },
        { target: ".controls", title: "对局操作", text: "虚手过一手；悔棋需要对方同意；认输要二次确认；掉线 60 秒内刷新可以回到原座位。" },
        { target: "#chatBtn", title: "快捷语", text: "只能发预设内容，1.5 秒冷却。不喜欢气泡可以在设置里关掉。" }
      ]
    },
    unoLobby: {
      game: "uno",
      title: "联机 UNO",
      steps: [
        { target: "#lobby .lobby-card", title: "开一桌", text: "创建房间或输入房间号。一桌 2-12 人，人齐后由房主点「开始游戏」。" },
        { target: "#roleChoice", title: "加入还是观战", text: "「加入对局」会坐上空位；「仅观战」不占座，可以看别人打，还能点开某位玩家的手牌。" },
        { target: "#publicRoom", title: "公开还是私密", text: "聚会用公开房最方便；只想和熟人玩就取消勾选，把链接发给他。" },
        { title: "想和电脑打？", text: "进房后点房间号栏的「座位」，在任意空位上点「＋电脑」补人机；每个空位都能单独选难度，可以补好几台。" },
        { target: ".top-nav", title: "牌型速查", text: "不熟规则就点右上角的书本图标，里面有每张功能牌的说明、完整流程和积分算法。" }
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
  }

  function stopTour(markCurrentSeen) {
    cancelPendingTour();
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

    window.addEventListener("resize", relayoutCurrent);
    window.addEventListener("scroll", relayoutCurrent, true);

    showStep(0);
    return true;
  }

  // 自动触发：first = 只第一次；always = 每次都播；off = 不播
  let tourTimer = null;   // maybeTour 的延时句柄：打开设置/说明书时必须能取消，否则引导会盖在浮层上面

  function cancelPendingTour() {
    if (tourTimer) { clearTimeout(tourTimer); tourTimer = null; }
  }

  function maybeTour(key, opts = {}) {
    if (!enabled()) return;
    const mode = sg("guideAuto", "first");
    if (mode === "off") return;
    if (mode === "first" && progress(key) && progress(key).seen) return;
    const delay = opts.delay === undefined ? 420 : opts.delay;
    cancelPendingTour();
    tourTimer = setTimeout(() => {
      tourTimer = null;
      startTour(key, opts);
    }, delay);
  }

  // ===== 说明书 =====
  let manual = null;
  let manualOpener = null;        // 打开说明书前的焦点元素，关闭时还原
  let releaseManualTrap = null;   // 焦点陷阱的解绑函数
  let manualBody = null;
  let manualTabs = null;
  let searchInput = null;
  let activeTab = "site";

  function manualText(section) {
    const parts = [section.title];
    for (const item of section.body || []) {
      if (typeof item === "string") parts.push(item);
      else if (item.list) parts.push(item.list.join(" "));
      else if (item.steps) parts.push(item.steps.join(" "));
      else if (item.note) parts.push(item.note);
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
      } else if (item.steps) {
        const ol = h("ol", "manual-steps");
        for (const li of item.steps) ol.appendChild(h("li", null, li));
        box.appendChild(ol);
      } else if (item.note) {
        box.appendChild(h("p", "manual-note", item.note));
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
    return box;
  }

  function renderLimits() {
    const box = h("div", "manual-limits");
    for (const row of LIMITS) {
      const item = h("div", "manual-limit");
      const main = h("div", "manual-limit-main");
      main.append(h("span", "manual-limit-label", row.label), h("span", "manual-limit-value", row.value));
      item.append(main, h("span", "manual-limit-note", row.note));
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
      ["go", "围棋"],
      ["uno", "UNO"],
      ["ludo", "飞行棋"],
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
      // 页签 → 路线：说明书页签名与 TOURS 的 key 不同名（uno→unoLobby 等）
      const map = { site: "site", limits: "site", gomoku: "gomoku", go: "go", uno: "unoLobby", ludo: "ludoLobby" };
      const key = map[activeTab] || "site";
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
    cancelPendingTour();        // 说明书盖在引导之上：连还没开始的延时引导一起取消
    if (tour.key) stopTour(false); // 说明书盖在引导之上，先把引导收起来
    activeTab = game === "limits" ? "limits" : (MANUAL[game] ? game : "site");
    if (!opts.keepSearch) searchInput.value = "";
    syncTabs();
    renderManual();
    manual.classList.remove("hidden");
    document.documentElement.classList.add("manual-open");
    manualOpener = document.activeElement;
    if (window.MiniArcadeA11y) releaseManualTrap = MiniArcadeA11y.trapFocus(manual);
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
    if (releaseManualTrap) { releaseManualTrap(); releaseManualTrap = null; }
    if (window.MiniArcadeA11y) MiniArcadeA11y.restoreFocus(manualOpener);
    manualOpener = null;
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
    cancelPendingTour();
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
