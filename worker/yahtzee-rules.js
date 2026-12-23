// 庄园十三骰 / 快艇骰子（Yahtzee / Yacht Dice · 2–6 人 13 栏锁骰概率博弈）
// worker/yahtzee-rules.js 与 web/yahtzee-core.js 保持逐字节一致，零外部依赖。

export const DICE_COUNT = 5;
export const MAX_ROLLS = 3;
export const IDLE_MS = 10 * 60 * 1000;

export const ALL_CATEGORIES = [
  { key: "ones",           name: "一点",   section: "upper", face: 1, hint: "所有 1 点骰子之和" },
  { key: "twos",           name: "二点",   section: "upper", face: 2, hint: "所有 2 点骰子之和" },
  { key: "threes",         name: "三点",   section: "upper", face: 3, hint: "所有 3 点骰子之和" },
  { key: "fours",          name: "四点",   section: "upper", face: 4, hint: "所有 4 点骰子之和" },
  { key: "fives",          name: "五点",   section: "upper", face: 5, hint: "所有 5 点骰子之和" },
  { key: "sixes",          name: "六点",   section: "upper", face: 6, hint: "所有 6 点骰子之和" },
  { key: "three_kind",     name: "三条",   section: "lower", hint: "至少 3 颗相同 → 5 骰总和" },
  { key: "four_kind",      name: "四条",   section: "lower", hint: "至少 4 颗相同 → 5 骰总和" },
  { key: "full_house",     name: "葫芦",   section: "lower", hint: "3 颗相同 + 2 颗相同 → 25 分" },
  { key: "small_straight", name: "小顺",   section: "lower", hint: "含 4 颗连续点数 → 30 分" },
  { key: "large_straight", name: "大顺",   section: "lower", hint: "5 颗完全连续（1-5 或 2-6）→ 40 分" },
  { key: "five_kind",      name: "五连星", section: "lower", hint: "5 颗点数全同 → 50 分" },
  { key: "chance",         name: "全选",   section: "lower", hint: "任意 5 骰总和（保底栏）" }
];

const QUICK_KEYS = new Set([
  "fours", "fives", "sixes", "three_kind", "four_kind", "full_house", "small_straight", "five_kind"
]);

export const MODE_META = {
  classic: { label: "经典 13 栏", rounds: 13, upperTarget: 63, upperBonus: 35 },
  quick:   { label: "快节奏 8 栏", rounds: 8,  upperTarget: 36, upperBonus: 20 }
};

export const DEFAULT_RULES = {
  mode: "classic",
  turnSec: 30
};

export function normalizeRules(input) {
  const src = input && typeof input === "object" ? input : {};
  const mode = src.mode === "quick" ? "quick" : "classic";
  const rawSec = Number(src.turnSec);
  const turnSec = rawSec === 20 || rawSec === 30 || rawSec === 45 ? rawSec : DEFAULT_RULES.turnSec;
  return { mode, turnSec };
}

export function categoriesForMode(mode = "classic") {
  return mode === "quick" ? ALL_CATEGORIES.filter((c) => QUICK_KEYS.has(c.key)) : ALL_CATEGORIES.slice();
}

export function upperBonusMeta(mode = "classic") {
  return MODE_META[mode === "quick" ? "quick" : "classic"];
}

export function createEmptyCard(mode = "classic") {
  const card = {};
  for (const cat of categoriesForMode(mode)) card[cat.key] = null;
  return card;
}

export function rollDice(currentDice, holds, rng = Math.random) {
  const cur = Array.isArray(currentDice) && currentDice.length === DICE_COUNT ? currentDice : [0, 0, 0, 0, 0];
  const h = Array.isArray(holds) ? holds : [];
  const next = [];
  for (let i = 0; i < DICE_COUNT; i++) {
    if (h[i] && cur[i] >= 1 && cur[i] <= 6) {
      next.push(cur[i]);
    } else {
      next.push(1 + Math.floor(rng() * 6));
    }
  }
  return next;
}

function faceCounts(dice) {
  const cnt = [0, 0, 0, 0, 0, 0, 0];
  let sum = 0;
  for (let i = 0; i < dice.length; i++) {
    const v = Number(dice[i]) || 0;
    if (v >= 1 && v <= 6) { cnt[v]++; sum += v; }
  }
  return { cnt, sum };
}

