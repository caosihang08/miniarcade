// 积分（Elo）规则：不同游戏用不同算法，这里集中管理，便于单独测试
//
// 共同点
//  - 初始分 1000，下限 100（再怎么输也不会变成负数）
//  - K 值随对局数衰减：新手期分变动大，老手趋于稳定
//      <10 局 → 36，<30 局 → 24，否则 16
//  - 每局严格零和（有下限截断时除外，见 clampRating 注释）
//
// 五子棋（1v1）
//  - 胜 1 分、平 0.5 分、负 0 分；赢了至少 +1、输了至少 -1
//
// UNO（多人 2-12）综合评分：名次分 + 表现分
//  - 终局名次：出完手牌者第 1；其余按「剩余张数 → 经典 UNO 手牌分 → 座位号」排序。
//    这相当于把"出局顺序"倒过来：剩得越多越早出局，名次高于几个人就是"淘汰"几人。
//  - 名次分（多人 Elo）：任意两人 i、j 按 s = 0.5 + (place_i - place_j)/2 计算对局得分，
//    减去 Elo 期望后乘 K 累加，最后乘 1/√(N-1) 抑制人数膨胀。
//    每对玩家贡献大小相等、方向相反，因此严格零和；2 人局退化成普通 Elo。
//    4 人局典型为 +21/+7/-7/-21，实现"多人加分、多人减分"。
//  - 表现分（零和再分配）：压制（功能牌/抓 UNO 命中的不同对手数与罚摸张数）、
//    效率（出牌占 出牌+主动摸牌 的比例）、纪律（被抓 UNO）加权成 merit，
//    在当局内减均值并归一，按 0.9 × 平均 K / 2 的预算分配，最大约 ±16。
//    名次靠后但打得主动、不犯错的玩家也能拿到加分。
//  - 保底：胜者至少 +1、末位至少 -1；取整用最大余数法，保证总和仍为 0。

export const BASE_RATING = 1000;
export const RATING_FLOOR = 100;

export function kFactor(games) {
  if (games < 10) return 36;
  if (games < 30) return 24;
  return 16;
}

export function gamesPlayed(stats) {
  if (!stats) return 0;
  return (stats.wins || 0) + (stats.losses || 0) + (stats.draws || 0);
}

// 两两之间的一局期望得分与变动
export function pairDelta(ratingA, ratingB, scoreA, gamesA, gamesB) {
  const k = (kFactor(gamesA) + kFactor(gamesB)) / 2;
  const expected = 1 / (1 + Math.pow(10, (ratingB - ratingA) / 400));
  return k * (scoreA - expected);
}

/**
 * 五子棋：返回 [黑方变动, 白方变动]，严格零和
 * @param {number} score1 1 胜 / 0.5 平 / 0 负（黑方视角）
 */
export function gomokuDeltas({ rating1, rating2, score1, games1, games2 }) {
  let d1 = Math.round(pairDelta(rating1, rating2, score1, games1, games2));

  // 赢至少 +1，输至少 -1；平局允许 0
  if (score1 === 1) d1 = Math.max(1, d1);
  else if (score1 === 0) d1 = Math.min(-1, d1);

  return [d1, -d1];
}

/**
 * 围棋：1v1，与五子棋同一套 Elo（胜 1 / 平 0.5 / 负 0，赢至少 +1、输至少 -1）
 * 终局数子几乎不会和棋，但规则上仍保留平局分支。
 */
export const goDeltas = gomokuDeltas;

/**
 * 中国象棋：1v1，与五子棋同一套 Elo（胜 1 / 平 0.5 / 负 0，赢至少 +1、输至少 -1）
 * K 值与五子棋 / 围棋完全一致（kFactor 按已赛局数衰减），和棋走 0.5 分支。
 */
export const chessDeltas = gomokuDeltas;

/**
 * 俄罗斯方块对战（tetris）：1v1 零和，与五子棋同一套 Elo。
 * K 值与五子棋 / 围棋 / 象棋完全一致（kFactor 按已赛局数衰减），平局（5 分钟到时消行数相同）走 0.5 分支。
 */
export const tetrisDeltas = gomokuDeltas;

