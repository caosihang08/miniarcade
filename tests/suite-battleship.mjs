// 第十四款游戏：海战奇谋 / 庄园舰队（Battleship）规则单测、贝叶斯零偷看 AI、防作弊信息隔离与 WS 端到端验证
import fs from "node:fs";
import crypto from "node:crypto";
import { check, get, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";
import * as B from "../worker/battleship-rules.js";

const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

export default async function run() {
  console.log("\n[海战奇谋 Battleship · Game #14]");

  // 1) 镜像内核逐字节一致
  check("web/battleship-core.js 与 worker/battleship-rules.js 逐字节一致",
    md5("web/battleship-core.js") === md5("worker/battleship-rules.js"), "");

  // 2) 舰队布阵合法性校验（越界 / 重叠 / 缺舰均被拒绝）
  const validFleet = B.randomFleet();
  check("随机布阵生成全部 5 艘共 14 格无重叠舰队",
    validFleet.length === 5 && B.validateFleet(validFleet).ok);

  const overlapFleet = validFleet.map((s) => ({ ...s, r: 0, c: 0, dir: "h" }));
  check("重叠布阵被 validateFleet 拒绝", !B.validateFleet(overlapFleet).ok);

  const oobFleet = validFleet.map((s, i) => (i === 0 ? { ...s, r: 0, c: 6, dir: "h" } : s));
  check("越界布阵被 validateFleet 拒绝", !B.validateFleet(oobFleet).ok);

  // 3) 贝叶斯困难 AI 零偷看完整击沉 5 艘舰队
  const targetFleet = B.randomFleet();
  const sg = B.createShotGrid();
  let shots = 0;
  while (shots < 64) {
    const rem = B.remainingFleetDefs(targetFleet, sg);
    const mv = B.aiChooseShot(sg, rem, "hard");
    if (!mv) break;
    const res = B.applyShot(targetFleet, sg, mv.r, mv.c);
    if (!res.ok) break;
    shots++;
    if (res.allSunk) break;
  }
  check("困难档贝叶斯 AI 仅凭可见炮击图即可稳定全歼 5 艘敌舰（零偷看）",
    shots <= 64 && B.remainingFleetDefs(targetFleet, sg).length === 0,
    `shots=${shots}`);

  // 4) 真实 WS 双人建房 → 布阵 → 严格信息隔离 → 炮击连射 → 认输结算落库 + 完整回放
  const A = await register(unique("bsA"), "舰长甲");
  const B2 = await register(unique("bsB"), "舰长乙");
  const rm = await post("/api/room/new?game=battleship", {}, { cookie: A.cookie });
  check("海战奇谋建房成功且 maxPlayers=2",
    rm.status === 200 && rm.data?.game === "battleship" && rm.data?.maxPlayers === 2, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  const wsB = await connect(B2.cookie, rm.data.room);
  await waitFor(() => wsB.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 5000);

  // 房主切换命中连射房规
  send(wsA, { type: "setRules", rules: { bonusShot: false } });
  const ruleChg = await waitFor(() => wsA.msgs.find((m) => m.type === "rulesChanged" && m.rules?.bonusShot === false), 4000);
  check("房主可修改房规（关闭命中连射）并广播 rulesChanged", !!ruleChg);
  send(wsA, { type: "setRules", rules: { bonusShot: true } });
  await waitFor(() => wsA.msgs.find((m) => m.type === "rulesChanged" && m.rules?.bonusShot === true), 4000);

  // 开战进入 setup 阶段
  send(wsA, { type: "start" });
  const setupA = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "setup"), 4000);
  check("房主开战后进入隐蔽布阵阶段（setup）", !!setupA);
  // 回归：布阵阶段禁止退座/换座
  send(wsA, { type: "stand" });
  const errStand = await waitFor(() => wsA.msgs.find((m) => m.type === "error"), 3000);
  check("布阵阶段禁止退座（seatLocked 保护生效）", !!errStand);

  // 双方布阵：固定已知无重叠阵型便于验证命中与信息隔离
  const fleet1 = [
    { id: "flagship", r: 0, c: 0, dir: "h" },
    { id: "cruiser", r: 2, c: 0, dir: "h" },
    { id: "submarine", r: 4, c: 0, dir: "h" },
    { id: "destroyer", r: 6, c: 0, dir: "h" },
    { id: "patrol", r: 7, c: 0, dir: "h" }
  ];
  const fleet2 = [
    { id: "flagship", r: 0, c: 4, dir: "h" },
    { id: "cruiser", r: 2, c: 4, dir: "h" },
    { id: "submarine", r: 4, c: 4, dir: "h" },
    { id: "destroyer", r: 6, c: 4, dir: "h" },
    { id: "patrol", r: 7, c: 4, dir: "h" }
  ];
  send(wsA, { type: "placeFleet", ships: fleet1 });
  send(wsB, { type: "placeFleet", ships: fleet2 });

  const playA = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing"), 4000);
  const playB = await waitFor(() => wsB.msgs.find((m) => m.type === "state" && m.phase === "playing"), 4000);

  // 严格信息隔离校验：A 绝不能拿到 B 的未沉没舰队坐标
  check("严格信息隔离：进行中快照绝不泄露对方未沉没舰队坐标（target.fleet===null）",
    !!playA && !!playB && playA.target?.fleet === null && playB.target?.fleet === null
    && Array.isArray(playA.myFleet) && playA.myFleet.length === 5
    && playA.fleets === undefined,
    JSON.stringify({ targetFleetA: playA?.target?.fleet, myLen: playA?.myFleet?.length }));

  // 零锁 ping/pong
  const t0 = Date.now();
  send(wsA, { type: "ping", t: t0 });
  const pong = await waitFor(() => wsA.msgs.find((m) => m.type === "pong" && m.t === t0), 3000);
  check("海战房间零锁 ping/pong 正常响应", !!pong && pong.t === t0);

  // 1 号位精准命中 (0,4) → 命中连射仍轮到 1 号位；再打空 (0,0) → 换手到 2 号位
  send(wsA, { type: "fire", r: 0, c: 4 });
  const afterHit = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.lastShot?.r === 0 && m.lastShot?.c === 4), 4000);
  check("命中敌舰标记 hit=true 且开启连射时保持 1 号位回合",
    !!afterHit && afterHit.lastShot.hit === true && afterHit.turn === 1 && afterHit.streakBy?.[1] === 1);

  // 1 号位连续击沉对方 2 格哨艇 (7,4) & (7,5)
  send(wsA, { type: "fire", r: 7, c: 4 });
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.lastShot?.r === 7 && m.lastShot?.c === 4), 4000);
  send(wsA, { type: "fire", r: 7, c: 5 });
  const afterSink = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.lastShot?.r === 7 && m.lastShot?.c === 5), 4000);
  check("击沉敌舰后公布该沉舰（sunkShips=1）且其余未沉舰仍保密",
    !!afterSink && afterSink.lastShot?.sunkShip?.id === "patrol"
    && afterSink.target?.sunkShips?.length === 1 && afterSink.target?.fleet === null);

  // 2 号位主动认输 → 触发零和 Elo 结算、揭晓双方完整海图并落库 battleship_v1 回放
  send(wsB, { type: "resign" });
  const fin = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "finished" && (m.scoreboard || []).length === 2), 5000);
  check("终局揭晓对手完整舰队（target.fleet.length=5）并写入零和 Elo",
    !!fin && fin.winner === 1 && Array.isArray(fin.target?.fleet) && fin.target.fleet.length === 5
    && fin.scoreboard[0].delta > 0 && fin.scoreboard[0].delta + fin.scoreboard[1].delta === 0,
    JSON.stringify(fin && fin.scoreboard));

  const rec = await get("/api/games/recent?limit=5", { cookie: A.cookie });
  const bsRow = Array.isArray(rec.data) ? rec.data.find((g) => g.game === "battleship") : null;
  check("海战对局已写入 D1 games 表", !!bsRow && bsRow.winner === 1, JSON.stringify(bsRow));

  if (bsRow) {
    const det = await get(`/api/game/${encodeURIComponent(bsRow.game_id)}`, { cookie: A.cookie });
    check("海战详情接口返回完整 battleship_v1 逐炮回放",
      det.status === 200 && det.data?.replay?.kind === "battleship_v1" && (det.data?.replay?.history || []).length >= 3,
      JSON.stringify(det.data?.replay?.kind));
  }

  await closeAll([wsA, wsB]);
}
