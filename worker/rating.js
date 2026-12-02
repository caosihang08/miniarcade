// 积分（Elo）规则：不同游戏用不同算法，这里集中管理，便于单独测试
//
// 共同点
//  - 初始分 1000，下限 100（再怎么输也不会变成负数）
//  - K 值随对局数衰减：新手期分变动大，老手趋于稳定
//      <10 局 → 36，<30 局 → 24，否则 16
//  - 每局严格零和（有下限截断时除外，见 clampRating 注释）
//
// 五子棋（1v1）
//  - 胜 1 分、平 0.5 分、负 0 分
//  - 赢了至少 +1、输了至少 -1，避免强手赢弱手时"白赢不加分"
//
// UNO（多人 2-12）
//  - 只有胜者与每个败者两两结算，求和后作为各自变动
//  - 人越多，胜者要战胜的对手越多，总分涨得越多（符合"12 人局更难赢"）
//  - 不按名次细分，因为游戏只记录胜负，没有第 2、第 3 名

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
 * UNO：返回与 ratings 同长度的变动数组，零和
 * @param {number[]} ratings 各座位当前积分（按座位顺序）
 * @param {number[]} games   各座位已对局数
 * @param {number} winnerIndex 胜者在数组中的下标
 */
export function unoDeltas({ ratings, games, winnerIndex }) {
  const n = ratings.length;
  const out = new Array(n).fill(0);
  if (n < 2 || winnerIndex < 0 || winnerIndex >= n) return out;

  for (let i = 0; i < n; i++) {
    if (i === winnerIndex) continue;
    const d = Math.round(pairDelta(
      ratings[winnerIndex], ratings[i], 1,
      games[winnerIndex], games[i]
    ));
    out[winnerIndex] += d;
    out[i] -= d;
  }
  return out;
}

// 下限截断：极端情况下会破坏零和（一侧截断、另一侧没截断），
// 但只有在 100 分附近才会触发，属于可接受的保护。
export function clampRating(rating) {
  return Math.max(RATING_FLOOR, Math.round(rating));
}
