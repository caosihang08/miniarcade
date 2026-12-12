// M3.1 & M3.2 每日任务、每日一题（60 题全量可解性 + 服务端判题 + 任务进度）与 9:16 战绩海报检验
import fs from "node:fs";
import { check, get, post, register, unique } from "./lib.mjs";
import { PUZZLES } from "../worker/puzzle-data.js";
import { verifyPuzzleSolution } from "../worker/daily.js";
import { parseFen, legalMoves, applyMove, outcome, BLACK } from "../worker/chess-rules.js";

function findWinningMove(p) {
  if (p.type === "chess") {
    const { board, turn } = parseFen(p.fen);
    for (const m of legalMoves(board, turn)) {
      const out = outcome(applyMove(board, m), BLACK);
      if (out.over && out.winner === "r") return { from: m.from, to: m.to };
    }
    return null;
  }
  if (p.type === "go") {
    for (let r = 0; r < p.size; r++) {
      for (let c = 0; c < p.size; c++) {
        if (verifyPuzzleSolution(p, { r, c }).correct) return { r, c };
      }
    }
    return null;
  }
  if (p.type === "tetris") {
    for (let rot = 0; rot < 4; rot++) {
      for (let x = -2; x < 12; x++) {
        if (verifyPuzzleSolution(p, { rot, x }).correct) return { rot, x };
      }
    }
    return null;
  }
  return null;
}

export default async function run() {
  console.log("\n[每日一题、任务与战绩海报 · M3.1 / M3.2]");

  // 1) 60 题题库完整性与全量可解性
  check("每日一题题库恰好包含 60 道题（象棋/围棋/方块各 20 道）",
    PUZZLES.length === 60
    && PUZZLES.filter((p) => p.type === "chess").length === 20
    && PUZZLES.filter((p) => p.type === "go").length === 20
    && PUZZLES.filter((p) => p.type === "tetris").length === 20,
    `total=${PUZZLES.length}`);

  let unsolvable = [];
  for (const p of PUZZLES) {
    if (!findWinningMove(p)) unsolvable.push(p.id);
  }
  check("60 道精选残局全部经由真实规则引擎验证可解", unsolvable.length === 0, unsolvable.join(","));

  // 2) GET /api/daily 匿名与登录态均可正常拉取
  const anon = await get("/api/daily");
  check("未登录 GET /api/daily 返回 200 与今日题目、3 项任务",
    anon.status === 200 && anon.data?.puzzle?.id && Array.isArray(anon.data?.quests) && anon.data.quests.length === 3,
    `status=${anon.status}`);

  const U = await register(unique("dailyU"), "残局棋手");
  const d0 = await get("/api/daily", { cookie: U.cookie });
  check("登录态 GET /api/daily 返回今日题目且初始未通关",
    d0.status === 200 && d0.data?.loggedIn === true && d0.data?.solvedToday === false,
    JSON.stringify({ status: d0.status, solved: d0.data?.solvedToday }));

  // 3) 提交错误解 → correct=false
  const todayP = PUZZLES.find((x) => x.id === d0.data.puzzle.id);
  const badMove = todayP.type === "chess" ? { from: { r: 0, c: 0 }, to: { r: 0, c: 1 } }
    : todayP.type === "go" ? { r: 8, c: 8 }
    : { rot: 0, x: -99 };
  const wrongRes = await post("/api/daily/puzzle/solve", {
    puzzleId: todayP.id, move: badMove, elapsedMs: 1200
  }, { cookie: U.cookie });
  check("错误解法返回 correct=false", wrongRes.status === 200 && wrongRes.data?.correct === false, JSON.stringify(wrongRes.data));

  // 4) 提交正确解 → correct=true 且今日任务 solve_puzzle 变为 1/1
  const winMove = findWinningMove(todayP);
  const okRes = await post("/api/daily/puzzle/solve", {
    puzzleId: todayP.id, move: winMove, elapsedMs: 3400
  }, { cookie: U.cookie });
  const solveQuest = (okRes.data?.quests || []).find((q) => q.id === "solve_puzzle");
  check("正确解法通过服务端校验并自动完成「每日一题」任务",
    okRes.status === 200 && okRes.data?.correct === true && okRes.data?.solvedToday === true && solveQuest?.progress === 1,
    JSON.stringify({ ok: okRes.data?.correct, solved: okRes.data?.solvedToday, q: solveQuest }));

  // 5) 战绩海报模块静态检查（纯 Canvas + 内置 QR 编码器 + 无外链）
  const posterSrc = fs.readFileSync("web/poster.js", "utf8");
  check("web/poster.js 存在且包含 9:16 Canvas 渲染与内置 QR 编码器",
    posterSrc.includes("encodeQrMatrix") && posterSrc.includes("renderCanvas") && posterSrc.includes("1280"), "");
}