export function scoreCategory(dice, catKey) {
  if (!Array.isArray(dice) || dice.length !== DICE_COUNT) return 0;
  const { cnt, sum } = faceCounts(dice);
  if (catKey === "ones") return cnt[1] * 1;
  if (catKey === "twos") return cnt[2] * 2;
  if (catKey === "threes") return cnt[3] * 3;
  if (catKey === "fours") return cnt[4] * 4;
  if (catKey === "fives") return cnt[5] * 5;
  if (catKey === "sixes") return cnt[6] * 6;
  if (catKey === "chance") return sum;

  let maxCount = 0;
  let hasThree = false;
  let hasTwo = false;
  for (let f = 1; f <= 6; f++) {
    if (cnt[f] > maxCount) maxCount = cnt[f];
    if (cnt[f] === 3) hasThree = true;
    if (cnt[f] === 2) hasTwo = true;
  }

  if (catKey === "three_kind") return maxCount >= 3 ? sum : 0;
  if (catKey === "four_kind") return maxCount >= 4 ? sum : 0;
  if (catKey === "five_kind") return maxCount === 5 ? 50 : 0;
  if (catKey === "full_house") return (hasThree && hasTwo) || maxCount === 5 ? 25 : 0;

  if (catKey === "small_straight") {
    const ok = (cnt[1] && cnt[2] && cnt[3] && cnt[4])
      || (cnt[2] && cnt[3] && cnt[4] && cnt[5])
      || (cnt[3] && cnt[4] && cnt[5] && cnt[6]);
    return ok ? 30 : 0;
  }
  if (catKey === "large_straight") {
    const ok = (cnt[1] && cnt[2] && cnt[3] && cnt[4] && cnt[5])
      || (cnt[2] && cnt[3] && cnt[4] && cnt[5] && cnt[6]);
    return ok ? 40 : 0;
  }
  return 0;
}

export function scorePreview(dice, scorecard, mode = "classic") {
  const out = {};
  const cats = categoriesForMode(mode);
  const valid = Array.isArray(dice) && dice.length === DICE_COUNT && dice.every((v) => v >= 1 && v <= 6);
  for (const c of cats) {
    if (scorecard && scorecard[c.key] !== null && scorecard[c.key] !== undefined) continue;
    out[c.key] = valid ? scoreCategory(dice, c.key) : 0;
  }
  return out;
}

export function computeTotals(scorecard, mode = "classic") {
  const cats = categoriesForMode(mode);
  const meta = upperBonusMeta(mode);
  let upperSum = 0;
  let lowerSum = 0;
  let filledCount = 0;
  for (const c of cats) {
    const v = scorecard ? scorecard[c.key] : null;
    if (v === null || v === undefined) continue;
    filledCount++;
    const num = Number(v) || 0;
    if (c.section === "upper") upperSum += num;
    else lowerSum += num;
  }
  const upperBonus = upperSum >= meta.upperTarget ? meta.upperBonus : 0;
  return {
    upperSum,
    upperBonus,
    upperTarget: meta.upperTarget,
    bonusPoints: meta.upperBonus,
    lowerSum,
    total: upperSum + upperBonus + lowerSum,
    filledCount,
    totalCount: cats.length
  };
}

// ===== 三档概率决策 AI =====

// 牺牲优先级：被迫填 0 分时优先放弃边际价值最低的栏目
const SACRIFICE_ORDER = [
  "ones", "twos", "five_kind", "large_straight", "four_kind",
  "threes", "small_straight", "full_house", "three_kind", "fours", "fives", "sixes", "chance"
];

function evalCategoryChoice(dice, catKey, scorecard, mode) {
  const raw = scoreCategory(dice, catKey);
  const cat = ALL_CATEGORIES.find((c) => c.key === catKey);
  if (!cat) return -999;

  if (raw === 0) {
    const idx = SACRIFICE_ORDER.indexOf(catKey);
    return -50 + (idx >= 0 ? (20 - idx) : 0);
  }

  let val = raw;
  if (cat.section === "upper") {
    const totals = computeTotals(scorecard, mode);
    const par = cat.face * 3;
    const diff = raw - par;
    // 上区奖励激励：达成 3 颗基准以上额外加权
    if (totals.upperSum < totals.upperTarget) {
      val += diff >= 0 ? (10 + diff * 1.4) : (diff * 1.1);
    }
  } else if (catKey === "five_kind") {
    val += 30;
  } else if (catKey === "large_straight") {
    val += 18;
  } else if (catKey === "full_house") {
    val += 10;
  } else if (catKey === "small_straight") {
    val += 8;
  } else if (catKey === "chance") {
    // 尽量保留全选给高点数或保底，低于 20 分时不优先用
    val -= raw < 20 ? 12 : 4;
  } else if (catKey === "four_kind" && raw < 18) {
    val -= 6;
  }
  return val;
}

function chooseBestCategory(dice, scorecard, mode, level = "normal", rng = Math.random) {
  const open = categoriesForMode(mode).filter((c) => scorecard[c.key] === null || scorecard[c.key] === undefined);
  if (!open.length) return null;
  if (level === "easy") {
    // 新手档：优先选即得分数最高的，偶有随性
    let best = open[0];
    let bestScore = -1;
    for (const c of open) {
      const s = scoreCategory(dice, c.key) + rng() * 3;
      if (s > bestScore) { bestScore = s; best = c; }
    }
    return best.key;
  }
  let bestKey = open[0].key;
  let bestVal = -Infinity;
  for (const c of open) {
    const v = evalCategoryChoice(dice, c.key, scorecard, mode) + (level === "normal" ? rng() * 2.5 : 0);
    if (v > bestVal) { bestVal = v; bestKey = c.key; }
  }
  return bestKey;
}

