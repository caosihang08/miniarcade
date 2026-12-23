// M5 庄园典藏成就全库：160 项多角度、多难度、多层次成就（零外部素材，纯内联第五人格风火漆/黄铜纹章 SVG）
// 完整保留历史全部 30 个 key 以兼容老数据与回归测试，并扩展至 7 大分类 × 5 档设计品阶。

export const CATEGORIES = [
  { key: "first", label: "初入庄园" },
  { key: "limit", label: "绝境逢生" },
  { key: "mastery", label: "专项精研" },
  { key: "collect", label: "庄园藏品" },
  { key: "mind", label: "推演秘卷" },
  { key: "social", label: "庄园往来" },
  { key: "persist", label: "岁月印记" }
];

export const DESIGN_TIERS = {
  common: { key: "common", label: "灰铅", points: 10, bg: "#3a3632", ring: "#8a8175", ink: "#e6dfd3", gem: "#b8afa2" },
  uncommon: { key: "uncommon", label: "松青", points: 20, bg: "#1c3835", ring: "#4b9689", ink: "#d6f2ec", gem: "#6ec7b8" },
  rare: { key: "rare", label: "奇珍", points: 35, bg: "#1d2c47", ring: "#5889c9", ink: "#dceaff", gem: "#80b3f5" },
  epic: { key: "epic", label: "稀世", points: 60, bg: "#321f42", ring: "#a874d4", ink: "#f0e2ff", gem: "#cfa3f5" },
  legendary: { key: "legendary", label: "典藏", points: 100, bg: "#4a1c1c", ring: "#e0b25c", ink: "#fff4d9", gem: "#f5cb73" }
};

// 纯内联第五人格风纹章生成器（火漆/盾徽/八角罗盘/皇冠，按品阶呈现不同造型与质感）
const MOTIFS = {
  seal: '<circle cx="24" cy="24" r="7" fill="none" stroke="INK" stroke-width="2"/><circle cx="24" cy="24" r="2.6" fill="GEM"/>',
  sword: '<path d="M15 33L33 15M27 14l7 1-1 7M16 28l4 4" fill="none" stroke="INK" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  crown: '<path d="M13 30l2-11 5 5 4-8 4 8 5-5 2 11z" fill="GEM" stroke="INK" stroke-width="1.5" stroke-linejoin="round"/>',
  chess: '<circle cx="24" cy="24" r="9.5" fill="none" stroke="INK" stroke-width="2"/><path d="M19 24h10M24 19v10" stroke="GEM" stroke-width="2.2" stroke-linecap="round"/>',
  go: '<circle cx="19.5" cy="20" r="5" fill="INK"/><circle cx="28.5" cy="28" r="5" fill="GEM"/>',
  card: '<rect x="14" y="13" width="13" height="19" rx="2.5" fill="none" stroke="INK" stroke-width="2"/><rect x="21" y="16" width="13" height="19" rx="2.5" fill="BG" stroke="GEM" stroke-width="2"/>',
  dice: '<rect x="14" y="14" width="20" height="20" rx="4" fill="none" stroke="INK" stroke-width="2"/><circle cx="19" cy="19" r="1.8" fill="GEM"/><circle cx="29" cy="19" r="1.8" fill="GEM"/><circle cx="24" cy="24" r="1.8" fill="INK"/><circle cx="19" cy="29" r="1.8" fill="GEM"/><circle cx="29" cy="29" r="1.8" fill="GEM"/>',
  brush: '<path d="M15 33c3-1 5-3 6-6l11-11 3 3-11 11c-3 1-5 3-9 3z" fill="none" stroke="INK" stroke-width="2" stroke-linejoin="round"/><circle cx="31" cy="16" r="2" fill="GEM"/>',
  tetris: '<path d="M14 27h6v6h-6zM20 27h6v6h-6zM26 27h6v6h-6zM20 21h6v6h-6z" fill="GEM" stroke="INK" stroke-width="1.4"/>',
  snake: '<path d="M14 31c0-6 6-4 6-9s8-4 8-9h6" fill="none" stroke="INK" stroke-width="3" stroke-linecap="round"/><circle cx="34" cy="13" r="2.5" fill="GEM"/>',
  hockey: '<circle cx="24" cy="24" r="10" fill="none" stroke="INK" stroke-width="2"/><circle cx="24" cy="24" r="4.5" fill="GEM"/>',
  codename: '<path d="M14 18h20M14 24h14M14 30h18" stroke="INK" stroke-width="2.2" stroke-linecap="round"/><circle cx="33" cy="24" r="2.5" fill="GEM"/>',
  candle: '<path d="M24 12c2.5 3 3 5.5 0 7.5-3-2-2.5-4.5 0-7.5z" fill="GEM"/><rect x="20" y="21" width="8" height="14" rx="2" fill="none" stroke="INK" stroke-width="2"/>',
  eye: '<path d="M12 24s5-8 12-8 12 8 12 8-5 8-12 8-12-8-12-8z" fill="none" stroke="INK" stroke-width="2"/><circle cx="24" cy="24" r="3.8" fill="GEM"/>',
  star: '<path d="M24 12l3.4 7.2 7.8 1-5.8 5.4 1.5 7.7L24 29.5l-6.9 3.8 1.5-7.7-5.8-5.4 7.8-1z" fill="GEM" stroke="INK" stroke-width="1.4" stroke-linejoin="round"/>',
  hourglass: '<path d="M16 13h16M16 35h16M18 13c0 6 6 8 6 11s-6 5-6 11M30 13c0 6-6 8-6 11s6 5 6 11" fill="none" stroke="INK" stroke-width="2" stroke-linecap="round"/><circle cx="24" cy="24" r="2" fill="GEM"/>',
  heart: '<path d="M24 34s-10-6.2-10-13a5.5 5.5 0 0 1 10-3.2A5.5 5.5 0 0 1 34 21c0 6.8-10 13-10 13z" fill="GEM" stroke="INK" stroke-width="1.6"/>'
};

