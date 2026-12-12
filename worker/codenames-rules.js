// M4.3 行动代号（Codenames）纯规则引擎（无副作用、不依赖 DO / D1）
import { shuffle, randomInt } from "./rng.js";
import { CODENAMES_WORDS } from "./codenames-words.js";

export const BOARD_SIZE = 25;
export const TEAMS = ["red", "blue"];
export const ROLES = ["spymaster", "operative"];

export function otherTeam(team) {
  return team === "red" ? "blue" : "red";
}

export function createBoardState() {
  const unique = [...new Set(CODENAMES_WORDS)];
  const words = shuffle(unique.slice()).slice(0, BOARD_SIZE);
  const firstTeam = randomInt(2) === 0 ? "red" : "blue";
  const secondTeam = otherTeam(firstTeam);

  // 9 先手 + 8 后手 + 7 路人 + 1 杀手 = 25
  const colors = [
    ...new Array(9).fill(firstTeam),
    ...new Array(8).fill(secondTeam),
    ...new Array(7).fill("neutral"),
    "assassin"
  ];
  shuffle(colors);

  const cards = words.map((word, idx) => ({
    idx,
    word,
    color: colors[idx],
    revealed: false,
    revealedBy: ""
  }));

  return {
    firstTeam,
    turn: firstTeam,
    step: "clue", // "clue"（队长给提示）| "guess"（队员猜词）| "finished"
    cards,
    remaining: {
      red: firstTeam === "red" ? 9 : 8,
      blue: firstTeam === "blue" ? 9 : 8
    },
    clue: null,           // { team, word, count, by }
    guessesLeft: 0,       // 本轮还可猜次数（count > 0 时为 count + 1；count === 0 时为 99 无限）
    guessesMade: 0,
    history: [],          // 线索与翻牌记录
    winner: "",           // "red" | "blue" | ""
    reason: ""            // "all_found" | "assassin" | "abort"
  };
}

