// T1 全站成就系统：成就定义（配置即代码）+ 服务端判定 + 查询 API。
//
// 铁律：
//  - 成就只在服务端权威路径（已有结算点与 T0 事件点）判定，前端不上报、不判定，防伪造。
//  - 成就只写 user_achievements / achievement_progress 两张独立表，
//    绝不写 game_stats，绝不影响主积分与排行榜。
//  - 解锁用 INSERT OR IGNORE + 主键 (user_id, ach_key)：重复触发不会重复解锁。
//  - 写入失败只记日志，不影响对局（调用方用 ctx.waitUntil 包起来，不阻塞回合）。
import { getCurrentUser } from "./auth.js";
import { json } from "./http.js";
import { isBotPid } from "./ai-bot.js";
import { dayKey } from "./rating.js";

// ===== 判定阈值（全部服务端权威） =====
export const QUICK_WIN_MS = 10 * 1000;      // 读秒反杀：制胜一步用时 < 10 秒（服务端 elapsed）
export const COMEBACK_DEFICIT = 3;          // 逆转胜：曾落后 ≥ 3 个单位
export const CAPTURES_IN_GAME = 3;          // 一局吃子 3 次
export const BOT_STREAK_TARGET = 10;        // 人机连胜 10 局
export const TOTAL_GAMES_TARGET = 100;      // 累计 100 局
export const ACTIVE_DAYS_WINDOW = 7;        // 7 天内
export const ACTIVE_DAYS_TARGET = 5;        // 活跃 5 天
export const CHEER_TARGET = 10;             // 应援成就：送出 / 收到 10 次（T4 应援事件）
const GAMES_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;   // 跨局统计只看最近 30 天
const GAMES_LOOKBACK_LIMIT = 500;                      // 且最多取 500 行，避免全表扫描

// ===== 分类 =====
export const CATEGORIES = [
  { key: "first", label: "首尝" },
  { key: "limit", label: "极限" },
  { key: "collect", label: "收藏" },
  { key: "social", label: "社交" },
  { key: "persist", label: "坚持" }
];
const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.label]));

// ===== 稀有度：按"已解锁人数 / 全站用户数"分档 =====
export const RARITY_TIERS = [
  { key: "common", label: "常见", min: 0.5 },
  { key: "uncommon", label: "少见", min: 0.2 },
  { key: "rare", label: "稀有", min: 0.05 },
  { key: "epic", label: "史诗", min: 0.01 },
  { key: "legendary", label: "传说", min: 0 }
];

export function rarityOf(unlockedCount, totalUsers) {
  const total = Number(totalUsers) || 0;
  const ratio = total > 0 ? (Number(unlockedCount) || 0) / total : 0;
  return RARITY_TIERS.find((t) => ratio >= t.min) || RARITY_TIERS[RARITY_TIERS.length - 1];
}

