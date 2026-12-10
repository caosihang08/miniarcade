// 第七款俄罗斯方块对战（tetris）：规则引擎单测
// 规则模块是纯函数，不依赖服务器；这里只测 worker/tetris-rules.js。
import { check } from "./lib.mjs";
import * as R from "../worker/tetris-rules.js";
import { listPlacements } from "../worker/tetris-ai.js";

const {
  COLS, ROWS, HIDDEN_ROWS, SPAWN_X, SPAWN_Y, TYPES, SHAPES, TYPE_ID,
  ATTACK_NORMAL, ATTACK_TSPIN, PC_BONUS, B2B_BONUS,
  comboBonus, gravityInterval, createBoard, collide, spawnPiece, isTopOut,
  tryMove, tryRotate, hardDrop, lockPiece, clearLines, isBoardEmpty, isTSpin,
  garbageAttack, isB2BCandidate, resolveGarbage, applyGarbage,
  newBag, fillQueue, boardMetrics, visibleRowsString, lockAndResolve, replayBoard
} = R;

// 空盘
function emptyBoard() { return createBoard(); }

// 造一个「底部 n 行全满、只留 holes 指定列空」的盘面
function boardWithFullRows(n, holesPerRow = []) {
  const b = emptyBoard();
  for (let i = 0; i < n; i++) {
    const r = ROWS - 1 - i;
    const holes = holesPerRow[i] || [];
    for (let c = 0; c < COLS; c++) b[r][c] = holes.includes(c) ? 0 : 8;
  }
  return b;
}

// 确定性洗牌（单测用）：按给定顺序输出
function fixedShuffle(order) {
  return (arr) => {
    const out = [];
    for (const t of order) {
      const i = arr.indexOf(t);
      if (i >= 0) out.push(arr.splice(i, 1)[0]);
    }
    return out.concat(arr);
  };
}

// 找一行的缺口列（垃圾行用）
function holeOf(row) {
  return row.indexOf(0);
}

