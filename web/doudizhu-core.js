// MiniArcade 斗地主（doudizhu）规则引擎
//
// **纯函数**：不 import DO、不读 storage、不碰 D1，可直接单测（tests/suite-doudizhu-rules.mjs）。
// **本文件不 import 任何模块**：`web/doudizhu-core.js` 是它的逐字节副本（测试里有 MD5 守卫），
// 回放页直接 import 同一个引擎判定牌型，不在前端另写一份。
//
// 口径（任务书 7.1）：
//  - 54 张 = 52 + 大小王；3 人各 17 张 + 3 张底牌
//  - 点数序（小→大）：3 4 5 6 7 8 9 10 J Q K A 2 小王 大王
//    内部整数编码：3=3 … 10=10、J=11、Q=12、K=13、A=14、2=15、小王=16、大王=17；花色只用于显示
//  - 12 种牌型：单 / 对 / 三 / 三带一 / 三带二 / 顺子 / 连对 / 飞机 / 飞机带翅膀 / 四带二 / 炸弹 / 王炸
//  - 非炸弹必须「同型 + 同张数」才能比；炸弹压所有非炸弹；王炸压一切；**四带二不是炸弹**
//  - 合规：**只计积分与胜负**。本文件不出现任何涉赌语汇，也不做倍数 / 翻倍机制

// ===== 牌与点数 =====
export const RANK_MIN = 3;
export const RANK_MAX = 17;
export const JOKER_SMALL = 16;
export const JOKER_BIG = 17;
export const TWO = 15;                       // 2：顺子 / 连对 / 飞机里都不能出现
export const SEQ_MAX = 14;                   // 顺子 / 连对 / 飞机允许的最大点数（A）
export const SUITS = ["♠", "♥", "♣", "♦"];
export const RANK_LABEL = {
  3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8", 9: "9", 10: "10",
  11: "J", 12: "Q", 13: "K", 14: "A", 15: "2", 16: "小王", 17: "大王"
};

export const TYPE = {
  SINGLE: "single",
  PAIR: "pair",
  TRIPLE: "triple",
  TRIPLE_ONE: "triple_one",
  TRIPLE_TWO: "triple_two",
  STRAIGHT: "straight",
  PAIRS_RUN: "pairs_run",
  AIRPLANE: "airplane",
  AIRPLANE_WINGS: "airplane_wings",
  FOUR_TWO: "four_two",
  BOMB: "bomb",
  ROCKET: "rocket"
};
export const TYPE_LABEL = {
  single: "单张", pair: "对子", triple: "三张", triple_one: "三带一", triple_two: "三带二",
  straight: "顺子", pairs_run: "连对", airplane: "飞机", airplane_wings: "飞机带翅膀",
  four_two: "四带二", bomb: "炸弹", rocket: "王炸"
};

// 拒绝采样：把 32 位随机数均匀映射到 [0, max)
function randomInt(max) {
  const n = Math.floor(Number(max));
  if (!(n > 0)) return 0;
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let v = 0;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % n;
}

// 原地 Fisher-Yates 洗牌（与 worker/rng.js 的 shuffle 完全一致；**不可种子化**，
// 所以发牌结果必须原样落库才能复盘）
export function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// 一副新牌：54 张，每张 { id, rank, suit }（id 唯一，花色只用于显示）
export function newDeck() {
  const deck = [];
  for (let rank = 3; rank <= 15; rank++) {
    for (const suit of SUITS) deck.push({ id: `${rank}${suit}`, rank, suit });
  }
  deck.push({ id: "16JOKER", rank: JOKER_SMALL, suit: "" });
  deck.push({ id: "17JOKER", rank: JOKER_BIG, suit: "" });
  return deck;
}

// 发牌：3 人各 17 张 + 3 张底牌（底牌在定地主前谁都不能看，由房间层持有）
export function deal(shuffleFn = shuffle) {
  const deck = shuffleFn(newDeck().slice());
  const hands = [[], [], []];
  for (let i = 0; i < 51; i++) hands[i % 3].push(deck[i]);
  const bottom = deck.slice(51, 54);
  return { hands: hands.map(sortHand), bottom: sortHand(bottom) };
}

