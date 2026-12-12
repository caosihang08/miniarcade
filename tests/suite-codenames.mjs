// M4.3 第十款游戏：行动代号（Codenames）词库守卫、规则单测与实时 WS 信息隔离端到端验证
import { check, get, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";
import { CODENAMES_WORDS } from "../worker/codenames-words.js";
import * as CN from "../worker/codenames-rules.js";

export default async function run() {
  console.log("\n[行动代号 Codenames · M4.3 Game #10]");

  // 1) 词库规模与 HTTP 纵深防护
  const uniq = new Set(CODENAMES_WORDS);
  check("行动代号词库包含 ≥ 300 个不重复词条", uniq.size >= 300, `unique=${uniq.size}`);
  const leak = await get("/codenames-words.js");
  check("HTTP 直接请求 /codenames-words.js 被拦为 404", leak.status === 404, `status=${leak.status}`);

  // 2) 规则引擎单测：5×5 = 9 + 8 + 7 + 1，线索校验与黑衣杀手即死
  const g = CN.createBoardState();
  const counts = { red: 0, blue: 0, neutral: 0, assassin: 0 };
  for (const c of g.cards) counts[c.color]++;
  check("词盘精确包含 25 格（9+8+7+1）",
    g.cards.length === 25 && counts.neutral === 7 && counts.assassin === 1
    && ((counts.red === 9 && counts.blue === 8) || (counts.blue === 9 && counts.red === 8)),
    JSON.stringify(counts));

  const badClue = CN.validateClue(g, g.cards[0].word, 2);
  check("线索校验拒绝直接使用场上未翻开词条", !!badClue.error, JSON.stringify(badClue));

  const first = g.firstTeam;
  const okClue = CN.applyClue(g, first, "星际旅行", 2, "队长");
  check("合法线索发布成功并进入 guess 阶段", okClue.ok === true && g.step === "guess" && g.guessesLeft === 3, JSON.stringify(okClue));

  const assassinIdx = g.cards.findIndex((c) => c.color === "assassin");
  const hitAssassin = CN.applyGuess(g, first, assassinIdx, "队员");
  check("翻开黑衣杀手立即判对方获胜",
    hitAssassin.ok === true && g.step === "finished" && g.winner === CN.otherTeam(first) && g.reason === "assassin",
    JSON.stringify({ step: g.step, winner: g.winner, reason: g.reason }));

  // 3) 真实 WS 多端联机：队长可见全色表，队员与观战者绝看不到未翻开底色
  const A = await register(unique("cnA"), "红队长");
  const B = await register(unique("cnB"), "红队员");
  const C = await register(unique("cnC"), "蓝队长");
  const rm = await post("/api/room/new?game=codenames", {}, { cookie: A.cookie });
  check("行动代号建房成功且 maxPlayers=12", rm.status === 200 && rm.data?.game === "codenames" && rm.data?.maxPlayers === 12, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  const wsB = await connect(B.cookie, rm.data.room);
  const wsC = await connect(C.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "welcome") || null, 5000);
  await waitFor(() => wsB.msgs.find((m) => m.type === "welcome") || null, 5000);
  await waitFor(() => wsC.msgs.find((m) => m.type === "welcome") || null, 5000);

  send(wsA, { type: "setTeam", team: "red", role: "spymaster" });
  send(wsB, { type: "setTeam", team: "red", role: "operative" });
  send(wsC, { type: "setTeam", team: "blue", role: "spymaster" });
  await waitFor(() => wsB.msgs.filter((m) => m.type === "state" && m.myRole?.team === "red" && m.myRole?.role === "operative").pop() || null, 4000);

  send(wsA, { type: "start" });
  const spyState = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing" && m.board) || null, 5000);
  const opState = await waitFor(() => wsB.msgs.find((m) => m.type === "state" && m.phase === "playing" && m.board) || null, 5000);

  check("队长快照包含全部 25 张牌真实底色",
    !!spyState && spyState.board.cards.every((c) => c.color !== null), "");
  check("信息隔离：队员快照中所有未翻开词卡 color 严格为 null",
    !!opState && opState.board.cards.filter((c) => !c.revealed).every((c) => c.color === null), "");

  closeAll([wsA, wsB, wsC]);
}