// 贪吃蛇：12 人名次分。第 1 名 +K、末位 −K，中间按名次线性插值（整数、零和）。
// 名次分差做了压缩（K 比两人对弈小），避免一局顶十局。
export function snakeDeltas({ ranks = [] } = {}) {
  const n = ranks.length;
  if (n < 2) return ranks.map(() => 0);
  const K = 12;
  const raw = ranks.map((r) => {
    const rank = Math.max(1, Math.min(n, Number(r) || n));
    const pos = 1 - (2 * (rank - 1)) / (n - 1);   // 第 1 名 +1、末位 −1
    return K * pos;
  });
  // 并列名次时 raw 均值可能非 0：先去均值再取整，并按最大小数误差对称归零（不偏袒 0 号位）
  const mean = raw.reduce((a, b) => a + b, 0) / n;
  const exact = raw.map((v) => v - mean);
  const out = exact.map((v) => Math.round(v));
  let sum = out.reduce((a, b) => a + b, 0);
  if (sum !== 0) {
    const step = sum > 0 ? -1 : 1;
    // sum > 0 需减 1：优先调整原本向上舍入最多的位置（out[i] - exact[i] 最大）
    // sum < 0 需加 1：优先调整原本向下舍入最多的位置（exact[i] - out[i] 最大）
    const order = out.map((_, i) => i).sort((a, b) => {
      const errA = sum > 0 ? (out[a] - exact[a]) : (exact[a] - out[a]);
      const errB = sum > 0 ? (out[b] - exact[b]) : (exact[b] - out[b]);
      return errB - errA || (Number(ranks[a]) - Number(ranks[b]));
    });
    for (let k = 0; sum !== 0 && k < order.length; k++) {
      out[order[k]] += step;
      sum += step;
    }
  }
  return out;
}

// 斗地主：地主 1 人 vs 农民 2 人的「队伍 Elo」。
// 地主按「农民平均分」算期望；两农民各分摊一半。整数化、严格零和且保底 ±1 分。
export function doudizhuDeltas({
  landlordRating = BASE_RATING,
  farmerRatings = [],
  landlordGames = 0,
  farmerGames = [],
  landlordWon = false
} = {}) {
  const n = Math.max(1, farmerRatings.length);
  const avgRating = farmerRatings.reduce((a, b) => a + (Number(b) || 0), 0) / n;
  const avgGames = farmerGames.reduce((a, b) => a + (Number(b) || 0), 0) / n;
  const d = pairDelta(landlordRating, avgRating, landlordWon ? 1 : 0, landlordGames, avgGames);
  const sign = landlordWon ? 1 : -1;
  const mag = Math.max(1, Math.round(Math.abs(d) / n));
  const per = sign * mag;
  return { landlord: per * n, farmers: farmerRatings.map(() => -per) };
}

// ===== UNO =====

/** 经典 UNO 手牌分：数字牌按面值、功能牌 20、万能牌 50 */
export function unoCardPoints(card) {
  if (!card) return 0;
  if (card.v === "wild" || card.v === "w4") return 50;
  if (card.v === "skip" || card.v === "rev" || card.v === "d2") return 20;
  const num = Number(card.v);
  return Number.isFinite(num) ? Math.max(0, Math.min(9, num)) : 0;
}

const r2 = (x) => Math.round(x * 100) / 100;
const clamp01 = (x) => Math.max(0, Math.min(1, x));

/**
 * 由服务端采集的表现数据算出终局名次与各项归一化表现。
 * 输入数组顺序 = 座位顺序；返回数组与输入下标一一对应。
 * @param {object[]} players 每人：{ seat, pid, name, uid, isWinner, cardsLeft,
 *   handValue, plays, voluntaryDraws, pressuredSeats, pressureCards, unoCalls, caught }
 */
export function unoStandings(players) {
  const n = players.length;
  if (!n) return [];
  const denom = Math.max(1, n - 1);

  // 胜者恒为第 1；其余按剩余张数、手牌分、座位号依次比较（结果唯一，无并列）
  const order = players.map((_, i) => i).sort((a, b) => {
    const A = players[a], B = players[b];
    if (!!A.isWinner !== !!B.isWinner) return A.isWinner ? -1 : 1;
    if ((A.cardsLeft || 0) !== (B.cardsLeft || 0)) return (A.cardsLeft || 0) - (B.cardsLeft || 0);
    if ((A.handValue || 0) !== (B.handValue || 0)) return (A.handValue || 0) - (B.handValue || 0);
    return (A.seat ?? a) - (B.seat ?? b);
  });

  const out = new Array(n);
  order.forEach((idx, pos) => {
    const p = players[idx];
    const rank = pos + 1;
    const place = n === 1 ? 1 : (n - rank) / denom;

    // 压制：命中过多少不同对手（主）+ 一共让人多摸了多少张（辅）
    const pressure = 0.7 * clamp01((p.pressuredSeats || 0) / denom)
      + 0.3 * clamp01((p.pressureCards || 0) / 10);
    // 效率：被迫摸牌不算失误，只看自己主动摸牌的比例
    const plays = Math.max(0, p.plays || 0);
    const draws = Math.max(0, p.voluntaryDraws || 0);
    const efficiency = plays + draws > 0 ? plays / (plays + draws) : 0.5;
    // 纪律：不犯错就满分，被抓 UNO 每次扣 0.35
    const discipline = clamp01(1 - 0.35 * (p.caught || 0));
    const merit = 0.5 * pressure + 0.3 * efficiency + 0.2 * discipline;

    out[idx] = {
      ...p,
      rank,
      place: r2(place),
      outlasted: n - rank,                 // "淘汰"人数 = 名次高于的对手数
      pressure: r2(pressure),
      efficiency: r2(efficiency),
      discipline: r2(discipline),
      merit: r2(merit)
    };
  });
  return out;
}

