// 积分规则单元测试：不依赖服务器，直接验证算法
import { check } from "./lib.mjs";
import { gomokuDeltas, unoDeltas, kFactor, clampRating } from "../worker/rating.js";

export default async function run() {
  console.log("\n[积分规则]");

  // 五子棋
  const [d1, d2] = gomokuDeltas({ rating1: 1000, rating2: 1000, score1: 1, games1: 0, games2: 0 });
  check("同分赢棋得正分且零和", d1 > 0 && d2 === -d1, `${d1}/${d2}`);
  check("新手期 K=36 → 同分赢棋 +18", d1 === 18, String(d1));

  const [a, b] = gomokuDeltas({ rating1: 1200, rating2: 900, score1: 0, games1: 40, games2: 40 });
  check("五子棋严格零和", a === -b, `${a}/${b}`);
  check("高分输给低分要扣更多", a <= -10, String(a));

  const strongWin = gomokuDeltas({ rating1: 1400, rating2: 900, score1: 1, games1: 40, games2: 40 })[0];
  const weakWin = gomokuDeltas({ rating1: 900, rating2: 1400, score1: 1, games1: 40, games2: 40 })[0];
  check("强手赢弱手加得少、弱手赢强手加得多", strongWin < weakWin, `${strongWin} vs ${weakWin}`);
  check("赢棋至少 +1", strongWin >= 1, String(strongWin));

  const draw = gomokuDeltas({ rating1: 1000, rating2: 1000, score1: 0.5, games1: 20, games2: 20 });
  check("同分平局不涨不跌", draw[0] === 0 && draw[1] === 0, draw.join("/"));

  check("K 值随对局数衰减",
    kFactor(0) === 36 && kFactor(15) === 24 && kFactor(50) === 16,
    `${kFactor(0)}/${kFactor(15)}/${kFactor(50)}`);

  // UNO 多人
  const four = unoDeltas({ ratings: [1000, 1000, 1000, 1000], games: [0, 0, 0, 0], winnerIndex: 0 });
  check("4 人局零和", four.reduce((x, y) => x + y, 0) === 0, four.join(","));
  check("胜者加分、其他人扣分", four[0] > 0 && four.slice(1).every((v) => v < 0), four.join(","));

  const twelve = unoDeltas({
    ratings: new Array(12).fill(1000),
    games: new Array(12).fill(0),
    winnerIndex: 3
  });
  check("12 人局零和", twelve.reduce((x, y) => x + y, 0) === 0, String(twelve[3]));
  check("人越多赢一局加得越多", twelve[3] > four[0], `12人 +${twelve[3]} vs 4人 +${four[0]}`);

  const strongUno = unoDeltas({ ratings: [1400, 900, 900], games: [40, 40, 40], winnerIndex: 0 });
  const weakUno = unoDeltas({ ratings: [900, 1400, 1400], games: [40, 40, 40], winnerIndex: 0 });
  check("UNO 强手赢弱手加得少", strongUno[0] < weakUno[0], `${strongUno[0]} vs ${weakUno[0]}`);

  check("积分下限 100", clampRating(80) === 100 && clampRating(1000) === 1000);
}