// ===== 19 个成就定义（内联 SVG 徽章，不引任何外部素材） =====
// 全部 19 个都有服务端判定路径：P2 交付 17 个，P6/T4 完成后回补了 2 个应援成就（见 judgeCheer）。
export const ACHIEVEMENTS = [
  // ---------- 首尝类（5 个） ----------
  {
    key: "first_capture",
    name: "初次逮住",
    desc: "在老北京飞行棋里第一次把对手的大运送回营地",
    hint: "飞行棋：踩到对手停在航路上的大运",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="24" cy="24" r="22" fill="#b51f2e"/><circle cx="24" cy="24" r="14" fill="none" stroke="#fff" stroke-width="3"/><circle cx="24" cy="24" r="5" fill="#ffd54a"/></svg>'
  },
  {
    key: "first_go_capture",
    name: "初次提子",
    desc: "在围棋里第一次把对方的子提走",
    hint: "围棋：把对方的子围到没有气",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#1f8a5b"/><path d="M16 2v44M32 2v44M2 16h44M2 32h44" stroke="#0d5c3c" stroke-width="2"/><circle cx="24" cy="24" r="8" fill="#111"/><circle cx="21" cy="21" r="2.5" fill="#fff" opacity=".7"/></svg>'
  },
  {
    key: "first_uno_call",
    name: "UNO 喊出口",
    desc: "在 UNO 里第一次只剩一张牌时喊出 UNO",
    hint: "UNO：手牌剩 1 张时点「喊 UNO」",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#1f5eb5"/><rect x="9" y="14" width="30" height="20" rx="4" fill="#fff"/><text x="24" y="29" text-anchor="middle" font-size="12" font-weight="700" font-family="sans-serif" fill="#b51f2e">UNO</text></svg>'
  },
  {
    key: "first_home",
    name: "初进地道",
    desc: "在老北京飞行棋里第一次把大运送进地道",
    hint: "飞行棋：把一枚大运走到终点",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#7b3fb5"/><path d="M12 38V22a12 12 0 0 1 24 0v16z" fill="#2a0f47"/><path d="M17 38V23a7 7 0 0 1 14 0v15z" fill="#ffd54a"/></svg>'
  },
  {
    key: "first_five",
    name: "五子连珠",
    desc: "在五子棋里第一次连成五子取胜",
    hint: "五子棋：横竖斜任意方向连成五子",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#1f2937"/><g fill="#fff"><circle cx="9" cy="24" r="3.5"/><circle cx="16.5" cy="24" r="3.5"/><circle cx="24" cy="24" r="3.5"/><circle cx="31.5" cy="24" r="3.5"/><circle cx="39" cy="24" r="3.5"/></g></svg>'
  },

  // ---------- 极限类（4 个） ----------
  {
    key: "six_streak_3",
    name: "骰神附体",
    desc: "连掷三个 6 —— 这手气，认了",
    hint: "飞行棋：同一回合连掷三个 6",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#e08a1e"/><rect x="13" y="13" width="22" height="22" rx="4" fill="#fff"/><g fill="#1f2937"><circle cx="18" cy="18" r="2"/><circle cx="30" cy="18" r="2"/><circle cx="18" cy="24" r="2"/><circle cx="30" cy="24" r="2"/><circle cx="18" cy="30" r="2"/><circle cx="30" cy="30" r="2"/></g><path d="M38 6l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="#fff"/></svg>'
  },
  {
    key: "capture_3_in_game",
    name: "三连逮",
    desc: "同一局飞行棋里逮住对手 3 次",
    hint: "飞行棋：一局之内吃子 3 次",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#8f1623"/><g stroke="#ffd54a" stroke-width="4" stroke-linecap="round"><path d="M12 12l8 8M20 12l-8 8"/><path d="M28 12l8 8M36 12l-8 8"/><path d="M20 28l8 8M28 28l-8 8"/></g></svg>'
  },
  {
    key: "quick_win",
    name: "读秒反杀",
    desc: "制胜那一步只用了不到 10 秒",
    hint: "五子棋 / 围棋：制胜一步用时 < 10 秒（服务端计时）",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><circle cx="24" cy="26" r="22" fill="#0f766e"/><circle cx="24" cy="26" r="14" fill="#fff"/><path d="M24 26V16" stroke="#0f766e" stroke-width="3" stroke-linecap="round"/><path d="M24 26l7 5" stroke="#b51f2e" stroke-width="3" stroke-linecap="round"/><rect x="21" y="4" width="6" height="5" rx="2" fill="#fff"/></svg>'
  },
  {
    key: "comeback_win",
    name: "逆转胜",
    desc: "落后 3 个单位以上，照样翻盘取胜",
    hint: "落后 3 个单位以上后赢下这一局（各游戏的单位见个人主页提示）",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#4338ca"/><path d="M10 34c6-2 10-8 14-14s8-10 14-10" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/><path d="M30 6h10v10z" fill="#ffd54a"/></svg>'
  },

  // ---------- 收藏类（3 个） ----------
  {
    key: "win_all_four",
    name: "七款全胜",
    desc: "五子棋、围棋、UNO、飞行棋、中国象棋、俄罗斯方块、斗地主各赢过一局",
    hint: "七款游戏各赢一局",
    category: "collect",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#111827"/><rect x="9" y="9" width="13" height="13" rx="3" fill="#7b3fb5"/><rect x="26" y="9" width="13" height="13" rx="3" fill="#1f5eb5"/><rect x="9" y="26" width="13" height="13" rx="3" fill="#1f8a5b"/><rect x="26" y="26" width="13" height="13" rx="3" fill="#b51f2e"/><circle cx="24" cy="24" r="5" fill="#ffd54a"/></svg>'
  },
  {
    key: "first_taste_all",
    name: "首尝全收",
    desc: "把 5 个「首尝」成就全部收齐",
    hint: "集齐全部 5 个首尝类成就",
    category: "collect",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#b45309"/><g fill="#ffd54a"><circle cx="24" cy="11" r="4"/><circle cx="36" cy="19" r="4"/><circle cx="32" cy="34" r="4"/><circle cx="16" cy="34" r="4"/><circle cx="12" cy="19" r="4"/></g><circle cx="24" cy="24" r="4" fill="#fff"/></svg>'
  },
  {
    key: "four_in_day",
    name: "一日四局",
    desc: "同一天内打过四款不同的游戏（任意四款都算）",
    hint: "同一天内打过四款不同的游戏：五子棋、围棋、UNO、飞行棋、中国象棋、你画我猜、俄罗斯方块、斗地主里任意四款",
    category: "collect",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#0369a1"/><rect x="9" y="12" width="30" height="26" rx="4" fill="#fff"/><rect x="9" y="12" width="30" height="7" rx="3" fill="#bae6fd"/><g fill="#0369a1"><circle cx="17" cy="27" r="2.5"/><circle cx="24" cy="27" r="2.5"/><circle cx="31" cy="27" r="2.5"/><circle cx="24" cy="33" r="2.5"/></g></svg>'
  },

  // ---------- 社交类（3 个） ----------
  {
    key: "bot_streak_10",
    name: "人机十连胜",
    desc: "对电脑连续赢下 10 局",
    hint: "含电脑的对局连胜 10 局（中间输一场就重新数）",
    category: "social",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#374151"/><rect x="12" y="14" width="24" height="20" rx="5" fill="#e5e7eb"/><circle cx="19" cy="23" r="3" fill="#374151"/><circle cx="29" cy="23" r="3" fill="#374151"/><rect x="18" y="28" width="12" height="3" rx="1.5" fill="#374151"/><path d="M24 8v6" stroke="#e5e7eb" stroke-width="3" stroke-linecap="round"/><text x="24" y="45" text-anchor="middle" font-size="9" font-weight="700" font-family="sans-serif" fill="#ffd54a">10</text></svg>'
  },
  {
    key: "cheer_received_10",
    name: "应援满堂",
    desc: "收到 10 次观战应援",
    hint: "对局中收到观战者 10 次应援（观战者点应援按钮或用快捷语面板发言都算）",
    category: "social",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#9d174d"/><path d="M24 38s-11-7-11-15a6 6 0 0 1 11-3 6 6 0 0 1 11 3c0 8-11 15-11 15z" fill="#fff"/><text x="24" y="30" text-anchor="middle" font-size="10" font-weight="700" font-family="sans-serif" fill="#9d174d">10</text></svg>'
  },
  {
    key: "cheer_sent_10",
    name: "应援达人",
    desc: "送出 10 次观战应援",
    hint: "观战时送出 10 次应援（大事件应援按钮或快捷语面板都算）",
    category: "social",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#9d174d"/><path d="M10 20h8l12-8v24l-12-8h-8z" fill="#fff"/><path d="M34 18a8 8 0 0 1 0 12" fill="none" stroke="#ffd54a" stroke-width="3" stroke-linecap="round"/><text x="24" y="45" text-anchor="middle" font-size="9" font-weight="700" font-family="sans-serif" fill="#ffd54a">10</text></svg>'
  },

  // ---------- 坚持 / 趣味类（4 个） ----------
  {
    key: "active_5_of_7",
    name: "七日五练",
    desc: "7 天里有 5 天都在对局",
    hint: "7 天内至少 5 天有对局记录",
    category: "persist",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#15803d"/><g fill="#fff"><rect x="8" y="26" width="4" height="12" rx="1.5"/><rect x="14" y="20" width="4" height="18" rx="1.5"/><rect x="20" y="24" width="4" height="14" rx="1.5"/><rect x="26" y="16" width="4" height="22" rx="1.5"/><rect x="32" y="22" width="4" height="16" rx="1.5"/></g><rect x="38" y="30" width="4" height="8" rx="1.5" fill="#bbf7d0" opacity=".55"/></svg>'
  },
  {
    key: "games_100",
    name: "百局老手",
    desc: "累计打完 100 局对局",
    hint: "累计完成 100 局对局",
    category: "persist",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#1e293b"/><text x="24" y="30" text-anchor="middle" font-size="14" font-weight="700" font-family="sans-serif" fill="#ffd54a">100</text></svg>'
  },
  {
    key: "caught_uno_win",
    name: "知耻后勇",
    desc: "被抓 UNO 罚摸之后，仍然赢下这一局",
    hint: "UNO：被抓 UNO 之后赢下这一局",
    category: "persist",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#7c2d12"/><rect x="12" y="16" width="24" height="22" rx="4" fill="#fff"/><path d="M12 16l4-8 8 6 8-6 4 8z" fill="#ffd54a"/><path d="M18 26h12M18 31h8" stroke="#7c2d12" stroke-width="3" stroke-linecap="round"/></svg>'
  },
  {
    key: "ludo_untouchable",
    name: "全程无伤",
    desc: "飞行棋起飞后一枚都没被吃过，最终夺冠",
    hint: "飞行棋：夺冠且全程没被对手吃子",
    category: "persist",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#0e7490"/><path d="M24 8l14 5v11c0 9-6 14-14 16-8-2-14-7-14-16V13z" fill="#fff"/><path d="M18 24l5 5 8-9" fill="none" stroke="#0e7490" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  },

  // ---------- 俄罗斯方块（第七款，4 个，全部服务端可判）----------
  {
    key: "tetris_quad",
    name: "一杆清台",
    desc: "在俄罗斯方块对战里单局打出一次四消",
    hint: "俄罗斯方块：用 I 块一次消掉 4 行",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#1d4ed8"/><g fill="#fff"><rect x="8" y="8" width="32" height="5" rx="1.5"/><rect x="8" y="16" width="32" height="5" rx="1.5"/><rect x="8" y="24" width="32" height="5" rx="1.5"/><rect x="8" y="32" width="32" height="5" rx="1.5"/></g><rect x="21" y="6" width="6" height="36" rx="2" fill="#ffd54a"/></svg>'
  },
  {
    key: "tetris_pc",
    name: "片甲不留",
    desc: "在俄罗斯方块对战里单局打出一次全消",
    hint: "俄罗斯方块：消行后整个盘面被清空",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#0f766e"/><path d="M12 24l8 8 16-16" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="38" cy="10" r="3" fill="#ffd54a"/></svg>'
  },
  {
    key: "tetris_combo8",
    name: "八连不断",
    desc: "在俄罗斯方块对战里单局达成 8 连击",
    hint: "俄罗斯方块：连续 8 次锁定都消行",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#b45309"/><text x="24" y="31" text-anchor="middle" font-size="18" font-weight="700" font-family="sans-serif" fill="#ffd54a">8</text><path d="M10 38h28" stroke="#fff" stroke-width="3" stroke-linecap="round"/></svg>'
  },
  {
    key: "tetris_ko_win",
    name: "顶到天",
    desc: "在俄罗斯方块对战里以顶出对手的方式取胜",
    hint: "俄罗斯方块：把对手的出生位堵死（不是超时判胜）",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#991b1b"/><path d="M24 40V12M14 22l10-10 10 10" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  },

  // ---------- 斗地主（第八款，4 个，全部服务端可判）----------
  {
    key: "doudizhu_first_win",
    name: "首局开张",
    desc: "在斗地主里第一次获胜（地主或农民都算）",
    hint: "斗地主：赢下任意一局",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#15803d"/><rect x="10" y="8" width="14" height="20" rx="3" fill="#fff"/><rect x="24" y="12" width="14" height="20" rx="3" fill="#fff" opacity=".85"/><path d="M17 18l2 2 3-4" fill="none" stroke="#15803d" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  },
  {
    key: "doudizhu_bomb_win",
    name: "一炸封喉",
    desc: "在斗地主里用炸弹（或王炸）作为最后一手取胜",
    hint: "斗地主：最后一手出的是炸弹或王炸并赢下这一局",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#b91c1c"/><circle cx="24" cy="27" r="11" fill="#fff"/><path d="M24 16v-6M24 10l3-3" stroke="#ffd54a" stroke-width="3" stroke-linecap="round"/></svg>'
  },
  {
    key: "doudizhu_spring",
    name: "满园春色",
    desc: "在斗地主里打出一次春天（地主全程农民一张牌都没出）",
    hint: "斗地主：当地主并且两个农民一张牌都没出过就赢",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#0f766e"/><path d="M24 38s-11-7-11-15a6 6 0 0 1 11-3 6 6 0 0 1 11 3c0 8-11 15-11 15z" fill="#fff"/><circle cx="24" cy="22" r="3" fill="#ffd54a"/></svg>'
  },
  {
    key: "doudizhu_farmer_win",
    name: "翻身农奴",
    desc: "在斗地主里以农民身份获胜 10 次",
    hint: "斗地主：以农民身份赢下 10 局",
    category: "persist",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#7c2d12"/><path d="M10 30h28l-3-14H13z" fill="#fff"/><path d="M17 16c0-4 3-6 7-6s7 2 7 6" fill="none" stroke="#ffd54a" stroke-width="3" stroke-linecap="round"/><text x="24" y="27" text-anchor="middle" font-size="9" font-weight="700" font-family="sans-serif" fill="#7c2d12">10</text></svg>'
  },

  // ---------- 贪吃蛇（第九款，3 个，全部服务端可判）----------
  {
    key: "snake_len20",
    name: "二十节长蛇",
    desc: "在贪吃蛇里单局长度达到 20",
    hint: "贪吃蛇：一条蛇的长度到 20",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#166534"/><path d="M8 34h8v-8h8v-8h8v-8h8" fill="none" stroke="#fff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="40" cy="10" r="3" fill="#ffd54a"/></svg>'
  },
  {
    key: "snake_gold5",
    name: "金食收割机",
    desc: "在贪吃蛇里单局吃到 5 个金色食物",
    hint: "贪吃蛇：一局之内吃满 5 个金色食物",
    category: "limit",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#a16207"/><circle cx="24" cy="24" r="10" fill="#ffd54a"/><text x="24" y="29" text-anchor="middle" font-size="12" font-weight="700" font-family="sans-serif" fill="#a16207">5</text></svg>'
  },
  {
    key: "snake_last",
    name: "满座吃鸡",
    desc: "12 人满房的贪吃蛇里存活到最后",
    hint: "贪吃蛇：12 个座位全满（可含电脑）并活到最后",
    category: "first",
    svg: '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect x="2" y="2" width="44" height="44" rx="8" fill="#1d4ed8"/><path d="M12 30c4-10 8-14 12-14s8 4 12 14" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/><circle cx="24" cy="14" r="4" fill="#ffd54a"/></svg>'
  }
];

export const ACHIEVEMENT_MAP = new Map(ACHIEVEMENTS.map((a) => [a.key, a]));

// 首尝类 5 个 key：集齐后解锁「首尝全收」
export const FIRST_TASTE_KEYS = [
  "first_capture", "first_go_capture", "first_uno_call", "first_home", "first_five"
];

// 跨局进度 key
// 决策（写进 newgames-log.md）：把 chess 加进 WIN_PROGRESS，「四款全胜」升级为「五款全胜」。
// 理由：象棋是第五款正式游戏，不计入会让"全胜"名不副实；已解锁的老用户不受影响（解锁幂等），
// 未解锁者的门槛从四款提高到五款。成就 key 保持 win_all_four 不变（幂等 + 老数据兼容），
// 名称 / 描述 / 提示已同步改成"五款"。
// 决策（第六款你画我猜 drawguess）：**不**加进 WIN_PROGRESS，「五款全胜」口径保持不变。
// 理由：画猜的"赢"是回合积分第一（多人、可能并列），与对弈类"击败对手"的胜利语义不同；
// 且画猜的结算点在阶段 D 才落地。成就名 / 描述 / 提示与实际口径一致，无需改动。
// 决策（第七款俄罗斯方块 tetris）：加进 WIN_PROGRESS，「五款全胜」升级为「六款全胜」。
// 理由：俄罗斯方块是 1v1 零和对战，"赢"的语义与五子棋 / 象棋一致。key 仍保持 win_all_four 不变。
// 决策（第八款斗地主 doudizhu）：加进 WIN_PROGRESS，「六款全胜」升级为「七款全胜」。
// 理由：斗地主是 1v2 对战，"赢"（地主赢或农民赢）语义明确。key 仍保持 win_all_four 不变。
// 第九款贪吃蛇**不**加：12 人大乱斗的"赢"与两方对弈语义不同（与画猜同理）。
const WIN_PROGRESS = {
  gomoku: "win_gomoku",
  go: "win_go",
  uno: "win_uno",
  ludo: "win_ludo",
  chess: "win_chess",
  tetris: "win_tetris",
  doudizhu: "win_doudizhu"
};
const BOT_STREAK_KEY = "bot_streak";
const FARMER_WIN_KEY = "doudizhu_farmer_win";
export const FARMER_WIN_TARGET = 10;   // 以农民身份获胜 10 次

// 幂等解锁：主键 (user_id, ach_key) + INSERT OR IGNORE，重复触发不会写第二行
export const UNLOCK_SQL = `INSERT OR IGNORE INTO user_achievements
  (user_id, ach_key, unlocked_at, game_id) VALUES (?, ?, ?, ?)`;

async function maybeFirstTasteAll(db, userId, now, gameId) {
  const ph = FIRST_TASTE_KEYS.map(() => "?").join(",");
  const row = await db.prepare(
    `SELECT COUNT(*) AS n FROM user_achievements WHERE user_id = ? AND ach_key IN (${ph})`
  ).bind(userId, ...FIRST_TASTE_KEYS).first();
  if (Number(row && row.n) >= FIRST_TASTE_KEYS.length) {
    await db.prepare(UNLOCK_SQL).bind(userId, "first_taste_all", now, String(gameId || "")).run();
  }
}

// 解锁一批成就：只写独立表；失败只记日志，绝不影响对局
export async function unlockAchievements(env, userId, keys, gameId = "") {
  const db = env && env.DB;
  const uid = String(userId || "");
  if (!db || !uid || isBotPid(uid)) return [];
  const list = [...new Set((keys || [])
    .map((k) => String(k || ""))
    .filter((k) => ACHIEVEMENT_MAP.has(k)))];
  if (!list.length) return [];
  const now = Date.now();
  const unlocked = [];
  try {
    for (const key of list) {
      const res = await db.prepare(UNLOCK_SQL).bind(uid, key, now, String(gameId || "")).run();
      const changes = Number(res && res.meta && res.meta.changes);
      if (changes > 0) unlocked.push(key);
    }
    if (list.some((k) => FIRST_TASTE_KEYS.includes(k))) {
      await maybeFirstTasteAll(db, uid, now, gameId);
    }
  } catch (e) {
    console.error("[achievements] 解锁失败", uid, list.join(","), (e && e.message) || e);
  }
  return unlocked;
}

async function readProgress(db, userId, key) {
  const row = await db.prepare(
    "SELECT value FROM achievement_progress WHERE user_id = ? AND ach_key = ?"
  ).bind(userId, key).first();
  return Number(row && row.value) || 0;
}

async function setProgress(db, userId, key, value, now) {
  await db.prepare(
    `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, ach_key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(userId, key, value, now).run();
}

async function bumpProgress(db, userId, key, now) {
  await db.prepare(
    `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
     ON CONFLICT(user_id, ach_key) DO UPDATE SET value = achievement_progress.value + 1, updated_at = excluded.updated_at`
  ).bind(userId, key, now).run();
}

// 结算点统一判定：info = { game, gameId, hasBot, players: [{ userId, won, quickMs, deficit, extra }] }
// quickMs < 0 表示这局没有服务端逐手计时（UNO / 飞行棋），不参与「读秒反杀」判定。
export async function judgeSettle(env, info) {
  const db = env && env.DB;
  if (!db || !info || !Array.isArray(info.players)) return;
  const game = String(info.game || "");
  const gameId = String(info.gameId || "");
  const now = Date.now();
  for (const p of info.players) {
    const userId = String((p && p.userId) || "");
    if (!userId || isBotPid(userId)) continue;
    const keys = [];
    try {
      const won = !!p.won;
      const quickMs = Number(p.quickMs);
      const deficit = Number(p.deficit) || 0;
      // doudizhu_farmer_win 是跨局计数成就：不在这里直接解锁，交给下面的计数逻辑
      for (const k of (Array.isArray(p.extra) ? p.extra : [])) {
        if (k !== FARMER_WIN_KEY) keys.push(k);
      }
      if (won && Number.isFinite(quickMs) && quickMs >= 0 && quickMs < QUICK_WIN_MS) keys.push("quick_win");
      if (won && deficit >= COMEBACK_DEFICIT) keys.push("comeback_win");

      // 七款各赢一局：先落"赢过"标记，七款都赢过才解锁（成就 key 仍是 win_all_four）
      const winKey = WIN_PROGRESS[game];
      if (winKey) {
        if (won) await setProgress(db, userId, winKey, 1, now);
        const flags = [];
        for (const k of Object.values(WIN_PROGRESS)) flags.push(await readProgress(db, userId, k));
        if (flags.every((v) => v >= 1)) keys.push("win_all_four");
      }

      // 斗地主：以农民身份获胜 10 次（跨局计数；地主胜不计、农民输不清零）
      if (game === "doudizhu" && won && (p.extra || []).includes(FARMER_WIN_KEY)) {
        await bumpProgress(db, userId, FARMER_WIN_KEY, now);
        if (await readProgress(db, userId, FARMER_WIN_KEY) >= FARMER_WIN_TARGET) keys.push(FARMER_WIN_KEY);
      }

      // 人机连胜：只统计含电脑的对局；赢了 +1，输了清零，纯真人对局不计入也不清零
      if (info.hasBot) {
        if (won) {
          await bumpProgress(db, userId, BOT_STREAK_KEY, now);
          if (await readProgress(db, userId, BOT_STREAK_KEY) >= BOT_STREAK_TARGET) keys.push("bot_streak_10");
        } else {
          await setProgress(db, userId, BOT_STREAK_KEY, 0, now);
        }
      }

      // 累计 100 局：只读 game_stats（不写），不影响主积分
      const total = await db.prepare(
        "SELECT COALESCE(SUM(wins + losses + draws), 0) AS n FROM game_stats WHERE user_id = ?"
      ).bind(userId).first();
      if (Number(total && total.n) >= TOTAL_GAMES_TARGET) keys.push("games_100");

      // 7 天内活跃 5 天 / 同一天四款各打一局：读 games 的参与记录（带时间窗口与上限）
      const { results } = await db.prepare(
        `SELECT game, played_at FROM games
          WHERE played_at >= ?
            AND (black_user_id = ? OR white_user_id = ? OR instr(players_json, '"' || ? || '"') > 0)
          ORDER BY played_at DESC LIMIT ?`
      ).bind(now - GAMES_LOOKBACK_MS, userId, userId, userId, GAMES_LOOKBACK_LIMIT).all();
      const days = new Map();
      for (const r of results || []) {
        const d = dayKey(Number(r.played_at) || 0);
        if (!days.has(d)) days.set(d, new Set());
        days.get(d).add(String(r.game || ""));
      }
      const since = dayKey(now - (ACTIVE_DAYS_WINDOW - 1) * 24 * 60 * 60 * 1000);
      let activeDays = 0;
      for (const d of days.keys()) if (d >= since) activeDays++;
      if (activeDays >= ACTIVE_DAYS_TARGET) keys.push("active_5_of_7");
      for (const set of days.values()) {
        if (set.size >= 4) { keys.push("four_in_day"); break; }
      }

      // 首尝类可能是在本局事件点刚解锁的，这里再补一次判定
      await maybeFirstTasteAll(db, userId, now, gameId);
    } catch (e) {
      console.error("[achievements] 结算判定失败", userId, (e && e.message) || e);
    }
    await unlockAchievements(env, userId, keys, gameId);
  }
}

const UID_RE = /^\d{6,12}$/;

// ===== T4 应援成就（P6 回补）：直接消费 T0 的 `cheer` 事件计数 =====
// 送出 = actor_user_id 命中本人；收到 = payload 里的 toUserId 命中本人（服务端权威，应援对象由房间决定）。
export const CHEER_SENT_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND actor_user_id = ?";
export const CHEER_RECEIVED_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND json_extract(payload_json, '$.toUserId') = ?";

// ===== P9 防刷：应援每日计数上限（按北京时间自然日，与 rating.js 的 dayKey 同一时区口径）=====
// 达到上限后这条应援不再写 T0、也不再计入 cheer_sent_10 / cheer_received_10 成就计数，
// 所以两张成就计数表里的数字每天最多增长 CHEER_DAILY_CAP。跨天自动重置。
export const CHEER_DAILY_CAP = 20;
export const CHEER_SENT_TODAY_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND actor_user_id = ? AND created_at >= ?";
export const CHEER_RECEIVED_TODAY_SQL =
  "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND json_extract(payload_json, '$.toUserId') = ? AND created_at >= ?";

// 某个时间戳所在的北京时间自然日 00:00（毫秒时间戳）
export function dayStartMs(ts = Date.now()) {
  const [y, m, d] = dayKey(ts).split("-").map(Number);
  return Date.UTC(y, m - 1, d) - 8 * 3600 * 1000;
}

// 这条应援今天还能不能发：送出方与收到方各自按当天已写进 T0 的条数判断。
// info = { fromUserId, toUserId, now }；返回 { allowed, reason, sentToday, receivedToday, cap }。
export async function cheerDailyAllowed(env, info) {
  const db = env && env.DB;
  const cap = CHEER_DAILY_CAP;
  if (!db || !info) return { allowed: true, reason: "", sentToday: 0, receivedToday: 0, cap };
  const from = String(info.fromUserId || "");
  const to = String(info.toUserId || "");
  const start = dayStartMs(Number.isFinite(Number(info.now)) ? Number(info.now) : Date.now());
  try {
    let sentToday = 0;
    let receivedToday = 0;
    if (from) {
      const row = await db.prepare(CHEER_SENT_TODAY_SQL).bind(from, start).first();
      sentToday = Number(row && row.n) || 0;
    }
    if (to) {
      const row = await db.prepare(CHEER_RECEIVED_TODAY_SQL).bind(to, start).first();
      receivedToday = Number(row && row.n) || 0;
    }
    if (sentToday >= cap) return { allowed: false, reason: "sent_cap", sentToday, receivedToday, cap };
    if (receivedToday >= cap) return { allowed: false, reason: "received_cap", sentToday, receivedToday, cap };
    return { allowed: true, reason: "", sentToday, receivedToday, cap };
  } catch (e) {
    // 计数查询失败不阻断应援（只记日志），避免迁移没跑全时把应援功能整体关掉
    console.error("[achievements] 应援每日上限查询失败", (e && e.message) || e);
    return { allowed: true, reason: "", sentToday: 0, receivedToday: 0, cap };
  }
}

// info = { fromUserId, toUserId, gameId }：在应援事件写进 T0 之后调用（room-core 里顺序固定）
export async function judgeCheer(env, info) {
  const db = env && env.DB;
  if (!db || !info) return;
  const gameId = String(info.gameId || "");
  const from = String(info.fromUserId || "");
  const to = String(info.toUserId || "");
  try {
    if (from && !isBotPid(from)) {
      const row = await db.prepare(CHEER_SENT_COUNT_SQL).bind(from).first();
      if (Number(row && row.n) >= CHEER_TARGET) {
        await unlockAchievements(env, from, ["cheer_sent_10"], gameId);
      }
    }
    if (to && !isBotPid(to)) {
      const row = await db.prepare(CHEER_RECEIVED_COUNT_SQL).bind(to).first();
      if (Number(row && row.n) >= CHEER_TARGET) {
        await unlockAchievements(env, to, ["cheer_received_10"], gameId);
      }
    }
  } catch (e) {
    console.error("[achievements] 应援判定失败", (e && e.message) || e);
  }
}

// 查询 API：/api/achievements（本人）或 /api/achievements?uid=<uid>（公开主页）
// 未登录且不带 uid 时返回"全部未解锁"的定义列表，不报错（个人主页可以正常渲染）。
export async function handleAchievements(pathname, request, env) {
  if (pathname !== "/api/achievements") return null;
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const db = env && env.DB;
  if (!db) return json({ error: "数据库暂不可用" }, 500);

  const url = new URL(request.url);
  const uid = (url.searchParams.get("uid") || "").trim();
  let userId = "";
  if (uid) {
    if (!UID_RE.test(uid)) return json({ error: "UID 格式不正确" }, 400);
    const row = await db.prepare("SELECT user_id FROM users WHERE uid = ?").bind(uid).first();
    if (!row) return json({ error: "用户不存在" }, 404);
    userId = row.user_id;
  } else {
    const user = await getCurrentUser(request, env);
    if (user) userId = user.userId;
  }

  const mine = userId
    ? (await db.prepare(
      "SELECT ach_key, unlocked_at, game_id FROM user_achievements WHERE user_id = ? ORDER BY unlocked_at ASC"
    ).bind(userId).all()).results || []
    : [];
  const counts = (await db.prepare(
    "SELECT ach_key, COUNT(*) AS n FROM user_achievements GROUP BY ach_key"
  ).all()).results || [];
  const totalRow = await db.prepare("SELECT COUNT(*) AS n FROM users").first();

  const unlockedMap = new Map(mine.map((r) => [r.ach_key, r]));
  const countMap = new Map(counts.map((r) => [r.ach_key, Number(r.n) || 0]));
  const totalUsers = Number(totalRow && totalRow.n) || 0;

  const list = ACHIEVEMENTS.map((a) => {
    const row = unlockedMap.get(a.key);
    const tier = rarityOf(countMap.get(a.key) || 0, totalUsers);
    return {
      key: a.key,
      name: a.name,
      desc: a.desc,
      hint: a.hint,
      category: a.category,
      categoryLabel: CATEGORY_LABEL[a.category] || "",
      pending: !!a.pending,
      rarity: tier.key,
      rarityLabel: tier.label,
      unlockedCount: countMap.get(a.key) || 0,
      unlocked: !!row,
      unlockedAt: row ? Number(row.unlocked_at) || 0 : 0,
      gameId: row ? String(row.game_id || "") : "",
      svg: a.svg
    };
  });

  return json({
    viewer: !!userId,
    uid: uid || "",
    total: list.length,
    unlocked: list.filter((a) => a.unlocked).length,
    totalUsers,
    achievements: list
  });
}
