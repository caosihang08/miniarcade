// 你画我猜：词库与规则单测（阶段 B）+ 真实房间底座冒烟（阶段 A）
// 规则模块是纯函数，不依赖服务器；底座部分需要 tests/run.mjs 起的隔离服务器。
import fs from "node:fs";
import { check, register, post, get, connect, last, send, wait, closeAll, unique, waitFor } from "./lib.mjs";
import * as R from "../worker/draw-rules.js";
import { screenMessage } from "../worker/moderation.js";

const { PHASES, VERDICT, SCORE } = R;

export default async function run() {
  console.log("\n[你画我猜]");

  // ===== 词库：条数 / 去重 / 分类 / 别名表自洽 =====
  {
    const bank = R.wordBank();
    check("词库：内置词条 ≥ 300 条", bank.count >= 300 && bank.WORDS.length === bank.count, `count=${bank.count}`);

    const norms = bank.WORDS.map((e) => R.normalizeGuess(e.word));
    const dup = norms.filter((x, i) => norms.indexOf(x) !== i);
    check("词库：归一化后没有重复词", dup.length === 0, dup.join(","));

    const keys = bank.CATEGORY_KEYS;
    check("词库：五个分类齐全（日常 / 动物 / 食物 / 影视 / 成语）",
      JSON.stringify(keys) === JSON.stringify(["daily", "animal", "food", "film", "idiom"]),
      JSON.stringify(keys));
    check("词库：每个分类都有词条（每类 ≥ 50）",
      keys.every((k) => (bank.COUNT_BY_CATEGORY[k] || 0) >= 50),
      JSON.stringify(bank.COUNT_BY_CATEGORY));
    check("词库：每条词条的分类都合法",
      bank.WORDS.every((e) => keys.includes(e.category) && Array.isArray(e.aliases) && Array.isArray(e.roots)));

    // 别名表：每个别名都指向一个真实存在的标准词，且不与任何标准词撞名（否则判定有歧义）
    const wordSet = new Set(norms);
    const aliasKeys = Object.keys(bank.ALIASES);
    const badAlias = aliasKeys.filter((a) => !wordSet.has(bank.ALIASES[a]) || wordSet.has(a));
    check("词库：aliases 表每个别名都指向存在的标准词且不与标准词撞名",
      aliasKeys.length > 0 && badAlias.length === 0, badAlias.join(","));
    const rootList = bank.WORDS.flatMap((e) => e.roots.map((r) => R.normalizeGuess(r)));
    const badRoot = rootList.filter((r) => wordSet.has(r) || Object.prototype.hasOwnProperty.call(bank.ALIASES, r));
    check("词库：roots 词根不与标准词或别名撞名", badRoot.length === 0, badRoot.join(","));
    check("词库：加载时不请求外部（纯数据文件）",
      !/fetch\(|XMLHttpRequest|import\(|https?:\/\//.test(fs.readFileSync("worker/draw-words.js", "utf8")));

    // 敏感词检查：词 / 别名 / 词根逐条过 moderation.screenMessage
    let rejected = 0;
    let masked = 0;
    let checked = 0;
    const hits = [];
    for (const e of bank.WORDS) {
      for (const v of [e.word, ...e.aliases, ...e.roots]) {
        checked++;
        const r = screenMessage(v);
        if (!r.ok) { rejected++; hits.push(v + "（拒绝：" + r.reason + "）"); }
        else if (r.masked) { masked++; hits.push(v + "（打码：" + r.text + "）"); }
      }
    }
    check("词库：逐条过敏感词检查，无违禁词（词 + 别名 + 词根）",
      rejected === 0 && masked === 0, `checked=${checked} rejected=${rejected} masked=${masked} ${hits.join("；")}`);
  }

  // ===== normalizeGuess：去空白 / 标点 / 大小写 / 全角 =====
  {
    const n = R.normalizeGuess;
    check("normalizeGuess：去空白", n("  苹 果  ") === "苹果", n("  苹 果  "));
    check("normalizeGuess：去中文与英文标点", n("苹果！！") === "苹果" && n("apple.") === "apple", n("苹果！！"));
    check("normalizeGuess：大小写归一", n("Apple") === "apple" && n("APPLE") === "apple", n("Apple"));
    check("normalizeGuess：全角折半角", n("ＡＰＰＬＥ") === "apple" && n("１２３") === "123", n("ＡＰＰＬＥ"));
    check("normalizeGuess：去零宽字符", n("苹\u200b果") === "苹果", n("苹\u200b果"));
    check("normalizeGuess：去符号（emoji / 数学符号）", n("苹果🍎") === "苹果" && n("a+b") === "ab", n("苹果🍎"));
    check("normalizeGuess：词内空格与连字符都去掉", n("Harry Potter") === "harrypotter" && n("Spider-Man") === "spiderman");
    check("normalizeGuess：空 / null / undefined / 非字符串都归一为空串",
      n("") === "" && n(null) === "" && n(undefined) === "" && n(123) === "123" && n({}) === "");
    check("normalizeGuess：结果是幂等的", n(n(" 苹 果！")) === n(" 苹 果！"));
  }

  // ===== validateGuess：受限输入（长度 ≤ 20、只允许中文 / 英文 / 数字）=====
  {
    const v = R.validateGuess;
    check("validateGuess：中文词通过", v("苹果").ok && v("苹果").text === "苹果");
    check("validateGuess：英文与数字通过（含全角）",
      v("apple").ok && v("１２３").ok && v("苹果派123").ok);
    check("validateGuess：词内空格通过（Harry Potter）",
      v("Harry Potter").ok && v("Harry Potter").text === "harrypotter");
    check("validateGuess：首尾空白被忽略", v("  苹果  ").ok && v("  苹果  ").text === "苹果");
    check("validateGuess：空输入被拒", !v("").ok && v("").reason === "empty"
      && !v("   ").ok && !v(null).ok && !v(undefined).ok);
    check("validateGuess：超过 20 字被拒",
      !v("a".repeat(21)).ok && v("a".repeat(21)).reason === "too_long"
      && v("a".repeat(20)).ok && !v("苹".repeat(21)).ok);
    check("validateGuess：标点被拒", !v("苹果！").ok && v("苹果！").reason === "bad_chars");
    check("validateGuess：注入样文本被拒",
      !v("<script>alert(1)</script>").ok
      && !v("'; DROP TABLE users; --").ok
      && !v("<img src=x onerror=alert(1)>").ok
      && !v("javascript:alert(1)").ok
      && !v("苹果\" onmouseover=\"alert(1)").ok);
    check("validateGuess：符号与 emoji 被拒", !v("😀").ok && !v("a+b").ok && !v("苹果🍎").ok);
    check("validateGuess：零宽字符不能绕过", !v("苹\u200b果！").ok);
    check("validateGuess：上限常量 = 20", R.MAX_GUESS_LEN === 20);
  }

  // ===== judgeGuess：正确 / 接近 / 错误 三档（不做编辑距离）=====
  {
    const j = R.judgeGuess;
    check("judgeGuess：完全一致 → 正确",
      j("苹果", "苹果").verdict === VERDICT.CORRECT && j("苹果", "苹果").reason === "exact");
    check("judgeGuess：大小写 / 空白 / 标点差异仍算正确",
      j(" 苹 果 ！", "苹果").verdict === VERDICT.CORRECT
      && j("APPLE", "苹果").verdict === VERDICT.CORRECT
      && j("apple", "苹果").verdict === VERDICT.CORRECT);
    check("judgeGuess：命中 aliases 表 → 正确",
      j("番茄", "西红柿").verdict === VERDICT.CORRECT && j("番茄", "西红柿").reason === "alias"
      && j("耗子", "老鼠").verdict === VERDICT.CORRECT
      && j("马铃薯", "土豆").verdict === VERDICT.CORRECT);
    check("judgeGuess：命中 roots 词根 → 接近",
      j("锅", "铁锅").verdict === VERDICT.CLOSE && j("锅", "铁锅").reason === "root"
      && j("猫咪", "猫").verdict === VERDICT.CLOSE);
    check("judgeGuess：包含关系 → 接近（长度都 ≥ 2）",
      j("洗衣", "洗衣机").verdict === VERDICT.CLOSE && j("洗衣", "洗衣机").reason === "contains"
      && j("苹果树", "苹果").verdict === VERDICT.CLOSE);
    check("judgeGuess：单字猜中不算接近（避免乱猜）",
      j("猫", "熊猫").verdict === VERDICT.WRONG && j("果", "苹果").verdict === VERDICT.WRONG);
    check("judgeGuess：不做模糊编辑距离匹配（错一个字 / 换个字序就是错）",
      j("平果", "苹果").verdict === VERDICT.WRONG
      && j("西红柿", "西红杮").verdict === VERDICT.WRONG
      && j("果苹", "苹果").verdict === VERDICT.WRONG
      && j("香焦", "香蕉").verdict === VERDICT.WRONG);
    check("judgeGuess：英文复数等变体由 aliases 表提供（apple ≈ Apples）",
      j("apples", "苹果").verdict === VERDICT.CORRECT
      && j("Apples", "苹果").verdict === VERDICT.CORRECT
      && j("strawberries", "草莓").verdict === VERDICT.CORRECT);
    check("judgeGuess：无关词 → 错误", j("狗", "猫").verdict === VERDICT.WRONG && j("汽车", "苹果").verdict === VERDICT.WRONG);
    check("judgeGuess：空输入 → 错误", j("", "苹果").verdict === VERDICT.WRONG && j("苹果", "").verdict === VERDICT.WRONG);
    check("judgeGuess：可显式传 aliases / roots（不依赖词库也能判定）",
      j("别名", "词库里没有的词", { aliases: ["别名"], roots: [] }).verdict === VERDICT.CORRECT
      && j("词根", "词库里没有的词", { aliases: [], roots: ["词根"] }).verdict === VERDICT.CLOSE
      && j("完全一致", "完全一致", { aliases: [], roots: ["完全一致"] }).verdict === VERDICT.CORRECT);
    check("judgeGuess：接近档带提示文案、错误档不带",
      j("锅", "铁锅").hint !== "" && j("狗", "猫").hint === "");
  }

  // ===== 出题：pickWord 确定性与提示不含答案 =====
  {
    const a = R.pickWord("seed-1", "food");
    const b = R.pickWord("seed-1", "food");
    check("pickWord：同一个 seed + 分类结果确定", a.word === b.word && a.category === "food" && a.index === b.index);
    const pool = new Set();
    for (let i = 0; i < 300; i++) pool.add(R.pickWord("s" + i, "").word);
    check("pickWord：不同 seed 能覆盖词库（300 个 seed 至少 60 个不同词）", pool.size >= 60, `distinct=${pool.size}`);
    check("pickWord：分类过滤生效",
      R.pickWord("x", "animal").category === "animal"
      && R.pickWord("x", "idiom").category === "idiom");
    check("pickWord：未知分类回退到全库（不会崩）",
      R.pickWord("x", "不存在").poolSize === R.wordBank().count);
    const first = R.pickWord("seed-2", "daily");
    const second = R.pickWord("seed-2", "daily", { exclude: [first.word] });
    check("pickWord：exclude 生效（同一 seed 换词）", second.word !== first.word, `${first.word} / ${second.word}`);
    check("pickWord：返回词条带 aliases / roots / 字数",
      Array.isArray(a.aliases) && Array.isArray(a.roots) && a.length === [...a.word].length);
    const hint = R.publicHint(a);
    check("publicHint：给猜者的提示只有分类与字数，不含答案",
      hint.category === a.category && hint.length === a.length
      && hint.word === undefined && hint.aliases === undefined && hint.roots === undefined
      && JSON.stringify(hint).indexOf(a.word) < 0,
      JSON.stringify(hint));
    check("publicHint：未知词返回空提示", R.publicHint("不存在的词").length === 0);
  }

  // ===== 状态机：waiting → drawing → guessing → judging → result →（下一轮）=====
  {
    const start = R.roundState({}, "start", { now: 1000, drawerOrder: [1, 2, 3], seed: "s1", category: "food" });
    check("状态机：waiting --start--> drawing",
      start.ok && start.phase === PHASES.DRAWING && start.round.phase === PHASES.DRAWING
      && start.round.roundIndex === 0 && start.round.drawerSeat === 1
      && start.round.startedAt === 1000 && start.round.roundDuration === R.ROUND_DURATION_MS
      && start.round.word !== "" && start.round.wordLen === [...start.round.word].length
      && start.round.correctSeats.length === 0,
      JSON.stringify(start.round || {}));

    const open = R.roundState(start.round, "open", { now: 1200 });
    check("状态机：drawing --open--> guessing（计时起点不变）",
      open.ok && open.round.phase === PHASES.GUESSING && open.round.startedAt === 1000);

    const wrong = R.roundState(open.round, "guess", { seat: 2, text: "肯定不对", now: 2000 });
    check("状态机：guessing --guess(错)--> 仍在 guessing，不结束回合",
      wrong.ok && wrong.round.phase === PHASES.GUESSING && wrong.verdict === VERDICT.WRONG
      && wrong.correct === false && wrong.round.correctSeats.length === 0
      && wrong.round.guesses.length === 1);

    const right = R.roundState(open.round, "guess", { seat: 2, text: open.round.word, now: 3000 });
    check("状态机：guessing --guess(对)--> 记入 correctSeats（仍需 judge 才结算）",
      right.ok && right.verdict === VERDICT.CORRECT && right.correct === true
      && right.round.correctSeats.join(",") === "2" && right.round.phase === PHASES.GUESSING);

    const again = R.roundState(right.round, "guess", { seat: 2, text: open.round.word, now: 3100 });
    check("状态机：同一人重复猜对不重复计分",
      again.ok && again.correct === false && again.round.correctSeats.join(",") === "2");

    const judge = R.roundState(right.round, "judge", { reason: "guessed", now: 3200 });
    check("状态机：guessing --judge--> judging",
      judge.ok && judge.round.phase === PHASES.JUDGING && judge.round.reason === "guessed"
      && judge.round.endedAt === 3200);

    const settle = R.roundState(judge.round, "settle", { now: 3300, scores: { 1: 30, 2: 120, 3: 0 } });
    check("状态机：judging --settle--> result（带本回合得分）",
      settle.ok && settle.round.phase === PHASES.RESULT
      && settle.round.scores["2"] === 120 && settle.round.word === open.round.word);

    const next = R.roundState(settle.round, "next", { now: 4000, seed: "s2", category: "animal" });
    check("状态机：result --next--> drawing（换下一位画者、回合序号 +1、换新词）",
      next.ok && next.round.phase === PHASES.DRAWING && next.round.roundIndex === 1
      && next.round.drawerSeat === 2 && next.round.startedAt === 4000
      && next.round.word !== "" && next.round.correctSeats.length === 0
      && next.round.word !== open.round.word,
      JSON.stringify({ seat: next.round.drawerSeat, word: next.round.word }));

    const third = R.roundState(next.round, "open", { now: 4100 });
    const fin = R.roundState(R.roundState(third.round, "timeout", { now: 70000 }).round, "settle", { now: 70100 }).round;
    const back = R.roundState(fin, "finish", { now: 70200 });
    check("状态机：result --finish--> waiting（全部轮完回等待）",
      back.ok && back.round.phase === PHASES.WAITING);

    const afterFinish = R.roundState(back.round, "start", { now: 80000, drawerOrder: [1, 2, 3], seed: "s3" });
    check("状态机：回到 waiting 后可以再开新的一局", afterFinish.ok && afterFinish.round.phase === PHASES.DRAWING);

    // 非法转移
    const bad1 = R.roundState(start.round, "guess", { seat: 2, text: "x", now: 1 });
    const bad2 = R.roundState(judge.round, "open", { now: 1 });
    const bad3 = R.roundState(settle.round, "judge", { now: 1 });
    const bad4 = R.roundState({}, "next", { now: 1 });
    const bad5 = R.roundState(start.round, "不存在的动作", { now: 1 });
    check("状态机：非法转移一律被拒且不产生新状态",
      !bad1.ok && !bad2.ok && !bad3.ok && !bad4.ok && !bad5.ok
      && typeof bad1.error === "string" && bad1.round.phase === PHASES.DRAWING,
      [bad1, bad2, bad3, bad4, bad5].map((x) => x.error || "ok").join(" | "));

    // 纯函数：不改入参
    const before = JSON.stringify(open.round);
    R.roundState(open.round, "guess", { seat: 3, text: open.round.word, now: 5000 });
    R.roundState(open.round, "timeout", { now: 90000 });
    check("状态机：roundState 不修改传入的 round（纯函数）", JSON.stringify(open.round) === before);

    check("状态机：转移表与导出常量一致",
      JSON.stringify(R.PHASE_ORDER) === JSON.stringify(["waiting", "drawing", "guessing", "judging", "result"])
      && R.TRANSITIONS.waiting.start === PHASES.DRAWING
      && R.TRANSITIONS.drawing.open === PHASES.GUESSING
      && R.TRANSITIONS.guessing.judge === PHASES.JUDGING
      && R.TRANSITIONS.judging.settle === PHASES.RESULT
      && R.TRANSITIONS.result.next === PHASES.DRAWING
      && R.TRANSITIONS.result.finish === PHASES.WAITING);
  }

  // ===== 超时推进（服务端 alarm 驱动，不依赖客户端）=====
  {
    const round = R.roundState({}, "start", { now: 1000, drawerOrder: [1, 2], seed: "t1" }).round;
    const guessing = R.roundState(round, "open", { now: 1100 }).round;
    check("超时：剩余时间按 startedAt + roundDuration 计算",
      R.remainingMs(guessing, 1000) === 60000 && R.remainingMs(guessing, 31000) === 30000
      && R.remainingMs(guessing, 70000) === 0);
    check("超时：到点前不推进、到点才推进",
      R.isExpired(guessing, 60999) === false && R.isExpired(guessing, 61000) === true
      && R.timeoutAction(guessing, 60999) === null && R.timeoutAction(guessing, 61000) === "timeout");
    const timedOut = R.roundState(guessing, "timeout", { now: 61000 });
    check("超时：drawing / guessing 超时都推进到 judging（reason=timeout）",
      timedOut.ok && timedOut.round.phase === PHASES.JUDGING && timedOut.round.reason === "timeout"
      && timedOut.round.endedAt === 61000
      && R.roundState(round, "timeout", { now: 61000 }).round.phase === PHASES.JUDGING);
    check("超时：judging / result / waiting 阶段不会被判超时",
      !R.isExpired(timedOut.round, 999999) && R.timeoutAction(timedOut.round, 999999) === null
      && !R.isExpired({}, 999999) && R.remainingMs(timedOut.round, 999999) === 0);
    check("超时：没有 startedAt / roundDuration 时不误推进",
      !R.isExpired({ phase: PHASES.GUESSING, startedAt: 0, roundDuration: 60000 }, 999999)
      && !R.isExpired({ phase: PHASES.GUESSING, startedAt: 1000, roundDuration: 0 }, 999999));
    check("超时：回合时长可由服务端覆盖下发",
      R.roundState({}, "start", { now: 1000, drawerOrder: [1], seed: "t2", roundDuration: 30000 }).round.roundDuration === 30000);
  }

  // ===== 权限（纯判定）：画者唯一、观战者不能猜也不能画 =====
  {
    const round = R.roundState(R.roundState({}, "start", { now: 1000, drawerOrder: [1, 2, 3], seed: "p1" }).round, "open", { now: 1100 }).round;
    check("权限：猜者可以猜", R.canGuess(round, 2).ok && R.canGuess(round, 3).ok);
    check("权限：画者不能猜", !R.canGuess(round, 1).ok && R.canGuess(round, 1).reason === "drawer");
    check("权限：观战者（0 号位）不能猜也不能画",
      !R.canGuess(round, 0).ok && R.canGuess(round, 0).reason === "spectator"
      && !R.canDraw(round, 0).ok);
    check("权限：只有当前画者能画", R.canDraw(round, 1).ok && !R.canDraw(round, 2).ok
      && R.canDraw(round, 2).reason === "not_drawer");
    check("权限：非 guessing 阶段不能猜",
      !R.canGuess({ ...round, phase: PHASES.DRAWING }, 2).ok
      && !R.canGuess({ ...round, phase: PHASES.RESULT }, 2).ok);
    const guessed = R.roundState(round, "guess", { seat: 2, text: round.word, now: 2000 }).round;
    check("权限：已猜对的人不能再猜", !R.canGuess(guessed, 2).ok && R.canGuess(guessed, 2).reason === "already");
    check("权限：轮流当画者按座位顺序循环",
      R.nextDrawerSeat([1, 2, 3], 1) === 2 && R.nextDrawerSeat([1, 2, 3], 3) === 1
      && R.nextDrawerSeat([1, 2, 3], 9) === 1 && R.nextDrawerSeat([], 1) === 0);
  }

  // ===== 计分：首猜高分、递减、画者得分、单回合与每日上限 =====
  {
    const g = R.scoreFor;
    check("计分：第一个猜对得高分（含满额时间奖励）",
      g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000 }).points === 120);
    check("计分：后续猜对递减",
      g("guesser", { order: 2, elapsedMs: 0, roundDuration: 60000 }).points === 100
      && g("guesser", { order: 3, elapsedMs: 0, roundDuration: 60000 }).points === 80);
    check("计分：递减有下限（不会跌到 0）",
      g("guesser", { order: 5, elapsedMs: 0, roundDuration: 60000 }).points === 60
      && g("guesser", { order: 99, elapsedMs: 0, roundDuration: 60000 }).points === 60);
    check("计分：时间奖励随用时递减、到点为 0、超时不出现负分",
      g("guesser", { order: 1, elapsedMs: 30000, roundDuration: 60000 }).points === 110
      && g("guesser", { order: 1, elapsedMs: 60000, roundDuration: 60000 }).points === 100
      && g("guesser", { order: 1, elapsedMs: 99999, roundDuration: 60000 }).points === 100);
    check("计分：画者没人猜对不得分",
      g("drawer", { correct: 0, guessers: 3 }).points === 0);
    check("计分：画者有人猜对得分，全部猜对再加成",
      g("drawer", { correct: 2, guessers: 5 }).points === 60
      && g("drawer", { correct: 5, guessers: 5 }).points === 200);
    check("计分：单回合上限截断",
      g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, roundUsed: 290 }).points === 10
      && g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, roundUsed: 290 }).capped === "round"
      && g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, roundUsed: 300 }).points === 0);
    check("计分：每日上限截断",
      g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, dailyUsed: 1490 }).points === 10
      && g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, dailyUsed: 1490 }).capped === "daily"
      && g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, dailyUsed: 1500 }).points === 0);
    check("计分：单回合上限优先于每日上限",
      g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, roundUsed: 299, dailyUsed: 1499 }).capped === "round");
    check("计分：返回累计值（回合 / 每日）",
      g("guesser", { order: 1, elapsedMs: 0, roundDuration: 60000, roundUsed: 10, dailyUsed: 20 }).roundUsed === 130);
    check("计分：未知类型与乱传参数都返回 0 分（不抛异常）",
      g("drawer").points === 0 && g("unknown").points === 0 && g("guesser", null).points > 0
      && g("guesser", { order: -5, elapsedMs: -100 }).points === 120);
    check("计分：常量与提示词口径一致（首猜 100 / 递减 20 / 下限 40 / 回合 300 / 每日 1500）",
      SCORE.GUESS_FIRST === 100 && SCORE.GUESS_STEP === 20 && SCORE.GUESS_MIN === 40
      && SCORE.ROUND_CAP === 300 && SCORE.DAILY_CAP === 1500);
  }

  // ===== 阶段 C：受限输入通道的纯函数部分（敏感词复用 moderation / 笔画校验）=====
  {
    const s = R.screenGuess;
    check("screenGuess：普通词通过", s("苹果").ok && s("苹果").text === "苹果");
    check("screenGuess：明显不当词被拦截", !s("裸聊").ok && s("裸聊").reason === "blocked");
    check("screenGuess：联系方式 / 长串数字被拦截", !s("13800138000").ok && !s("加微信").ok);
    check("screenGuess：广告词被拦截", !s("代练").ok && !s("刷单").ok);
    check("screenGuess：轻度粗俗词不因打码放行（猜词不能打码）",
      !s("他妈").ok && s("他妈").reason === "masked");
    check("screenGuess：超过 MESSAGE_MAX_LEN 的输入先被挡掉（20 字上限由 validateGuess 负责）",
      !s("a".repeat(121)).ok && s("a".repeat(121)).reason === "too_long" && s("a".repeat(120)).ok);
    check("screenGuess：与 validateGuess 组合后词库里的词都能提交",
      R.wordBank().WORDS.every((e) => R.validateGuess(e.word).ok && s(R.validateGuess(e.word).text).ok));

    const v = R.validateStroke;
    check("validateStroke：合法笔画通过并归一化到 0–1",
      v({ op: "draw", points: [[0.1, 0.2], [0.5, 0.5]] }).ok
      && JSON.stringify(v({ op: "draw", points: [[0.1, 0.2]] }).event.points) === "[[0.1,0.2]]");
    check("validateStroke：对象形式的点也接受", v({ op: "draw", points: [{ x: 0.1, y: 0.2 }] }).ok);
    check("validateStroke：越界 / 非数字坐标被拒",
      !v({ op: "draw", points: [[1.5, 0.2]] }).ok && !v({ op: "draw", points: [[-0.1, 0.2]] }).ok
      && !v({ op: "draw", points: [["x", 0.2]] }).ok && !v({ op: "draw", points: [[NaN, 0.2]] }).ok);
    check("validateStroke：非法 op / 空点 / 超多点被拒",
      !v({ op: "hack", points: [[0.1, 0.1]] }).ok && !v({ op: "draw", points: [] }).ok
      && !v({ op: "draw", points: Array.from({ length: R.MAX_POINTS_PER_EVENT + 1 }, () => [0.1, 0.1]) }).ok
      && !v({ op: "draw", points: "0.1,0.1" }).ok);
    check("validateStroke：clear 必须不带点", v({ op: "clear" }).ok && !v({ op: "clear", points: [[0.1, 0.1]] }).ok);
    check("validateStroke：颜色与粗细受限（防注入）",
      v({ op: "draw", points: [[0.1, 0.1]], color: "#ff0000" }).ok
      && !v({ op: "draw", points: [[0.1, 0.1]], color: "red" }).ok
      && !v({ op: "draw", points: [[0.1, 0.1]], color: "#ff0000; background:url(x)" }).ok
      && v({ op: "draw", points: [[0.1, 0.1]], width: 8 }).ok
      && !v({ op: "draw", points: [[0.1, 0.1]], width: 0 }).ok
      && !v({ op: "draw", points: [[0.1, 0.1]], width: R.STROKE_MAX_WIDTH + 1 }).ok);
    check("validateStroke：默认值与上限常量",
      v({ op: "draw", points: [[0.1, 0.1]] }).event.color === R.STROKE_DEFAULT_COLOR
      && v({ op: "draw", points: [[0.1, 0.1]] }).event.width === R.STROKE_DEFAULT_WIDTH
      && R.MAX_STROKE_EVENTS > 0 && R.MAX_TOTAL_POINTS > 0);
    check("validStrokeSeq：只认正整数", R.validStrokeSeq(1) === 1 && R.validStrokeSeq(999999) === 999999
      && R.validStrokeSeq(0) === 0 && R.validStrokeSeq(-1) === 0 && R.validStrokeSeq(1.5) === 0
      && R.validStrokeSeq("x") === 0 && R.validStrokeSeq(null) === 0);
    check("通道限频常量（写进日志的参数）",
      R.GUESS_MIN_INTERVAL_MS === 1200 && R.GUESS_MAX_PER_MIN === 20
      && R.STROKE_MIN_INTERVAL_MS === 20 && R.STROKE_MAX_PER_SEC === 60);
    const hintRound = R.roundState(
      R.roundState({}, "start", { now: 1, drawerOrder: [1, 2], seed: "hint" }).round,
      "open", { now: 2 }
    ).round;
    const hintWrong = R.roundState(hintRound, "guess", { seat: 2, text: "zzzz", now: 3 });
    const hintClose = R.roundState(hintRound, "guess", { seat: 2, text: `${hintRound.word}x`, now: 4 });
    check("状态机：guess 返回给本人的提示字段（接近档有、错误档空）",
      hintWrong.ok && hintWrong.verdict === VERDICT.WRONG && hintWrong.hint === ""
      && hintClose.verdict === VERDICT.CLOSE && hintClose.hint !== "",
      `${hintWrong.hint} / ${hintClose.hint}`);
  }

  // ===== 纯度：规则模块不依赖 DO / D1 / 系统时钟 =====
  {
    const src = fs.readFileSync("worker/draw-rules.js", "utf8");
    check("纯度：draw-rules.js 不依赖 Durable Object / D1 / 随机源 / 系统时钟",
      !/cloudflare:workers/.test(src) && !/ctx\.storage/.test(src) && !/env\.DB|this\.env/.test(src)
      && !/Date\.now\(/.test(src) && !/Math\.random/.test(src) && !/crypto\.getRandomValues/.test(src));
    check("纯度：draw-rules.js 导出了提示词要求的五个入口",
      ["pickWord", "normalizeGuess", "judgeGuess", "roundState", "scoreFor"]
        .every((k) => typeof R[k] === "function"));
    check("纯度：同一输入两次调用结果完全一致（可复现）",
      JSON.stringify(R.pickWord("seed-9", "film")) === JSON.stringify(R.pickWord("seed-9", "film"))
      && JSON.stringify(R.roundState({}, "start", { now: 1, drawerOrder: [1, 2], seed: "seed-9" }))
      === JSON.stringify(R.roundState({}, "start", { now: 1, drawerOrder: [1, 2], seed: "seed-9" })));
  }

  // ===== 阶段 A 底座：建房 / 校验 / 2–6 人入座 / 房主开局 / 状态广播 =====
  {
    const host = await register(unique("drawA"), "房主甲");
    const created = await post("/api/room/new?game=drawguess", {}, { cookie: host.cookie });
    check("建房：/api/room/new?game=drawguess 返回 game=drawguess、6 人",
      created.status === 200 && created.data.game === "drawguess" && created.data.maxPlayers === 6,
      JSON.stringify(created.data));
    const room = created.data.room;
    const chk = await get(`/api/room/check?room=${room}`, { cookie: host.cookie });
    check("校验：/api/room/check 返回 exists=true、game=drawguess",
      chk.status === 200 && chk.data.exists === true && chk.data.game === "drawguess", JSON.stringify(chk.data));

    // 1 人时不能开局
    const w1 = await connect(host.cookie, room);
    const st1 = await waitFor(() => last(w1, "state") || null, 8000);
    check("进房：房主拿到 1 号位并收到状态广播",
      !!st1 && st1.game === "drawguess" && st1.phase === "waiting" && st1.seatedCount === 1
      && st1.maxSeats === 6 && st1.minSeats === 2 && st1.canStart === false,
      JSON.stringify(st1 || {}));
    send(w1, { type: "start" });
    const needMore = await waitFor(() => {
      const e = [...w1.msgs].reverse().find((m) => m.type === "error");
      return e && /至少 2 人/.test(String(e.text)) ? e : null;
    }, 4000);
    check("开局：只有 1 人时房主开局被拒", !!needMore, JSON.stringify(needMore || {}));

    // 再进 5 人：座位 1–6 全部可分配
    const others = [];
    for (let i = 0; i < 5; i++) {
      const u = await register(unique("drawA" + i), "玩家" + (i + 2));
      others.push(await connect(u.cookie, room));
      await wait(120);
    }
    const full = await waitFor(() => {
      const s = last(w1, "state");
      return s && s.seatedCount === 6 ? s : null;
    }, 10000);
    const seats = full ? full.players.filter((p) => p.player > 0).map((p) => p.player).sort().join(",") : "";
    check("座位：2–6 人入座，1–6 号位各一人", seats === "1,2,3,4,5,6", seats);

    // 第 7 个连接：座位已满 → 观战席
    const guest = await register(unique("drawAg"), "观战丁");
    const wg = await connect(guest.cookie, room);
    const specWelcome = await waitFor(() => {
      const m = last(wg, "welcome");
      return m && m.player === 0 ? m : null;
    }, 8000);
    check("座位：满座后第 7 人进房落到观战席（player=0）", !!specWelcome);

    // 非房主不能开局
    send(others[0], { type: "start" });
    const notHost = await waitFor(() => {
      const e = [...others[0].msgs].reverse().find((m) => m.type === "error");
      return e && /只有房主/.test(String(e.text)) ? e : null;
    }, 4000);
    check("开局：非房主开局被拒", !!notHost, JSON.stringify(notHost || {}));

    // 房主开局
    send(w1, { type: "start" });
    const playing = await waitFor(() => {
      const s = last(w1, "state");
      return s && s.phase === "playing" ? s : null;
    }, 8000);
    check("开局：房主点开始后进入 playing，轮流当画者（首位画者 = 1 号位）",
      !!playing && playing.drawerSeat === 1 && playing.round === 0
      && JSON.stringify(playing.drawerOrder) === JSON.stringify([1, 2, 3, 4, 5, 6])
      && playing.canStart === false,
      JSON.stringify(playing || {}));
    check("开局：6 个座位都记了初始分 0",
      !!playing && Object.keys(playing.scores || {}).sort().join(",") === "1,2,3,4,5,6"
      && Object.values(playing.scores).every((v) => v === 0),
      JSON.stringify((playing || {}).scores || {}));
    check("广播的状态里没有答案字段（答案只在服务端）",
      !!playing && playing.word === undefined && playing.aliases === undefined,
      JSON.stringify(Object.keys(playing || {})));

    // 电脑被禁用
    send(w1, { type: "addBot", seat: 1, level: "normal" });
    const noBot = await waitFor(() => {
      const e = [...w1.msgs].reverse().find((m) => m.type === "error");
      return e && /不支持电脑/.test(String(e.text)) ? e : null;
    }, 4000);
    check("权限：画猜房禁用电脑（addBot 被拒）", !!noBot, JSON.stringify(noBot || {}));
    const afterBot = last(w1, "state");
    check("权限：被拒的 addBot 没有改变任何状态",
      !!afterBot && afterBot.phase === "playing" && afterBot.players.filter((p) => p.player > 0).length === 6,
      JSON.stringify(afterBot ? { phase: afterBot.phase } : {}));

    closeAll([w1, wg, ...others]);
    await wait(300);

    // 2 人也能开局（1 画 1 猜）
    const p1 = await register(unique("drawB"), "两人甲");
    const p2 = await register(unique("drawBb"), "两人乙");
    const r2 = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: p1.cookie });
    const wa = await connect(p1.cookie, r2.data.room);
    await wait(200);
    const wb = await connect(p2.cookie, r2.data.room);
    const two = await waitFor(() => {
      const s = last(wb, "state");
      return s && s.seatedCount === 2 ? s : null;
    }, 8000);
    check("座位：2 人局 canStart=true", !!two && two.canStart === true, JSON.stringify(two ? two.canStart : null));
    send(wa, { type: "start" });
    const twoPlaying = await waitFor(() => {
      const s = last(wb, "state");
      return s && s.phase === "playing" ? s : null;
    }, 8000);
    check("开局：2 人局房主开局成功（1 画 1 猜）",
      !!twoPlaying && twoPlaying.drawerSeat === 1
      && JSON.stringify(twoPlaying.drawerOrder) === JSON.stringify([1, 2]),
      JSON.stringify(twoPlaying || {}));
    closeAll([wa, wb]);
    await wait(300);

    // 老游戏建房回归：normalizeGame / 人数映射的改动不能影响其它游戏
    const g = await post("/api/room/new?game=gomoku", {}, { cookie: host.cookie });
    const u = await post("/api/room/new?game=uno", {}, { cookie: host.cookie });
    const l = await post("/api/room/new?game=ludo", {}, { cookie: host.cookie });
    const o = await post("/api/room/new?game=go", {}, { cookie: host.cookie });
    const c = await post("/api/room/new?game=chess", {}, { cookie: host.cookie });
    check("回归：四款老游戏与象棋建房 game 与人数不变",
      g.data.game === "gomoku" && g.data.maxPlayers === 2
      && u.data.game === "uno" && u.data.maxPlayers === 12
      && l.data.game === "ludo" && l.data.maxPlayers === 4
      && o.data.game === "go" && o.data.maxPlayers === 2
      && c.data.game === "chess" && c.data.maxPlayers === 2,
      JSON.stringify([g.data, u.data, l.data, o.data, c.data]));
    const unknown = await post("/api/room/new?game=whatever", {}, { cookie: host.cookie });
    check("回归：未知 game 仍归一化为 gomoku", unknown.data.game === "gomoku", JSON.stringify(unknown.data));
  }

  // ===== 阶段 C：受限输入通道（真实 WS，1 画 2 猜 + 1 观战）=====
  {
    const host = await register(unique("drawC"), "画者甲");
    const u1 = await register(unique("drawC1"), "猜者乙");
    const u2 = await register(unique("drawC2"), "猜者丙");
    const us = await register(unique("drawCs"), "观战丁");
    const created = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: host.cookie });
    const room = created.data.room;
    const wd = await connect(host.cookie, room);
    const w1 = await connect(u1.cookie, room);
    const w2 = await connect(u2.cookie, room);
    const wsp = await connect(us.cookie, room, { mode: "spectate" });
    const all = [wd, w1, w2, wsp];

    const seated = await waitFor(() => {
      const s = last(wd, "state");
      return s && s.seatedCount === 3 ? s : null;
    }, 10000);
    const specWelcome = await waitFor(() => last(wsp, "welcome") || null, 6000);
    check("C：3 人入座 + 第 4 人观战（player=0）",
      !!seated && !!specWelcome && specWelcome.player === 0,
      JSON.stringify({ seated: seated && seated.seatedCount, spec: specWelcome && specWelcome.player }));

    // 没开局不能猜
    send(w1, { type: "guess", text: "苹果", round: 0 });
    const early = await waitFor(() => [...w1.msgs].reverse().find((m) => m.type === "error") || null, 4000);
    check("C：没开局时猜词被拒", !!early && /游戏还没开始/.test(String(early.text)), JSON.stringify(early || {}));

    send(wd, { type: "start" });
    const playing = await waitFor(() => {
      const s = last(wd, "state");
      return s && s.phase === "playing" ? s : null;
    }, 8000);
    const wordMsg = await waitFor(() => last(wd, "word") || null, 5000);
    const word = wordMsg ? String(wordMsg.word || "") : "";
    check("C：画者通过 {type:word} 单独收到答案", !!word && wordMsg.round === 0, JSON.stringify(wordMsg || {}));
    check("C：猜者与观战者收不到答案消息",
      !w1.msgs.some((m) => m.type === "word") && !w2.msgs.some((m) => m.type === "word")
      && !wsp.msgs.some((m) => m.type === "word"));
    check("C：state 广播不含答案（revealWord 为空、没有 word 字段）",
      !!playing && playing.revealWord === "" && playing.word === undefined
      && JSON.stringify(playing).indexOf(word) < 0,
      JSON.stringify(playing || {}));
    check("C：state 广播带回合阶段 / 剩余时间 / 画者",
      !!playing && playing.roundPhase === "guessing" && playing.drawerSeat === 1
      && playing.roundDuration === R.ROUND_DURATION_MS && playing.startedAt > 0
      && playing.remainingMs > 0 && playing.remainingMs <= R.ROUND_DURATION_MS,
      JSON.stringify(playing || {}));

    // 权限：画者不能猜、猜者不能画、观战者不能猜也不能画
    // 注意：只在本条消息之后的新消息里找回执（连接上可能还留着更早的错误）
    const replyOf = async (ws, payload) => {
      const before = ws.msgs.length;
      send(ws, payload);
      return waitFor(
        () => ws.msgs.slice(before).find((x) => x.type === "error" || x.type === "guessResult") || null,
        4000
      );
    };
    const drawerGuess = await replyOf(wd, { type: "guess", text: "苹果", round: 0 });
    check("C：画者不能猜词", !!drawerGuess && /画者/.test(String(drawerGuess.text)), JSON.stringify(drawerGuess || {}));
    const guesserStroke = await replyOf(w1, { type: "stroke", round: 0, seq: 1, op: "draw", points: [[0.1, 0.1]] });
    check("C：猜者不能作画", !!guesserStroke && /只有本回合的画者/.test(String(guesserStroke.text)),
      JSON.stringify(guesserStroke || {}));
    const specGuess = await replyOf(wsp, { type: "guess", text: "苹果", round: 0 });
    check("C：观战者不能猜词（服务端按 player===0 拒绝）",
      !!specGuess && /观战者不能猜词/.test(String(specGuess.text)), JSON.stringify(specGuess || {}));
    const specStroke = await replyOf(wsp, { type: "stroke", round: 0, seq: 1, op: "draw", points: [[0.1, 0.1]] });
    check("C：观战者不能作画（服务端按 player===0 拒绝）",
      !!specStroke && /观战者不能作画/.test(String(specStroke.text)), JSON.stringify(specStroke || {}));
    check("C：越权笔画没有被广播给任何人",
      !all.some((w) => w.msgs.some((m) => m.type === "stroke")));

    // 输入校验：两个猜者连接轮流发（每连接最小间隔 1200ms，轮流发间隔 700ms 足够）
    const guessers = [w1, w2];
    let gi = 0;
    const tryGuess = async (payload) => {
      const ws = guessers[gi++ % 2];
      await wait(700);
      const m = await replyOf(ws, { type: "guess", round: 0, ...payload });
      return { ws, m };
    };
    const rejected = async (label, payload, re) => {
      const { m } = await tryGuess(payload);
      check(label, !!m && m.type === "error" && re.test(String(m.text)), JSON.stringify(m || {}));
    };
    await rejected("C：超过 20 字被拒", { text: "a".repeat(21) }, /最多 20 个字/);
    await rejected("C：标点 / 符号被拒", { text: "苹果！" }, /只能输入中文、英文或数字/);
    await rejected("C：注入样文本 <script>alert(1)</script> 被拒",
      { text: "<script>alert(1)</script>" }, /最多 20 个字|只能输入中文、英文或数字/);
    await rejected("C：注入样文本 SQL 被拒",
      { text: "'; DROP TABLE users; --" }, /最多 20 个字|只能输入中文、英文或数字/);
    await rejected("C：注入样文本 <img onerror> 被拒",
      { text: "<img src=x onerror=alert(1)>" }, /最多 20 个字|只能输入中文、英文或数字/);
    await rejected("C：短注入样文本 <script> 被拒（命中字符合法性）", { text: "<script>" }, /只能输入中文、英文或数字/);
    await rejected("C：短注入样文本 javascript: 被拒", { text: "javascript:alert(1)" }, /只能输入中文、英文或数字/);
    await rejected("C：短注入样文本属性注入被拒", { text: "x\" onmouseover=\"a" }, /只能输入中文、英文或数字/);
    await rejected("C：非字符串（数字）被拒", { text: 12345 }, /格式不对/);
    await rejected("C：空输入被拒", { text: "   " }, /请输入要猜的词/);
    await rejected("C：敏感词被拦截（明显不当）", { text: "裸聊" }, /不合适/);
    await rejected("C：敏感词被拦截（联系方式）", { text: "13800138000" }, /不合适/);
    await rejected("C：敏感词被拦截（广告）", { text: "代练" }, /不合适/);
    await rejected("C：轻度粗俗词不因打码放行", { text: "他妈" }, /不合适/);
    await rejected("C：回合号不匹配被拒", { round: 1, text: "苹果" }, /回合已更新/);

    // 错误：只回本人，且不刷屏（其它连接一条消息都不多）
    {
      await wait(1400);
      const others = [wd, w1, wsp].map((w) => w.msgs.length);
      const m = await replyOf(w2, { type: "guess", round: 0, text: "zzzz" });
      check("C：猜错只回本人（guessResult=wrong）", !!m && m.type === "guessResult" && m.verdict === "wrong",
        JSON.stringify(m || {}));
      const extra = [];
      [wd, w1, wsp].forEach((w, i) => {
        for (const x of w.msgs.slice(others[i])) extra.push(`${x.type}:${JSON.stringify(x).slice(0, 90)}`);
      });
      check("C：猜错不广播（其它连接没有多出任何消息）", extra.length === 0, extra.join(" | "));
      check("C：猜错的回执里不回显原文", !!m && JSON.stringify(m).indexOf("zzzz") < 0, JSON.stringify(m || {}));
    }
    // 接近：只回本人且带提示。
    // 「接近」有两条路：命中词根，或与答案是包含关系——后者要求**双方长度都 ≥2**（刻意设计，避免误判）。
    // 词库里有 11 个单字词（猫 / 狗 / 狼 / 熊 / 马 / 驴 / 猪 / 鸡 / 鹅 / 蛇 / 梨），其中 6 个没配词根：
    // 抽到它们时构造不出「接近」输入，此时必须判 wrong（不能把单字答案误判成接近）。
    // 之前这里无条件用 `${word}x`，抽到单字答案就会偶发失败（约 1.3%）。
    const closeEntry = R.wordBank().entryOf(word);
    const closeRoots = (closeEntry && closeEntry.roots) || [];
    const closeText = [...word].length >= 2 ? `${word}x` : (closeRoots[0] || "");
    {
      await wait(1400);
      const m = await replyOf(w1, { type: "guess", round: 0, text: closeText || `${word}x` });
      check("C：接近只回本人（guessResult=close，带提示）",
        closeText
          ? (!!m && m.type === "guessResult" && m.verdict === "close" && String(m.hint || "") !== "")
          : (!!m && m.type === "guessResult" && m.verdict === "wrong"),
        JSON.stringify({ word, closeText, m: m || {} }));
    }

    // 限频：同一连接连发两条，第二条被拒
    {
      await wait(1400);
      const before = w1.msgs.length;
      send(w1, { type: "guess", text: "zzzz", round: 0 });
      await waitFor(() => w1.msgs.slice(before).find((m) => m.type === "guessResult") || null, 4000);
      send(w1, { type: "guess", text: "zzzz", round: 0 });
      const tooFast = await waitFor(() => w1.msgs.slice(before).find((m) => m.type === "error") || null, 4000);
      check("C：每连接最小间隔生效（1.2 秒内第二条被拒）",
        !!tooFast && /猜得太快了/.test(String(tooFast.text)), JSON.stringify(tooFast || {}));
    }

    // 没有任何路径把用户自由文本广播出去（无 stored XSS 载体）
    {
      const forbidden = ["<script", "alert(1)", "DROP TABLE", "onerror", "zzzz", closeText || `${word}x`, "裸聊", "代练", "13800138000"];
      const leak = [];
      for (const w of all) {
        for (const m of w.msgs) {
          const s = JSON.stringify(m);
          for (const f of forbidden) if (s.includes(f)) leak.push(`${f}@${m.type}`);
        }
      }
      check("C：任何连接的任何消息里都没有用户提交的文本（无自由文本广播 / 无 XSS 载体）",
        leak.length === 0, leak.join(" | "));
    }

    // 猜对：广播「某某猜对了」（不含答案原文）+ 锁定答案 + 结束回合
    {
      await wait(1400);   // 避开上一条猜词的最小间隔
      send(w1, { type: "guess", text: word, round: 0 });
      const guessed = await waitFor(() => [...w2.msgs].reverse().find((m) => m.type === "guessed") || null, 6000);
      check("C：猜对后广播「某某猜对了」（带座位与名字，不含答案原文）",
        !!guessed && guessed.seat === 2 && !!guessed.name && guessed.points > 0
        && JSON.stringify(guessed).indexOf(word) < 0,
        JSON.stringify(guessed || {}));
      const roundEnd = await waitFor(() => [...w2.msgs].reverse().find((m) => m.type === "roundEnd") || null, 6000);
      check("C：猜对后回合结束并揭晓答案", !!roundEnd && roundEnd.word === word && roundEnd.reason === "guessed",
        JSON.stringify(roundEnd || {}));
      const idx = w2.msgs.findIndex((m) => m.type === "roundEnd");
      const earlyLeak = w2.msgs.slice(0, Math.max(0, idx)).filter((m) => JSON.stringify(m).includes(word));
      check("C：回合结束前猜者从未收到答案", earlyLeak.length === 0, JSON.stringify(earlyLeak.slice(0, 2)));
      // 锁定：同回合再猜 / 再画都被拒
      const lockedGuess = await replyOf(w2, { type: "guess", text: word, round: 0 });
      check("C：锁定后同回合的猜词被拒",
        !!lockedGuess && lockedGuess.type === "error" && /已经有人猜对|现在不能/.test(String(lockedGuess.text)),
        JSON.stringify(lockedGuess || {}));
      const lockedStroke = await replyOf(wd, { type: "stroke", round: 0, seq: 9, op: "draw", points: [[0.2, 0.2]] });
      check("C：锁定后同回合的笔画被拒",
        !!lockedStroke && lockedStroke.type === "error" && /已经结束|现在不能/.test(String(lockedStroke.text)),
        JSON.stringify(lockedStroke || {}));
    }

    closeAll(all);
    await wait(300);
  }

  // ===== 阶段 D：联机（3 个真实 WS 客户端：1 画 2 猜 + 1 观战）=====
  {
    const host = await register(unique("drawD"), "画者甲");
    const u1 = await register(unique("drawD1"), "猜者乙");
    const u2 = await register(unique("drawD2"), "猜者丙");
    const us = await register(unique("drawDs"), "观战丁");
    const created = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: host.cookie });
    const room = created.data.room;
    let wd = await connect(host.cookie, room);
    const w1 = await connect(u1.cookie, room);
    const w2 = await connect(u2.cookie, room);
    const wsp = await connect(us.cookie, room, { mode: "spectate" });
    await waitFor(() => {
      const s = last(wd, "state");
      return s && s.seatedCount === 3 ? s : null;
    }, 10000);
    send(wd, { type: "start" });
    await waitFor(() => last(wd, "state")?.phase === "playing", 8000);
    const wordMsg = await waitFor(() => last(wd, "word") || null, 5000);
    const word = wordMsg ? String(wordMsg.word || "") : "";

    // 笔画同步：只转发事件（带 seq、坐标归一化），画者不收自己的回显
    const pts = [
      [[0.1, 0.1], [0.2, 0.2]],
      [[0.3, 0.3]],
      [[0.4, 0.4], [0.5, 0.5], [0.6, 0.6]]
    ];
    for (let i = 0; i < pts.length; i++) {
      send(wd, { type: "stroke", round: 0, seq: i + 1, op: "draw", points: pts[i], color: "#ff0000", width: 6 });
      await wait(140);
    }
    const badBefore = wd.msgs.length;
    send(wd, { type: "stroke", round: 0, seq: 2, op: "draw", points: [[0.9, 0.9]] });   // 重复帧
    await wait(80);
    send(wd, { type: "stroke", round: 0, seq: 4, op: "draw", points: [[1.5, 0.2]] });   // 越界坐标
    await wait(80);
    send(wd, { type: "stroke", round: 0, seq: 5, op: "hack", points: [[0.1, 0.1]] });   // 非法 op
    await wait(500);
    const seqOf = (w) => w.msgs.filter((m) => m.type === "stroke").map((m) => m.seq).join(",");
    const shapeOf = (w) => JSON.stringify(w.msgs.filter((m) => m.type === "stroke")
      .map((m) => [m.seq, m.op, m.points, m.color, m.width]));
    check("D：笔画按 seq 去重、越界坐标与非法 op 被拒（只收到 1,2,3）",
      seqOf(w1) === "1,2,3" && seqOf(w2) === "1,2,3" && seqOf(wsp) === "1,2,3",
      `${seqOf(w1)} | ${seqOf(w2)} | ${seqOf(wsp)}`);
    check("D：画板同步一致（两个猜者与观战者收到的笔画序列逐字节相同）",
      shapeOf(w1) === shapeOf(w2) && shapeOf(w2) === shapeOf(wsp), shapeOf(w1));
    check("D：笔画事件带归一化坐标与画笔属性",
      w1.msgs.filter((m) => m.type === "stroke").every((m) => m.color === "#ff0000" && m.width === 6
        && m.points.every((p) => p[0] >= 0 && p[0] <= 1 && p[1] >= 0 && p[1] <= 1)));
    check("D：画者不收到自己的笔画回显", wd.msgs.filter((m) => m.type === "stroke").length === 0);
    const badStroke = wd.msgs.slice(badBefore).filter((m) => m.type === "error").map((m) => String(m.text));
    check("D：越界坐标 / 非法 op 给画者回错误",
      badStroke.some((t) => /坐标无效/.test(t)) && badStroke.some((t) => /类型无效/.test(t)),
      badStroke.join(" | "));

    // 画者掉线重连：补发当前回合的完整笔画序列 + 重新下发答案
    wd.close();
    await wait(500);
    wd = await connect(host.cookie, room);
    const snap = await waitFor(() => last(wd, "strokes") || null, 8000);
    check("D：画者掉线重连后补发当前回合完整笔画序列",
      !!snap && snap.round === 0 && snap.seq === 3 && snap.events.length === 3
      && snap.events.map((e) => e.seq).join(",") === "1,2,3"
      && JSON.stringify(snap.events.map((e) => e.points)) === JSON.stringify(pts),
      JSON.stringify(snap || {}));
    const wordAgain = await waitFor(() => last(wd, "word") || null, 5000);
    check("D：画者重连后重新拿到答案（只发给画者）",
      !!wordAgain && wordAgain.word === word && !w1.msgs.some((m) => m.type === "word"));

    // 并发猜对：两个猜者同一时刻提交正确答案，只能判定一次、只计一次分
    send(w1, { type: "guess", text: word, round: 0 });
    send(w2, { type: "guess", text: word, round: 0 });
    const end = await waitFor(() => [...w1.msgs].reverse().find((m) => m.type === "roundEnd") || null, 8000);
    const guessedCount = [w1, w2, wsp, wd].map((w) => w.msgs.filter((m) => m.type === "guessed").length);
    check("D：并发猜对只判定一次（每个连接只收到一条 guessed）",
      guessedCount.every((n) => n === 1), guessedCount.join(","));
    check("D：并发猜对只有一个座位进 correctSeats（不重复计分）",
      !!end && end.correctSeats.length === 1 && end.reason === "guessed",
      JSON.stringify(end || {}));
    {
      const winnerSeat = end ? end.correctSeats[0] : 0;
      const scores = (end && end.scores) || {};
      const guesserScores = [2, 3].map((n) => Number(scores[String(n)]) || 0);
      check("D：只有猜对的人得分，画者也得分",
        guesserScores.filter((v) => v > 0).length === 1
        && (Number(scores["1"]) || 0) > 0
        && guesserScores[winnerSeat === 2 ? 0 : 1] > 0,
        JSON.stringify(scores));
    }

    // 回合结束 → alarm 自动进入下一轮（换下一位画者）
    const next = await waitFor(
      () => [...w1.msgs].reverse().find((m) => m.type === "roundStart" && m.round === 1) || null, 14000);
    check("D：回合结束后由 alarm 自动进入下一轮（轮流当画者）",
      !!next && next.drawerSeat === 2 && next.totalRounds === 3 && next.startedAt > 0,
      JSON.stringify(next || {}));

    // 画者离开：本回合作废（不加分），随后换下一位在座玩家当画者
    send(w1, { type: "leave" });
    const aborted = await waitFor(
      () => [...w2.msgs].reverse().find((m) => m.type === "roundEnd" && m.round === 1) || null, 8000);
    check("D：画者离开 → 本回合作废（reason=abort，不结算分数）",
      !!aborted && aborted.reason === "abort" && aborted.correctSeats.length === 0,
      JSON.stringify(aborted || {}));
    const round2 = await waitFor(
      () => [...w2.msgs].reverse().find((m) => m.type === "roundStart" && m.round === 2) || null, 14000);
    check("D：作废后换下一位在座玩家当画者（跳过已离席的座位）",
      !!round2 && round2.drawerSeat === 3, JSON.stringify(round2 || {}));

    // 最后一轮：猜对 → 全部轮完 → 本局结束 + 结算
    const word2Msg = await waitFor(() => last(w2, "word") || null, 5000);
    const word2 = word2Msg ? String(word2Msg.word || "") : "";
    send(wd, { type: "guess", text: word2, round: 2 });
    const end2 = await waitFor(
      () => [...wd.msgs].reverse().find((m) => m.type === "roundEnd" && m.round === 2) || null, 8000);
    const result = await waitFor(() => last(wd, "result") || null, 16000);
    check("D：全部轮完 → 本局结束并广播 result（带 game_id 与得分）",
      !!end2 && !!result && result.rounds === 3 && !!result.gameId && typeof result.scores === "object",
      JSON.stringify(result || {}));
    await wait(1500);
    const lb = await get("/api/leaderboard?game=drawguess", { cookie: host.cookie });
    const names = Array.isArray(lb.data) ? lb.data.map((r) => r.name) : [];
    check("D：结算写入 game_stats（画猜战绩进排行榜）",
      lb.status === 200 && names.includes("画者甲") && names.includes("猜者丙"),
      JSON.stringify(lb.data || {}));
    const ev = await get(`/api/game-events?game_id=${result ? result.gameId : ""}`, { cookie: host.cookie });
    const types = new Set(((ev.data && ev.data.events) || []).map((e) => e.event_type));
    check("D：T0 事件落库（round_start / guessed / round_end / win）",
      ["round_start", "guessed", "round_end", "win"].every((t) => types.has(t)),
      [...types].join(","));
    const guessedEvents = ((ev.data && ev.data.events) || []).filter((e) => e.event_type === "guessed");
    const round0Guessed = guessedEvents.filter((e) => e.payload && Number(e.payload.round) === 0);
    check("D：并发猜对只埋一条 guessed 事件（回合 0 不重复埋点）",
      round0Guessed.length === 1, `round0=${round0Guessed.length} total=${guessedEvents.length}`);

    closeAll([wd, w1, w2, wsp]);
    await wait(300);
  }

  // ===== 阶段 D：回合超时由服务端 alarm 推进 + 每分钟猜词上限 =====
  {
    const p1 = await register(unique("drawT"), "超时甲");
    const p2 = await register(unique("drawT2"), "超时乙");
    const created = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: p1.cookie });
    const room = created.data.room;
    const wa = await connect(p1.cookie, room);
    const wb = await connect(p2.cookie, room);
    await waitFor(() => {
      const s = last(wb, "state");
      return s && s.seatedCount === 2 ? s : null;
    }, 8000);
    send(wa, { type: "start" });
    const rs = await waitFor(() => last(wb, "roundStart") || null, 8000);
    check("D：回合时长与开始时间由服务端下发（客户端据此算剩余）",
      !!rs && rs.roundDuration === R.ROUND_DURATION_MS && rs.startedAt > 0 && rs.drawerSeat === 1,
      JSON.stringify(rs || {}));

    // 每分钟上限：21 次有效尝试，第 21 次被拒（每次间隔 1.25 秒，避开最小间隔）
    let accepted = 0;
    let capped = "";
    for (let i = 0; i < 21; i++) {
      const before = wb.msgs.length;
      send(wb, { type: "guess", text: "zzzz", round: 0 });
      const m = await waitFor(
        () => wb.msgs.slice(before).find((x) => x.type === "guessResult" || x.type === "error") || null,
        3000
      );
      if (m && m.type === "guessResult") accepted++;
      else if (m && /太频繁/.test(String(m.text))) capped = String(m.text);
      await wait(1250);
    }
    check("C：每分钟猜词上限生效（20 次通过，第 21 次被拒）",
      accepted === 20 && capped !== "", `accepted=${accepted} capped=${capped}`);

    const timedOut = await waitFor(() => last(wb, "roundEnd") || null, 50000);
    check("D：回合超时由服务端 alarm 推进（reason=timeout，揭晓答案）",
      !!timedOut && timedOut.reason === "timeout" && !!timedOut.word,
      JSON.stringify(timedOut || {}));
    const nextRound = await waitFor(
      () => [...wb.msgs].reverse().find((m) => m.type === "roundStart" && m.round === 1) || null, 14000);
    check("D：超时回合结束后自动进入下一轮（换下一位画者）",
      !!nextRound && nextRound.drawerSeat === 2, JSON.stringify(nextRound || {}));

    closeAll([wa, wb]);
    await wait(300);
  }
}
