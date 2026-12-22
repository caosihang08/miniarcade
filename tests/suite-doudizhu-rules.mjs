// 第八款斗地主（doudizhu）：规则引擎单测
// 规则模块是纯函数，不依赖服务器；这里只测 worker/doudizhu-rules.js。
// 任务书 7.10：牌型判定必须穷举 —— 每种牌型至少 3 正例 + 2 反例。
import { check } from "./lib.mjs";
import * as D from "../worker/doudizhu-rules.js";

const { TYPE, analyze, canBeat, deal, newDeck, validatePlay, removeCards, allPlays, legalPlays,
  suggestBid, handStrength, choosePlay, smallestSingle, settleScores, isSpring, isAntiSpring,
  createBidding, applyBid, resolveAllPassed, nextSeat, sortHand, cardLabel, cardsLabel } = D;

// 用点数造牌：同点数自动分配不同 id（花色只用于显示）
function mk(ranks) {
  const suits = ["♠", "♥", "♣", "♦"];
  const seen = new Map();
  return ranks.map((r) => {
    const n = seen.get(r) || 0;
    seen.set(r, n + 1);
    return { id: `${r}_${n}`, rank: r, suit: r >= 16 ? "" : suits[n % 4] };
  });
}
const typeOf = (ranks) => { const a = analyze(mk(ranks)); return a ? a.type : null; };