// 手牌排序：点数从大到小，同点数按花色固定顺序（只影响显示，不影响判定）
export function sortHand(cards) {
  const suitOrder = { "♠": 0, "♥": 1, "♣": 2, "♦": 3, "": 4 };
  return (cards || []).slice().sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return (suitOrder[a.suit] ?? 9) - (suitOrder[b.suit] ?? 9);
  });
}

export function cardLabel(card) {
  if (!card) return "";
  return card.rank >= JOKER_SMALL ? RANK_LABEL[card.rank] : `${RANK_LABEL[card.rank]}${card.suit}`;
}

export function cardsLabel(cards) {
  return (cards || []).map(cardLabel).join(" ");
}

// ===== 牌型判定 =====
// 返回 { type, rank, len, core } 或 null（非法牌型）
//   rank = 比较用的主点数；len = 张数（比大小时必须同型同张数）；core = 主体张数（飞机 / 顺子的主体长度）
export function analyze(cards) {
  const list = Array.isArray(cards) ? cards : [];
  const n = list.length;
  if (!n) return null;
  const counts = new Map();
  for (const c of list) {
    const r = Number(c && c.rank);
    if (!Number.isInteger(r) || r < RANK_MIN || r > RANK_MAX) return null;
    counts.set(r, (counts.get(r) || 0) + 1);
  }
  // 同一张牌不能出现两次（id 唯一）
  const ids = new Set(list.map((c) => String(c && c.id)));
  if (ids.size !== n) return null;

  const ranks = [...counts.keys()].sort((a, b) => a - b);
  const byCount = (k) => ranks.filter((r) => counts.get(r) === k);
  const maxRank = ranks[ranks.length - 1];

  // 王炸：恰好大小王两张
  if (n === 2 && counts.has(JOKER_SMALL) && counts.has(JOKER_BIG)) {
    return { type: TYPE.ROCKET, rank: JOKER_BIG, len: 2, core: 2 };
  }
  if (n === 1) return { type: TYPE.SINGLE, rank: maxRank, len: 1, core: 1 };
  if (n === 2) {
    if (ranks.length === 1) return { type: TYPE.PAIR, rank: maxRank, len: 2, core: 2 };
    return null;
  }
  if (n === 3) {
    if (ranks.length === 1) return { type: TYPE.TRIPLE, rank: maxRank, len: 3, core: 3 };
    return null;
  }
  if (n === 4) {
    if (ranks.length === 1) return { type: TYPE.BOMB, rank: maxRank, len: 4, core: 4 };
    const tri = byCount(3);
    if (tri.length === 1) return { type: TYPE.TRIPLE_ONE, rank: tri[0], len: 4, core: 3 };
    return null;
  }
  if (n === 5) {
    const tri = byCount(3);
    const pair = byCount(2);
    if (tri.length === 1 && pair.length === 1) {
      return { type: TYPE.TRIPLE_TWO, rank: tri[0], len: 5, core: 3 };
    }
  }

  // 顺子：≥5 张连续单牌，且不含 2 / 王
  if (n >= 5 && ranks.length === n && maxRank <= SEQ_MAX && isConsecutive(ranks)) {
    return { type: TYPE.STRAIGHT, rank: maxRank, len: n, core: n };
  }

  // 连对：≥3 对连续对子，且不含 2 / 王
  if (n >= 6 && n % 2 === 0 && ranks.length === n / 2 && ranks.every((r) => counts.get(r) === 2)
    && maxRank <= SEQ_MAX && isConsecutive(ranks)) {
    return { type: TYPE.PAIRS_RUN, rank: maxRank, len: n, core: n / 2 };
  }

  // 飞机 / 飞机带翅膀：≥2 组连续三张（不含 2 / 王）
  const triples = byCount(3);
  const quads = byCount(4);
  if (triples.length >= 2 && quads.length === 0) {
    const run = longestRun(triples.filter((r) => r <= SEQ_MAX));
    if (run.length >= 2) {
      const k = run.length;
      const core = 3 * k;
      if (n === core) {
        return { type: TYPE.AIRPLANE, rank: run[run.length - 1], len: n, core: k };
      }
      // 翅膀：k 张单牌（点数必须互不相同）或 k 个对子
      const rest = ranks.filter((r) => !run.includes(r));
      if (n === core + k && rest.length === k && rest.every((r) => counts.get(r) === 1)) {
        return { type: TYPE.AIRPLANE_WINGS, rank: run[run.length - 1], len: n, core: k, wings: "single" };
      }
      if (n === core + 2 * k && rest.length === k && rest.every((r) => counts.get(r) === 2)) {
        return { type: TYPE.AIRPLANE_WINGS, rank: run[run.length - 1], len: n, core: k, wings: "pair" };
      }
    }
  }

  // 四带二：4 张同点 + 2 张单（两张单必须不同点）或 2 个对子；**四带一对不算四带二**
  if (quads.length === 1) {
    const four = quads[0];
    const rest = ranks.filter((r) => r !== four);
    if (n === 6 && rest.length === 2 && rest.every((r) => counts.get(r) === 1)) {
      return { type: TYPE.FOUR_TWO, rank: four, len: 6, core: 4, wings: "single" };
    }
    if (n === 8 && rest.length === 2 && rest.every((r) => counts.get(r) === 2)) {
      return { type: TYPE.FOUR_TWO, rank: four, len: 8, core: 4, wings: "pair" };
    }
  }
  return null;
}