// 只给出胜者时的退路（老调用 / 单元测试）：其他人表现完全相同，表现分不参与
function plainMetrics(n, winnerIndex) {
  return Array.from({ length: n }, (_, i) => ({
    seat: i + 1,
    isWinner: i === winnerIndex,
    cardsLeft: i === winnerIndex ? 0 : 1,
    handValue: 0,
    plays: 1,
    voluntaryDraws: 1,
    pressuredSeats: 0,
    pressureCards: 0,
    unoCalls: 0,
    caught: 0
  }));
}

// 最大余数法取整：严格保持总和为 0，再补胜者/末位保底
function finishDeltas(floats, winnerIndex, lastIndex) {
  const n = floats.length;
  if (n < 2) return new Array(n).fill(0);
  // 防御：胜者与末位是同一个人时（名次并列等异常输入）零和会失效，直接不给分
  if (winnerIndex === lastIndex) return new Array(n).fill(0);
  if (n === 2) {
    const d = Math.max(1, Math.round(Math.max(floats[winnerIndex], -floats[lastIndex])));
    const out = new Array(2).fill(0);
    out[winnerIndex] = d;
    out[lastIndex] = -d;
    return out;
  }

  const floors = floats.map(Math.floor);
  const parts = floats.map((v, i) => ({ i, frac: v - floors[i] }))
    .sort((a, b) => b.frac - a.frac);
  const need = Math.max(0, Math.min(n, Math.round(-floors.reduce((a, b) => a + b, 0))));
  const out = floors.slice();
  for (let k = 0; k < need; k++) out[parts[k].i] += 1;

  // 从一组下标各扣 1，加给另一组下标，保持零和
  const moveUnits = (amount, take, give) => {
    for (let k = 0; k < amount; k++) {
      out[take[k % take.length]] -= 1;
      out[give[k % give.length]] += 1;
    }
  };
  const mid = out.map((_, i) => i).filter((i) => i !== winnerIndex && i !== lastIndex);
  if (out[winnerIndex] < 1) moveUnits(1 - out[winnerIndex], mid, [winnerIndex]);
  if (out[lastIndex] > -1) moveUnits(out[lastIndex] + 1, [lastIndex], mid);

  // 名次的两端不能被表现分反超：冠军加分最多、末位扣分最多。
  // 中间名次仍可因表现分互相反超，这正是"综合评分"的用武之地。
  const othersW = out.map((_, i) => i).filter((i) => i !== winnerIndex);
  const othersL = out.map((_, i) => i).filter((i) => i !== lastIndex);
  for (let pass = 0; pass < 16; pass++) {
    let changed = false;
    let hi = othersW[0];
    for (const i of othersW) if (out[i] > out[hi]) hi = i;
    if (out[winnerIndex] < out[hi]) {
      const need = Math.ceil((out[hi] - out[winnerIndex]) / 2);
      out[winnerIndex] += need;
      out[hi] -= need;
      changed = true;
    }
    let lo = othersL[0];
    for (const i of othersL) if (out[i] < out[lo]) lo = i;
    if (out[lastIndex] > out[lo]) {
      const need = Math.ceil((out[lastIndex] - out[lo]) / 2);
      out[lastIndex] -= need;
      out[lo] += need;
      changed = true;
    }
    if (!changed) break;
  }
  return out;
}

/**
 * UNO 综合评分：返回与 ratings 同长度的积分变动数组，严格零和。
 * @param {number[]} ratings 各座位当前积分
 * @param {number[]} games   各座位已对局数
 * @param {object[]} standings unoStandings() 的结果（推荐）
 * @param {number} winnerIndex 未提供 standings 时用：胜者下标
 */