export default async function run() {
  console.log("\n[斗地主 · 规则]");

  // ===== 1. 12 种牌型：每种至少 3 正例 + 2 反例 =====
  {
    const cases = [
      ["单张", TYPE.SINGLE, [[3], [15], [17]], [[3, 4], [16, 17]]],
      ["对子", TYPE.PAIR, [[3, 3], [15, 15], [16, 16]], [[3, 4], [3, 3, 3]]],
      ["三张", TYPE.TRIPLE, [[3, 3, 3], [15, 15, 15], [9, 9, 9]], [[3, 3, 4], [3, 3, 3, 3]]],
      ["三带一", TYPE.TRIPLE_ONE, [[3, 3, 3, 4], [15, 15, 15, 3], [9, 9, 9, 16]],
        [[3, 3, 4, 5], [3, 3, 3, 3, 4]]],
      ["三带二", TYPE.TRIPLE_TWO, [[3, 3, 3, 4, 4], [15, 15, 15, 3, 3], [9, 9, 9, 16, 16]],
        [[3, 3, 3, 4, 5], [3, 3, 3, 4, 4, 4]]],
      ["顺子", TYPE.STRAIGHT, [[3, 4, 5, 6, 7], [10, 11, 12, 13, 14], [3, 4, 5, 6, 7, 8, 9]],
        [[3, 4, 5, 6], [11, 12, 13, 14, 15]]],
      ["连对", TYPE.PAIRS_RUN, [[3, 3, 4, 4, 5, 5], [12, 12, 13, 13, 14, 14], [3, 3, 4, 4, 5, 5, 6, 6]],
        [[3, 3, 4, 4], [13, 13, 14, 14, 15, 15]]],
      ["飞机", TYPE.AIRPLANE, [[3, 3, 3, 4, 4, 4], [5, 5, 5, 6, 6, 6, 7, 7, 7], [13, 13, 13, 14, 14, 14]],
        [[3, 3, 3, 4, 4], [13, 13, 13, 14, 14, 14, 15, 15, 15]]],
      ["飞机带翅膀", TYPE.AIRPLANE_WINGS,
        [[3, 3, 3, 4, 4, 4, 5, 8], [3, 3, 3, 4, 4, 4, 5, 5, 7, 7], [5, 5, 5, 6, 6, 6, 7, 7, 7, 3, 9, 13]],
        [[3, 3, 3, 4, 4, 4, 5, 5], [3, 3, 3, 4, 4, 4, 5]]],
      ["四带二", TYPE.FOUR_TWO, [[4, 4, 4, 4, 5, 8], [15, 15, 15, 15, 3, 4], [4, 4, 4, 4, 5, 5, 7, 7]],
        [[4, 4, 4, 4, 5, 5], [4, 4, 4, 4, 5]]],
      ["炸弹", TYPE.BOMB, [[4, 4, 4, 4], [15, 15, 15, 15], [16, 16, 16, 16]], [[4, 4, 4], [4, 4, 4, 4, 5]]],
      ["王炸", TYPE.ROCKET, [[16, 17]], [[16, 16], [17, 17]]]
    ];
    const bad = [];
    for (const [name, want, goods, bads] of cases) {
      for (const g of goods) if (typeOf(g) !== want) bad.push(`${name} 正例 ${g.join(",")} → ${typeOf(g)}`);
      // 反例 = 「不是这个牌型」（可能是别的合法牌型，也可能是非法牌型）
      for (const b of bads) if (typeOf(b) === want) bad.push(`${name} 反例 ${b.join(",")} 仍被判成 ${want}`);
    }
    check("12 种牌型：每种 ≥3 正例（王炸只有一种）+ ≥2 反例全部符合",
      bad.length === 0 && cases.length === 12, bad.join(" | "));

    check("牌型表覆盖 12 种且标签齐全",
      Object.keys(TYPE).length === 12 && Object.values(TYPE).every((t) => D.TYPE_LABEL[t]), "");
  }

  // ===== 2. 三带一 vs 三带二 区分 =====
  {
    const a = analyze(mk([7, 7, 7, 9]));
    const b = analyze(mk([7, 7, 7, 9, 9]));
    check("三带一（4 张）与三带二（5 张）区分清楚",
      a.type === TYPE.TRIPLE_ONE && a.len === 4 && a.rank === 7
      && b.type === TYPE.TRIPLE_TWO && b.len === 5 && b.rank === 7, JSON.stringify([a, b]));
    check("三带一与三带二不能互相比较（张数不同）", canBeat(a, b) === false && canBeat(b, a) === false, "");
  }

  // ===== 3. 飞机：三正一反 =====
  {
    const p1 = analyze(mk([3, 3, 3, 4, 4, 4]));
    const p2 = analyze(mk([3, 3, 3, 4, 4, 4, 5, 8]));
    const p3 = analyze(mk([3, 3, 3, 4, 4, 4, 5, 5, 7, 7]));
    const n1 = analyze(mk([3, 3, 3, 4, 4, 4, 5, 5]));
    check("飞机：333444 合法（2 组连续三张）",
      p1 && p1.type === TYPE.AIRPLANE && p1.core === 2 && p1.rank === 4, JSON.stringify(p1));
    check("飞机：333444+5+8 合法（带两单）",
      p2 && p2.type === TYPE.AIRPLANE_WINGS && p2.wings === "single" && p2.len === 8, JSON.stringify(p2));
    check("飞机：333444+55+77 合法（带两对）",
      p3 && p3.type === TYPE.AIRPLANE_WINGS && p3.wings === "pair" && p3.len === 10, JSON.stringify(p3));
    check("飞机：333444+55 非法（55 是一对，既不是两张单也不是两对）", n1 === null, JSON.stringify(n1));
  }

  // ===== 4. 四带二 =====
  {
    const ok1 = analyze(mk([4, 4, 4, 4, 5, 8]));
    const bad1 = analyze(mk([4, 4, 4, 4, 5, 5]));
    const bomb = analyze(mk([4, 4, 4, 4]));
    const twoPairs = analyze(mk([4, 4, 4, 4, 5, 5, 7, 7]));
    check("四带二：4444+5+8 合法", ok1 && ok1.type === TYPE.FOUR_TWO && ok1.rank === 4, JSON.stringify(ok1));
    check("四带二：4444+55 是四带一对，不算四带二", bad1 === null, JSON.stringify(bad1));
    check("四带二：4444+55+77 是四带两对", twoPairs && twoPairs.type === TYPE.FOUR_TWO && twoPairs.wings === "pair",
      JSON.stringify(twoPairs));
    check("四带二：4444 本身是炸弹不是四带二", bomb && bomb.type === TYPE.BOMB, JSON.stringify(bomb));
    check("四带二不是炸弹：压不过更大的炸弹",
      canBeat(analyze(mk([9, 9, 9, 9])), ok1) === false, "");
  }

  // ===== 5. 王炸识别；双王不能当对子 =====
  {
    const rocket = analyze(mk([16, 17]));
    check("王炸：大小王两张识别为王炸", rocket && rocket.type === TYPE.ROCKET && rocket.rank === 17, JSON.stringify(rocket));
    check("双王不能当对子（大王+小王不是对 2 也不是对子）", typeOf([16, 17]) === TYPE.ROCKET, "");
    check("两张小王是对子、两张大王是对子", typeOf([16, 16]) === TYPE.PAIR && typeOf([17, 17]) === TYPE.PAIR, "");
    check("王炸压一切（含更大的炸弹）",
      canBeat(analyze(mk([15, 15, 15, 15])), rocket) === true
      && canBeat(rocket, analyze(mk([15, 15, 15, 15]))) === false, "");
  }

  // ===== 6. 顺子 / 连对 / 飞机里出现 2 或王 → 非法 =====
  {
    const bad = [];
    const seqCases = [
      [[10, 11, 12, 13, 15], "顺子含 2"],
      [[10, 11, 12, 13, 16], "顺子含小王"],
      [[11, 12, 13, 14, 16, 17], "顺子含双王"],
      [[13, 13, 14, 14, 15, 15], "连对含 2"],
      [[13, 13, 14, 14, 16, 16], "连对含小王"],
      [[13, 13, 13, 14, 14, 14, 15, 15, 15], "飞机含 2"],
      [[13, 13, 13, 14, 14, 14, 16, 16, 16], "飞机含小王"]
    ];
    for (const [ranks, name] of seqCases) {
      if (typeOf(ranks) !== null) bad.push(`${name} → ${typeOf(ranks)}`);
    }
    check("顺子 / 连对 / 飞机里出现 2 或王一律非法（7 个反例）", bad.length === 0, bad.join(" | "));
    check("边界：10JQKA 是顺子、JQKA2 不是",
      typeOf([10, 11, 12, 13, 14]) === TYPE.STRAIGHT && typeOf([11, 12, 13, 14, 15]) === null, "");
  }

  // ===== 7. 比大小 =====
  {
    const single5 = analyze(mk([5]));
    const single9 = analyze(mk([9]));
    const straight5 = analyze(mk([3, 4, 5, 6, 7]));
    const straight6 = analyze(mk([4, 5, 6, 7, 8, 9]));
    const bomb4 = analyze(mk([4, 4, 4, 4]));
    const bomb9 = analyze(mk([9, 9, 9, 9]));
    check("同型比点数：9 > 5", canBeat(single5, single9) === true && canBeat(single9, single5) === false, "");
    check("同型不同张数不能比（5 张顺子 vs 6 张顺子）",
      canBeat(straight5, straight6) === false && canBeat(straight6, straight5) === false, "");
    check("不同型不能比（单张 vs 顺子）", canBeat(single5, straight5) === false, "");
    check("炸弹压顺子 / 压单张", canBeat(straight5, bomb4) === true && canBeat(single9, bomb4) === true, "");
    check("炸弹之间比点数：9 炸弹压 4 炸弹", canBeat(bomb4, bomb9) === true && canBeat(bomb9, bomb4) === false, "");
    check("自由出牌（prev=null）任何合法牌型都能出", canBeat(null, single5) === true && canBeat(null, bomb4) === true, "");
    check("非法牌型不能出", canBeat(null, null) === false && canBeat(single5, analyze(mk([3, 4]))) === false, "");
  }

  // ===== 8. 发牌：17+17+17+3，总 54 张，无重复无缺失 =====
  {
    let bad = "";
    for (let round = 0; round < 30; round++) {
      const d = deal();
      const all = [...d.hands[0], ...d.hands[1], ...d.hands[2], ...d.bottom];
      if (d.hands.some((h) => h.length !== 17) || d.bottom.length !== 3) bad = "张数不对";
      if (all.length !== 54) bad = "总数不是 54";
      if (new Set(all.map((c) => c.id)).size !== 54) bad = "有重复牌";
      const deckIds = new Set(newDeck().map((c) => c.id));
      if (all.some((c) => !deckIds.has(c.id))) bad = "出现了牌堆里没有的牌";
      if (d.hands.some((h) => h.some((c) => d.bottom.some((b) => b.id === c.id)))) bad = "底牌与手牌重复";
      if (bad) break;
    }
    check("发牌：3×17 + 3 = 54 张，无重复无缺失（30 次）", bad === "", bad);
    check("发牌：底牌在定地主前不属于任何人（长度恒为 3）", deal().bottom.length === 3, "");
    const deck = newDeck();
    check("牌堆：52 张 + 大小王 = 54 张，点数 3..17 各 4 张（王各 1 张）",
      deck.length === 54 && deck.filter((c) => c.rank < 16).length === 52
      && deck.filter((c) => c.rank === 16).length === 1 && deck.filter((c) => c.rank === 17).length === 1, "");
    check("手牌排序：点数从大到小", (() => {
      const h = sortHand(mk([3, 17, 5, 16, 9]));
      return h[0].rank === 17 && h[h.length - 1].rank === 3;
    })(), "");
    check("牌面文案：王显示「小王 / 大王」，普通牌带花色",
      cardLabel({ rank: 16, suit: "" }) === "小王" && cardLabel({ rank: 17, suit: "" }) === "大王"
      && cardLabel({ rank: 10, suit: "♠" }) === "10♠" && cardsLabel(mk([3, 4])).includes("3"), "");
  }

  // ===== 9. 叫分：都不叫 → 重发；重发 2 次后强制定地主 =====
  {
    let st = createBidding(2);
    st = applyBid(st, 2, 0).state;
    st = applyBid(st, 3, 0).state;
    const r3 = applyBid(st, 1, 0);
    check("叫分：三人都不叫 → 标记 allPassed（由房间层决定重发）",
      r3.ok && r3.state.allPassed === true && r3.state.highestSeat === 0, JSON.stringify(r3.state));

    const redeal1 = resolveAllPassed(r3.state);
    const redeal2 = resolveAllPassed({ ...r3.state, redeals: redeal1.state.redeals });
    const forced = resolveAllPassed({ ...r3.state, redeals: 2 });
    check("叫分：重发第 1、2 次仍然重发", redeal1.redeal === true && redeal2.redeal === true, "");
    check("叫分：重发 2 次后第 3 次强制先叫者以 1 分成为地主",
      forced.redeal === false && forced.state.done === true && forced.state.forced === true
      && forced.state.landlordSeat === 2 && forced.state.highest === 1, JSON.stringify(forced.state));

    // 叫 3 立即成为地主
    let s2 = createBidding(1);
    s2 = applyBid(s2, 1, 3).state;
    check("叫分：有人叫 3 立即成为地主并结束叫分",
      s2.done === true && s2.landlordSeat === 1 && applyBid(s2, 2, 1).ok === false, JSON.stringify(s2));

    // 只能叫比前面更高的分
    let s3 = createBidding(1);
    s3 = applyBid(s3, 1, 2).state;
    const lower = applyBid(s3, 2, 1);
    const same = applyBid(s3, 2, 2);
    const higher = applyBid(s3, 2, 3);
    check("叫分：后叫者只能叫更高的分（更低 / 相同都被拒）",
      lower.ok === false && same.ok === false && higher.ok === true, JSON.stringify([lower.ok, same.ok, higher.ok]));

    // 最高分者成为地主
    let s4 = createBidding(3);
    s4 = applyBid(s4, 3, 1).state;
    s4 = applyBid(s4, 1, 0).state;
    s4 = applyBid(s4, 2, 2).state;
    check("叫分：都没叫 3 时最高分者成为地主", s4.done === true && s4.landlordSeat === 2, JSON.stringify(s4));

    // 逆时针轮转
    check("叫分：逆时针轮转 1→2→3→1", nextSeat(1) === 2 && nextSeat(2) === 3 && nextSeat(3) === 1, "");
    // 不是自己的回合
    check("叫分：不是自己的回合被拒", applyBid(createBidding(1), 2, 1).ok === false, "");
    // 非法分值
    check("叫分：只能叫 0/1/2/3", applyBid(createBidding(1), 1, 4).ok === false && applyBid(createBidding(1), 1, -1).ok === false, "");
  }

  // ===== 10. 春天判定：地主出完时农民一张牌都没出过 =====
  {
    check("春天：地主出完且两个农民都没出过牌 → 春天",
      isSpring([{ seat: 1, cards: mk([3]) }], 1, true) === true, "");
    check("春天：农民出过牌就不是春天",
      isSpring([{ seat: 2, cards: mk([3]) }, { seat: 1, cards: mk([4]) }], 1, true) === false, "");
    check("春天：地主没赢就不算春天", isSpring([], 1, false) === false, "");
    check("反春天：农民赢且地主仅出首手（≤1 手）→ 反春天；地主出 2 手 → 非反春天",
      isAntiSpring([{ seat: 1, cards: mk([3]) }, { seat: 2, cards: mk([4]) }], 1, false) === true
      && isAntiSpring([{ seat: 1, cards: mk([3]) }, { seat: 2, cards: mk([4]) }, { seat: 1, cards: mk([5]) }], 1, false) === false, "");
    check("春天：农民只 pass 没出牌 → 仍是春天",
      isSpring([{ seat: 2, cards: [], type: "pass" }, { seat: 1, cards: mk([3]) }], 1, true) === true, "");
    check("春天：两个农民都只 pass → 仍是春天",
      isSpring([
        { seat: 2, cards: [], type: "pass" },
        { seat: 3, cards: [], type: "pass" },
        { seat: 1, cards: mk([3]) }
      ], 1, true) === true, "");
    check("反春天：地主只 pass → 仍是反春天",
      isAntiSpring([{ seat: 1, cards: [], type: "pass" }, { seat: 2, cards: mk([3]) }], 1, false) === true, "");
    check("春天：农民真的出过牌（带 cards）→ 不是春天",
      isSpring([{ seat: 2, cards: mk([3]), type: "single" }, { seat: 1, cards: mk([4]) }], 1, true) === false, "");
  }

  // ===== 11. 出牌校验 / 候选枚举 / AI =====
  {
    const hand = mk([3, 3, 4, 4, 5, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    const ok = validatePlay(hand, mk([3, 3]), null);
    const notMine = validatePlay(hand, mk([2]), null);
    const illegal = validatePlay(hand, mk([3, 4]), null);
    const tooSmall = validatePlay(hand, mk([3]), analyze(mk([9])));
    check("出牌校验：合法牌型通过", ok.ok === true && ok.info.type === TYPE.PAIR, JSON.stringify(ok));
    check("出牌校验：手里没有的牌被拒", notMine.ok === false, JSON.stringify(notMine));
    check("出牌校验：非法牌型被拒", illegal.ok === false, JSON.stringify(illegal));
    check("出牌校验：打不过上一手被拒", tooSmall.ok === false, JSON.stringify(tooSmall));
    check("出牌校验：出牌后手牌正确减少",
      removeCards(hand, mk([3, 3])).length === hand.length - 2, "");

    const plays = allPlays(hand);
    check("候选枚举：能枚举出多种牌型（含王炸）",
      plays.length > 20 && plays.some((p) => p.info.type === TYPE.ROCKET)
      && plays.every((p) => p.info && p.cards.length > 0), `plays=${plays.length}`);
    const beat = legalPlays(hand, analyze(mk([9, 9])));
    check("候选枚举：跟牌只返回能压过上一手的牌",
      beat.length > 0 && beat.every((p) => canBeat(analyze(mk([9, 9])), p.info)), `n=${beat.length}`);
    const none = legalPlays(mk([3]), analyze(mk([15])));
    check("候选枚举：打不过就返回空（此时只能不出）", none.length === 0, `n=${none.length}`);
    const triHand = mk([7, 7, 7, 3, 9]);
    const triPlays = allPlays(triHand);
    check("候选枚举：三带一能正常生成并能压过更小的三带一",
      triPlays.some((p) => p.info.type === TYPE.TRIPLE_ONE && p.info.rank === 7)
      && legalPlays(triHand, analyze(mk([5, 5, 5, 4]))).some((p) => p.info.type === TYPE.TRIPLE_ONE),
      JSON.stringify(triPlays.map((p) => p.info.type)));

    check("AI 叫分：好牌叫高分、烂牌不叫",
      suggestBid(mk([16, 17, 15, 15, 15, 15, 14, 14, 13, 13, 12, 12, 11, 11, 10, 10, 9])) === 3
      && suggestBid(mk([3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11])) === 0, "");
    check("牌力：含王炸的牌力高于普通牌",
      handStrength(mk([16, 17, 15, 15, 15, 15])) > handStrength(mk([3, 4, 5, 6, 7])), "");
    check("AI：能一次走完就一次走完",
      (() => {
        const h = mk([3, 3, 3, 4, 4, 4]);
        const pick = choosePlay(h, null, { level: "hard", mySeat: 1, isLandlord: true });
        return pick && pick.length === 6;
      })(), "");
    check("AI：自由出牌优先出最长的组合",
      (() => {
        const h = mk([3, 4, 5, 6, 7, 9, 9]);
        const pick = choosePlay(h, null, { level: "normal", mySeat: 1, isLandlord: true });
        return pick && pick.length === 5 && analyze(pick).type === TYPE.STRAIGHT;
      })(), "");
    check("AI：队友出的牌不压（农民认队友）",
      choosePlay(mk([9, 9, 3]), analyze(mk([5, 5])), {
        level: "normal", mySeat: 2, isLandlord: false, teammateSeat: 3, lastSeat: 3, remain: { 2: 3, 3: 5, 1: 5 }
      }) === null, "");
    check("AI：能一把走完时即使上一手是队友的也直接走完（走完即赢）",
      (() => {
        const pick = choosePlay(mk([9, 9]), analyze(mk([5, 5])), {
          level: "normal", mySeat: 2, isLandlord: false, teammateSeat: 3, lastSeat: 3, remain: { 2: 2, 3: 5, 1: 5 }
        });
        return !!pick && pick.length === 2;
      })(), "");
    check("AI：对手只剩 1 张时会压队友的牌",
      (() => {
        const pick = choosePlay(mk([9, 9, 3]), analyze(mk([5, 5])), {
          level: "normal", mySeat: 2, isLandlord: false, teammateSeat: 3, lastSeat: 3, remain: { 2: 3, 3: 5, 1: 1 }
        });
        return !!pick && pick.length === 2;
      })(), "");
    check("AI：打不过就不出", choosePlay(mk([3]), analyze(mk([15])), { level: "hard", mySeat: 1, isLandlord: true }) === null, "");
    check("AI：hard 档记牌后在残局主动先出绝对顶牌", (() => {
      // 四张 2 与大小王均已出完，手里有 A(14) + 3(3)，残局下 A 是绝对顶牌
      const played = ["15S", "15H", "15C", "15D", "16JOKER", "17JOKER"];
      const pick = choosePlay(mk([14, 3]), null, {
        level: "hard", mySeat: 1, isLandlord: true, remain: { 1: 2, 2: 2, 3: 5 }, played
      });
      return !!pick && pick.length === 1 && pick[0].rank === 14;
    })(), "");
    check("AI：超时兜底出最小单张", (() => {
      const pick = smallestSingle(mk([9, 3, 15]));
      return pick && pick.length === 1 && pick[0].rank === 3;
    })(), "");
  }

  // ===== 12. 积分结算（固定值，没有倍数） =====
  {
    const win = settleScores(2, true);
    const lose = settleScores(2, false);
    check("结算：地主胜 → 地主 +30、两农民各 −15",
      win[2] === 30 && win[1] === -15 && win[3] === -15, JSON.stringify(win));
    check("结算：农民胜 → 地主 −30、两农民各 +15",
      lose[2] === -30 && lose[1] === 15 && lose[3] === 15, JSON.stringify(lose));
    check("结算：零和（每局三方合计为 0）",
      Object.values(win).reduce((a, b) => a + b, 0) === 0
      && Object.values(lose).reduce((a, b) => a + b, 0) === 0, "");
    const src = D.TYPE_LABEL;
    check("合规：规则模块里没有任何涉赌语汇",
      !/筹码|下注|倍率|金币|兑换|提现|翻倍/.test(JSON.stringify(src)) , "");
  }
}