function makeBadge(tierKey, motifKey = "seal") {
  const t = DESIGN_TIERS[tierKey] || DESIGN_TIERS.common;
  const motif = (MOTIFS[motifKey] || MOTIFS.seal)
    .replace(/INK/g, t.ink)
    .replace(/GEM/g, t.gem)
    .replace(/BG/g, t.bg);
  let frame = "";
  if (tierKey === "legendary") {
    // 典藏火漆花边八芒章
    frame = `<path d="M24 2l5.2 4.1 6.6-.4 2.5 6.1 5.9 3-1.4 6.4 3.4 5.6-4.7 4.6.4 6.6-6.2 2.2-3 5.8-6.7-1.2-6.7 1.2-3-5.8-6.2-2.2.4-6.6-4.7-4.6 3.4-5.6-1.4-6.4 5.9-3 2.5-6.1 6.6.4z" fill="${t.bg}" stroke="${t.ring}" stroke-width="2"/><circle cx="24" cy="24" r="16.5" fill="none" stroke="${t.ring}" stroke-width="1" stroke-dasharray="2 2"/>`;
  } else if (tierKey === "epic") {
    // 稀世盾徽纹章
    frame = `<path d="M24 3L41 9v14c0 11-7.2 18.5-17 22-9.8-3.5-17-11-17-22V9z" fill="${t.bg}" stroke="${t.ring}" stroke-width="2.2"/><path d="M24 7L37 11.8v11c0 8.5-5.4 14.3-13 17.2-7.6-2.9-13-8.7-13-17.2v-11z" fill="none" stroke="${t.ring}" stroke-width="0.9" opacity="0.65"/>`;
  } else if (tierKey === "rare") {
    // 奇珍八角黄铜罗盘章
    frame = `<polygon points="15,4 33,4 44,15 44,33 33,44 15,44 4,33 4,15" fill="${t.bg}" stroke="${t.ring}" stroke-width="2.2"/><polygon points="17,8 31,8 40,17 40,31 31,40 17,40 8,31 8,17" fill="none" stroke="${t.ring}" stroke-width="0.9" opacity="0.55"/>`;
  } else if (tierKey === "uncommon") {
    // 松青双圈印章
    frame = `<circle cx="24" cy="24" r="20.5" fill="${t.bg}" stroke="${t.ring}" stroke-width="2.2"/><circle cx="24" cy="24" r="16.5" fill="none" stroke="${t.ring}" stroke-width="0.9" opacity="0.6"/>`;
  } else {
    // 灰铅典雅圆角方印
    frame = `<rect x="4" y="4" width="40" height="40" rx="9" fill="${t.bg}" stroke="${t.ring}" stroke-width="2"/><rect x="8" y="8" width="32" height="32" rx="6" fill="none" stroke="${t.ring}" stroke-width="0.8" opacity="0.5"/>`;
  }
  return `<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${frame}${motif}</svg>`;
}

function def(key, name, desc, hint, category, tier, motif, game = "", rule = null) {
  const t = DESIGN_TIERS[tier] || DESIGN_TIERS.common;
  return {
    key,
    name,
    desc,
    hint,
    category,
    tier: t.key,
    tierLabel: t.label,
    points: t.points,
    game,
    rule,
    svg: makeBadge(t.key, motif)
  };
}

