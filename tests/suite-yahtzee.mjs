// 第十五款游戏：庄园十三骰 / 快艇骰子（Yahtzee）规则单测、三档 AI、多人 WS 对局与零和 Elo 落库验证
import fs from "node:fs";
import crypto from "node:crypto";
import { check, get, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";
import * as Y from "../worker/yahtzee-rules.js";

const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

export default async function run() {
  console.log("\n[庄园十三骰 Yahtzee · Game #15]");

  // 1) 镜像内核逐字节一致
  check("web/yahtzee-core.js 与 worker/yahtzee-rules.js 逐字节一致",
    md5("web/yahtzee-core.js") === md5("worker/yahtzee-rules.js"), "");

  // 2) 全 13 栏精确计分边界校验
  check("五连星、大顺、小顺、葫芦、四条、三条与上区计分完全准确",
    Y.scoreCategory([6, 6, 6, 6, 6], "five_kind") === 50
    && Y.scoreCategory([6, 6, 6, 6, 6], "full_house") === 25
    && Y.scoreCategory([2, 3, 4, 5, 6], "large_straight") === 40
    && Y.scoreCategory([1, 2, 3, 4, 6], "small_straight") === 30
    && Y.scoreCategory([3, 3, 3, 5, 5], "full_house") === 25
    && Y.scoreCategory([4, 4, 4, 4, 2], "four_kind") === 18
    && Y.scoreCategory([2, 2, 2, 5, 6], "three_kind") === 17
    && Y.scoreCategory([1, 2, 3, 4, 6], "large_straight") === 0
    && Y.scoreCategory([5, 5, 5, 1, 2], "fives") === 15);

  // 3) 上区 63 分奖励判定
  const card = Y.createEmptyCard("classic");
  card.ones = 3; card.twos = 6; card.threes = 9; card.fours = 12; card.fives = 15; card.sixes = 18; // = 63
  const tot = Y.computeTotals(card, "classic");
  check("经典模式上区合计达到 63 分触发 +35 额外奖励",
    tot.upperSum === 63 && tot.upperBonus === 35 && tot.total === 98, JSON.stringify(tot));

  // 4) 困难 AI 跑通完整 13 轮无非法操作
  const aiCard = Y.createEmptyCard("classic");
  for (let rd = 0; rd < 13; rd++) {
    let dice = Y.rollDice([0, 0, 0, 0, 0], []);
    let left = 2;
    while (true) {
      const dec = Y.aiDecide(dice, left, aiCard, "classic", "hard");
      if (dec.action === "roll" && left > 0) {
        dice = Y.rollDice(dice, dec.holds);
        left--;
      } else {
        aiCard[dec.category] = Y.scoreCategory(dice, dec.category);
        break;
      }
    }
  }
  const aiTot = Y.computeTotals(aiCard, "classic");
  check("困难档概率决策 AI 稳定打满 13 栏且总分合法", aiTot.filledCount === 13 && aiTot.total >= 80, JSON.stringify(aiTot));

  // 5) 真实 WS 2 人快节奏 8 栏完整打完一局 → 验证零和 Elo + D1 落库
  const A = await register(unique("yzA"), "骰王甲");
  const B = await register(unique("yzB"), "骰王乙");
  const rm = await post("/api/room/new?game=yahtzee", {}, { cookie: A.cookie });
  check("庄园十三骰建房成功且 maxPlayers=6",
    rm.status === 200 && rm.data?.game === "yahtzee" && rm.data?.maxPlayers === 6, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  const wsB = await connect(B.cookie, rm.data.room);
  await waitFor(() => wsB.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 5000);

  // 切为快节奏 8 栏
  send(wsA, { type: "setRules", rules: { mode: "quick" } });
  const rchg = await waitFor(() => wsA.msgs.find((m) => m.type === "rulesChanged" && m.rules?.mode === "quick"), 4000);
  check("房主可切换为快节奏 8 栏模式并广播 rulesChanged", !!rchg);

  send(wsA, { type: "start" });
  const stStart = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing"), 4000);
  check("开局进入 playing 且初始 rollsLeft=3、totalRounds=8",
    !!stStart && stStart.rollsLeft === 3 && stStart.totalRounds === 8 && stStart.currentSeat === 1);

  // 未掷骰直接计分被服务端拒绝
  send(wsA, { type: "score", category: "fours" });
  const errPre = await waitFor(() => wsA.msgs.find((m) => m.type === "error"), 3000);
  check("未掷骰直接提交计分被服务端拒绝", !!errPre);

  // 零锁 ping/pong
  const t0 = Date.now();
  send(wsA, { type: "ping", t: t0 });
  const pong = await waitFor(() => wsA.msgs.find((m) => m.type === "pong" && m.t === t0), 3000);
  check("十三骰房间零锁 ping/pong 正常响应", !!pong && pong.t === t0);

  // 交替完整跑完 8 栏 × 2 人 = 16 个回合
  const cats = Y.categoriesForMode("quick").map((c) => c.key);
  let latest = stStart;
  for (let turnIdx = 0; turnIdx < cats.length * 2; turnIdx++) {
    const seat = latest.currentSeat;
    const sock = seat === 1 ? wsA : wsB;
    const cat = cats[Math.floor(turnIdx / 2)];
    const prevCount = wsA.msgs.length;
    send(sock, { type: "roll" });
    const afterRoll = await waitFor(() => wsA.msgs.slice(prevCount).find((m) => m.type === "state" && m.rollsLeft === 2), 4000);
    if (turnIdx === 0) {
      // 第一回合顺带测锁骰 + 二次重掷
      const lockedVal = afterRoll.dice[0];
      send(sock, { type: "hold", index: 0 });
      await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.holds?.[0] === true), 4000);
      const prev2 = wsA.msgs.length;
      send(sock, { type: "roll", holds: [true, false, false, false, false] });
      const afterRoll2 = await waitFor(() => wsA.msgs.slice(prev2).find((m) => m.type === "state" && m.rollsLeft === 1), 4000);
      check("锁骰重掷保持已锁骰子点数不变且 rollsLeft 递减",
        !!afterRoll2 && afterRoll2.dice[0] === lockedVal && afterRoll2.rollsLeft === 1);
    }
    const prevScore = wsA.msgs.length;
    send(sock, { type: "score", category: cat });
    latest = await waitFor(() => wsA.msgs.slice(prevScore).find((m) =>
      m.type === "state" && (m.phase === "finished" || m.rollsLeft === 3)
    ), 4000);
    if (latest.phase === "finished") break;
  }

  const fin = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "finished" && (m.scoreboard || []).length === 2), 5000);
  check("全员填满 8 栏后自动终局并写入零和 Elo 排名结算",
    !!fin && fin.scoreboard[0].rank === 1 && fin.scoreboard[1].rank === 2
    && fin.scoreboard[0].total >= fin.scoreboard[1].total
    && fin.scoreboard[0].delta + fin.scoreboard[1].delta === 0,
    JSON.stringify(fin && fin.scoreboard));

  const rec = await get("/api/games/recent?limit=5", { cookie: A.cookie });
  const yzRow = Array.isArray(rec.data) ? rec.data.find((g) => g.game === "yahtzee") : null;
  check("庄园十三骰对局已写入 D1 games 表", !!yzRow, JSON.stringify(yzRow));

  await closeAll([wsA, wsB]);
}