function isConsecutive(sortedRanks) {
  for (let i = 1; i < sortedRanks.length; i++) {
    if (sortedRanks[i] !== sortedRanks[i - 1] + 1) return false;
  }
  return true;
}

// 从小到大排好的点数里取最长的一段连续序列
function longestRun(sortedRanks) {
  let best = [];
  let cur = [];
  for (const r of sortedRanks) {
    if (!cur.length || r === cur[cur.length - 1] + 1) cur.push(r);
    else {
      if (cur.length > best.length) best = cur;
      cur = [r];
    }
  }
  if (cur.length > best.length) best = cur;
  return best;
}

// ===== 比大小 =====
// prev / cur 都是 analyze 的返回值；prev 为 null 表示自由出牌（任何合法牌型都能出）
export function canBeat(prev, cur) {
  if (!cur) return false;
  if (!prev) return true;
  if (cur.type === TYPE.ROCKET) return true;
  if (prev.type === TYPE.ROCKET) return false;
  if (cur.type === TYPE.BOMB) {
    if (prev.type !== TYPE.BOMB) return true;
    return cur.rank > prev.rank;
  }
  if (prev.type === TYPE.BOMB) return false;
  if (cur.type !== prev.type) return false;
  if (cur.len !== prev.len) return false;
  if ((cur.wings || "") !== (prev.wings || "") || (cur.core || 0) !== (prev.core || 0)) return false;
  return cur.rank > prev.rank;
}

// 校验一手牌能不能出：手牌里必须真的含有这些牌，且牌型合法、且能压过上一手
export function validatePlay(hand, cards, prev) {
  const list = Array.isArray(cards) ? cards : [];
  if (!list.length) return { ok: false, reason: "没有选择任何牌" };
  const have = new Map((hand || []).map((c) => [String(c.id), c]));
  for (const c of list) {
    if (!have.has(String(c && c.id))) return { ok: false, reason: "你手里没有这些牌" };
  }
  const info = analyze(list);
  if (!info) return { ok: false, reason: "这不是合法牌型" };
  if (!canBeat(prev, info)) return { ok: false, reason: "打不过上一手" };
  return { ok: true, info };
}

// 从手牌里移除打出的牌，返回新数组
export function removeCards(hand, cards) {
  const used = new Set((cards || []).map((c) => String(c.id)));
  return (hand || []).filter((c) => !used.has(String(c.id)));
}

// ===== 候选牌型枚举（AI 与「提示」按钮共用）=====
// 从 hand 里按点数分组
function groupByRank(hand) {
  const map = new Map();
  for (const c of hand || []) {
    if (!map.has(c.rank)) map.set(c.rank, []);
    map.get(c.rank).push(c);
  }
  return map;
}

function pick(group, n) {
  return (group || []).slice(0, n);
}

