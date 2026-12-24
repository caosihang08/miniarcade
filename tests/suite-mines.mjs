// 第十三款游戏：庄园排雷 / 联机扫雷竞速（Minesweeper Race）规则单测、逻辑 AI、防作弊信息隔离与 WS 竞速验证
import fs from "node:fs";
import crypto from "node:crypto";
import { check, get, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";
import * as M from "../worker/mines-rules.js";

const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

export default async function run() {
  console.log("\n[庄园排雷 Minesweeper Race · Game #13]");

  // 1) 镜像内核逐字节一致
  check("web/mines-core.js 与 worker/mines-rules.js 逐字节一致",
    md5("web/mines-core.js") === md5("worker/mines-rules.js"), "");

  // 2) 确定性同种子生成 + 首击必安全 0-洪泛展开
  const f1 = M.generateMinefield("standard", 20261223);
  const f2 = M.generateMinefield("standard", 20261223);
  const mineSum = f1.mines.reduce((a, b) => a + b, 0);
  check("同种子生成完全一致的共享雷图且雷数精确等于 22",
    mineSum === 22 && f1.rows === 12 && f1.cols === 12
    && JSON.stringify(f1.mines) === JSON.stringify(f2.mines)
    && f1.startReveal.length >= 9 && f1.startReveal.every((idx) => f1.mines[idx] === 0),
    JSON.stringify({ mineSum, startOpen: f1.startReveal.length }));

  // 3) 插旗、防误触、踩雷扣盾震荡与 3 盾出局
  const prog = M.createPlayerProgress(f1);
  const hiddenMineIdx = f1.mines.findIndex((v, i) => v === 1 && prog.cells[i] === -2);
  const mr = (hiddenMineIdx / f1.cols) | 0;
  const mc = hiddenMineIdx % f1.cols;

  const flg = M.applyToggleFlag(f1, prog, mr, mc, 1000);
  check("未翻开格支持插旗标记", flg.ok && prog.cells[hiddenMineIdx] === -3 && prog.flagsCount === 1);
  const blockedReveal = M.applyReveal(f1, prog, mr, mc, 1001, 1);
  check("已插旗格子被拦截防止手滑误触", !blockedReveal.ok);
  M.applyToggleFlag(f1, prog, mr, mc, 1002); // 撤旗

  const hit1 = M.applyReveal(f1, prog, mr, mc, 2000, 1);
  check("首次触雷扣 1 护盾、标红雷位并进入 2 秒震荡冷却",
    hit1.ok && hit1.hitMine && !hit1.eliminated && prog.shields === 2 && prog.stunUntil === 2000 + M.STUN_MS && prog.cells[hiddenMineIdx] === -1,
    JSON.stringify({ shields: prog.shields, stunUntil: prog.stunUntil }));
  const duringStun = M.applyReveal(f1, prog, 0, 0, 2500, 1);
  check("护盾震荡冷却期间拒绝操作", !duringStun.ok);

  // 再踩两颗雷验证护盾归零出局
  const moreMines = [];
  for (let i = 0; i < f1.mines.length && moreMines.length < 2; i++) {
    if (f1.mines[i] === 1 && i !== hiddenMineIdx) moreMines.push(i);
  }
  M.applyReveal(f1, prog, (moreMines[0] / f1.cols) | 0, moreMines[0] % f1.cols, 5000, 1);
  const hit3 = M.applyReveal(f1, prog, (moreMines[1] / f1.cols) | 0, moreMines[1] % f1.cols, 9000, 1);
  check("第 3 次触雷护盾归零并标记出局（alive=false）",
    hit3.ok && hit3.eliminated && prog.shields === 0 && !prog.alive);

  // 4) 一键展开（Chord）与逻辑推导 AI 单测
  const chordProg = M.createPlayerProgress(f1);
  // 找一个已翻开数字格，把其周围所有雷插旗后执行 chord
  let chordTested = false;
  for (let r = 0; r < f1.rows && !chordTested; r++) {
    for (let c = 0; c < f1.cols && !chordTested; c++) {
      const idx = r * f1.cols + c;
      const num = chordProg.cells[idx];
      if (num <= 0) continue;
      const nb = M.neighbors(f1.rows, f1.cols, r, c);
      const hiddenSafe = nb.filter(([nr, nc]) => chordProg.cells[nr * f1.cols + nc] === -2 && !f1.mines[nr * f1.cols + nc]);
      if (!hiddenSafe.length) continue;
      for (const [nr, nc] of nb) {
        if (f1.mines[nr * f1.cols + nc] && chordProg.cells[nr * f1.cols + nc] === -2) {
          M.applyToggleFlag(f1, chordProg, nr, nc, 100);
        }
      }
      const beforeSafe = chordProg.safeRevealed;
      const cr = M.applyChord(f1, chordProg, r, c, 200, 1);
      chordTested = cr.ok && !cr.hitMine && chordProg.safeRevealed > beforeSafe;
    }
  }
  check("经典 Chord（双击数字一键展开）正确展开周围全部安全邻格", chordTested);

  // 纯逻辑 AI（不传 field.mines）能在 quick 雷盘上持续做出合法操作
  const aiField = M.generateMinefield("quick", 9988);
  const aiProg = M.createPlayerProgress(aiField);
  let aiOkSteps = 0;
  for (let s = 0; s < 30 && aiProg.alive && !aiProg.finished; s++) {
    const act = M.aiStep(aiField.rows, aiField.cols, aiProg, "hard");
    if (!act) break;
    const now = 1000 + s * 3000;
    const res = act.op === "flag"
      ? M.applyToggleFlag(aiField, aiProg, act.r, act.c, now)
      : act.op === "chord"
        ? M.applyChord(aiField, aiProg, act.r, act.c, now, 1)
        : M.applyReveal(aiField, aiProg, act.r, act.c, now, 1);
    if (res.ok) aiOkSteps++;
  }
  check("逻辑推导 AI 仅凭可见数字即可稳定推进排雷（零偷看雷图）",
    aiOkSteps >= 5 && aiProg.safeRevealed > aiField.startReveal.length,
    JSON.stringify({ aiOkSteps, safe: aiProg.safeRevealed, start: aiField.startReveal.length }));

  // 5) 真实 WS 多人竞速 + 防作弊信息隔离 + 结算落库
  const A = await register(unique("mnA"), "排雷甲");
  const B = await register(unique("mnB"), "排雷乙");
  const rm = await post("/api/room/new?game=mines", {}, { cookie: A.cookie });
  check("庄园排雷建房成功且 maxPlayers=8",
    rm.status === 200 && rm.data?.game === "mines" && rm.data?.maxPlayers === 8, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  const wsB = await connect(B.cookie, rm.data.room);
  await waitFor(() => wsB.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 5000);

  // 房主切为 9×9 极速难度 + 补 1 台电脑（3 人同场）
  send(wsA, { type: "setRules", difficulty: "quick" });
  const ruleMsg = await waitFor(() => wsA.msgs.find((m) => m.type === "rulesChanged" && m.rules?.key === "quick"), 4000);
  check("房主修改难度为极速 9×9（10 雷）并广播 rulesChanged", !!ruleMsg);

  send(wsA, { type: "addBot", level: "normal" });
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 3), 4000);

  send(wsA, { type: "start" });
  const stA = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing" && m.board), 4000);
  const stB = await waitFor(() => wsB.msgs.find((m) => m.type === "state" && m.phase === "playing" && m.board), 4000);

  // 严格防作弊校验：绝不含 mines 数组 / nums / field，进行中 revealMines 为 null，且双方共享同一安全起手
  check("信息隔离：进行中快照绝不包含未翻开的雷图，且双方共享完全相同的安全起手区",
    !!stA && !!stB && stA.field === undefined && stA.board.mines === undefined && stA.board.nums === undefined
    && stA.board.revealMines === null
    && stA.board.rows === 9 && stA.board.mineCount === 10
    && JSON.stringify(stA.board.cells) === JSON.stringify(stB.board.cells)
    && stA.board.safeRevealed >= 9,
    JSON.stringify({ safeA: stA?.board?.safeRevealed, safeB: stB?.board?.safeRevealed }));

  // 玩家 A 插旗一个未翻开格 -> 收到 cellDelta
  const hiddenIdx = stA.board.cells.indexOf(-2);
  send(wsA, { type: "flag", r: (hiddenIdx / 9) | 0, c: hiddenIdx % 9 });
  const deltaA = await waitFor(() => wsA.msgs.find((m) => m.type === "cellDelta" && m.seat === 1), 4000);
  check("插旗操作返回增量 cellDelta 且 flagsCount=1",
    !!deltaA && deltaA.flagsCount === 1 && deltaA.changed?.[0]?.[1] === -3, JSON.stringify(deltaA));

  // 零锁 ping/pong
  const t0 = Date.now();
  send(wsA, { type: "ping", t: t0 });
  const pong = await waitFor(() => wsA.msgs.find((m) => m.type === "pong" && m.t === t0), 3000);
  check("庄园排雷房间零锁 ping/pong 正常响应", !!pong && pong.t === t0);

  // 2 人纯真人房：甲乙开赛后乙放弃，若仅剩甲一人仍可操作；双方均放弃则立即触发结算落库
  const rm2 = await post("/api/room/new?game=mines", {}, { cookie: A.cookie });
  const ws2A = await connect(A.cookie, rm2.data.room);
  await waitFor(() => ws2A.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  const ws2B = await connect(B.cookie, rm2.data.room);
  await waitFor(() => ws2B.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 5000);
  send(ws2A, { type: "setRules", difficulty: "quick" });
  await waitFor(() => ws2A.msgs.find((m) => m.type === "rulesChanged"), 4000);
  send(ws2A, { type: "start" });
  await waitFor(() => ws2A.msgs.find((m) => m.type === "state" && m.phase === "playing"), 4000);
  send(ws2B, { type: "resign" });
  send(ws2A, { type: "resign" });
  const fin2 = await waitFor(() => ws2A.msgs.find((m) => m.type === "state" && m.phase === "finished" && (m.scoreboard || []).length === 2), 5000);
  check("全员结束后立即触发结算、揭晓完整雷图（revealMines）并写入零和 Elo",
    !!fin2 && Array.isArray(fin2.board?.revealMines) && fin2.board.revealMines.length === 81
    && fin2.scoreboard[0].delta + fin2.scoreboard[1].delta === 0,
    JSON.stringify(fin2 && fin2.scoreboard));

  const recentA = await get("/api/games/recent?limit=5", { cookie: A.cookie });
  const mRow = (recentA.data || []).find((g) => g.game === "mines");
  check("庄园排雷对局已写入 D1 games 表", !!mRow, JSON.stringify(mRow));

  closeAll([wsA, wsB, ws2A, ws2B]);
}
