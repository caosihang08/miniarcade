// 第十六款游戏：秘石连消 / 宝石对决（Match-3 Cascade Battle）规则单测、特殊秘石、石化封印与 WS 联机验证
import fs from "node:fs";
import crypto from "node:crypto";
import { check, get, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";
import * as M3 from "../worker/match3-rules.js";

const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

export default async function run() {
  console.log("\n[秘石连消 Match-3 Battle · Game #16]");

  // 1) 镜像内核逐字节一致
  check("web/match3-core.js 与 worker/match3-rules.js 逐字节一致",
    md5("web/match3-core.js") === md5("worker/match3-rules.js"), "");

  // 2) 同种子确定性生成（零初始三连 + 至少 2 步合法交换）
  const b1 = M3.createBoard(20261224);
  const b2 = M3.createBoard(20261224);
  check("同种子生成完全一致的 8×8 秘石盘（无初始三连且有合法交换）",
    JSON.stringify(b1.grid) === JSON.stringify(b2.grid)
    && M3.findMatchGroups(b1.grid).length === 0
    && M3.findLegalSwaps(b1.grid).length >= 2);

  // 3) 4 连生成光束、5 连生成棱镜、棱镜清全场同色、封印阻挡交换且邻格消除破封
  const custom = Array.from({ length: 8 }, (_, r) =>
    Array.from({ length: 8 }, (_, c) => ({ t: ((r * 3 + c) % 6) + 1, s: 0, seal: 0 }))
  );
  // 构造第 3 行 5 连触发棱镜：(3,0)=1,(3,1)=1,(3,2)=2,(3,3)=1,(3,4)=1 且 (4,2)=1
  custom[3][0].t = 1; custom[3][1].t = 1; custom[3][2].t = 2; custom[3][3].t = 1; custom[3][4].t = 1;
  custom[4][2].t = 1;
  custom[2][1].seal = 1; // 邻格封印
  const r5 = M3.applySwap(custom, 3, 2, 4, 2, M3.makeRngState(99));
  check("5 连消除合成棱镜秘石（SPEC_PRISM）并破除邻格石化封印",
    r5.ok && r5.specialsCreated >= 1 && r5.sealsBroken >= 1 && r5.totalScore >= 125
    && r5.steps[0].spawns.some((sp) => sp.s === M3.SPEC_PRISM),
    JSON.stringify({ spec: r5.specialsCreated, broken: r5.sealsBroken, spawns: r5.steps?.[0]?.spawns }));

  // 封印格不能直接交换
  const sealedGrid = M3.cloneGrid(b1.grid);
  const sw0 = M3.findLegalSwaps(sealedGrid)[0];
  sealedGrid[sw0.r1][sw0.c1].seal = 1;
  const blocked = M3.applySwap(sealedGrid, sw0.r1, sw0.c1, sw0.r2, sw0.c2, M3.makeRngState(7));
  check("被石化封印的秘石无法直接交换", !blocked.ok);

  // 4) AI 选步 + 封印上限不超过 MAX_SEALS_ON_BOARD
  const sealTest = M3.cloneGrid(b1.grid);
  M3.applyIncomingSeals(sealTest, 12, M3.makeRngState(42));
  check("石化封印严格受限于上限（≤ 6 格）且保证盘面仍可操作",
    M3.countSeals(sealTest) <= M3.MAX_SEALS_ON_BOARD && M3.findLegalSwaps(sealTest).length >= 1,
    `seals=${M3.countSeals(sealTest)}`);

  const aiSw = M3.aiChooseSwap(b1.grid, "hard");
  check("困难档 AI 能稳定找出合法高分交换", !!aiSw && M3.canSwapPair(b1.grid, aiSw.r1, aiSw.c1, aiSw.r2, aiSw.c2));

  // 5) 真实 WS 多人同种子对决 + swapResult + 退出结算落库
  const A = await register(unique("m3A"), "秘石甲");
  const B = await register(unique("m3B"), "秘石乙");
  const rm = await post("/api/room/new?game=match3", {}, { cookie: A.cookie });
  check("秘石连消建房成功且 maxPlayers=4",
    rm.status === 200 && rm.data?.game === "match3" && rm.data?.maxPlayers === 4, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  const wsB = await connect(B.cookie, rm.data.room);
  await waitFor(() => wsB.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 5000);

  send(wsA, { type: "setRules", rules: { durationSec: 60 } });
  const rchg = await waitFor(() => wsA.msgs.find((m) => m.type === "rulesChanged" && m.rules?.durationSec === 60), 4000);
  check("房主可修改对战时长为 60 秒并广播 rulesChanged", !!rchg);

  send(wsA, { type: "start" });
  const stA = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing" && m.board), 4000);
  const stB = await waitFor(() => wsB.msgs.find((m) => m.type === "state" && m.phase === "playing" && m.board), 4000);
  check("双方开赛拿到完全一致的同种子初始 8×8 秘石盘",
    !!stA && !!stB && JSON.stringify(stA.board.grid) === JSON.stringify(stB.board.grid));

  // 零锁 ping/pong
  const t0 = Date.now();
  send(wsA, { type: "ping", t: t0 });
  const pong = await waitFor(() => wsA.msgs.find((m) => m.type === "pong" && m.t === t0), 3000);
  check("秘石连消房间零锁 ping/pong 正常响应", !!pong && pong.t === t0);

  // 玩家 A 执行一步合法交换 → 收到定向 swapResult 与全员 racers 积分更新
  const legal = M3.findLegalSwaps(stA.board.grid)[0];
  send(wsA, { type: "swap", r1: legal.r1, c1: legal.c1, r2: legal.r2, c2: legal.c2 });
  const swRes = await waitFor(() => wsA.msgs.find((m) => m.type === "swapResult" && m.seat === 1), 4000);
  check("合法交换返回定向 swapResult、连锁步帧与得分增长",
    !!swRes && swRes.totalScore >= 75 && swRes.score === swRes.totalScore && Array.isArray(swRes.steps) && swRes.steps.length >= 1,
    JSON.stringify({ totalScore: swRes?.totalScore, maxChain: swRes?.maxChain }));

  // 玩家 B 退出 → 剩 1 人立即终局结算，A 获胜且零和 Elo 落库
  send(wsB, { type: "resign" });
  const fin = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "finished" && (m.scoreboard || []).length === 2), 5000);
  check("剩余 1 人时立即终局并写入零和 Elo 结算",
    !!fin && fin.winner === 1 && fin.scoreboard[0].delta > 0 && fin.scoreboard[0].delta + fin.scoreboard[1].delta === 0,
    JSON.stringify(fin && fin.scoreboard));

  const rec = await get("/api/games/recent?limit=5", { cookie: A.cookie });
  const m3Row = Array.isArray(rec.data) ? rec.data.find((g) => g.game === "match3") : null;
  check("秘石连消对局已写入 D1 games 表", !!m3Row, JSON.stringify(m3Row));

  await closeAll([wsA, wsB]);
}