// 枚举所有「能出」的牌型（自由出牌用）；返回 [{cards, info}]
export function allPlays(hand) {
  const groups = groupByRank(hand);
  const ranks = [...groups.keys()].sort((a, b) => a - b);
  const out = [];
  const push = (cards) => {
    const info = analyze(cards);
    if (info) out.push({ cards, info });
  };

  for (const r of ranks) {
    const g = groups.get(r);
    push(pick(g, 1));
    if (g.length >= 2) push(pick(g, 2));
    if (g.length >= 3) push(pick(g, 3));
    if (g.length >= 4) push(pick(g, 4));
  }
  // 三带一 / 三带二（带最小的单 / 对，避免把好牌拆掉）
  for (const r of ranks) {
    const g = groups.get(r);
    if (g.length < 3) continue;
    const others = ranks.filter((x) => x !== r);
    if (others.length) push([...pick(g, 3), ...pick(groups.get(others[0]), 1)]);
    const pairRank = others.find((x) => groups.get(x).length >= 2);
    if (pairRank !== undefined) push([...pick(g, 3), ...pick(groups.get(pairRank), 2)]);
  }
  // 顺子
  const seqRanks = ranks.filter((r) => r <= SEQ_MAX);
  for (let start = 0; start < seqRanks.length; start++) {
    const run = [seqRanks[start]];
    for (let i = start + 1; i < seqRanks.length; i++) {
      if (seqRanks[i] !== run[run.length - 1] + 1) break;
      run.push(seqRanks[i]);
      if (run.length >= 5) push(run.map((r) => pick(groups.get(r), 1)[0]));
    }
  }
  // 连对
  const pairRanks = ranks.filter((r) => r <= SEQ_MAX && groups.get(r).length >= 2);
  for (let start = 0; start < pairRanks.length; start++) {
    const run = [pairRanks[start]];
    for (let i = start + 1; i < pairRanks.length; i++) {
      if (pairRanks[i] !== run[run.length - 1] + 1) break;
      run.push(pairRanks[i]);
      if (run.length >= 3) push(run.flatMap((r) => pick(groups.get(r), 2)));
    }
  }
  // 飞机（不带 / 带翅膀）
  const triRanks = ranks.filter((r) => r <= SEQ_MAX && groups.get(r).length >= 3);
  for (let start = 0; start < triRanks.length; start++) {
    const run = [triRanks[start]];
    for (let i = start + 1; i < triRanks.length; i++) {
      if (triRanks[i] !== run[run.length - 1] + 1) break;
      run.push(triRanks[i]);
      const core = run.flatMap((r) => pick(groups.get(r), 3));
      push(core);
      const rest = ranks.filter((x) => !run.includes(x));
      const singles = rest.filter((x) => groups.get(x).length >= 1).slice(0, run.length);
      if (singles.length === run.length) push([...core, ...singles.map((x) => pick(groups.get(x), 1)[0])]);
      const pairs = rest.filter((x) => groups.get(x).length >= 2).slice(0, run.length);
      if (pairs.length === run.length) push([...core, ...pairs.flatMap((x) => pick(groups.get(x), 2))]);
    }
  }
  // 四带二
  for (const r of ranks) {
    const g = groups.get(r);
    if (g.length < 4) continue;
    const rest = ranks.filter((x) => x !== r);
    const twoSingles = rest.filter((x) => groups.get(x).length >= 1).slice(0, 2);
    if (twoSingles.length === 2) push([...pick(g, 4), ...twoSingles.map((x) => pick(groups.get(x), 1)[0])]);
    const twoPairs = rest.filter((x) => groups.get(x).length >= 2).slice(0, 2);
    if (twoPairs.length === 2) push([...pick(g, 4), ...twoPairs.flatMap((x) => pick(groups.get(x), 2))]);
  }
  // 王炸
  if (groups.has(JOKER_SMALL) && groups.has(JOKER_BIG)) {
    push([groups.get(JOKER_SMALL)[0], groups.get(JOKER_BIG)[0]]);
  }
  return out;
}

// 能压过 prev 的所有出法（跟牌 / 提示用）；prev 为 null 时等于 allPlays
export function legalPlays(hand, prev) {
  const all = allPlays(hand);
  if (!prev) return all;
  return all.filter((p) => canBeat(prev, p.info));
}