// ===== 160 项多角度、多难度、多层次庄园成就 =====
const LIST = [
  // ======================== 1. 初入庄园（first · 18 项，含原 5 项首尝 + 其余各游戏首胜） ========================
  def("first_capture", "初次逮住", "在老北京飞行棋里首次将对手大运送回营地", "飞行棋：踩到对手停在航路上的大运", "first", "common", "dice", "ludo"),
  def("first_go_capture", "初次提子", "在围棋里首次把对手棋子围至无气提走", "围棋：完成首次提子", "first", "common", "go", "go"),
  def("first_uno_call", "破晓呼号", "在 UNO 里首次只剩 1 张牌时喊出 UNO", "UNO：手牌剩 1 张时点「喊 UNO」", "first", "common", "card", "uno"),
  def("first_home", "初进地道", "在老北京飞行棋里首次把大运送进终点地道", "飞行棋：将一枚大运送达终点", "first", "common", "dice", "ludo"),
  def("first_five", "五子连珠", "在五子棋里首次连成五子夺下胜利", "五子棋：横竖斜任意方向连成五子", "first", "common", "chess", "gomoku"),
  def("tetris_first_win", "叠塔初成", "在俄罗斯方块对战中首次击败对手", "俄罗斯方块：赢下任意 1 局", "first", "common", "tetris", "tetris", { kind: "game_wins", game: "tetris", target: 1 }),
  def("doudizhu_first_win", "首局开张", "在斗地主里首次夺得牌桌胜利", "斗地主：以地主或农民身份赢下 1 局", "first", "common", "card", "doudizhu", { kind: "game_wins", game: "doudizhu", target: 1 }),
  def("snake_last", "满座吃鸡", "在 12 人满房的贪吃蛇乱斗中活到最后", "贪吃蛇：12 席全满并夺得第一", "first", "epic", "snake", "snake"),
  def("chess_first_win", "楚河初鸣", "在中国象棋联机对局中首次将死对手", "中国象棋：赢下 1 局联机对局", "first", "common", "chess", "chess", { kind: "game_wins", game: "chess", target: 1 }),
  def("go_first_win", "纹枰初胜", "在联机围棋对弈中首次捧得胜果", "围棋：赢下 1 局联机对局", "first", "common", "go", "go", { kind: "game_wins", game: "go", target: 1 }),
  def("uno_first_win", "末牌落定", "在 UNO 牌桌上首次清光全部手牌获胜", "UNO：赢下 1 局", "first", "common", "card", "uno", { kind: "game_wins", game: "uno", target: 1 }),
  def("ludo_first_win", "航路首捷", "在老北京飞行棋中首次率先抵达终点夺冠", "飞行棋：赢下 1 局", "first", "common", "dice", "ludo", { kind: "game_wins", game: "ludo", target: 1 }),
  def("draw_first_win", "墨迹知音", "在你画我猜联机对局中首次夺得本局第一", "你画我猜：赢下 1 局", "first", "common", "brush", "drawguess", { kind: "game_wins", game: "drawguess", target: 1 }),
  def("snake_first_win", "长夜蛇影", "在贪吃蛇联机对局中首次笑到最后", "贪吃蛇：赢下 1 局", "first", "common", "snake", "snake", { kind: "game_wins", game: "snake", target: 1 }),
  def("codenames_first_win", "暗号初破", "在行动代号词盘推理中首次率队凯旋", "行动代号：所在阵营赢下 1 局", "first", "common", "codename", "codenames", { kind: "game_wins", game: "codenames", target: 1 }),
  def("hockey_first_win", "冰面首球", "在霓虹桌面冰球中首次先得 7 分获胜", "桌面冰球：赢下 1 局", "first", "common", "hockey", "hockey", { kind: "game_wins", game: "hockey", target: 1 }),
  def("manor_first_game", "庄园来信", "踏入欧利蒂丝庄园，完成你的第一场联机对局", "任意联机游戏完成 1 局", "first", "common", "candle", "", { kind: "total_games", target: 1 }),
  def("manor_first_win", "烛影破晓", "在庄园任意联机赛场上赢下人生首胜", "任意联机游戏赢下 1 局", "first", "common", "star", "", { kind: "total_wins", target: 1 }),

  // ======================== 2. 绝境逢生（limit · 30 项） ========================
  def("six_streak_3", "骰神附体", "老北京飞行棋同一回合连掷三个 6", "飞行棋：单回合连续掷出 3 个 6", "limit", "epic", "dice", "ludo"),
  def("capture_3_in_game", "三连逮", "同一局老北京飞行棋内逮住对手 3 次", "飞行棋：单局吃子 3 次", "limit", "rare", "sword", "ludo"),
  def("ludo_untouchable", "全程无伤", "老北京飞行棋起飞后一枚都没被吃过，最终夺冠", "飞行棋：夺冠且全程没被对手吃子", "limit", "epic", "dice", "ludo"),
  def("caught_uno_win", "知耻后勇", "被抓 UNO 罚摸之后，依然力挽狂澜赢下这一局", "UNO：被抓 UNO 之后赢下这一局", "limit", "rare", "card", "uno"),
  def("quick_win", "读秒反杀", "制胜那一步仅耗时不到 10 秒便一剑封喉", "五子棋 / 围棋 / 象棋：制胜手用时 < 10 秒", "limit", "rare", "hourglass", ""),
  def("comeback_win", "绝地逆转", "在明显落后的局势下翻盘取胜", "曾落后 ≥ 3 个单位后反败为胜", "limit", "epic", "sword", ""),
  def("tetris_quad", "四行同消", "俄罗斯方块一记长条同时消除 4 行", "俄罗斯方块：单次消除 4 行（Tetris）", "limit", "uncommon", "tetris", "tetris"),
  def("tetris_tspin", "旋刃奇谋", "俄罗斯方块实战中打出优雅的 T-Spin 消行", "俄罗斯方块：完成 1 次 T-Spin 消行", "limit", "rare", "tetris", "tetris"),
  def("tetris_pc", "空台无尘", "俄罗斯方块消行后盘面彻底清空（Perfect Clear）", "俄罗斯方块：打出 1 次全消", "limit", "legendary", "crown", "tetris"),
  def("tetris_combo8", "八连不断", "在俄罗斯方块对战中单局连续 8 次锁定消行", "俄罗斯方块：连续 8 次锁定都消行", "limit", "epic", "tetris", "tetris"),
  def("tetris_ko_win", "顶到天", "在俄罗斯方块对战中以顶出对手的方式强势取胜", "俄罗斯方块：把对手出生位堵死取胜", "limit", "uncommon", "sword", "tetris"),
  def("doudizhu_bomb_win", "一炸封喉", "斗地主以炸弹或王炸作为最后一手终结牌局", "斗地主：最后一手出炸弹/王炸取胜", "limit", "rare", "sword", "doudizhu"),
  def("doudizhu_spring", "满园春色", "斗地主作为地主全程未让农民出一张牌便完胜", "斗地主：打出 1 次春天", "limit", "epic", "crown", "doudizhu"),
  def("snake_len20", "二十节长蛇", "贪吃蛇单局蛇身成长至 20 节以上", "贪吃蛇：单局长度达到 20", "limit", "uncommon", "snake", "snake"),
  def("snake_gold5", "金食收割机", "贪吃蛇单局狂吞 5 枚金色果实", "贪吃蛇：单局吃满 5 个金果", "limit", "rare", "snake", "snake"),
  def("bot_streak_10", "十连破机", "面对庄园电脑人偶豪取 10 连胜", "含电脑对局连续获胜 10 局", "limit", "rare", "sword", ""),
  def("win_streak_3", "三连锋芒", "全站联机对局势如破竹达成 3 连胜", "任意联机对局连续获胜 3 局", "limit", "uncommon", "sword", "", { kind: "win_streak", target: 3 }),
  def("win_streak_5", "五连破竹", "全站联机对局连续 5 局未尝败绩", "任意联机对局连续获胜 5 局", "limit", "rare", "sword", "", { kind: "win_streak", target: 5 }),
  def("win_streak_8", "八连惊鸿", "连续 8 局力克强敌，庄园传颂其名", "任意联机对局连续获胜 8 局", "limit", "epic", "crown", "", { kind: "win_streak", target: 8 }),
  def("win_streak_12", "十二连封神", "十二连胜无可匹敌，铸就庄园不败神话", "任意联机对局连续获胜 12 局", "limit", "legendary", "crown", "", { kind: "win_streak", target: 12 }),
  def("win_streak_20", "虚妄不败", "二十连胜登峰造极，无人能挡其锋芒", "任意联机对局连续获胜 20 局", "limit", "legendary", "crown", "", { kind: "win_streak", target: 20 }),
  def("night_owl_1", "午夜烛火", "在深夜 00:00–05:00 的庄园完成一场对局", "北京时间凌晨 0–5 点完成 1 局对局", "limit", "uncommon", "candle", "", { kind: "hour_range", min: 0, max: 5 }),
  def("early_bird_1", "晨雾初弈", "在清晨 05:00–08:00 的薄雾中率先落子", "北京时间早晨 5–8 点完成 1 局对局", "limit", "uncommon", "candle", "", { kind: "hour_range", min: 5, max: 8 }),
  def("blitz_5_day", "疾风五战", "单个自然日内连续完成 5 场联机对局", "同一天完成 5 场联机对局", "limit", "uncommon", "hourglass", "", { kind: "games_in_day", target: 5 }),
  def("blitz_15_day", "不眠之夜", "单个自然日内激战 15 场联机对局", "同一天完成 15 场联机对局", "limit", "rare", "hourglass", "", { kind: "games_in_day", target: 15 }),
  def("blitz_30_day", "狂宴终夜", "单个自然日内狂战 30 场，精力惊人", "同一天完成 30 场联机对局", "limit", "epic", "hourglass", "", { kind: "games_in_day", target: 30 }),
  def("high_winrate_60", "稳操胜券", "累计至少 20 局且总胜率保持在 60% 以上", "总对局 ≥ 20 且胜率 ≥ 60%", "limit", "rare", "star", "", { kind: "winrate", minGames: 20, minRate: 60 }),
  def("high_winrate_75", "绝对压制", "累计至少 30 局且总胜率高达 75% 以上", "总对局 ≥ 30 且胜率 ≥ 75%", "limit", "epic", "crown", "", { kind: "winrate", minGames: 30, minRate: 75 }),
  def("high_winrate_85", "降维打击", "累计至少 50 局仍维持 85% 以上恐怖胜率", "总对局 ≥ 50 且胜率 ≥ 85%", "limit", "legendary", "crown", "", { kind: "winrate", minGames: 50, minRate: 85 }),
  def("bot_streak_25", "人偶终结者", "面对电脑人偶豪取 25 连胜", "含电脑对局连续获胜 25 局", "limit", "epic", "sword", "", { kind: "bot_streak", target: 25 }),

  // ======================== 3. 专项精研（mastery · 44 项 = 11 款游戏 × 4 阶精进） ========================
  // 五子棋 4 阶
  def("gomoku_w3", "星位初识", "五子棋累计赢下 3 场联机胜利", "五子棋：累计获胜 3 局", "mastery", "common", "chess", "gomoku", { kind: "game_wins", game: "gomoku", target: 3 }),
  def("gomoku_w10", "四三布局", "五子棋累计赢下 10 场联机胜利", "五子棋：累计获胜 10 局", "mastery", "uncommon", "chess", "gomoku", { kind: "game_wins", game: "gomoku", target: 10 }),
  def("gomoku_w30", "连珠名手", "五子棋累计赢下 30 场联机胜利", "五子棋：累计获胜 30 局", "mastery", "rare", "chess", "gomoku", { kind: "game_wins", game: "gomoku", target: 30 }),
  def("gomoku_w100", "天元圣手", "五子棋累计赢下 100 场联机胜利", "五子棋：累计获胜 100 局", "mastery", "legendary", "crown", "gomoku", { kind: "game_wins", game: "gomoku", target: 100 }),
  // 围棋 4 阶
  def("go_w3", "小目落子", "围棋累计赢下 3 场联机胜利", "围棋：累计获胜 3 局", "mastery", "common", "go", "go", { kind: "game_wins", game: "go", target: 3 }),
  def("go_w10", "劫争老手", "围棋累计赢下 10 场联机胜利", "围棋：累计获胜 10 局", "mastery", "uncommon", "go", "go", { kind: "game_wins", game: "go", target: 10 }),
  def("go_w30", "屠龙国手", "围棋累计赢下 30 场联机胜利", "围棋：累计获胜 30 局", "mastery", "rare", "go", "go", { kind: "game_wins", game: "go", target: 30 }),
  def("go_w100", "烂柯棋仙", "围棋累计赢下 100 场联机胜利", "围棋：累计获胜 100 局", "mastery", "legendary", "crown", "go", { kind: "game_wins", game: "go", target: 100 }),
  // 中国象棋 4 阶
  def("chess_w3", "当头炮响", "中国象棋累计赢下 3 场联机胜利", "中国象棋：累计获胜 3 局", "mastery", "common", "chess", "chess", { kind: "game_wins", game: "chess", target: 3 }),
  def("chess_w10", "卧槽奇袭", "中国象棋累计赢下 10 场联机胜利", "中国象棋：累计获胜 10 局", "mastery", "uncommon", "chess", "chess", { kind: "game_wins", game: "chess", target: 10 }),
  def("chess_w30", "双车错杀", "中国象棋累计赢下 30 场联机胜利", "中国象棋：累计获胜 30 局", "mastery", "rare", "chess", "chess", { kind: "game_wins", game: "chess", target: 30 }),
  def("chess_w100", "楚汉霸王", "中国象棋累计赢下 100 场联机胜利", "中国象棋：累计获胜 100 局", "mastery", "legendary", "crown", "chess", { kind: "game_wins", game: "chess", target: 100 }),
  // UNO 4 阶
  def("uno_w3", "彩牌游侠", "UNO 累计赢下 3 场胜利", "UNO：累计获胜 3 局", "mastery", "common", "card", "uno", { kind: "game_wins", game: "uno", target: 3 }),
  def("uno_w10", "反转大师", "UNO 累计赢下 10 场胜利", "UNO：累计获胜 10 局", "mastery", "uncommon", "card", "uno", { kind: "game_wins", game: "uno", target: 10 }),
  def("uno_w30", "变色统领", "UNO 累计赢下 30 场胜利", "UNO：累计获胜 30 局", "mastery", "rare", "card", "uno", { kind: "game_wins", game: "uno", target: 30 }),
  def("uno_w100", "牌桌主宰", "UNO 累计赢下 100 场胜利", "UNO：累计获胜 100 局", "mastery", "legendary", "crown", "uno", { kind: "game_wins", game: "uno", target: 100 }),
  // 老北京飞行棋 4 阶
  def("ludo_w3", "校门启程", "老北京飞行棋累计赢下 3 场胜利", "飞行棋：累计获胜 3 局", "mastery", "common", "dice", "ludo", { kind: "game_wins", game: "ludo", target: 3 }),
  def("ludo_w10", "京城大运", "老北京飞行棋累计赢下 10 场胜利", "飞行棋：累计获胜 10 局", "mastery", "uncommon", "dice", "ludo", { kind: "game_wins", game: "ludo", target: 10 }),
  def("ludo_w30", "直达天际", "老北京飞行棋累计赢下 30 场胜利", "飞行棋：累计获胜 30 局", "mastery", "rare", "dice", "ludo", { kind: "game_wins", game: "ludo", target: 30 }),
  def("ludo_w100", "航路传奇", "老北京飞行棋累计赢下 100 场胜利", "飞行棋：累计获胜 100 局", "mastery", "legendary", "crown", "ludo", { kind: "game_wins", game: "ludo", target: 100 }),
  // 你画我猜 4 阶
  def("draw_w3", "寥寥数笔", "你画我猜累计夺得 3 场胜利", "你画我猜：累计获胜 3 局", "mastery", "common", "brush", "drawguess", { kind: "game_wins", game: "drawguess", target: 3 }),
  def("draw_w10", "传神丹青", "你画我猜累计夺得 10 场胜利", "你画我猜：累计获胜 10 局", "mastery", "uncommon", "brush", "drawguess", { kind: "game_wins", game: "drawguess", target: 10 }),
  def("draw_w30", "画坛鬼才", "你画我猜累计夺得 30 场胜利", "你画我猜：累计获胜 30 局", "mastery", "rare", "brush", "drawguess", { kind: "game_wins", game: "drawguess", target: 30 }),
  def("draw_w100", "灵魂绘圣", "你画我猜累计夺得 100 场胜利", "你画我猜：累计获胜 100 局", "mastery", "legendary", "crown", "drawguess", { kind: "game_wins", game: "drawguess", target: 100 }),
  // 俄罗斯方块 4 阶
  def("tetris_w3", "方寸筑城", "俄罗斯方块累计赢下 3 场胜利", "俄罗斯方块：累计获胜 3 局", "mastery", "common", "tetris", "tetris", { kind: "game_wins", game: "tetris", target: 3 }),
  def("tetris_w10", "连击构筑师", "俄罗斯方块累计赢下 10 场胜利", "俄罗斯方块：累计获胜 10 局", "mastery", "uncommon", "tetris", "tetris", { kind: "game_wins", game: "tetris", target: 10 }),
  def("tetris_w30", "疾落主宰", "俄罗斯方块累计赢下 30 场胜利", "俄罗斯方块：累计获胜 30 局", "mastery", "rare", "tetris", "tetris", { kind: "game_wins", game: "tetris", target: 30 }),
  def("tetris_w100", "方块魔神", "俄罗斯方块累计赢下 100 场胜利", "俄罗斯方块：累计获胜 100 局", "mastery", "legendary", "crown", "tetris", { kind: "game_wins", game: "tetris", target: 100 }),
  // 斗地主 4 阶
  def("ddz_w3", "顺子连营", "斗地主累计赢下 3 场胜利", "斗地主：累计获胜 3 局", "mastery", "common", "card", "doudizhu", { kind: "game_wins", game: "doudizhu", target: 3 }),
  def("ddz_w10", "算牌老手", "斗地主累计赢下 10 场胜利", "斗地主：累计获胜 10 局", "mastery", "uncommon", "card", "doudizhu", { kind: "game_wins", game: "doudizhu", target: 10 }),
  def("ddz_w30", "牌坛豪侠", "斗地主累计赢下 30 场胜利", "斗地主：累计获胜 30 局", "mastery", "rare", "card", "doudizhu", { kind: "game_wins", game: "doudizhu", target: 30 }),
  def("ddz_w100", "雀神牌圣", "斗地主累计赢下 100 场胜利", "斗地主：累计获胜 100 局", "mastery", "legendary", "crown", "doudizhu", { kind: "game_wins", game: "doudizhu", target: 100 }),
  // 12 人贪吃蛇 4 阶
  def("snake_w3", "暗夜游蛇", "贪吃蛇累计夺冠 3 场", "贪吃蛇：累计获胜 3 局", "mastery", "common", "snake", "snake", { kind: "game_wins", game: "snake", target: 3 }),
  def("snake_w10", "金果猎手", "贪吃蛇累计夺冠 10 场", "贪吃蛇：累计获胜 10 局", "mastery", "uncommon", "snake", "snake", { kind: "game_wins", game: "snake", target: 10 }),
  def("snake_w30", "百蛇之王", "贪吃蛇累计夺冠 30 场", "贪吃蛇：累计获胜 30 局", "mastery", "rare", "snake", "snake", { kind: "game_wins", game: "snake", target: 30 }),
  def("snake_w100", "深渊巨蟒", "贪吃蛇累计夺冠 100 场", "贪吃蛇：累计获胜 100 局", "mastery", "legendary", "crown", "snake", { kind: "game_wins", game: "snake", target: 100 }),
  // 行动代号 4 阶
  def("cn_w3", "暗语新探", "行动代号累计率队赢下 3 场", "行动代号：累计获胜 3 局", "mastery", "common", "codename", "codenames", { kind: "game_wins", game: "codenames", target: 3 }),
  def("cn_w10", "双面间谍", "行动代号累计率队赢下 10 场", "行动代号：累计获胜 10 局", "mastery", "uncommon", "codename", "codenames", { kind: "game_wins", game: "codenames", target: 10 }),
  def("cn_w30", "密电大师", "行动代号累计率队赢下 30 场", "行动代号：累计获胜 30 局", "mastery", "rare", "codename", "codenames", { kind: "game_wins", game: "codenames", target: 30 }),
  def("cn_w100", "帷幕首脑", "行动代号累计率队赢下 100 场", "行动代号：累计获胜 100 局", "mastery", "legendary", "crown", "codenames", { kind: "game_wins", game: "codenames", target: 100 }),
  // 霓虹桌面冰球 4 阶
  def("hk_w3", "冰场新锐", "霓虹桌面冰球累计赢下 3 场", "桌面冰球：累计获胜 3 局", "mastery", "common", "hockey", "hockey", { kind: "game_wins", game: "hockey", target: 3 }),
  def("hk_w10", "疾风球手", "霓虹桌面冰球累计赢下 10 场", "桌面冰球：累计获胜 10 局", "mastery", "uncommon", "hockey", "hockey", { kind: "game_wins", game: "hockey", target: 10 }),
  def("hk_w30", "极速守门人", "霓虹桌面冰球累计赢下 30 场", "桌面冰球：累计获胜 30 局", "mastery", "rare", "hockey", "hockey", { kind: "game_wins", game: "hockey", target: 30 }),
  def("hk_w100", "霓虹球王", "霓虹桌面冰球累计赢下 100 场", "桌面冰球：累计获胜 100 局", "mastery", "legendary", "crown", "hockey", { kind: "game_wins", game: "hockey", target: 100 }),

  // ======================== 4. 庄园藏品（collect · 24 项） ========================
  def("first_taste_all", "首尝全收", "集齐全部五枚经典首尝火漆印章", "集齐初次逮住/提子/呼号/进地道/五子连珠", "collect", "epic", "seal"),
  def("win_all_four", "七星贯月", "七大核心对弈项目各夺至少一场胜利", "五子棋/围棋/UNO/飞行棋/象棋/方块/斗地主各赢 1 局", "collect", "epic", "crown"),
  def("try_3_games", "初探长廊", "在庄园内体验至少 3 款不同游戏", "玩过 3 款不同联机游戏", "collect", "common", "eye", "", { kind: "games_played_distinct", target: 3 }),
  def("try_5_games", "庄园漫游者", "在庄园内体验至少 5 款不同游戏", "玩过 5 款不同联机游戏", "collect", "uncommon", "eye", "", { kind: "games_played_distinct", target: 5 }),
  def("try_8_games", "全席巡礼", "在庄园内体验至少 8 款不同游戏", "玩过 8 款不同联机游戏", "collect", "rare", "eye", "", { kind: "games_played_distinct", target: 8 }),
  def("try_11_games", "十一宴全览", "玩遍庄园全部 11 款联机游戏", "11 款联机游戏均有对局记录", "collect", "epic", "crown", "", { kind: "games_played_distinct", target: 11 }),
  def("win_3_games", "三栖奇才", "在 3 款不同游戏中均取得过胜利", "3 款不同游戏各赢 ≥ 1 局", "collect", "common", "star", "", { kind: "games_won_distinct", target: 3 }),
  def("win_5_games", "五项全能", "在 5 款不同游戏中均取得过胜利", "5 款不同游戏各赢 ≥ 1 局", "collect", "uncommon", "star", "", { kind: "games_won_distinct", target: 5 }),
  def("win_9_games", "九艺精通", "在 9 款不同游戏中均取得过胜利", "9 款不同游戏各赢 ≥ 1 局", "collect", "epic", "crown", "", { kind: "games_won_distinct", target: 9 }),
  def("win_11_games", "庄园大满贯", "征服全部 11 款游戏，每款皆有胜绩", "全部 11 款游戏各赢 ≥ 1 局", "collect", "legendary", "crown", "", { kind: "games_won_distinct", target: 11 }),
  def("board_trio", "三棋会元", "五子棋、围棋、中国象棋三款棋类皆有胜绩", "三款棋类游戏各赢至少 1 局", "collect", "rare", "chess", "", { kind: "win_set", games: ["gomoku", "go", "chess"] }),
  def("party_all", "派对之王", "UNO、斗地主、飞行棋、你画我猜、行动代号全制霸", "五款牌类与派对游戏各赢至少 1 局", "collect", "epic", "card", "", { kind: "win_set", games: ["uno", "doudizhu", "ludo", "drawguess", "codenames"] }),
  def("arcade_trio", "街机三冠", "俄罗斯方块、贪吃蛇、桌面冰球全制霸", "三款街机竞技游戏各赢至少 1 局", "collect", "rare", "hockey", "", { kind: "win_set", games: ["tetris", "snake", "hockey"] }),
  def("elo_1050", "初露锋芒", "任意游戏 Elo 积分突破 1050 分", "任一项目积分 ≥ 1050", "collect", "common", "seal", "", { kind: "max_rating", target: 1050 }),
  def("elo_1100", "崭露头角", "任意游戏 Elo 积分突破 1100 分", "任一项目积分 ≥ 1100", "collect", "uncommon", "seal", "", { kind: "max_rating", target: 1100 }),
  def("elo_1200", "庄园高阶", "任意游戏 Elo 积分突破 1200 分", "任一项目积分 ≥ 1200", "collect", "rare", "star", "", { kind: "max_rating", target: 1200 }),
  def("elo_1350", "深渊领主", "任意游戏 Elo 积分突破 1350 分", "任一项目积分 ≥ 1350", "collect", "epic", "crown", "", { kind: "max_rating", target: 1350 }),
  def("elo_1500", "虚妄巅顶", "任意游戏 Elo 积分突破 1500 分，俯瞰众生", "任一项目积分 ≥ 1500", "collect", "legendary", "crown", "", { kind: "max_rating", target: 1500 }),
  def("elo_1700", "传世宗师", "任意游戏 Elo 积分突破 1700 分，载入史册", "任一项目积分 ≥ 1700", "collect", "legendary", "crown", "", { kind: "max_rating", target: 1700 }),
  def("ach_collect_10", "十印初成", "累计点亮 10 枚庄园成就徽章", "解锁任意 10 个成就", "collect", "common", "seal", "", { kind: "ach_count", target: 10 }),
  def("ach_collect_25", "二十五印", "累计点亮 25 枚庄园成就徽章", "解锁任意 25 个成就", "collect", "uncommon", "seal", "", { kind: "ach_count", target: 25 }),
  def("ach_collect_50", "半百典藏", "累计点亮 50 枚庄园成就徽章", "解锁任意 50 个成就", "collect", "rare", "star", "", { kind: "ach_count", target: 50 }),
  def("ach_collect_100", "百印大藏家", "累计点亮 100 枚庄园成就徽章", "解锁任意 100 个成就", "collect", "epic", "crown", "", { kind: "ach_count", target: 100 }),
  def("ach_collect_140", "欧利蒂丝传奇", "几乎囊括庄园全部荣光，点亮 140 枚徽章", "解锁任意 140 个成就", "collect", "legendary", "crown", "", { kind: "ach_count", target: 140 }),

  // ======================== 5. 推演秘卷（mind · 16 项，每日一题与残局推理） ========================
  def("daily_solve_1", "线索初解", "首次攻克「每日一题」精选残局", "每日一题：通关 1 次", "mind", "common", "eye", "", { kind: "daily_solves", target: 1 }),
  def("daily_solve_3", "抽丝剥茧", "累计攻克 3 道「每日一题」精选残局", "每日一题：累计通关 3 天", "mind", "uncommon", "eye", "", { kind: "daily_solves", target: 3 }),
  def("daily_solve_7", "一周推理", "累计攻克 7 道「每日一题」精选残局", "每日一题：累计通关 7 天", "mind", "rare", "eye", "", { kind: "daily_solves", target: 7 }),
  def("daily_solve_15", "案卷达人", "累计攻克 15 道「每日一题」精选残局", "每日一题：累计通关 15 天", "mind", "rare", "eye", "", { kind: "daily_solves", target: 15 }),
  def("daily_solve_30", "月度侦探", "累计攻克 30 道「每日一题」精选残局", "每日一题：累计通关 30 天", "mind", "epic", "crown", "", { kind: "daily_solves", target: 30 }),
  def("daily_solve_60", "全卷通览", "累计攻克 60 道每日一题，残局尽在掌握", "每日一题：累计通关 60 天", "mind", "legendary", "crown", "", { kind: "daily_solves", target: 60 }),
  def("daily_fast_15", "电光破局", "在 15 秒内一击攻克当日「每日一题」", "每日一题：解题用时 ≤ 15 秒", "mind", "rare", "hourglass", "", { kind: "daily_fast", maxMs: 15000 }),
  def("daily_fast_5", "一眼看穿", "在 5 秒内瞬间破解当日「每日一题」", "每日一题：解题用时 ≤ 5 秒", "mind", "epic", "hourglass", "", { kind: "daily_fast", maxMs: 5000 }),
  def("daily_streak_3", "三日全勤", "连续 3 天完成全部 3 项每日任务", "每日任务连续全勤 3 天", "mind", "uncommon", "candle", "", { kind: "daily_streak", target: 3 }),
  def("daily_streak_7", "七日守夜", "连续 7 天完成全部 3 项每日任务", "每日任务连续全勤 7 天", "mind", "rare", "candle", "", { kind: "daily_streak", target: 7 }),
  def("daily_streak_14", "半月长明", "连续 14 天完成全部 3 项每日任务", "每日任务连续全勤 14 天", "mind", "epic", "candle", "", { kind: "daily_streak", target: 14 }),
  def("daily_streak_30", "不熄烛火", "连续 30 天完成每日全勤，毅力惊人", "每日任务连续全勤 30 天", "mind", "legendary", "crown", "", { kind: "daily_streak", target: 30 }),
  def("daily_chess_1", "红帅秘谱", "在每日一题中成功破解 1 道中国象棋绝杀残局", "每日一题：通过 1 道象棋题", "mind", "common", "chess", "chess"),
  def("daily_go_1", "黑子死活", "在每日一题中成功破解 1 道 9 路围棋吃子题", "每日一题：通过 1 道围棋题", "mind", "common", "go", "go"),
  def("daily_tetris_1", "完美落槽", "在每日一题中成功破解 1 道俄罗斯方块消行题", "每日一题：通过 1 道方块题", "mind", "common", "tetris", "tetris"),
  def("daily_all_done_1", "今日圆满", "首次在单日内完成全部 3 项日常任务", "单日完成 3/3 每日任务", "mind", "common", "star", "", { kind: "daily_streak", target: 1 }),

  // ======================== 6. 庄园往来（social · 14 项） ========================
  def("cheer_sent_10", "应援达人", "观战时为他人送出 10 次热情应援", "累计送出 10 次观战应援", "social", "uncommon", "heart"),
  def("cheer_received_10", "应援满堂", "精彩发挥赢得观战席 10 次应援喝彩", "累计收到 10 次观战应援", "social", "uncommon", "heart"),
  def("cheer_sent_30", "暖场名士", "观战时累计送出 30 次应援喝彩", "累计送出 30 次观战应援", "social", "rare", "heart", "", { kind: "cheer_sent", target: 30 }),
  def("cheer_sent_100", "庄园啦啦长", "观战时累计送出 100 次应援，温暖全场", "累计送出 100 次观战应援", "social", "epic", "heart", "", { kind: "cheer_sent", target: 100 }),
  def("cheer_received_30", "全场焦点", "对局高光表现累计收获 30 次观战应援", "累计收到 30 次观战应援", "social", "rare", "star", "", { kind: "cheer_received", target: 30 }),
  def("cheer_received_100", "万众瞩目", "累计收获 100 次观战应援，名震庄园", "累计收到 100 次观战应援", "social", "legendary", "crown", "", { kind: "cheer_received", target: 100 }),
  def("friend_1", "结伴同行", "在庄园里结交你的第一位正式好友", "成功添加 1 位好友", "social", "common", "heart", "", { kind: "friends", target: 1 }),
  def("friend_5", "五湖四海", "在庄园里拥有 5 位志同道合的好友", "好友列表达到 5 人", "social", "uncommon", "heart", "", { kind: "friends", target: 5 }),
  def("friend_15", "高朋满座", "在庄园里拥有 15 位好友，邀约不绝", "好友列表达到 15 人", "social", "rare", "star", "", { kind: "friends", target: 15 }),
  def("friend_30", "庄园名流", "在庄园里拥有 30 位好友，人脉广博", "好友列表达到 30 人", "social", "epic", "crown", "", { kind: "friends", target: 30 }),
  def("board_post_1", "墨留鸿爪", "首次在他人的个人主页留言板留下暖语", "留言板发出 1 条留言", "social", "common", "brush", "", { kind: "board_posts", target: 1 }),
  def("board_post_10", "常客笔谈", "累计在庄园留言板写下 10 条留言", "留言板累计发出 10 条留言", "social", "uncommon", "brush", "", { kind: "board_posts", target: 10 }),
  def("challenge_win_1", "鸿雁传书", "在异步挑战书中首次赢下跨时空对局", "异步挑战书获胜 1 局", "social", "uncommon", "sword", "", { kind: "challenge_wins", target: 1 }),
  def("challenge_win_10", "千里决胜", "在异步挑战书中累计赢下 10 场慢棋决战", "异步挑战书累计获胜 10 局", "social", "epic", "crown", "", { kind: "challenge_wins", target: 10 }),

  // ======================== 7. 岁月印记（persist · 18 项） ========================
  def("games_100", "百战老将", "在庄园累计完成 100 场正式联机对局", "全站累计完成 100 局", "persist", "rare", "seal", "", { kind: "total_games", target: 100 }),
  def("active_5_of_7", "常驻旅人", "近 7 天内有 5 天来到庄园对弈", "7 天内至少 5 天有对局记录", "persist", "uncommon", "candle"),
  def("four_in_day", "四艺同辉", "同一天内体验了 4 款不同联机游戏", "单日内玩过 4 款不同游戏", "persist", "uncommon", "star"),
  def("doudizhu_farmer_win", "翻身农奴", "在斗地主里以农民身份累计获胜 10 次", "斗地主：以农民身份赢下 10 局", "persist", "rare", "card", "doudizhu"),
  def("games_5", "渐入佳境", "全站累计完成 5 场联机对局", "全站累计完成 5 局", "persist", "common", "hourglass", "", { kind: "total_games", target: 5 }),
  def("games_15", "常客初成", "全站累计完成 15 场联机对局", "全站累计完成 15 局", "persist", "common", "hourglass", "", { kind: "total_games", target: 15 }),
  def("games_30", "三十而立", "全站累计完成 30 场联机对局", "全站累计完成 30 局", "persist", "uncommon", "hourglass", "", { kind: "total_games", target: 30 }),
  def("games_50", "半百征途", "全站累计完成 50 场联机对局", "全站累计完成 50 局", "persist", "uncommon", "hourglass", "", { kind: "total_games", target: 50 }),
  def("games_200", "二百鏖战", "全站累计完成 200 场联机对局", "全站累计完成 200 局", "persist", "epic", "seal", "", { kind: "total_games", target: 200 }),
  def("games_500", "五百战纪", "全站累计完成 500 场联机对局，历战无数", "全站累计完成 500 局", "persist", "epic", "crown", "", { kind: "total_games", target: 500 }),
  def("games_1000", "千局不朽", "全站累计完成 1000 场联机对局，永恒见证", "全站累计完成 1000 局", "persist", "legendary", "crown", "", { kind: "total_games", target: 1000 }),
  def("wins_5", "五胜小成", "全站累计赢下 5 场联机胜利", "全站累计获胜 5 局", "persist", "common", "star", "", { kind: "total_wins", target: 5 }),
  def("wins_15", "十五捷报", "全站累计赢下 15 场联机胜利", "全站累计获胜 15 局", "persist", "uncommon", "star", "", { kind: "total_wins", target: 15 }),
  def("wins_30", "三十凯旋", "全站累计赢下 30 场联机胜利", "全站累计获胜 30 局", "persist", "uncommon", "star", "", { kind: "total_wins", target: 30 }),
  def("wins_50", "五十胜冠", "全站累计赢下 50 场联机胜利", "全站累计获胜 50 局", "persist", "rare", "star", "", { kind: "total_wins", target: 50 }),
  def("wins_100", "百胜将军", "全站累计赢下 100 场联机胜利", "全站累计获胜 100 局", "persist", "epic", "crown", "", { kind: "total_wins", target: 100 }),
  def("wins_250", "二百五十胜", "全站累计赢下 250 场联机胜利，威震八方", "全站累计获胜 250 局", "persist", "epic", "crown", "", { kind: "total_wins", target: 250 }),
  def("wins_500", "五百胜神话", "全站累计赢下 500 场联机胜利，无双传奇", "全站累计获胜 500 局", "persist", "legendary", "crown", "", { kind: "total_wins", target: 500 }),

  // ======================== 8. 黑白棋与庄园排雷新篇（8 项） ========================
  def("reversi_win_1", "黑白初翻", "在黑白棋联机对弈中首次逆转取胜", "黑白棋：赢下 1 局", "first", "common", "go", "reversi"),
  def("reversi_flip_8", "横扫千军", "在黑白棋中单手一次翻转至少 8 枚对手棋子", "黑白棋：单手翻子 ≥ 8 枚", "limit", "rare", "sword", "reversi"),
  def("reversi_corner_4", "四角镇盘", "在黑白棋终局时独占棋盘全部 4 个角位并获胜", "黑白棋：独占四角获胜", "mastery", "epic", "crown", "reversi"),
  def("reversi_shutout", "乾坤清场", "在黑白棋中净胜对手 ≥ 30 子或清盘获胜", "黑白棋：净胜 ≥ 30 子或清盘", "mastery", "legendary", "seal", "reversi"),
  def("mines_win_1", "排雷新锐", "在庄园排雷竞速中首次拔得头筹", "庄园排雷：获得 1 次第一名", "first", "common", "eye", "mines"),
  def("mines_flawless", "无伤拆弹", "在庄园排雷中 3 枚护盾完好无损地率先清空安全区", "庄园排雷：满护盾完赛夺冠", "limit", "rare", "star", "mines"),
  def("mines_speed_60", "电光雷手", "在 60 秒内完成庄园排雷安全区全清并夺冠", "庄园排雷：≤ 60 秒完赛夺冠", "limit", "epic", "hourglass", "mines"),
  def("mines_master_win", "深渊排雷师", "在 14×14 大师难度庄园排雷中完赛夺冠", "庄园排雷：大师难度完赛夺冠", "mastery", "legendary", "crown", "mines"),

  // ======================== 9. 海战、十三骰与秘石新篇（12 项） ========================
  def("battleship_win_1", "破浪初航", "在海战奇谋联机海战中首次全歼敌方舰队", "海战奇谋：赢下 1 局", "first", "common", "sword", "battleship"),
  def("battleship_streak_4", "连发齐射", "在海战奇谋中连续精准命中至少 4 发炮弹", "海战奇谋：单局连中 ≥ 4 发", "limit", "rare", "star", "battleship"),
  def("battleship_flawless", "铁壁舰队", "在海战奇谋中损失不超过 1 艘舰船并赢得胜利", "海战奇谋：最多沉 1 舰获胜", "mastery", "epic", "seal", "battleship"),
  def("battleship_fast_sink", "深海猎手", "在海战奇谋中仅用不超过 28 发炮弹击沉敌方全部 5 艘舰船", "海战奇谋：≤ 28 炮全歼敌舰", "mastery", "legendary", "crown", "battleship"),

  def("yahtzee_win_1", "象牙初掷", "在庄园十三骰中首次夺得全场第一名", "庄园十三骰：获得 1 次第一名", "first", "common", "dice", "yahtzee"),
  def("yahtzee_five_kind", "五星同辉", "在庄园十三骰中掷出 5 颗同点斩获【五连星】50 分", "庄园十三骰：达成五连星 50 分", "limit", "rare", "star", "yahtzee"),
  def("yahtzee_upper_bonus", "上区满额", "在庄园十三骰中达成上区达标奖励并收官", "庄园十三骰：解锁上区额外奖励", "mind", "uncommon", "seal", "yahtzee"),
  def("yahtzee_score_250", "骰盘宗师", "在单局庄园十三骰中斩获 250 分以上高分", "庄园十三骰：单局总分 ≥ 250", "mastery", "legendary", "crown", "yahtzee"),

  def("match3_win_1", "秘石初耀", "在秘石连消对决中首次斩获第一名", "秘石连消：获得 1 次第一名", "first", "common", "star", "match3"),
  def("match3_chain_4", "四重共鸣", "在秘石连消中单次交换触发至少 4× 连锁消除", "秘石连消：单步触发 ≥ 4× 连锁", "limit", "rare", "sword", "match3"),
  def("match3_prism", "棱镜耀世", "在秘石连消中合成并引爆一枚【棱镜秘石】清屏同色", "秘石连消：触发 1 次棱镜秘石", "limit", "epic", "eye", "match3"),
  def("match3_score_3000", "晶核霸主", "在单局秘石连消中轰出 3,000 分以上的超高战绩", "秘石连消：单局得分 ≥ 3000", "mastery", "legendary", "crown", "match3")
];