function keepMaskForTarget(dice, targetFaces) {
  const used = new Map();
  const holds = [false, false, false, false, false];
  for (let i = 0; i < DICE_COUNT; i++) {
    const f = dice[i];
    const limit = targetFaces.get(f) || 0;
    const cur = used.get(f) || 0;
    if (cur < limit) {
      holds[i] = true;
      used.set(f, cur + 1);
    }
  }
  return holds;
}

function chooseHolds(dice, scorecard, mode, level = "normal") {
  const { cnt } = faceCounts(dice);
  const openKeys = new Set(categoriesForMode(mode).filter((c) => scorecard[c.key] === null || scorecard[c.key] === undefined).map((c) => c.key));

  // 已成型超高价值牌型：直接锁定并停掷
  if (openKeys.has("five_kind") && scoreCategory(dice, "five_kind") > 0) return { stop: true, holds: [true, true, true, true, true] };
  if (openKeys.has("large_straight") && scoreCategory(dice, "large_straight") > 0) return { stop: true, holds: [true, true, true, true, true] };
  if (openKeys.has("full_house") && scoreCategory(dice, "full_house") > 0 && !openKeys.has("five_kind")) {
    return { stop: true, holds: [true, true, true, true, true] };
  }

  // 找出现次数最多的点数（同次取较大点数）
  let bestFace = 6;
  let bestCount = 0;
  for (let f = 1; f <= 6; f++) {
    if (cnt[f] > bestCount || (cnt[f] === bestCount && f > bestFace)) {
      bestCount = cnt[f];
      bestFace = f;
    }
  }

  // 检查是否差 1 颗成大顺 / 小顺
  if (level !== "easy" && (openKeys.has("large_straight") || openKeys.has("small_straight"))) {
    const runs = [
      [1, 2, 3, 4, 5],
      [2, 3, 4, 5, 6],
      [1, 2, 3, 4],
      [2, 3, 4, 5],
      [3, 4, 5, 6]
    ];
    let bestRun = null;
    let bestHit = 0;
    for (const run of runs) {
      const hit = run.filter((f) => cnt[f] > 0).length;
      if (hit > bestHit || (hit === bestHit && run.length > (bestRun ? bestRun.length : 0))) {
        bestHit = hit;
        bestRun = run;
      }
    }
    if (bestHit >= 4 && bestCount <= 2) {
      // 小顺已成型且不需要追大顺
      if (scoreCategory(dice, "small_straight") > 0 && !openKeys.has("large_straight")) {
        return { stop: true, holds: [true, true, true, true, true] };
      }
      const need = new Map();
      for (const f of bestRun) need.set(f, 1);
      return { stop: false, holds: keepMaskForTarget(dice, need) };
    }
  }

  // 已有葫芦且开放葫芦：非困难档或不需要追五连星时直接收手
  if (openKeys.has("full_house") && scoreCategory(dice, "full_house") > 0 && bestCount === 3) {
    return { stop: true, holds: [true, true, true, true, true] };
  }

  // 困难档：结合剩余开放上区栏目与高牌型评估最佳锁骰
  if (level === "hard") {
    // 优先追 4 颗同点冲击五连星/四条/高上区
    if (bestCount >= 3) {
      const need = new Map([[bestFace, bestCount]]);
      return { stop: false, holds: keepMaskForTarget(dice, need) };
    }
    // 找最有价值的未填上区高点数（4/5/6）
    for (const f of [6, 5, 4]) {
      const uKey = f === 6 ? "sixes" : f === 5 ? "fives" : "fours";
      if (openKeys.has(uKey) && cnt[f] >= 2) {
        return { stop: false, holds: keepMaskForTarget(dice, new Map([[f, cnt[f]]])) };
      }
    }
  }

  if (bestCount >= 2) {
    return { stop: false, holds: keepMaskForTarget(dice, new Map([[bestFace, bestCount]])) };
  }
  // 无对子无顺子：锁最大 1 颗高点（5 或 6），其余全重掷
  const keepHigh = dice.map((v) => v >= 5);
  return { stop: false, holds: keepHigh };
}

export function aiDecide(dice, rollsLeft, scorecard, mode = "classic", level = "normal", rng = Math.random) {
  if (rollsLeft <= 0) {
    return { action: "score", category: chooseBestCategory(dice, scorecard, mode, level, rng) };
  }
  const { stop, holds } = chooseHolds(dice, scorecard, mode, level);
  if (stop) {
    return { action: "score", category: chooseBestCategory(dice, scorecard, mode, level, rng) };
  }
  // 若全部 5 颗都锁住了，直接结算不必浪费掷骰
  if (holds.every(Boolean)) {
    return { action: "score", category: chooseBestCategory(dice, scorecard, mode, level, rng) };
  }
  return { action: "roll", holds };
}