// ===== 叫分与牌力 =====
// 手牌强度：大牌数（2 / 王）+ 炸弹 + 连牌潜力；返回 0–3 的建议叫分（0 = 不叫）
export function suggestBid(hand) {
  const groups = groupByRank(hand);
  let big = 0;
  for (const r of groups.keys()) {
    if (r === TWO) big += groups.get(r).length;
    if (r === JOKER_SMALL) big += 1;
    if (r === JOKER_BIG) big += 2;
  }
  const bombs = [...groups.values()].filter((g) => g.length === 4).length;
  const rocket = groups.has(JOKER_SMALL) && groups.has(JOKER_BIG);
  const runs = [...groups.keys()].filter((r) => r <= SEQ_MAX).length;
  const score = big + bombs * 2.5 + (rocket ? 3 : 0) + (runs >= 8 ? 1 : 0);
  if (score >= 9) return 3;
  if (score >= 6) return 2;
  if (score >= 3) return 1;
  return 0;
}

// 实时胜率用的「手牌强度」：大牌数 + 炸弹数（0–1 归一化）
export function handStrength(hand) {
  const groups = groupByRank(hand);
  let big = 0;
  for (const r of groups.keys()) {
    if (r === TWO) big += groups.get(r).length;
    if (r === JOKER_SMALL) big += 1;
    if (r === JOKER_BIG) big += 2;
  }
  const bombs = [...groups.values()].filter((g) => g.length === 4).length;
  const rocket = groups.has(JOKER_SMALL) && groups.has(JOKER_BIG) ? 1 : 0;
  return Math.min(1, (big + bombs * 3 + rocket * 2) / 12);
}