// 校验队长线索：1–12 字，不得为空，不得与场上未翻开词条完全相同或互相包含
export function validateClue(game, rawWord, rawCount) {
  const word = String(rawWord || "").trim().replace(/\s+/g, "");
  if (!word || [...word].length > 12) {
    return { error: "提示词须为 1–12 个字" };
  }
  if (/[<>'"`\\/]/.test(word)) {
    return { error: "提示词不能包含特殊符号" };
  }
  const count = Math.trunc(Number(rawCount));
  if (!Number.isInteger(count) || count < 0 || count > 9) {
    return { error: "关联词数须在 0–9 之间" };
  }
  const low = word.toLowerCase();
  for (const c of game.cards) {
    if (c.revealed) continue;
    const cw = c.word.toLowerCase();
    if (cw === low || cw.includes(low) || low.includes(cw)) {
      return { error: `提示词不能包含或等于未翻开词条「${c.word}」` };
    }
  }
  return { word, count };
}

export function applyClue(game, team, word, count, byName) {
  if (game.step !== "clue" || game.turn !== team) {
    return { error: "当前不是本队队长出提示的阶段" };
  }
  const v = validateClue(game, word, count);
  if (v.error) return v;
  game.clue = { team, word: v.word, count: v.count, by: byName || "队长" };
  game.step = "guess";
  game.guessesLeft = v.count === 0 ? 99 : v.count + 1;
  game.guessesMade = 0;
  game.history.push({ type: "clue", team, word: v.word, count: v.count, by: byName || "队长" });
  return { ok: true, clue: game.clue };
}

export function applyGuess(game, team, idx, byName) {
  if (game.step !== "guess" || game.turn !== team) {
    return { error: "当前不是本队猜词阶段" };
  }
  const i = Math.trunc(Number(idx));
  if (!Number.isInteger(i) || i < 0 || i >= BOARD_SIZE) {
    return { error: "卡牌编号无效" };
  }
  const card = game.cards[i];
  if (!card || card.revealed) {
    return { error: "这张词卡已经翻开了" };
  }
  card.revealed = true;
  card.revealedBy = byName || "队员";
  game.guessesMade += 1;
  game.guessesLeft = Math.max(0, game.guessesLeft - 1);

  const opp = otherTeam(team);
  let outcome = "continue";

  if (card.color === "assassin") {
    game.step = "finished";
    game.winner = opp;
    game.reason = "assassin";
    outcome = "assassin";
  } else if (card.color === team) {
    game.remaining[team] = Math.max(0, game.remaining[team] - 1);
    if (game.remaining[team] === 0) {
      game.step = "finished";
      game.winner = team;
      game.reason = "all_found";
      outcome = "win";
    } else if (game.guessesLeft <= 0) {
      game.turn = opp;
      game.step = "clue";
      game.clue = null;
      outcome = "turn_end";
    } else {
      outcome = "correct";
    }
  } else if (card.color === opp) {
    game.remaining[opp] = Math.max(0, game.remaining[opp] - 1);
    if (game.remaining[opp] === 0) {
      game.step = "finished";
      game.winner = opp;
      game.reason = "all_found";
      outcome = "opp_win";
    } else {
      game.turn = opp;
      game.step = "clue";
      game.clue = null;
      outcome = "wrong_opp";
    }
  } else {
    // 路人牌：回合结束
    game.turn = opp;
    game.step = "clue";
    game.clue = null;
    outcome = "neutral";
  }

  game.history.push({
    type: "guess",
    team,
    idx: i,
    word: card.word,
    color: card.color,
    by: byName || "队员",
    outcome
  });

  return { ok: true, card: { idx: i, word: card.word, color: card.color }, outcome };
}

export function applyEndTurn(game, team, byName) {
  if (game.step !== "guess" || game.turn !== team) {
    return { error: "当前不是本队猜词阶段" };
  }
  if (game.guessesMade < 1) {
    return { error: "每轮至少要猜 1 张词卡才能结束回合" };
  }
  game.turn = otherTeam(team);
  game.step = "clue";
  game.clue = null;
  game.guessesLeft = 0;
  game.history.push({ type: "pass", team, by: byName || "队员" });
  return { ok: true };
}

// 信息隔离快照：只有队长或终局能看到未翻开卡牌的真实阵营色！
export function publicGameSnapshot(game, revealAll) {
  if (!game) return null;
  const showColors = !!revealAll || game.step === "finished";
  return {
    firstTeam: game.firstTeam,
    turn: game.turn,
    step: game.step,
    remaining: { ...game.remaining },
    clue: game.clue ? { ...game.clue } : null,
    guessesLeft: game.guessesLeft,
    guessesMade: game.guessesMade,
    winner: game.winner,
    reason: game.reason,
    history: game.history.slice(-16),
    cards: game.cards.map((c) => ({
      idx: c.idx,
      word: c.word,
      revealed: c.revealed,
      color: (c.revealed || showColors) ? c.color : null
    }))
  };
}

// 内置 AI 队长与 AI 队员决策（供缺人时补电脑体验）
const AI_CLUE_BANK = [
  "奇遇", "远航", "星尘", "秘境", "微风", "古韵", "烟火", "流年",
  "疾驰", "映象", "灵感", "线索", "暗号", "黎明", "星火", "幻影"
];

export function aiPickClue(game, team) {
  const mine = game.cards.filter((c) => !c.revealed && c.color === team);
  const count = Math.min(2, Math.max(1, mine.length));
  for (const w of shuffle(AI_CLUE_BANK.slice())) {
    if (!validateClue(game, w, count).error) return { word: w, count };
  }
  return { word: "暗号", count: 1 };
}

export function aiPickGuess(game, team) {
  const unrevealed = game.cards.filter((c) => !c.revealed);
  const mine = unrevealed.filter((c) => c.color === team);
  const safe = unrevealed.filter((c) => c.color !== "assassin");
  // AI 队员 75% 命中本队词，25% 选非杀手词（既好玩又有悬念）
  if (mine.length && randomInt(100) < 75) return mine[randomInt(mine.length)].idx;
  if (safe.length) return safe[randomInt(safe.length)].idx;
  return unrevealed.length ? unrevealed[0].idx : -1;
}