export const ACHIEVEMENTS = LIST;

// 庄园阅历等级与称号（按成就总阅历点计算，仿第五人格阅历体系）
export const MANOR_RANKS = [
  { minPts: 0, lv: 1, title: "庄园初访客" },
  { minPts: 40, lv: 2, title: "烛光见习生" },
  { minPts: 100, lv: 3, title: "手记记录者" },
  { minPts: 200, lv: 4, title: "雾都对弈人" },
  { minPts: 360, lv: 5, title: "推理之径行者" },
  { minPts: 580, lv: 6, title: "古铜印鉴师" },
  { minPts: 880, lv: 7, title: "奇珍收藏家" },
  { minPts: 1300, lv: 8, title: "绯红火漆官" },
  { minPts: 1900, lv: 9, title: "稀世大侦探" },
  { minPts: 2700, lv: 10, title: "深渊博弈大师" },
  { minPts: 3800, lv: 11, title: "欧利蒂丝传奇" },
  { minPts: 5200, lv: 12, title: "虚妄杰作之主" }
];

export function manorRankFor(points) {
  const pts = Math.max(0, Number(points) || 0);
  let cur = MANOR_RANKS[0];
  let next = MANOR_RANKS[1] || null;
  for (let i = 0; i < MANOR_RANKS.length; i++) {
    if (pts >= MANOR_RANKS[i].minPts) {
      cur = MANOR_RANKS[i];
      next = MANOR_RANKS[i + 1] || null;
    }
  }
  return {
    level: cur.lv,
    title: cur.title,
    points: pts,
    nextPoints: next ? next.minPts : cur.minPts,
    nextTitle: next ? next.title : ""
  };
}