// ===== 出牌 AI =====
// ctx = { level, isLandlord, teammateSeat, lastSeat, remain: {seat: n}, played: [card...] }
//   level: easy / normal / hard；isLandlord: 自己是不是地主；teammateSeat: 农民队友的座位（地主为 0）
//   lastSeat: 上一手是谁出的；remain: 各座位剩余张数；played: 已经出过的牌（hard 档记牌用）
// 返回要打出的牌数组；返回 null 表示「不出」
export function choosePlay(hand, prev, ctx = {}) {
  const list = Array.isArray(hand) ? hand : [];
  if (!list.length) return null;
  const level = String(ctx.level || "normal");
  const options = legalPlays(list, prev);
  if (!options.length) return null;

  const remain = ctx.remain || {};
  const mySeat = Number(ctx.mySeat) || 0;
  const lastSeat = Number(ctx.lastSeat) || 0;
  const isLandlord = !!ctx.isLandlord;
  // 队友出的牌不压（农民必须认队友）；地主没有队友
  const teammatePlayed = !isLandlord && lastSeat && ctx.teammateSeat && Number(lastSeat) === Number(ctx.teammateSeat);

  // 能一次走完就直接走完
  const finish = options.find((p) => p.cards.length === list.length);
  if (finish) return finish.cards;

  // 对手快走完了：优先出大牌压制 / 必要时炸
  const foeLeft = Object.entries(remain)
    .filter(([seat]) => Number(seat) !== mySeat && (isLandlord || Number(seat) !== Number(ctx.teammateSeat)))
    .map(([, n]) => Number(n) || 0);
  const foeDanger = foeLeft.some((n) => n > 0 && n <= 2);

  const rankOf = (p) => (p.info.type === TYPE.ROCKET ? 100 : p.info.type === TYPE.BOMB ? 50 + p.info.rank : p.info.rank);
  const nonBomb = options.filter((p) => p.info.type !== TYPE.BOMB && p.info.type !== TYPE.ROCKET);
  const bombs = options.filter((p) => p.info.type === TYPE.BOMB || p.info.type === TYPE.ROCKET);

  // hard 档记牌器：根据全副牌 - 己方手牌 - 已出牌(ctx.played) 推算外界剩余的最高单张/对子
  let maxUnseenSingle = JOKER_BIG;
  let maxUnseenPair = TWO;
  if (level === "hard") {
    const unseen = new Map();
    for (let r = 3; r <= TWO; r++) unseen.set(r, 4);
    unseen.set(JOKER_SMALL, 1);
    unseen.set(JOKER_BIG, 1);
    const dec = (c) => {
      let r = 0;
      if (c && typeof c === "object") r = Number(c.rank) || 0;
      else if (typeof c === "string") {
        const m = c.match(/^(\d+)/);
        r = m ? Number(m[1]) : 0;
      }
      if (r && unseen.has(r)) unseen.set(r, Math.max(0, unseen.get(r) - 1));
    };
    for (const c of list) dec(c);
    for (const c of (Array.isArray(ctx.played) ? ctx.played : [])) dec(c);
    maxUnseenSingle = 0;
    maxUnseenPair = 0;
    for (let r = JOKER_BIG; r >= 3; r--) {
      const cnt = unseen.get(r) || 0;
      if (!maxUnseenSingle && cnt >= 1) maxUnseenSingle = r;
      if (!maxUnseenPair && cnt >= 2) maxUnseenPair = r;
    }
  }
  const isDominant = (p) => (
    (p.info.type === TYPE.SINGLE && p.info.rank >= maxUnseenSingle)
    || (p.info.type === TYPE.PAIR && p.info.rank >= maxUnseenPair)
  );

  if (!prev) {
    // 自由出牌：优先出「能一次走完的最长组合」，否则出最小的单 / 对
    if (level === "easy" && nonBomb.length) {
      return nonBomb[Math.floor(Math.random() * nonBomb.length)].cards;
    }
    if (level === "hard" && nonBomb.length) {
      // 残局（<=4 张）或对手报双/报单时：有绝对顶牌（外界已无更大）先打顶牌保出牌权
      if (foeDanger || list.length <= 4) {
        const dom = nonBomb.filter(isDominant).sort((a, b) => (b.cards.length - a.cards.length) || (rankOf(b) - rankOf(a)));
        if (dom.length) return dom[0].cards;
      }
      // 对手只剩 1-2 张时尽量不送小单：优先打组合或最大的单/对
      if (foeDanger) {
        const multi = nonBomb.filter((p) => p.cards.length >= 2).sort((a, b) => (b.cards.length - a.cards.length) || (rankOf(a) - rankOf(b)));
        if (multi.length) return multi[0].cards;
        const big = nonBomb.slice().sort((a, b) => rankOf(b) - rankOf(a));
        return big[0].cards;
      }
    }
    const sorted = nonBomb.slice().sort((a, b) => (b.cards.length - a.cards.length) || (rankOf(a) - rankOf(b)));
    const best = sorted[0];
    if (best && best.cards.length >= 5) return best.cards;
    const small = nonBomb.slice().sort((a, b) => (a.cards.length - b.cards.length) || (rankOf(a) - rankOf(b)));
    return small.length ? small[0].cards : options[0].cards;
  }

  // 跟牌
  if (teammatePlayed && !foeDanger) return null;         // 队友的牌不压
  if (level === "easy") {
    if (!nonBomb.length) return null;                    // easy 档不主动炸
    return nonBomb[Math.floor(Math.random() * nonBomb.length)].cards;
  }
  if (nonBomb.length) {
    // hard 档对手报急时用顶牌/大牌直接封死，平时出最小能压过的牌
    if (level === "hard" && foeDanger) {
      const dom = nonBomb.filter(isDominant).sort((a, b) => rankOf(b) - rankOf(a));
      if (dom.length) return dom[0].cards;
      const biggest = nonBomb.slice().sort((a, b) => rankOf(b) - rankOf(a))[0];
      return biggest.cards;
    }
    const pickOne = nonBomb.slice().sort((a, b) => rankOf(a) - rankOf(b))[0];
    return pickOne.cards;
  }
  // 只剩炸弹：对手快走完时炸（hard 档在对手 <=4 张且出强牌时也果断炸）
  const hardBomb = level === "hard" && foeLeft.some((n) => n > 0 && n <= 4) && (prev.rank >= 14 || prev.len >= 5);
  if (bombs.length && (foeDanger || hardBomb)) {
    const b = bombs.slice().sort((x, y) => rankOf(x) - rankOf(y))[0];
    return b.cards;
  }
  return null;
}

// 自由出牌轮的超时兜底：出最小的单张（避免卡死）
export function smallestSingle(hand) {
  const list = sortHand(hand);
  if (!list.length) return null;
  return [list[list.length - 1]];
}

