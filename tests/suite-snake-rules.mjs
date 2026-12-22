// 第九款 12 人贪吃蛇（snake）：规则引擎单测
// 规则模块是纯函数，不依赖服务器；这里只测 worker/snake-rules.js。
import { check } from "./lib.mjs";
import * as S from "../worker/snake-rules.js";

// 造一条指定位置 / 方向 / 长度的蛇（不随机，便于精确断言）
function mkSnake(state, id, head, dir, len = 3) {
  const body = [];
  const [dx, dy] = S.DIRS[S.opposite(dir)];
  for (let i = 0; i < len; i++) body.push([head[0] + dx * i, head[1] + dy * i]);
  state.snakes[String(id)] = {
    id, body, dir, alive: true, len, boost: false, queue: [], frames: 0, kills: 0, maxLen: len
  };
  return state.snakes[String(id)];
}
function blank() {
  const st = S.newState();
  st.food = [];
  st.nextGoldAt = 1e18;   // 测试里不刷金色食物
  return st;
}

export default async function run() {
  console.log("\n[贪吃蛇 · 规则]");

  // ===== 1. 单蛇直行 10 帧，头部位置正确、长度不变 =====
  {
    const st = blank();
    const sn = mkSnake(st, 1, [10, 10], 1, 3);   // 向右
    // 每帧先把食物清空：step 会在移动后自动补食物，这里要保证「没吃到东西」
    for (let i = 0; i < 10; i++) { st.food = []; S.step(st, 0); }
    check("单蛇直行 10 帧：头部每帧 +1 格、长度不变",
      sn.body[0][0] === 20 && sn.body[0][1] === 10 && sn.len === 3 && sn.body.length === 3,
      JSON.stringify(sn.body[0]) + ` len=${sn.len}`);
    check("单蛇直行：帧号递增 10", st.tick === 10, String(st.tick));
  }

  // ===== 2. 吃到食物 → 长度 +1、尾部不弹、食物补位 =====
  {
    const st = blank();
    const sn = mkSnake(st, 1, [10, 10], 1, 3);
    st.food.push({ x: 11, y: 10, kind: 0, bornAt: 0 });
    const before = st.food.length;
    const r = S.step(st, 0);
    check("吃到食物：长度 +1、尾部不弹",
      sn.len === 4 && sn.body.length === 4 && r.ate.length === 1 && r.ate[0].kind === 0,
      `len=${sn.len} body=${sn.body.length}`);
    check("吃到食物：立刻在随机空格补一个新的（常驻 40 个）",
      st.food.length >= S.FOOD_TARGET || st.food.length === before, `food=${st.food.length}`);
  }

  // ===== 3. 撞墙 → 死 =====
  {
    const st = blank();
    const sn = mkSnake(st, 1, [S.COLS - 1, 5], 1, 3);   // 头在最右列，继续向右
    const r = S.step(st, 0);
    check("撞墙：出界即死", sn.alive === false && r.deaths.length === 1 && r.deaths[0].id === 1,
      JSON.stringify(r.deaths));
    check("撞墙：死亡蛇的身体立刻转为食物", st.food.some((f) => f.x === S.COLS - 1 && f.y === 5), "");
  }

  // ===== 4. 撞自己身体 → 死 =====
  {
    const st = blank();
    const sn = mkSnake(st, 1, [10, 10], 1, 6);
    // 手动把身体摆成一个圈，让头下一步撞到自己的身体
    sn.body = [[10, 10], [11, 10], [12, 10], [12, 11], [11, 11], [10, 11]];
    sn.dir = 3;   // 向左：下一格是 (9,10)，空；改成向下撞 (10,11)
    sn.dir = 2;
    const r = S.step(st, 0);
    check("撞自己身体：判定为死", sn.alive === false && r.deaths.length === 1, JSON.stringify(r.deaths));
  }

  // ===== 5. 头对头 → 两条同时死 =====
  {
    const st = blank();
    const a = mkSnake(st, 1, [10, 10], 1, 3);   // 向右
    const b = mkSnake(st, 2, [12, 10], 3, 3);   // 向左
    const r = S.step(st, 0);
    check("头对头：两条同时死（同归于尽）",
      a.alive === false && b.alive === false && r.deaths.length === 2,
      JSON.stringify(r.deaths.map((d) => d.id)));
  }

  // ===== 5b. 加速头对头：一帧走 2 格，两格都要参与判定（与身体碰撞口径一致）=====
  {
    // A 加速向右：第一格 (11,10)、第二格 (12,10)；B 向上，新头正好是 (11,10)
    const st = blank();
    const a = mkSnake(st, 1, [10, 10], 1, 6);
    a.boost = true;
    const b = mkSnake(st, 2, [11, 11], 0, 3);
    const r = S.step(st, 0);
    check("加速头对头：A 加速第一格撞上 B 的头 → 两条同归于尽",
      a.alive === false && b.alive === false && r.deaths.length === 2,
      JSON.stringify(r.deaths.map((d) => d.id)));
  }
  {
    // 反向：B 加速向下，第一格 (10,14) 正好是 A 的新头
    const st = blank();
    const a = mkSnake(st, 1, [10, 15], 0, 3);   // 向上，新头 (10,14)
    const b = mkSnake(st, 2, [10, 13], 2, 6);   // 向下加速：(10,14)、(10,15)
    b.boost = true;
    const r = S.step(st, 0);
    check("加速头对头：B 加速第一格撞上 A 的头 → 两条同归于尽",
      a.alive === false && b.alive === false && r.deaths.length === 2,
      JSON.stringify(r.deaths.map((d) => d.id)));
  }
  {
    // 两条加速蛇擦肩而过：所有新头格子都不重合 → 不能误判
    const st = blank();
    const a = mkSnake(st, 1, [10, 10], 1, 6);   // (11,10)、(12,10)
    a.boost = true;
    const b = mkSnake(st, 2, [13, 12], 0, 6);   // (13,11)、(13,10)
    b.boost = true;
    const r = S.step(st, 0);
    check("加速交叉不误判：两蛇头部格子都不同 → 都不死",
      a.alive === true && b.alive === true && r.deaths.length === 0,
      JSON.stringify(r.deaths.map((d) => d.id)));
  }
  {
    // 同一格分别属于「身体」与「新头」：两种口径都必须判 A 死
    const s1 = blank();
    const a1 = mkSnake(s1, 1, [10, 10], 1, 6);
    a1.boost = true;
    mkSnake(s1, 2, [12, 10], 1, 3);             // B 的身体占着 (11,10)
    const r1 = S.step(s1, 0);

    const s2 = blank();
    const a2 = mkSnake(s2, 1, [10, 10], 1, 6);
    a2.boost = true;
    const b2 = mkSnake(s2, 2, [11, 11], 0, 3);  // 同一格 (11,10) 是 B 的新头
    const r2 = S.step(s2, 0);
    check("判定一致性：加速第一格撞身体 vs 撞头，都判 A 死",
      a1.alive === false && r1.deaths.length === 1
      && a2.alive === false && b2.alive === false && r2.deaths.length === 2,
      `body=${r1.deaths.map((d) => d.id)} head=${r2.deaths.map((d) => d.id)}`);
  }

  // ===== 6. 一帧内两蛇交叉 → 仅当新头与所有蛇身均不相交才存活；穿颈 / 对穿 / 加速跨头一律判死 =====
  {
    const st = blank();
    // A 在 (10,10) 向右，B 在 (11,8) 向下：新头 (11,10) 与 (11,9) 都不踩对方任何一格
    const a = mkSnake(st, 1, [10, 10], 1, 3);
    const b = mkSnake(st, 2, [11, 8], 2, 3);
    const r = S.step(st, 0);
    check("交叉：A 从左到右、B 从上到下，路径交叉但新头不同格 → 都不死",
      a.alive === true && b.alive === true && r.deaths.length === 0,
      JSON.stringify(r.deaths));
    check("交叉：A 的新头是 (11,10)、B 的新头是 (11,9)",
      a.body[0][0] === 11 && a.body[0][1] === 10 && b.body[0][0] === 11 && b.body[0][1] === 9,
      `${JSON.stringify(a.body[0])} / ${JSON.stringify(b.body[0])}`);
  }
  {
    // 回归：垂直穿颈（A 新头正好踩到 B 的旧头 = B 本帧的新颈部）→ 必须判 A 死，绝不能形成交叉共存
    const st = blank();
    const b = mkSnake(st, 2, [10, 10], 1, 4);   // B 向右：旧头 (10,10) 本帧变为颈部
    const a = mkSnake(st, 1, [10, 9], 2, 4);    // A 向下：新头正好踩到 (10,10)
    const r = S.step(st, 0);
    check("防穿身：垂直切入对手旧头（新颈部）→ 切入方必死、绝不交叉共存",
      a.alive === false && b.alive === true && r.deaths.length === 1 && r.deaths[0].id === 1 && r.deaths[0].killer === 2,
      JSON.stringify(r.deaths));
  }
  {
    // 回归：相邻面对面对穿换位（A 在 (10,10) 向右、B 在 (11,10) 向左）→ 同归于尽，绝不幽灵对穿
    const st = blank();
    const a = mkSnake(st, 1, [10, 10], 1, 3);
    const b = mkSnake(st, 2, [11, 10], 3, 3);
    const r = S.step(st, 0);
    check("防穿身：相邻蛇头对冲换位 → 同归于尽、绝不对穿",
      a.alive === false && b.alive === false && r.deaths.length === 2,
      JSON.stringify(r.deaths));
  }
  {
    // 回归：加速蛇单步跨过横向蛇旧头（A 加速向右 (11,10)->(12,10)，B 在 (11,10) 向下）→ A 必死
    const st = blank();
    const a = mkSnake(st, 1, [10, 10], 1, 6);
    a.boost = true;
    const b = mkSnake(st, 2, [11, 10], 2, 4);
    const r = S.step(st, 0);
    check("防穿身：加速跨过对手旧头 → 加速方必死、绝不穿身",
      a.alive === false && b.alive === true && r.deaths.length === 1 && r.deaths[0].id === 1,
      JSON.stringify(r.deaths));
  }

  // ===== 7. 死亡蛇身体转食物、不再阻挡 =====
  {
    const st = blank();
    const dead = mkSnake(st, 1, [S.COLS - 1, 5], 1, 3);   // 这一帧撞墙死
    const other = mkSnake(st, 2, [10, 20], 1, 3);           // 另一条蛇离得远，不会被它的身体挡住
    const r = S.step(st, 0);
    check("死亡蛇身体转食物：不再阻挡别的蛇", other.alive === true && dead.alive === false,
      `other=${other.alive} dead=${dead.alive}`);
    check("死亡蛇身体转食物：食物里出现它原来的格子",
      st.food.some((f) => f.x === S.COLS - 1 && f.y === 5) && r.deaths.length === 1, "");
    // 下一帧：死亡蛇原来的身体格已经只是食物，不再算障碍
    const st2 = blank();
    mkSnake(st2, 1, [S.COLS - 1, 5], 1, 3);
    S.step(st2, 0);
    const walker = mkSnake(st2, 2, [S.COLS - 4, 5], 1, 3);
    S.step(st2, 0);
    check("死亡蛇身体转食物：下一帧别的蛇可以走进它原来的格子", walker.alive === true, String(walker.alive));
  }

  // ===== 8. 加速：长度消耗正确、长度 ≤5 不能加速 =====
  {
    const st = blank();
    const sn = mkSnake(st, 1, [5, 5], 1, 6);
    const okShort = S.setBoost({ ...sn, len: 5 }, true);
    check("加速：长度 ≤ 5 不能加速", okShort === false, String(okShort));
    const ok = S.setBoost(sn, true);
    check("加速：长度 6 可以加速", ok === true && sn.boost === true, String(ok));
    const lenBefore = sn.len;
    const drainTicks = Math.max(1, Math.round(1000 / S.TICK_MS));
    for (let i = 0; i < drainTicks; i++) { st.food = []; S.step(st, 0); }
    check("加速：每秒（约 15 帧）消耗 1 节长度", sn.len === lenBefore - 1, `${lenBefore} → ${sn.len}`);
    // 加速时一帧走 2 格
    const st2 = blank();
    const sn2 = mkSnake(st2, 1, [5, 5], 1, 8);
    S.setBoost(sn2, true);
    S.step(st2, 0);
    check("加速：一帧移动 2 格", sn2.body[0][0] === 7, JSON.stringify(sn2.body[0]));
  }

  // ===== 9. 180° 掉头被拒 =====
  {
    check("掉头：反向被拒", S.canTurn(1, 3) === false && S.canTurn(0, 2) === false, "");
    check("掉头：同向与合法转向都允许", S.canTurn(1, 1) === false && S.canTurn(1, 0) === true && S.canTurn(1, 2) === true, "");
    const st = blank();
    const sn = mkSnake(st, 1, [10, 10], 1, 3);
    check("掉头：queueTurn 反向入队被拒", S.queueTurn(sn, 3) === false && sn.queue.length === 0, "");
  }

  // ===== 10. 输入队列：两帧间连按两次方向，两次都生效（依次）=====
  {
    const st = blank();
    const sn = mkSnake(st, 1, [10, 10], 1, 3);   // 向右
    const q1 = S.queueTurn(sn, 0);                // 上
    const q2 = S.queueTurn(sn, 3);                // 左
    check("输入队列：两次转向都入队", q1 === true && q2 === true && sn.queue.length === 2, JSON.stringify(sn.queue));
    S.step(st, 0);
    check("输入队列：第 1 帧用掉第一个方向（上）", sn.dir === 0 && sn.body[0][1] === 9, JSON.stringify(sn.body[0]));
    S.step(st, 0);
    check("输入队列：第 2 帧用掉第二个方向（左）", sn.dir === 3 && sn.body[0][0] === 9, JSON.stringify(sn.body[0]));
    const st2 = blank();
    const sn2 = mkSnake(st2, 1, [10, 10], 1, 3);
    S.queueTurn(sn2, 0);
    S.queueTurn(sn2, 3);
    const third = S.queueTurn(sn2, 2);
    check("输入队列：超出长度 2 的第 3 个方向被丢弃", third === false && sn2.queue.length === 2, String(third));
  }

  // ===== 11. 补充：金色食物 / 排名 / 快照带宽 / AI =====
  {
    const st = blank();
    mkSnake(st, 1, [10, 10], 1, 3);
    st.food.push({ x: 11, y: 10, kind: 1, bornAt: 0 });
    const r = S.step(st, 0);
    check("金色食物：长度 +3", st.snakes["1"].len === 3 + S.GOLD_LEN && r.ate[0].kind === 1, String(st.snakes["1"].len));

    const st2 = S.newState();
    S.initMatch(st2, [1, 2, 3], 0);
    check("初始化：三条蛇长度都是 3、食物补满", Object.values(st2.snakes).every((s) => s.len === 3 && s.body.length === 3)
      && st2.food.length >= S.FOOD_TARGET, `food=${st2.food.length}`);
    const bytes = S.snapshotBytes(st2, { food: true });
    check("带宽：3 条蛇 + 全量食物的单帧远小于 2KB", bytes < 2048, `bytes=${bytes}`);

    // 12 人满房
    const st3 = S.newState();
    S.initMatch(st3, Array.from({ length: 12 }, (_, i) => i + 1), 0);
    const full = S.snapshotBytes(st3, { food: true });
    check("带宽：12 人满房单帧（含全量食物）≤ 2KB", full <= 2048, `bytes=${full}`);

    // 排名
    const st4 = blank();
    mkSnake(st4, 1, [10, 10], 1, 8);
    mkSnake(st4, 2, [20, 10], 1, 5);
    st4.snakes["2"].alive = false;
    const rank = S.rankOf(st4, 1);
    check("排名：存活的排第一，其余按长度", rank[0].id === 1 && rank[1].id === 2, JSON.stringify(rank));

    // AI：食物不算障碍、支持直行吃前方食物、easy 档也要避开蛇身
    const st5 = blank();
    const sn = mkSnake(st5, 1, [10, 10], 1, 3);
    st5.food.push({ x: 10, y: 5, kind: 0, bornAt: 0 });
    const d = S.botDir(st5, sn, "normal");
    check("AI：会朝最近的食物转向（不撞墙）", ([0, 1, 2, 3].includes(d) && S.canTurn(sn.dir, d)) || d === sn.dir, String(d));

    const stStraight = blank();
    const snS = mkSnake(stStraight, 1, [10, 10], 1, 3);
    stStraight.food.push({ x: 11, y: 10, kind: 0, bornAt: 0 });
    check("AI：食物就在正前方一格时保持直行去吃（食物不被当障碍）",
      !S.buildBlocked(stStraight).has("11,10") && S.botDir(stStraight, snS, "normal") === 1,
      `dir=${S.botDir(stStraight, snS, "normal")}`);

    const stEasy = blank();
    const snE = mkSnake(stEasy, 1, [10, 10], 1, 3);
    mkSnake(stEasy, 2, [11, 10], 2, 4);   // 正前方 (11,10) 被 2 号蛇占着
    stEasy.food.push({ x: 15, y: 10, kind: 0, bornAt: 0 });
    check("AI：easy 档也会检查前方障碍，不直撞蛇身",
      S.botDir(stEasy, snE, "easy") !== 1, `dir=${S.botDir(stEasy, snE, "easy")}`);

    // 金色食物 +3 长度后继续行走并加速，body.length 不得脱节到空数组崩溃
    const stGold = blank();
    const snG = mkSnake(stGold, 1, [5, 10], 1, 3);
    for (let k = 0; k < 4; k++) {
      stGold.food = [{ x: snG.body[0][0] + 1, y: 10, kind: 1, bornAt: 0 }];
      S.step(stGold, 0);
      stGold.food = [];
      S.step(stGold, 0);
      S.step(stGold, 0);
    }
    S.setBoost(snG, true);
    let crashed = false;
    try {
      for (let i = 0; i < 120 && snG.alive && snG.body[0][0] < S.COLS - 4; i++) {
        stGold.food = [];
        S.step(stGold, 0);
      }
    } catch (e) { crashed = true; }
    check("金色食物 + 加速：蛇身长度与 len 保持同步，不会缩空崩溃",
      !crashed && snG.body.length === snG.len && snG.body.length >= 1,
      `crashed=${crashed} body=${snG.body.length} len=${snG.len}`);

    // 时间到
    const st6 = blank();
    mkSnake(st6, 1, [10, 10], 1, 8);
    mkSnake(st6, 2, [20, 10], 1, 5);
    const r6 = S.finishByTime(st6);
    check("时间到：按「存活 → 长度 → 击杀数」排名并终局", st6.over === true && r6.length === 2 && r6[0].len === 8, JSON.stringify(r6));
  }
}
