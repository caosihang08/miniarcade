// 积分规则单元测试：不依赖服务器，直接验证算法
import { check } from "./lib.mjs";
import {
  gomokuDeltas, unoDeltas, unoStandings, unoCardPoints,
  kFactor, clampRating, botVirtualRating, botGameFactor, settleWithBots,
  capBotGain, dayKey, weekStartKey, botWeeklyCapOf, BOT_WEEKLY_GAIN_CAP
} from "../worker/rating.js";

const sum = (a) => a.reduce((x, y) => x + y, 0);
const legacy = (n, winnerIndex = 0, ratings, games) => unoDeltas({
  ratings: ratings || new Array(n).fill(1000),
  games: games || new Array(n).fill(0),
  winnerIndex
});

// 造一局带表现数据的玩家：默认名次由 cardsLeft 决定
function makePlayers(overrides = []) {
  const base = [
    { cardsLeft: 0, handValue: 0, plays: 9, voluntaryDraws: 1, pressuredSeats: 2, pressureCards: 8, caught: 0, unoCalls: 1 },
    { cardsLeft: 2, handValue: 12, plays: 8, voluntaryDraws: 2, pressuredSeats: 1, pressureCards: 4, caught: 0, unoCalls: 1 },
    { cardsLeft: 3, handValue: 20, plays: 5, voluntaryDraws: 5, pressuredSeats: 0, pressureCards: 0, caught: 1, unoCalls: 0 },
    { cardsLeft: 6, handValue: 40, plays: 3, voluntaryDraws: 7, pressuredSeats: 0, pressureCards: 0, caught: 0, unoCalls: 0 }
  ];
  return base.map((p, i) => ({
    seat: i + 1, pid: "u" + i, name: "玩家" + i, uid: "1000000" + i,
    isWinner: i === 0, ...p, ...(overrides[i] || {})
  }));
}

