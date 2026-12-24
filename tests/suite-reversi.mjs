// 第十二款游戏：黑白棋 / 奥赛罗（Reversi / Othello）规则单测、三档 AI、镜像一致与真实 WS 联机/回放/结算端到端验证
import fs from "node:fs";
import crypto from "node:crypto";
import { check, get, post, register, unique, connect, send, waitFor, last, closeAll } from "./lib.mjs";
import * as R from "../worker/reversi-rules.js";

const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

export default async function run() {
  console.log("\n[黑白棋 Reversi · Game #12]");

  // 1) 镜像内核逐字节一致
  check("web/reversi-core.js 与 worker/reversi-rules.js 逐字节一致",
    md5("web/reversi-core.js") === md5("worker/reversi-rules.js"), "");

  // 2) 规则引擎核心单测
  const init = R.createBoard();
  const initCounts = R.countDiscs(init);
  const initMoves = R.legalMoves(init, R.BLACK);
  check("初始棋盘 2 黑 2 白，黑方恰有 4 个合法开局落点",
    initCounts.black === 2 && initCounts.white === 2 && initCounts.empty === 60 && initMoves.length === 4,
    JSON.stringify({ initCounts, n: initMoves.length }));

  const illegal = R.applyMove(init, 0, 0, R.BLACK);
  check("不能夹击的空位被规则引擎拒绝", !illegal.ok);

  const m1 = R.applyMove(init, 2, 3, R.BLACK);
  check("合法落子正确夹击翻转对手棋子并切换轮次",
    m1.ok && m1.flips.length === 1 && m1.board[3][3] === R.BLACK && m1.counts.black === 4 && m1.counts.white === 1 && m1.nextTurn === R.WHITE,
    JSON.stringify(m1.counts));

  // 构造对手无子可下时的强制跳过（passed）场景
  const passBoard = Array.from({ length: 8 }, () => new Array(8).fill(0));
  passBoard[0][0] = R.BLACK;
  passBoard[0][1] = R.WHITE;
  passBoard[0][2] = R.WHITE;
  passBoard[1][0] = R.WHITE;
  passBoard[2][0] = R.BLACK;
  // 黑落 (0,3) 翻转 (0,1),(0,2) 后，白仅剩 (1,0) 无任何合法步，而黑还有 (1,1) 或全清
  const passBoard2 = Array.from({ length: 8 }, () => new Array(8).fill(0));
  passBoard2[0][0] = R.BLACK;
  passBoard2[0][1] = R.WHITE;
  passBoard2[7][7] = R.WHITE;
  passBoard2[7][6] = R.BLACK;
  passBoard2[7][5] = R.WHITE;
  // 在 (0,2) 落黑后翻掉 (0,1)，检查白无步而黑能下 (7,4) -> 触发强制跳过白方！
  const pRes = R.applyMove(passBoard2, 0, 2, R.BLACK);
  check("对手无合法落点时自动跳过并返回 passed=WHITE",
    pRes.ok && !pRes.finished && pRes.passed === R.WHITE && pRes.nextTurn === R.BLACK,
    JSON.stringify({ passed: pRes.passed, nextTurn: pRes.nextTurn, finished: pRes.finished }));

  // 3) AI 三档合法性 & 高手必抢空角
  const cornerBoard = R.createBoard();
  cornerBoard[0][1] = R.WHITE;
  cornerBoard[0][2] = R.BLACK;
  const hardPick = R.aiMove(cornerBoard, R.BLACK, "hard");
  check("高手 AI（α-β 剪枝）面对可占角位必优先抢角 (0,0)",
    !!hardPick && hardPick.r === 0 && hardPick.c === 0, JSON.stringify(hardPick));

  // 完整自对弈跑到终局（校验无死循环、无非法步、终局子数自洽）
  let simB = R.createBoard();
  let simTurn = R.BLACK;
  let simSteps = 0;
  let simEnd = null;
  while (simSteps < 64) {
    const mv = R.aiMove(simB, simTurn, simTurn === R.BLACK ? "normal" : "easy");
    if (!mv) break;
    const step = R.applyMove(simB, mv.r, mv.c, simTurn);
    if (!step.ok) break;
    simB = step.board;
    simSteps++;
    if (step.finished) { simEnd = step; break; }
    simTurn = step.nextTurn;
  }
  check("AI 完整自对弈顺利终局且棋子计数精确守恒",
    !!simEnd && simEnd.finished && (simEnd.counts.black + simEnd.counts.white + simEnd.counts.empty === 64)
    && [1, 2, 3].includes(simEnd.winner),
    JSON.stringify(simEnd && { winner: simEnd.winner, reason: simEnd.reason, counts: simEnd.counts, simSteps }));

  // 4) 真实 WS 联机对弈 + 回放落库 + Elo 结算 + 成就触发
  const A = await register(unique("rvA"), "黑白甲");
  const B = await register(unique("rvB"), "黑白乙");
  const rm = await post("/api/room/new?game=reversi", {}, { cookie: A.cookie });
  check("黑白棋建房成功且 maxPlayers=2",
    rm.status === 200 && rm.data?.game === "reversi" && rm.data?.maxPlayers === 2, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  const wsB = await connect(B.cookie, rm.data.room);
  await waitFor(() => wsB.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 5000);

  send(wsA, { type: "start" });
  const stStart = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing"), 4000);
  check("房主开局进入 playing，服务端下发黑方 4 个合法落点",
    !!stStart && stStart.turn === 1 && Array.isArray(stStart.legalMoves) && stStart.legalMoves.length === 4,
    JSON.stringify(stStart && { turn: stStart.turn, legal: stStart.legalMoves?.length }));

  // 白方抢先落子应被拒绝
  send(wsB, { type: "move", r: 2, c: 3 });
  const errB = await waitFor(() => wsB.msgs.find((m) => m.type === "error"), 3000);
  check("非当前回合方落子被服务端拒绝", !!errB);

  // 双方各走一手再认输结算
  send(wsA, { type: "move", r: 2, c: 3 });
  const st1 = await waitFor(() => wsB.msgs.find((m) => m.type === "state" && m.moveCount === 1), 4000);
  check("黑方落子同步给双方且子数更新为 4:1",
    !!st1 && st1.turn === 2 && st1.counts.black === 4 && st1.counts.white === 1, JSON.stringify(st1 && st1.counts));

  const whiteLegal = st1.legalMoves[0];
  send(wsB, { type: "move", r: whiteLegal.r, c: whiteLegal.c });
  const st2 = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.moveCount === 2), 4000);
  check("白方合法回手同步成功（moveCount=2）", !!st2 && st2.turn === 1);

  send(wsB, { type: "resign" });
  const stEnd = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "finished" && (m.scoreboard || []).length === 2), 5000);
  check("认输后结算完成：黑方胜、Elo 零和",
    !!stEnd && stEnd.winner === 1 && stEnd.scoreboard[0].delta > 0 && stEnd.scoreboard[0].delta + stEnd.scoreboard[1].delta === 0,
    JSON.stringify(stEnd && stEnd.scoreboard));

  const recentA = await get("/api/games/recent?limit=5", { cookie: A.cookie });
  const gRow = (recentA.data || []).find((g) => g.game === "reversi");
  check("黑白棋对局写入 games 表并可查回放", !!gRow && gRow.move_count === 2, JSON.stringify(gRow));
  if (gRow) {
    const detail = await get("/api/game/" + encodeURIComponent(gRow.game_id), { cookie: A.cookie });
    check("回放详情携带 reversi_v1 棋谱数据",
      detail.status === 200 && detail.data?.replay?.kind === "reversi_v1" && detail.data?.replay?.moves?.length === 2,
      JSON.stringify(detail.data && detail.data.replay));
  }

  // 5) 补电脑自动应手 + 零锁 ping/pong
  const rm2 = await post("/api/room/new?game=reversi", {}, { cookie: A.cookie });
  const wsBot = await connect(A.cookie, rm2.data.room);
  await waitFor(() => wsBot.msgs.find((m) => m.type === "state" || m.type === "welcome"), 5000);
  send(wsBot, { type: "addBot", level: "hard" });
  await waitFor(() => wsBot.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2), 4000);
  send(wsBot, { type: "start" });
  await waitFor(() => wsBot.msgs.find((m) => m.type === "state" && m.phase === "playing"), 4000);
  send(wsBot, { type: "move", r: 2, c: 3 });
  const botReplied = await waitFor(() => wsBot.msgs.find((m) => m.type === "state" && m.moveCount >= 2), 5000);
  check("黑白棋人机房间在真人落子后电脑自动完成应手", !!botReplied && botReplied.turn === 1);

  const t0 = Date.now();
  send(wsBot, { type: "ping", t: t0 });
  const pong = await waitFor(() => wsBot.msgs.find((m) => m.type === "pong" && m.t === t0), 3000);
  check("黑白棋房间零锁 ping/pong 正常响应", !!pong && pong.t === t0);

  closeAll([wsA, wsB, wsBot]);
}