export function unoDeltas({ ratings = [], games = [], standings = null, winnerIndex = -1 } = {}) {
  const n = ratings.length;
  if (n < 2) return new Array(n).fill(0);
  const st = standings || unoStandings(plainMetrics(n, winnerIndex));
  if (st.length !== n) return new Array(n).fill(0);

  // 1) 名次分：多人 Elo，按对累加，每对严格互为相反数
  const raw = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const k = (kFactor(games[i] || 0) + kFactor(games[j] || 0)) / 2;
      const score = 0.5 + (st[i].place - st[j].place) / 2;
      const expected = 1 / (1 + Math.pow(10, (ratings[j] - ratings[i]) / 400));
      const d = k * (score - expected);
      raw[i] += d;
      raw[j] -= d;
    }
  }
  const scale = 1 / Math.sqrt(n - 1);

  // 2) 表现分：局内零和再分配
  const merits = st.map((s) => s.merit || 0);
  const mean = merits.reduce((a, b) => a + b, 0) / n;
  const centered = merits.map((m) => m - mean);
  const maxAbs = Math.max(0, ...centered.map(Math.abs));
  const kAvg = games.reduce((a, g) => a + kFactor(g || 0), 0) / n;
  const budget = kAvg * 0.9 / 2;
  // 分母设下限 0.25：表现几乎一样时（尤其 2 人局），不能把微小差异放大成满额加分；
  // 差异大时按最大偏差归一，最多 ±budget。除以同一个常数，总和仍严格为 0。
  const denom = Math.max(0.25, maxAbs);

  const floats = raw.map((v, i) => v * scale + budget * centered[i] / denom);
  const w = st.findIndex((s) => s.rank === 1);
  const l = st.findIndex((s) => s.rank === n);
  return finishDeltas(floats, w >= 0 ? w : 0, l >= 0 ? l : n - 1);
}

/**
 * 老北京飞行棋：多人名次分（纯 Elo，零和）。
 * ranks 为 1..n 的名次（1 = 全员最先进入地道），允许并列由调用方避免出现。
 */
export function ludoDeltas({ ratings = [], games = [], ranks = [] } = {}) {
  const n = ratings.length;
  if (n < 2 || ranks.length !== n) return new Array(n).fill(0);
  const denom = Math.max(1, n - 1);
  const raw = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // 名次越靠前得分越高，两两得分严格互补，范围 0..1
      let scoreI = 0.5 + (ranks[j] - ranks[i]) / (2 * denom);
      scoreI = Math.max(0, Math.min(1, scoreI));
      const d = pairDelta(ratings[i], ratings[j], scoreI, games[i] || 0, games[j] || 0) / denom;
      raw[i] += d;
      raw[j] -= d;
    }
  }
  const winner = ranks.indexOf(1);
  const last = ranks.indexOf(Math.max(...ranks));
  return finishDeltas(raw, winner < 0 ? 0 : winner, last < 0 ? n - 1 : last);
}

// 下限截断：极端情况下会破坏零和（一侧截断、另一侧没截断），
// 但只有在 100 分附近才会触发，属于可接受的保护。
export function clampRating(rating) {
  return Math.max(RATING_FLOOR, Math.round(rating));
}

// ===== 含人机的对局 =====
// 人机没有账号、不进排行榜，但必须参与名次与表现分计算：
//  1. 全是人机的对局：不计算积分，也不写任何战绩（防止刷人机）
//  2. 人机用固定的"虚拟分"按难度取值，不随对局变化 → 反复刷同一台电脑不会越刷越高
//  3. 真人占比越低，积分变动越小 → 人机越多，刷分收益越低
//  4. 算完后只给真人落库；人机的变动只作为"表现分"展示，不产生实际加减

export const BOT_VIRTUAL_RATING = { easy: 900, normal: 1000, hard: 1100 };
// 人机按老手的 K 值（16）参与，避免新手被人机一把打穿
export const BOT_VIRTUAL_GAMES = 30;

export function botVirtualRating(level) {
  return BOT_VIRTUAL_RATING[String(level || "").toLowerCase()] ?? BASE_RATING;
}

/** 真人占比 → 积分变动系数：纯真人 1；1 真人 + 1 人机 0.7；1 真人 + 3 人机 0.55；下限 0.4 */
export function botGameFactor(humans, total) {
  if (!total || humans >= total) return 1;
  const ratio = Math.max(0, humans) / total;
  return Math.max(0.4, Math.min(1, 0.4 + 0.6 * ratio));
}