export default async function run() {
  console.log("\n[积分规则]");

  // ===== 五子棋：仍是纯胜负 =====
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

  // ===== UNO：名次分（多人加分 / 多人减分）=====
  const two = legacy(2);
  check("2 人局退化为普通 Elo（±18）", two[0] === 18 && two[1] === -18, two.join(","));

  const four = legacy(4);
  check("4 人局零和", sum(four) === 0, four.join(","));
  check("4 人局胜者加分、末位扣分", four[0] > 0 && four[3] < 0, four.join(","));
  check("4 人局中间名次有涨有跌", four[1] > 0 && four[2] < 0, four.join(","));
  check("名次越靠前积分变动越大", four.every((v, i) => i === 0 || v <= four[i - 1]), four.join(","));

  const twelve = legacy(12, 3);
  check("12 人局零和", sum(twelve) === 0, String(sum(twelve)));
  check("12 人局半场加分、半场扣分",
    twelve.filter((v) => v > 0).length === 6 && twelve.filter((v) => v < 0).length === 6,
    twelve.join(","));
  check("人越多赢一局加得越多", twelve[3] > four[0], `12人 +${twelve[3]} vs 4人 +${four[0]}`);
  check("人数膨胀被 √N 抑制（12 人冠军 < 60 分）", twelve[3] < 60, String(twelve[3]));

  const strongUno = unoDeltas({ ratings: [1400, 900, 900], games: [40, 40, 40], winnerIndex: 0 });
  const weakUno = unoDeltas({ ratings: [900, 1400, 1400], games: [40, 40, 40], winnerIndex: 0 });
  check("UNO 强手赢弱手加得少", strongUno[0] < weakUno[0], `${strongUno[0]} vs ${weakUno[0]}`);
  check("冠军永远加分最多", strongUno[0] >= Math.max(...strongUno.slice(1)), strongUno.join(","));
  check("末位永远扣分最多", strongUno[2] <= Math.min(...strongUno.slice(0, 2)), strongUno.join(","));

  // ===== UNO：终局名次 / 出局顺序 =====
  const players = makePlayers();
  const st = unoStandings(players);
  check("经典 UNO 手牌分：数字/功能/万能",
    unoCardPoints({ v: "7" }) === 7 && unoCardPoints({ v: "d2" }) === 20
    && unoCardPoints({ v: "w4" }) === 50 && unoCardPoints({ v: "wild" }) === 50);
  check("胜者第 1，其余按剩余张数排",
    st[0].rank === 1 && st[1].rank === 2 && st[2].rank === 3 && st[3].rank === 4,
    st.map((s) => s.rank).join(","));
  check("淘汰人数 = 名次高于的对手数",
    st[0].outlasted === 3 && st[1].outlasted === 2 && st[3].outlasted === 0,
    st.map((s) => s.outlasted).join(","));
  check("同张数时按经典手牌分定名次", (() => {
    const tied = unoStandings([
      { seat: 1, isWinner: true, cardsLeft: 0, handValue: 0 },
      { seat: 2, isWinner: false, cardsLeft: 3, handValue: 60 },
      { seat: 3, isWinner: false, cardsLeft: 3, handValue: 9 }
    ]);
    return tied[2].rank === 2 && tied[1].rank === 3;
  })());

  // ===== UNO：表现分（压制 / 效率 / 纪律）=====
  check("压制分随命中对手数与罚摸张数上升", st[0].pressure > st[1].pressure && st[1].pressure > st[2].pressure,
    st.map((s) => s.pressure).join(","));
  check("效率分只看主动摸牌（被罚摸不背锅）", st[0].efficiency > st[3].efficiency,
    `${st[0].efficiency} vs ${st[3].efficiency}`);
  check("被抓 UNO 扣纪律分", st[2].discipline < st[0].discipline,
    `${st[2].discipline} vs ${st[0].discipline}`);

  const withPerf = unoDeltas({ ratings: new Array(4).fill(1000), games: new Array(4).fill(0), standings: st });
  check("带表现分仍严格零和", sum(withPerf) === 0, withPerf.join(","));
  check("带表现分冠军加分最多、末位扣分最多",
    withPerf[0] >= Math.max(...withPerf.slice(1)) && withPerf[3] <= Math.min(...withPerf.slice(0, 3)),
    withPerf.join(","));
  check("胜者至少 +1、末位至少 -1", withPerf[0] >= 1 && withPerf[3] <= -1, withPerf.join(","));

  // 同样名次下，主动压制 / 出牌顺 / 不犯错的人应该多得几分
  const same = { ratings: new Array(4).fill(1000), games: new Array(4).fill(0) };
  const active2 = unoStandings(makePlayers([
    {}, { pressuredSeats: 3, pressureCards: 12, plays: 9, voluntaryDraws: 0, caught: 0 }, {}, {}
  ]));
  const passive2 = unoStandings(makePlayers([
    {}, { pressuredSeats: 0, pressureCards: 0, plays: 2, voluntaryDraws: 8, caught: 2 }, {}, {}
  ]));
  const dActive = unoDeltas({ ...same, standings: active2 });
  const dPassive = unoDeltas({ ...same, standings: passive2 });
  check("表现分让主动的第 2 名比被动的第 2 名多加分", dActive[1] > dPassive[1],
    `主动 ${dActive[1]} vs 被动 ${dPassive[1]}`);
  check("两种表现分都零和", sum(dActive) === 0 && sum(dPassive) === 0,
    `${dActive.join(",")} / ${dPassive.join(",")}`);

  // 2 人局里表现几乎相同时，微小差异不能被放大成满额加分
  const tiny = unoStandings([
    { seat: 1, isWinner: true, cardsLeft: 0, handValue: 0, plays: 9, voluntaryDraws: 4, pressuredSeats: 0, pressureCards: 8, caught: 0 },
    { seat: 2, isWinner: false, cardsLeft: 2, handValue: 12, plays: 9, voluntaryDraws: 4, pressuredSeats: 0, pressureCards: 9, caught: 0 }
  ]);
  const tinyDeltas = unoDeltas({ ratings: [1000, 1000], games: [0, 0], standings: tiny });
  check("2 人局表现分不过度放大（胜者仍约 +18）",
    tinyDeltas[0] >= 12 && tinyDeltas[0] <= 20 && sum(tinyDeltas) === 0,
    tinyDeltas.join(","));

  // ===== 边界 =====
  check("单人局不结算", sum(unoDeltas({ ratings: [1000], games: [0], winnerIndex: 0 })) === 0);
  check("积分下限 100", clampRating(80) === 100 && clampRating(1000) === 1000);

  // ===== 含人机的对局 =====
  check("人机虚拟分按难度取值（不随对局变化）",
    botVirtualRating("easy") === 900 && botVirtualRating("normal") === 1000
    && botVirtualRating("hard") === 1100 && botVirtualRating("") === 1000,
    `${botVirtualRating("easy")}/${botVirtualRating("normal")}/${botVirtualRating("hard")}`);
  check("纯真人对局不衰减",
    botGameFactor(2, 2) === 1 && botGameFactor(4, 4) === 1, `${botGameFactor(2, 2)}/${botGameFactor(4, 4)}`);
  check("真人越少积分变动越小且有下限",
    botGameFactor(1, 2) > botGameFactor(1, 4) && botGameFactor(1, 4) >= 0.4 && botGameFactor(0, 4) >= 0.4,
    `${botGameFactor(1, 2)}/${botGameFactor(1, 4)}/${botGameFactor(0, 4)}`);

  const mixed = settleWithBots([20, -20], [false, true], 1, 2);
  check("人机参与计算但不落库（保留表现分）",
    mixed.applied[1] === 0 && mixed.display[1] === -20
    && mixed.applied[0] > 0 && mixed.applied[0] < 20,
    `applied=${mixed.applied.join(",")} display=${mixed.display.join(",")}`);
  const keepSign = settleWithBots([1, -1], [false, true], 1, 4);
  check("衰减到 0 时仍保留胜负方向",
    keepSign.applied[0] === 1 && keepSign.applied[1] === 0, keepSign.applied.join(","));
  const pure = settleWithBots([18, -18], [false, false], 2, 2);
  check("纯真人对局折算后不变", pure.applied[0] === 18 && pure.applied[1] === -18, pure.applied.join(","));

  // ===== 每日人机加分上限 =====
  const day = dayKey(1796314189543);
  check("日期键按北京时间切日", /^\d{4}-\d{2}-\d{2}$/.test(day), day);
  const first = capBotGain(13, day, "", 0);
  check("第一局人机加分正常入账", first.delta === 13 && first.gain === 13 && !first.capped,
    JSON.stringify(first));
  const second = capBotGain(13, day, day, 13);
  check("同一天第二局被上限截断",
    second.delta === 11 && second.gain === 24 && second.capped, JSON.stringify(second));
  const third = capBotGain(13, day, day, 24);
  check("达到上限后不再加分", third.delta === 0 && third.gain === 24 && third.capped,
    JSON.stringify(third));
  const nextDay = capBotGain(13, dayKey(1796400589543), day, 24);
  check("跨天额度重置", nextDay.delta === 13 && nextDay.gain === 13 && !nextDay.capped,
    JSON.stringify(nextDay));
  const loss = capBotGain(-13, day, day, 24);
  check("输给电脑照常扣分、不占额度", loss.delta === -13 && loss.gain === 24, JSON.stringify(loss));

  // ===== 每周人机加分上限 + 递减收益 =====
  const monday = weekStartKey(Date.UTC(2026, 11, 6, 4, 0, 0)); // 北京时间 2026-12-06 12:00（周日）
  check("周键按北京时间周一取整", monday === "2026-11-30", monday);
  check("本周累计 <20 时单局上限 24", botWeeklyCapOf(0) === 24 && botWeeklyCapOf(19) === 24,
    String(botWeeklyCapOf(19)));
  check("本周累计 20–40 时单局上限降到 12", botWeeklyCapOf(20) === 12 && botWeeklyCapOf(39) === 12,
    String(botWeeklyCapOf(20)));
  check("本周累计 40–60 时单局上限降到 6", botWeeklyCapOf(40) === 6 && botWeeklyCapOf(59) === 6,
    String(botWeeklyCapOf(40)));
  check("本周累计达到周上限后不再加分", botWeeklyCapOf(BOT_WEEKLY_GAIN_CAP) === 0,
    String(botWeeklyCapOf(BOT_WEEKLY_GAIN_CAP)));
  const weekMid = capBotGain(24, day, "", 0, 20);
  check("周中递减：本周已加 20 分时单局最多 +12", weekMid.delta === 12, JSON.stringify(weekMid));
  const weekTail = capBotGain(24, day, "", 0, 55);
  check("周尾封顶：本周已加 55 分时单局最多 +5", weekTail.delta === 5, JSON.stringify(weekTail));
  const weekFull = capBotGain(24, day, "", 0, BOT_WEEKLY_GAIN_CAP);
  check("周上限已满时正分归零", weekFull.delta === 0 && weekFull.capped, JSON.stringify(weekFull));

  // 随机不变量：零和、冠军最多、末位最少、全为整数
  let bad = 0;
  for (let t = 0; t < 400; t++) {
    const n = 2 + Math.floor(Math.random() * 11);
    const ratings = Array.from({ length: n }, () => 100 + Math.floor(Math.random() * 1800));
    const games = Array.from({ length: n }, () => Math.floor(Math.random() * 60));
    const ps = Array.from({ length: n }, (_, i) => ({
      seat: i + 1, isWinner: i === 0,
      cardsLeft: i === 0 ? 0 : 1 + Math.floor(Math.random() * 10),
      handValue: Math.floor(Math.random() * 80),
      plays: Math.floor(Math.random() * 15), voluntaryDraws: Math.floor(Math.random() * 10),
      pressuredSeats: Math.floor(Math.random() * n), pressureCards: Math.floor(Math.random() * 20),
      caught: Math.floor(Math.random() * 3)
    }));
    const s = unoStandings(ps);
    const d = unoDeltas({ ratings, games, standings: s });
    const w = s.findIndex((x) => x.rank === 1);
    const l = s.findIndex((x) => x.rank === n);
    if (sum(d) !== 0 || d[w] < 1 || d[l] > -1
      || d[w] < Math.max(...d.filter((_, i) => i !== w))
      || d[l] > Math.min(...d.filter((_, i) => i !== l))
      || d.some((x) => !Number.isInteger(x))) bad++;
  }
  check("400 组随机对局：零和 / 冠军最多 / 末位最少 / 整数", bad === 0, `异常 ${bad} 组`);
}