// ===== 叫分状态机（纯函数，房间层与单测共用）=====
// 逆时针轮转：座位 1 → 2 → 3 → 1（3 人桌的固定顺序）
export const SEATS = [1, 2, 3];
export function nextSeat(seat) {
  const n = Number(seat) || 1;
  return (n % 3) + 1;
}
export const MAX_REDEALS = 2;   // 最多重发 2 次；第 3 次强制先叫者以 1 分成为地主

export function createBidding(firstSeat, redeals = 0) {
  const first = Number(firstSeat) || 1;
  return {
    firstSeat: first,
    turn: first,
    bids: {},          // { 座位: 0|1|2|3 }
    highest: 0,
    highestSeat: 0,
    redeals: Number(redeals) || 0,
    done: false,
    landlordSeat: 0,
    forced: false
  };
}

// 一次叫分：score = 0（不叫）或 1/2/3；后叫者只能叫比前面更高的分
// 返回 { ok, reason, state }
export function applyBid(state, seat, score) {
  const st = state;
  if (st.done) return { ok: false, reason: "叫分已经结束", state: st };
  const s = Number(seat);
  if (s !== st.turn) return { ok: false, reason: "还没轮到你叫分", state: st };
  const v = Number(score);
  if (![0, 1, 2, 3].includes(v)) return { ok: false, reason: "只能叫 1 / 2 / 3 分或不叫", state: st };
  if (v !== 0 && v <= st.highest) return { ok: false, reason: "只能叫比前面更高的分", state: st };

  const next = {
    ...st,
    bids: { ...st.bids, [String(s)]: v },
    turn: nextSeat(s)
  };
  if (v > st.highest) {
    next.highest = v;
    next.highestSeat = s;
  }
  const bidCount = Object.keys(next.bids).length;
  // 有人叫 3：立即成为地主
  if (v === 3) {
    next.done = true;
    next.landlordSeat = s;
    return { ok: true, state: next };
  }
  // 三人都叫过：最高分者成为地主；都不叫则重发
  if (bidCount >= 3) {
    if (next.highestSeat) {
      next.done = true;
      next.landlordSeat = next.highestSeat;
    } else {
      next.done = false;      // 由房间层决定：重发或强制
      next.allPassed = true;
    }
  }
  return { ok: true, state: next };
}

// 三人都不叫之后：还能重发就重发（redeal=true），重发次数用完就强制先叫者以 1 分成为地主
export function resolveAllPassed(state) {
  const redeals = Number(state.redeals) || 0;
  if (redeals < MAX_REDEALS) {
    return { redeal: true, state: { ...state, redeals: redeals + 1 } };
  }
  return {
    redeal: false,
    state: {
      ...state,
      done: true,
      forced: true,
      landlordSeat: state.firstSeat,
      highest: 1,
      highestSeat: state.firstSeat
    }
  };
}

// ===== 结算 =====
// 地主胜：地主 +30、两农民各 −15；农民胜：地主 −30、两农民各 +15（**固定值，没有倍数**）
export const LANDLORD_WIN = 30;
export const FARMER_WIN = 15;
export function settleScores(landlordSeat, landlordWon) {
  const out = {};
  for (const seat of [1, 2, 3]) {
    if (seat === landlordSeat) out[seat] = landlordWon ? LANDLORD_WIN : -LANDLORD_WIN;
    else out[seat] = landlordWon ? -FARMER_WIN : FARMER_WIN;
  }
  return out;
}

// 春天：地主出完时两个农民一张牌都没出过
// 春天判定只认「真的出了牌」：state.plays 里还会记 pass（不出），
// 但 pass 的 cards 是空数组，不能算作"这个座位出过牌"。
function playedOnly(plays) {
  return (plays || []).filter((p) => Array.isArray(p && p.cards) && p.cards.length > 0);
}

export function isSpring(plays, landlordSeat, landlordWon) {
  if (!landlordWon) return false;
  return !playedOnly(plays).some((p) => Number(p.seat) !== Number(landlordSeat));
}

// 反春天：地主仅出过必出的首手牌（≤ 1 手）后，便再无机会出牌直到农民走完（只做事件与成就，不做倍数）
export function isAntiSpring(plays, landlordSeat, landlordWon) {
  if (landlordWon) return false;
  return playedOnly(plays).filter((p) => Number(p.seat) === Number(landlordSeat)).length <= 1;
}