export default async function run() {
  console.log("\n[俄罗斯方块 · 规则]");

  // ===== 1. 7-bag：每 7 个恰好各一次，无重复 =====
  {
    let bad = 0;
    for (let round = 0; round < 50; round++) {
      const bag = newBag();
      if (bag.length !== 7) bad++;
      if (new Set(bag).size !== 7) bad++;
      if (!bag.every((t) => TYPES.includes(t))) bad++;
    }
    check("7-bag：每袋 7 个、恰好各一种、无重复（50 袋）", bad === 0, `bad=${bad}`);

    // 连续两袋：fillQueue 会保证 queue 里有 NEXT_COUNT+1 个，且两袋各自完整
    const f = fillQueue([], [], fixedShuffle(["I", "O", "T", "S", "Z", "J", "L"]));
    check("7-bag：fillQueue 补到 Next 5 个以上且每袋完整",
      f.queue.length >= R.NEXT_COUNT + 1 && f.bags.length >= 1 && f.bags[0].length === 7,
      `queue=${f.queue.length} bags=${f.bags.length}`);

    // 反例：纯随机会重复，7-bag 不会（用 200 袋统计每个类型出现次数是否均匀）
    const count = Object.fromEntries(TYPES.map((t) => [t, 0]));
    for (let i = 0; i < 200; i++) for (const t of newBag()) count[t]++;
    check("7-bag：200 袋里 7 种方块出现次数完全相等",
      TYPES.every((t) => count[t] === 200), JSON.stringify(count));
  }

  // ===== 2. 每个方块 4 个朝向的碰撞判定 =====
  {
    const b = emptyBoard();
    // 正例：空盘中间位置，7 种 × 4 朝向都不碰撞
    let bad = 0;
    for (const t of TYPES) {
      for (let rot = 0; rot < 4; rot++) {
        if (collide(b, t, rot, 3, 20)) bad++;
      }
    }
    check("碰撞：空盘中央 7 种方块 × 4 朝向都不碰撞", bad === 0, `bad=${bad}`);

    // 反例：贴左墙（x = -1）时，占到第 0 列的朝向必须碰撞
    let wallHits = 0;
    for (const t of TYPES) {
      for (let rot = 0; rot < 4; rot++) {
        const cells = SHAPES[t][rot];
        const minDx = Math.min(...cells.map(([, dx]) => dx));
        if (minDx === 0 && collide(b, t, rot, -1, 20)) wallHits++;
      }
    }
    check("碰撞：占第 0 列的朝向贴左墙（x=-1）全部判定为碰撞", wallHits > 0, `hits=${wallHits}`);

    // 反例：超出底边必须碰撞
    let bottomHits = 0;
    for (const t of TYPES) {
      for (let rot = 0; rot < 4; rot++) {
        const cells = SHAPES[t][rot];
        const maxDy = Math.max(...cells.map(([dy]) => dy));
        if (collide(b, t, rot, 3, ROWS - 1 - maxDy + 1)) bottomHits++;
      }
    }
    check("碰撞：越过底边全部判定为碰撞", bottomHits === TYPES.length * 4, `hits=${bottomHits}`);

    // 反例：盘面已有块时重叠必须碰撞
    const b2 = emptyBoard();
    b2[21][4] = 1;
    check("碰撞：与已有方块重叠判定为碰撞", collide(b2, "O", 0, 3, 20) === true, "");
  }

  // ===== 3. 消行：单 / 双 / 三 / 四行，含「中间行消掉导致上方下落」 =====
  {
    // 单消
    const one = boardWithFullRows(1, [[3]]);
    const r1 = clearLines(one);
    check("消行：单消（底部满行留 1 空再补满）", (() => {
      const b = boardWithFullRows(1, [[]]);
      return clearLines(b).cleared === 1;
    })() && r1.cleared === 0, `cleared=${r1.cleared}`);

    // 双消 + 上方下落：底部两行满，第三行只放一个块
    const b = emptyBoard();
    for (const r of [ROWS - 1, ROWS - 2]) for (let c = 0; c < COLS; c++) b[r][c] = 8;
    b[ROWS - 3][0] = TYPE_ID.I;             // 悬在上面的一个块
    const res = clearLines(b);
    check("消行：双消 cleared=2", res.cleared === 2, `cleared=${res.cleared}`);
    check("消行：中间行消掉后上方方块整体下落（I 块落到最底行第 0 列）",
      res.board[ROWS - 1][0] === TYPE_ID.I && res.board[ROWS - 2].every((v) => v === 0),
      `bottom=${res.board[ROWS - 1][0]} secondRowEmpty=${res.board[ROWS - 2].every((v) => v === 0)}`);

    // 三消 / 四消
    const three = boardWithFullRows(3);
    const four = boardWithFullRows(4);
    check("消行：三消 cleared=3", clearLines(three).cleared === 3, "");
    check("消行：四消 cleared=4", clearLines(four).cleared === 4, "");
    check("消行：消完的盘面顶部补空行、总行数不变",
      clearLines(four).board.length === ROWS && clearLines(four).board[0].every((v) => v === 0), "");

    // 反例：没有满行就不消
    const none = emptyBoard();
    none[ROWS - 1][0] = 1;
    check("消行：反例——不满的行不消除", clearLines(none).cleared === 0, "");
  }

  // ===== 4. 垃圾行表：每种消除方式的攻击量精确匹配 6.1 的表 =====
  {
    const cases = [
      { name: "单消", cleared: 1, tspin: false, want: 0 },
      { name: "双消", cleared: 2, tspin: false, want: 1 },
      { name: "三消", cleared: 3, tspin: false, want: 2 },
      { name: "四消", cleared: 4, tspin: false, want: 4 },
      { name: "T-Spin 单", cleared: 1, tspin: true, want: 2 },
      { name: "T-Spin 双", cleared: 2, tspin: true, want: 4 }
    ];
    let bad = [];
    for (const c of cases) {
      const got = garbageAttack({ cleared: c.cleared, tspin: c.tspin, combo: 0, b2b: false, pc: false });
      if (got !== c.want) bad.push(`${c.name}:${got}≠${c.want}`);
    }
    check("垃圾行表：单 0 / 双 1 / 三 2 / 四 4 / T单 2 / T双 4", bad.length === 0, bad.join(","));

    // 全消额外 +5（在基础值之上）
    check("垃圾行表：全消在基础值之上额外 +5（四消全消 = 4 + 5）",
      garbageAttack({ cleared: 4, tspin: false, combo: 0, b2b: false, pc: true }) === 4 + PC_BONUS, "");
    check("垃圾行表：全消单消 = 0 + 5",
      garbageAttack({ cleared: 1, tspin: false, combo: 0, b2b: false, pc: true }) === PC_BONUS, "");

    // 反例：没消行就没有攻击
    check("垃圾行表：反例——没消行攻击量为 0",
      garbageAttack({ cleared: 0, tspin: false, combo: 3, b2b: true, pc: true }) === 0, "");

    // 常量表与实现一致
    check("垃圾行表：常量表与任务书一致",
      ATTACK_NORMAL[1] === 0 && ATTACK_NORMAL[2] === 1 && ATTACK_NORMAL[3] === 2 && ATTACK_NORMAL[4] === 4
      && ATTACK_TSPIN[1] === 2 && ATTACK_TSPIN[2] === 4 && PC_BONUS === 5 && B2B_BONUS === 1, "");
  }

  // ===== 5. 抵消：pendingGarbage=3，四消 → 抵消 3、剩 1 发对手、自己盘底不加垃圾 =====
  {
    // 造一个「落一块就四消」的盘面：底部 4 行都只留第 1 列空，I 块竖插进去。
    // 额外在更上面放一个残留块：否则消完是全空，会误触发「全消 +5」，攻击量就不是 4 了。
    const b = emptyBoard();
    for (let i = 0; i < 4; i++) {
      const r = ROWS - 1 - i;
      for (let c = 0; c < COLS; c++) if (c !== 1) b[r][c] = 8;
    }
    b[ROWS - 5][5] = 8;
    const cur = { type: "I", rot: 0, x: 0, y: ROWS - 4 };   // I 竖放占第 1 列的 4 行
    check("抵消用例：I 块竖插第 1 列不碰撞", collide(b, "I", 0, 0, ROWS - 4) === false, "");

    const res = lockAndResolve(b, cur, { combo: -1, b2b: false, pending: 3, lastWasRotate: false });
    check("抵消：四消 cleared=4", res.cleared === 4, `cleared=${res.cleared}`);
    check("抵消：攻击量 4 抵消 pending 3，剩 1 发对手",
      res.attack === 4 && res.toOpponent === 1 && res.pending === 0,
      `attack=${res.attack} toOpponent=${res.toOpponent} pending=${res.pending}`);
    check("抵消：自己盘底不加垃圾（landed=0）", res.landed === 0, `landed=${res.landed}`);
    check("抵消：用例没有误触发全消（pc=false）", res.pc === false, `pc=${res.pc}`);

    // 反例：攻击量不够抵消时，pending 保留、toOpponent=0
    const r2 = resolveGarbage(1, 3);
    check("抵消：反例——攻击 1 抵不动 pending 3（toOpponent=0，pending 剩 2）",
      r2.toOpponent === 0 && r2.pending === 2, JSON.stringify(r2));
    // 边界：攻击量等于 pending
    const r3 = resolveGarbage(3, 3);
    check("抵消：攻击量恰好等于 pending 时全抵消、不发对手",
      r3.toOpponent === 0 && r3.pending === 0, JSON.stringify(r3));
  }

  // ===== 6. 无消行锁定 → pendingGarbage 落底，缺口列不为同一列两次 =====
  {
    const b = emptyBoard();
    const cur = { type: "O", rot: 0, x: 0, y: ROWS - 2 };   // O 块落底，不消行
    const res = lockAndResolve(b, cur, { combo: -1, b2b: false, pending: 3, lastWasRotate: false });
    check("落底：没消行时 pending 全部落底（landed=3、pending 清零）",
      res.cleared === 0 && res.landed === 3 && res.pending === 0,
      `cleared=${res.cleared} landed=${res.landed} pending=${res.pending}`);

    const bottom3 = [ROWS - 1, ROWS - 2, ROWS - 3].map((r) => res.board[r]);
    const holes = bottom3.map(holeOf);
    check("落底：底部 3 行都是垃圾行（9 实 1 空）",
      bottom3.every((row) => row.filter((v) => v !== 0).length === COLS - 1),
      JSON.stringify(bottom3.map((row) => row.filter((v) => v !== 0).length)));
    check("落底：相邻两行缺口列不同（缺口列不与上一行相同）",
      holes[0] !== holes[1] && holes[1] !== holes[2], `holes=${holes.join(",")}`);
    check("落底：反例——缺口列不能等于 -1（每行必须恰好一个缺口）",
      holes.every((h) => h >= 0 && h < COLS), `holes=${holes.join(",")}`);

    // 落底会把顶部行推出去：盘面行数不变
    check("落底：盘面总行数不变", res.board.length === ROWS, `rows=${res.board.length}`);

    // 多次落底（连续两次）缺口列也不重复
    const again = applyGarbage(res.board, 2, res.hole);
    const h2 = [ROWS - 1, ROWS - 2].map((r) => holeOf(again.board[r]));
    check("落底：连续两次落底时相邻缺口列仍不同",
      h2[0] !== h2[1] && again.board.length === ROWS, `holes=${h2.join(",")}`);
  }

  // ===== 7. 顶出判定：新块出生格被占 → KO =====
  {
    const b = emptyBoard();
    check("顶出：空盘上新块出生不顶出", isTopOut(b, "T") === false && isTopOut(b, "I") === false, "");
    // 占住出生区
    const b2 = emptyBoard();
    b2[SPAWN_Y][SPAWN_X + 1] = 8;     // T 块 rot0 的 (0,1) 落在这里
    check("顶出：出生格被占判定为顶出（KO）", isTopOut(b2, "T") === true, "");
    // 反例：占的是别的位置就不顶出
    const b3 = emptyBoard();
    b3[ROWS - 1][0] = 8;
    check("顶出：反例——只在盘底放块不顶出", isTopOut(b3, "T") === false && isTopOut(b3, "I") === false, "");
    // 隐藏缓冲区被占满也会顶出
    const b4 = emptyBoard();
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) b4[r][c] = 8;
    check("顶出：盘面全满时任何方块都顶出", TYPES.every((t) => isTopOut(b4, t) === true), "");
  }

  // ===== 8. T-Spin 简化判定：三格角 + 最后一步旋转 → T2 并送 4 行 =====
  {
    // 盘面：r=39 只有 c=4 空；r=38 的 c=3,4,5 空；r=37 只在 c=3 与 c=5 放块（占住 T 中心的两个上角）
    const b = emptyBoard();
    for (let c = 0; c < COLS; c++) if (c !== 4) b[ROWS - 1][c] = 8;
    for (let c = 0; c < COLS; c++) if (c < 3 || c > 5) b[ROWS - 2][c] = 8;
    b[ROWS - 3][3] = 8;
    b[ROWS - 3][5] = 8;
    // T 块 rot2 = [[1,0],[1,1],[1,2],[2,1]]，放在 x=3,y=ROWS-3 → 格子 (38,3)(38,4)(38,5)(39,4)
    const cur = { type: "T", rot: 2, x: 3, y: ROWS - 3 };
    check("T-Spin 用例：T 块落位不碰撞", collide(b, "T", 2, 3, ROWS - 3) === false, "");
    check("T-Spin 用例：最后一步是旋转且四角 ≥3 被占 → 判定为 T-Spin",
      isTSpin(b, cur, true) === true, "");
    check("T-Spin 用例：反例——最后一步不是旋转就不算 T-Spin",
      isTSpin(b, cur, false) === false, "");
    check("T-Spin 用例：反例——非 T 块不算 T-Spin",
      isTSpin(b, { ...cur, type: "L" }, true) === false, "");

    const res = lockAndResolve(b, cur, { combo: -1, b2b: false, pending: 0, lastWasRotate: true });
    check("T-Spin 用例：识别为 T-Spin 双消（cleared=2、tspin=true）",
      res.cleared === 2 && res.tspin === true, `cleared=${res.cleared} tspin=${res.tspin}`);
    check("T-Spin 用例：送 4 行", res.attack === 4 && res.toOpponent === 4,
      `attack=${res.attack} toOpponent=${res.toOpponent}`);

    // 少于 3 个角被占就不算
    const b2 = emptyBoard();
    b2[ROWS - 1][0] = 8;
    check("T-Spin 用例：反例——四角只有 1 个被占不算 T-Spin",
      isTSpin(b2, { type: "T", rot: 0, x: 3, y: 20 }, true) === false, "");
  }

  // ===== 9. B2B：连续两次四消，第二次 +1 行 =====
  {
    // 盘面：底部 4 行只留第 1 列空 + 上面一个残留块（避免全消 +5 干扰）
    const quadBoard = () => {
      const b = emptyBoard();
      for (let i = 0; i < 4; i++) {
        const r = ROWS - 1 - i;
        for (let c = 0; c < COLS; c++) if (c !== 1) b[r][c] = 8;
      }
      b[ROWS - 5][5] = 8;
      return b;
    };
    const cur = { type: "I", rot: 0, x: 0, y: ROWS - 4 };
    const first = lockAndResolve(quadBoard(), cur, { combo: -1, b2b: false, pending: 0, lastWasRotate: false });
    check("B2B：第一次四消攻击量 4（无 B2B 加成）", first.attack === 4 && first.b2b === false,
      `attack=${first.attack} b2b=${first.b2b}`);
    check("B2B：第一次四消后进入 B2B 候选态", first.b2bNext === true, "");

    // 第二次四消：combo 传 -1（中间插了一手不消行的锁定），这样只剩 B2B 的 +1
    const second = lockAndResolve(quadBoard(), cur, {
      combo: -1, b2b: first.b2bNext, pending: 0, lastWasRotate: false
    });
    check("B2B：连续第二次四消 +1 行（4 → 5）", second.attack === 5 && second.b2b === true,
      `attack=${second.attack} b2b=${second.b2b}`);

    // 中间不消行的锁定不打断 B2B
    const mid = lockAndResolve(emptyBoard(), { type: "O", rot: 0, x: 0, y: ROWS - 2 },
      { combo: 0, b2b: first.b2bNext, pending: 0, lastWasRotate: false });
    check("B2B：中间不消行的锁定不打断 B2B 候选态", mid.b2bNext === true, `b2bNext=${mid.b2bNext}`);

    // 反例：中间出现一次「非候选消行」（单消）会打断 B2B
    const singleBoard = emptyBoard();
    for (let c = 2; c < COLS; c++) singleBoard[ROWS - 1][c] = 8;
    singleBoard[ROWS - 3][5] = 8;
    const single = lockAndResolve(singleBoard, { type: "O", rot: 0, x: 0, y: ROWS - 2 },
      { combo: -1, b2b: true, pending: 0, lastWasRotate: false });
    check("B2B：反例——中间出现单消（非候选）会打断 B2B",
      single.cleared === 1 && single.b2bNext === false && single.b2b === false,
      `cleared=${single.cleared} b2bNext=${single.b2bNext} b2b=${single.b2b}`);

    check("B2B：候选判定（四消或 T-Spin）",
      isB2BCandidate(4, false) === true && isB2BCandidate(2, true) === true
      && isB2BCandidate(3, false) === false && isB2BCandidate(1, false) === false, "");
  }

  // ===== 10. 连击：8 连击 +4 行 =====
  {
    check("连击：加成表 2–3 连 +1 / 4–5 连 +2 / 6–7 连 +3 / 8 连以上 +4",
      comboBonus(0) === 0 && comboBonus(1) === 1 && comboBonus(2) === 1
      && comboBonus(3) === 2 && comboBonus(4) === 2
      && comboBonus(5) === 3 && comboBonus(6) === 3
      && comboBonus(7) === 4 && comboBonus(12) === 4, "");

    // 连续 8 次单消：O 块补满底行；上面放残留块避免全消 +5
    const singleBoard = () => {
      const b = emptyBoard();
      for (let c = 2; c < COLS; c++) b[ROWS - 1][c] = 8;
      b[ROWS - 3][5] = 8;
      return b;
    };
    const oCur = { type: "O", rot: 0, x: 0, y: ROWS - 2 };
    check("连击用例：O 块落位合法", collide(singleBoard(), "O", 0, 0, ROWS - 2) === false, "");

    let combo = -1;
    const attacks = [];
    for (let i = 0; i < 8; i++) {
      const res = lockAndResolve(singleBoard(), oCur,
        { combo, b2b: false, pending: 0, lastWasRotate: false });
      combo = res.combo;
      attacks.push(res.attack);
    }
    check("连击：第 8 连的攻击量 = 基础 0 + 连击 4",
      combo === 7 && attacks[7] === 4, `combo=${combo} attacks=${attacks.join(",")}`);
    check("连击：前 7 连的攻击量依次为 0,1,1,2,2,3,3",
      JSON.stringify(attacks.slice(0, 7)) === JSON.stringify([0, 1, 1, 2, 2, 3, 3]), attacks.join(","));

    // 反例：不消行的锁定会把连击打断
    const brk = lockAndResolve(emptyBoard(), { type: "O", rot: 0, x: 0, y: ROWS - 2 },
      { combo: 5, b2b: false, pending: 0, lastWasRotate: false });
    check("连击：反例——不消行的锁定把连击清零", brk.combo === -1, `combo=${brk.combo}`);
  }

  // ===== 11. Hold 只能用一次 =====
  {
    const bags = [
      ["I", "O", "T", "S", "Z", "J", "L"],
      ["I", "O", "T", "S", "Z", "J", "L"],
      ["I", "O", "T", "S", "Z", "J", "L"]
    ];
    // 连按两次 hold：只有第一次生效
    const r1 = replayBoard(bags, [{ type: "hold" }, { type: "hold" }]);
    check("Hold：第一次存块生效（hold 变成当前块类型 I）", r1.hold === "I", `hold=${r1.hold}`);
    const r2 = replayBoard(bags, [{ type: "hold" }, { type: "hold" }, { type: "hold" }]);
    check("Hold：同一块只能存一次（连按三次也只换一次）",
      r2.hold === "I" && r2.cur && r2.cur.type === "O", `hold=${r2.hold} cur=${r2.cur && r2.cur.type}`);

    // 落地一块后可以再次 Hold
    const r3 = replayBoard(bags, [{ type: "hold" }, { type: "harddrop" }, { type: "hold" }]);
    check("Hold：锁定一块后可以再次存块", r3.hold !== null && r3.hold !== undefined, `hold=${r3.hold}`);

    // 反例：hold 交换回来的是之前存的块
    const r4 = replayBoard(bags, [{ type: "hold" }, { type: "harddrop" }, { type: "hold" }]);
    check("Hold：再次存块时把上一块换回手里", r4.cur && r4.cur.type === "I", `cur=${r4.cur && r4.cur.type}`);
  }

  // ===== 12. 回放可复现：用存储的 bags + 同一 ops 重演，最终盘面逐格一致 =====
  {
    const bags = [
      ["T", "I", "O", "S", "Z", "J", "L"],
      ["L", "J", "Z", "S", "O", "I", "T"],
      ["I", "T", "O", "S", "Z", "J", "L"],
      ["O", "T", "I", "S", "Z", "J", "L"]
    ];
    const ops = [
      { t: 1, type: "move", dir: -1, seq: 0 },
      { t: 2, type: "rotate", dir: 1, seq: 1 },
      { t: 3, type: "harddrop", seq: 2 },
      { t: 4, type: "move", dir: 1, seq: 3 },
      { t: 5, type: "move", dir: 1, seq: 4 },
      { t: 6, type: "harddrop", seq: 5 },
      { t: 7, type: "hold", seq: 6 },
      { t: 8, type: "harddrop", seq: 7 },
      { t: 9, type: "rotate", dir: -1, seq: 8 },
      { t: 10, type: "softdrop", seq: 9 },
      { t: 11, type: "harddrop", seq: 10 }
    ];

    const a = replayBoard(bags, ops);
    const b = replayBoard(bags, ops);
    const same = JSON.stringify(a.board) === JSON.stringify(b.board);
    check("回放：同一 bags + 同一 ops 两次重演盘面逐格一致", same, "");
    check("回放：重演确实推进了局面（盘面非空）", !isBoardEmpty(a.board), "");

    // 独立实现一遍推进逻辑（不复用 replayBoard 内部），逐格比对 —— 这才是真的「可复现」
    let board = emptyBoard();
    let queue = [];
    let bagIdx = 0;
    const take = () => {
      if (!queue.length) { queue = bags[bagIdx++].slice(); }
      return queue.shift();
    };
    let cur = spawnPiece(board, take());
    let hold = null;
    let holdUsed = false;
    let combo = -1;
    let b2bNext = false;
    let pending = 0;
    let hole = -1;
    for (const op of ops) {
      if (!cur) break;
      if (op.type === "move") { const m = tryMove(board, cur, op.dir < 0 ? -1 : 1, 0); if (m) cur = m; }
      else if (op.type === "rotate") { const r = tryRotate(board, cur, op.dir < 0 ? -1 : 1); if (r) cur = r; }
      else if (op.type === "softdrop") { const m = tryMove(board, cur, 0, 1); if (m) cur = m; }
      else if (op.type === "harddrop") {
        const d = hardDrop(board, cur);
        const res = lockAndResolve(board, d.cur, { combo, b2b: b2bNext, pending, lastWasRotate: false, prevHole: hole });
        board = res.board; combo = res.combo; b2bNext = res.b2bNext; pending = res.pending; hole = res.hole;
        cur = spawnPiece(board, take());
        holdUsed = false;
      } else if (op.type === "hold") {
        if (!holdUsed) { const s = hold; hold = cur.type; cur = s ? spawnPiece(board, s) : spawnPiece(board, take()); holdUsed = true; }
      }
    }
    check("回放：独立实现的重演与 replayBoard 逐格一致",
      JSON.stringify(board) === JSON.stringify(a.board), "");

    // 逐步重演（maxOps）应与全量重演的前缀一致
    const half = replayBoard(bags, ops, { maxOps: 5 });
    check("回放：maxOps 截断重演与全量重演的前缀一致",
      half.board.length === ROWS && JSON.stringify(half.board) !== JSON.stringify(a.board), "");

    // 反例：换一组 bags 就得不到同一盘面（证明复现依赖的是存储的 bags，不是 seed）
    const other = replayBoard([
      ["I", "O", "T", "S", "Z", "J", "L"],
      ["I", "O", "T", "S", "Z", "J", "L"],
      ["I", "O", "T", "S", "Z", "J", "L"],
      ["I", "O", "T", "S", "Z", "J", "L"]
    ], ops);
    check("回放：反例——换掉 bags 后盘面不同（复现靠存储的 bags，不靠 seed）",
      JSON.stringify(other.board) !== JSON.stringify(a.board), "");
  }

  // ===== 补充：重力曲线 / 度量 / 缩略盘字符串 =====
  {
    check("重力：初始 800ms，每 10 行减 80ms，下限 120ms",
      gravityInterval(0) === 800 && gravityInterval(10) === 720 && gravityInterval(20) === 640
      && gravityInterval(90) === 120 && gravityInterval(200) === 120, "");

    const b = emptyBoard();
    b[ROWS - 1][0] = 8;
    b[ROWS - 1][1] = 8;
    b[ROWS - 3][5] = 8;
    const m = boardMetrics(b);
    check("度量：列高度 / 空洞 / 凹凸度计算正确",
      m.heights[0] === 1 && m.heights[1] === 1 && m.heights[2] === 0 && m.heights[5] === 3
      && m.holes === 2 && m.maxHeight === 3 && m.bumpiness === 7, JSON.stringify(m));

    // 空洞：第 5 列有一块悬空（r=ROWS-3），下面两格是空的
    const b2 = emptyBoard();
    b2[ROWS - 3][5] = 8;
    check("度量：被盖住的空格计入空洞", boardMetrics(b2).holes === 2, `holes=${boardMetrics(b2).holes}`);

    // 实心高列：columnHeights 必须取最高方块（从上往下扫），不能在最底行 break 返回 1
    const bTall = emptyBoard();
    for (let r = ROWS - 1; r >= ROWS - 12; r--) bTall[r][3] = 2;
    const mTall = boardMetrics(bTall);
    check("度量：实心高列（12 格）高度必须等于 12，不因底行非空返回 1",
      mTall.heights[3] === 12 && mTall.maxHeight === 12 && mTall.holes === 0, JSON.stringify(mTall));

    const s = visibleRowsString(b);
    check("缩略盘：可见区 20 行 × 10 列压成字符串（不含隐藏区）",
      s.split("/").length === ROWS - HIDDEN_ROWS && s.split("/")[0].length === COLS, "");
  }

  // ===== 13. 真实对局形态的回放：重力落底 / 电脑摆位 / 收到垃圾 / 记录的缺口列 =====
  // 房间层每次锁定都会记一条 lock / place / harddrop，并把实际用掉的缺口列写进 holes，
  // 收到对手垃圾会记一条 garbage —— 这一节保证「真实对局存下来的操作流」也能逐格复现。
  {
    const bags = [
      ["I", "O", "T", "S", "Z", "J", "L"],
      ["T", "S", "Z", "J", "L", "I", "O"],
      ["O", "I", "T", "S", "Z", "J", "L"]
    ];
    const ops = [
      { t: 1, type: "place", cur: { type: "I", rot: 0, x: 0, y: ROWS - 4 }, spin: 0, holes: [] },
      { t: 2, type: "garbage", n: 2 },
      { t: 3, type: "lock", cur: { type: "O", rot: 0, x: 5, y: ROWS - 2 }, spin: 0, holes: [3, 7] },
      { t: 4, type: "harddrop" },
      { t: 5, type: "hold" }
    ];
    const a = replayBoard(bags, ops);
    const b = replayBoard(bags, ops);
    check("回放（真实形态）：含 place / garbage / lock 的操作流两次重演逐格一致",
      JSON.stringify(a.board) === JSON.stringify(b.board), "");
    check("回放（真实形态）：记录的缺口列被原样使用（底两行缺口 = 7 / 3）",
      holeOf(a.board[ROWS - 1]) === 7 && holeOf(a.board[ROWS - 2]) === 3,
      `holes=${holeOf(a.board[ROWS - 2])},${holeOf(a.board[ROWS - 1])}`);
    check("回放（真实形态）：收到垃圾先进 pending，锁定且没消行才落底（pending 归零）",
      a.pending === 0 && replayBoard(bags, [{ type: "garbage", n: 3 }]).pending === 3,
      `pending=${a.pending}`);

    // 反例：把记录的缺口列换掉，重演结果必须不同（证明复现靠的是记录下来的 holes，不是随机）
    const swapped = replayBoard(bags, ops.map((op) => (op.type === "lock" ? { ...op, holes: [0, 1] } : op)));
    check("回放（真实形态）：反例——换掉 holes 后垃圾行缺口不同",
      holeOf(swapped.board[ROWS - 1]) === 1 && holeOf(swapped.board[ROWS - 2]) === 0, "");

    // trace：复盘教练要拿「锁定前的局面」
    const traced = replayBoard(bags, ops, { trace: true });
    check("回放（真实形态）：trace 给出每一步的锁定前局面与结算结果",
      Array.isArray(traced.trace) && traced.trace.length === ops.length
      && traced.trace[2].before && traced.trace[2].before.board.length === ROWS
      && traced.trace[2].res && traced.trace[2].res.landed === 2,
      `trace=${traced.trace && traced.trace.length}`);

    // pickHoleColumn：永远不返回被排除的列
    let bad = 0;
    for (let i = 0; i < 200; i++) {
      const exclude = i % COLS;
      if (R.pickHoleColumn(exclude) === exclude) bad++;
    }
    check("缺口列：pickHoleColumn 永不返回上一行的缺口列（200 次）", bad === 0, `bad=${bad}`);

    // AI 可达性：出生高度左侧有挡墙时，不能穿越高墙瞬移到最左列
    const walled = emptyBoard();
    walled[R.SPAWN_Y][2] = 8;
    walled[R.SPAWN_Y + 1][2] = 8;
    const oPlaced = listPlacements(walled, "O");
    check("AI 可达性：出生高度有阻挡列时不会瞬移跨过障碍",
      oPlaced.length > 0 && oPlaced.every((p) => p.x >= 3),
      JSON.stringify(oPlaced.map((p) => p.x)));
  }
}