/**
 * 把"全员（含人机）"算出的变动折算成最终结果。
 * @param {number[]} deltas 与参与者一一对应的原始变动
 * @param {boolean[]} isBot  参与者是否人机
 * @param {number} humans    真人数量
 * @param {number} total     参与者总数
 * @returns {{ applied: number[], display: number[], factor: number }}
 *   applied：只对真人生效（人机恒为 0，不落库）
 *   display：结算展示用，真人显示折算后的值，人机显示原始表现分
 */
export function settleWithBots(deltas, isBot, humans, total) {
  const factor = botGameFactor(humans, total);
  const applied = [];
  const display = [];
  deltas.forEach((d, i) => {
    const raw = Number(d) || 0;
    if (isBot[i]) {
      applied.push(0);
      display.push(Math.round(raw));
      return;
    }
    let v = Math.round(raw * factor);
    if (v === 0 && raw !== 0) v = raw > 0 ? 1 : -1;   // 保留方向：赢至少 +1、输至少 -1
    applied.push(v);
    display.push(v);
  });
  return { applied, display, factor };
}

// ===== 每日 / 每周人机局加分上限 =====
// 即使压制了单局收益，理论上仍可靠"长时间反复刷人机"缓慢抬分；
// 这里再给两道上限：只限制正分，输给电脑照常扣分。
// 日上限防止一天内无限刷；周上限 + 递减防止"每天刚好刷满"长期抬分。
export const BOT_DAILY_GAIN_CAP = 24;
export const BOT_WEEKLY_GAIN_CAP = 60;

/** 以北京时间（UTC+8）切日，返回 YYYY-MM-DD */
export function dayKey(ts = Date.now()) {
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 以北京时间（UTC+8）切周（周一为第一天），返回本周一的 YYYY-MM-DD */
export function weekStartKey(ts = Date.now()) {
  const bj = new Date(ts + 8 * 3600 * 1000);
  const dow = bj.getUTCDay() || 7;               // 周一=1 … 周日=7
  bj.setUTCDate(bj.getUTCDate() - (dow - 1));
  return bj.toISOString().slice(0, 10);
}

/** 本周已入账越多，单局正分上限越低：<20 → 24；20–40 → 12；40–60 → 6；≥60 → 0 */
export function botWeeklyCapOf(weeklyGain) {
  const w = Math.max(0, Number(weeklyGain) || 0);
  if (w >= BOT_WEEKLY_GAIN_CAP) return 0;
  if (w >= 40) return 6;
  if (w >= 20) return 12;
  return BOT_DAILY_GAIN_CAP;
}

/**
 * 计算这一局人机局实际落库的积分变动。
 * @param {number} delta      折算后的变动（正=加分）
 * @param {string} day        今天的日期键（dayKey()）
 * @param {string} prevDay    上次记录人机加分的日期键
 * @param {number} prevGain   当天已累计的人机加分
 * @param {number} weeklyGain 本周已累计的人机加分（bot_daily_gain 近 7 天求和）
 * @returns {{ delta:number, day:string, gain:number, capped:boolean }}
 */
export function capBotGain(delta, day, prevDay, prevGain, weeklyGain = 0) {
  const d = Number(delta) || 0;
  const today = day || dayKey();
  const already = prevDay === today ? Math.max(0, Number(prevGain) || 0) : 0;
  if (d <= 0) return { delta: d, day: today, gain: already, capped: false };
  const room = Math.max(0, BOT_DAILY_GAIN_CAP - already);
  const weekRoom = Math.max(0, BOT_WEEKLY_GAIN_CAP - (Number(weeklyGain) || 0));
  const out = Math.min(d, room, weekRoom, botWeeklyCapOf(weeklyGain));
  return { delta: out, day: today, gain: already + out, capped: out < d };
}

export const BOT_GAIN_RETENTION_DAYS = 90;

/**
 * 清理过旧的人机加分流水（cron 兜底）：有界删除，默认保留 90 天。
 * 流水只用于本周求和，清理不影响 game_stats 里已有的积分与战绩。
 */
export async function pruneBotDailyGain(db, now = Date.now(), days = BOT_GAIN_RETENTION_DAYS, limit = 200) {
  if (!db) return 0;
  const span = Math.max(1, Number(days) || BOT_GAIN_RETENTION_DAYS) * 86400000;
  const cutoff = dayKey(now - span);
  const res = await db.prepare(
    `DELETE FROM bot_daily_gain WHERE rowid IN (
       SELECT rowid FROM bot_daily_gain WHERE day < ? LIMIT ?
     )`
  ).bind(cutoff, Math.max(1, Math.trunc(Number(limit) || 200))).run();
  return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
}
