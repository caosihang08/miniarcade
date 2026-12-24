// T5 异步对弈（挑战书）：规则复用 / 状态机 / 超时与放弃 / 权限 / 真实服务器走通一局 / WS 只做通知 / 独立性
import fs from "node:fs";
import { register as registerHook } from "node:module";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  check, register as registerAccount, get, post, connect, createRoom, last, send, wait, unique, closeAll
} from "./lib.mjs";

// 让 worker/challenges.js 能在 Node 里被导入（它只读复用 worker/game-room.js 的判定）
registerHook("./stubs/cf-loader.mjs", import.meta.url);

const C = await import("../worker/challenges.js");
const G = await import("../worker/game-room.js");

const read = (p) => fs.readFileSync(p, "utf8");

// node:sqlite 包一层 D1 风格的 prepare().bind().run()/first()/all()，让模块函数能直接在内存库里跑
function d1Shim(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) {
          return {
            run: async () => stmt.run(...args),
            first: async () => stmt.get(...args),
            all: async () => ({ results: stmt.all(...args) })
          };
        }
      };
    }
  };
}

function newDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(read("schema.sql"));
  return db;
}

const sha256Hex = (text) => createHash("sha256").update(String(text)).digest("hex");

// 直接在内存库里种一个已登录用户（session 的 token_hash 与 worker/auth.js 的 hashToken 同一算法）
function seedUser(db, userId, uid, name) {
  const token = "tok_" + userId;
  db.prepare(
    `INSERT INTO users (user_id, username, uid, display_name, motto, name_changed_at, silent,
                        password_hash, salt, recovery_hash, created_at)
     VALUES (?, ?, ?, ?, '', 0, 0, 'x', 'x', 'x', ?)`
  ).run(userId, "u_" + userId, uid, name, Date.now());
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(sha256Hex("session:" + token), userId, Date.now() + 3600000);
  return "ma_session=" + token;
}

function makeReq(path, { method = "GET", cookie = "", body } = {}) {
  const headers = { Origin: "http://127.0.0.1" };
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request("http://127.0.0.1" + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function call(env, path, opts = {}) {
  const pathname = path.split("?")[0];
  const res = await C.handleChallenges(pathname, makeReq(path, opts), env);
  if (!res) return { status: 0, data: {} };
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// 棋盘上任意方向有没有五连（测试自用，只用来确认合成局面里没有"现成的五连"）
function hasFive(board) {
  const n = board.length;
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      const p = board[r][c];
      if (!p) continue;
      for (const [dr, dc] of dirs) {
        let run = 1;
        for (let k = 1; k < 5; k++) {
          const rr = r + dr * k, cc = c + dc * k;
          if (rr < 0 || rr >= n || cc < 0 || cc >= n || board[rr][cc] !== p) break;
          run++;
        }
        if (run >= 5) return true;
      }
    }
  }
  return false;
}

// 一个"任何方向都最多两连"的填满局面：颜色 = P[(c + 2r) % 4]
function fullBoardExcept(skipR, skipC) {
  const P = [1, 1, 2, 2];
  const n = G.GOMOKU_SIZE;
  const board = [];
  const moves = [];
  for (let r = 0; r < n; r++) {
    const row = [];
    for (let c = 0; c < n; c++) {
      if (r === skipR && c === skipC) { row.push(0); continue; }
      const seat = P[(c + 2 * r) % 4];
      row.push(seat);
      moves.push([r, c, seat]);
    }
    board.push(row);
  }
  return { board, moves };
}

export default async function run() {
  console.log("\n[T5 异步对弈 · 挑战书]");

  // ===== 1) 规则复用：五子棋判定只读复用 game-room.js，不另写一套 =====
  check("本次范围支持五子棋与中国象棋", C.CHALLENGE_GAMES.length === 2
    && C.CHALLENGE_GAMES.includes("gomoku") && C.CHALLENGE_GAMES.includes("chess"));
  check("每一步时限是 72 小时", C.TURN_MS === 72 * 60 * 60 * 1000, String(C.TURN_MS));
  const gameRoomSrc = read("worker/game-room.js");
  const challengesSrc = read("worker/challenges.js");
  check("game-room.js 导出 GOMOKU_SIZE 与 checkWinner（只加 export，函数体未改）",
    gameRoomSrc.includes("export const GOMOKU_SIZE = SIZE;")
    && gameRoomSrc.includes("export function checkWinner(board, row, col, player)"));
  check("challenges.js 从 game-room.js 只读导入判定，不另写一套规则",
    challengesSrc.includes('import { checkWinner, GOMOKU_SIZE } from "./game-room.js";')
    && challengesSrc.includes("checkWinner(board, r, c, seat)")
    && !/function\s+checkWinner/.test(challengesSrc));
  check("象棋判定只读复用 worker/chess-rules.js，不另写一套走法生成",
    challengesSrc.includes('from "./chess-rules.js"')
    && challengesSrc.includes("findLegalMove(board, side, from, to)")
    && challengesSrc.includes("outcome(next, nextSide)")
    && !/function\s+findLegalMove/.test(challengesSrc)
    && !/function\s+legalMoves/.test(challengesSrc));
  check("挑战书用的棋盘尺寸与实时房间一致", G.GOMOKU_SIZE === 15 && C.newBoard().length === 15
    && C.newBoard().every((row) => row.length === 15));

  // 判定结果与实时房间的实现逐字节一致（同一份函数）
  const lineRow = C.newChallengeRow({ id: "c" + "0".repeat(16), challengerUserId: "u1", opponentUserId: "u2", now: 1000 });
  const board5 = C.newBoard();
  for (let i = 0; i < 4; i++) board5[7][3 + i] = 1;
  lineRow.board_json = JSON.stringify(board5);
  const mv = C.applyMove(lineRow, 1, 7, 7, 2000);
  const expectedLine = G.checkWinner(C.parseBoard(lineRow.board_json), 7, 7, 1);
  check("五连判定结果与 game-room.js 的 checkWinner 完全一致",
    mv.ok && mv.finished && mv.reason === "five"
    && JSON.stringify(mv.line) === JSON.stringify(expectedLine)
    && JSON.stringify(JSON.parse(lineRow.win_line_json)) === JSON.stringify(expectedLine),
    JSON.stringify(mv.line) + " vs " + JSON.stringify(expectedLine));

  // 四个方向都能判胜（只读复用同一份实现）
  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  let allDirs = true;
  for (const [dr, dc] of dirs) {
    const row = C.newChallengeRow({ id: "c" + "1".repeat(16), challengerUserId: "u1", opponentUserId: "u2", now: 1000 });
    const b = C.newBoard();
    for (let k = 1; k <= 4; k++) b[7 + dr * k][7 + dc * k] = 1;
    row.board_json = JSON.stringify(b);
    const r = C.applyMove(row, 1, 7, 7, 2000);
    if (!(r.ok && r.finished && r.reason === "five" && r.line.length === 5)) allDirs = false;
  }
  check("横 / 竖 / 正斜 / 反斜 四个方向都由同一份判定判胜", allDirs);

  // AI 算法文件零改动（开工基线 MD5）
  // ai-core.js 在第五款象棋的阶段 C 里只做追加（新增 chessMove / chessLevels），
  // 原有三款决策函数零改动；因此这里的基线同步更新为追加后的指纹。
  // 2026-12-06 收尾修复：easy 档随机分支不再走进「已知局面第 3 次出现」的着法（避免被服务端判长将负），
  // 同样只动 chessMove，三款老游戏决策函数零改动，基线随之同步。
  const md5 = (p) => createHash("md5").update(fs.readFileSync(p)).digest("hex").toUpperCase();
  check("web/ai-core.js 与开工基线逐字节一致", md5("web/ai-core.js") === "D8C86B4A0F1C615A40776607A51C4244", md5("web/ai-core.js"));
  check("web/go-core.js 与开工基线逐字节一致", md5("web/go-core.js") === "88BD4B2DD1EB5DE94E26E78087215EE8", md5("web/go-core.js"));

  // ===== 2) 表结构：migrate-v19.sql 的真实 DDL =====
  const ddlDb = new DatabaseSync(":memory:");
  ddlDb.exec(read("migrate-v19.sql"));
  const cols = ddlDb.prepare("PRAGMA table_info(challenges)").all().map((r) => r.name);
  const expectCols = ["id", "game", "challenger_user_id", "challenger_name", "challenger_uid",
    "opponent_user_id", "opponent_name", "opponent_uid", "status", "board_json", "moves_json",
    "move_count", "turn", "winner", "reason", "win_line_json", "turn_started_at", "turn_deadline",
    "created_at", "updated_at", "finished_at"];
  check("challenges 表 21 个字段齐全", expectCols.every((c) => cols.includes(c)) && cols.length === 21,
    cols.join(","));
  const idx = ddlDb.prepare("PRAGMA index_list(challenges)").all().map((r) => r.name);
  check("三个索引都在（发起方 / 应战方 / 超时扫描）",
    ["idx_challenges_challenger", "idx_challenges_opponent", "idx_challenges_deadline"].every((n) => idx.includes(n)),
    idx.join(","));
  const schemaCols = newDb().prepare("PRAGMA table_info(challenges)").all().map((r) => r.name);
  check("schema.sql 与 migrate-v19.sql 的列集合一致",
    schemaCols.length === cols.length && schemaCols.every((c) => cols.includes(c)));
  const tables = ddlDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  check("v19 迁移只建 challenges 一张表（只增不改）", tables.length === 1 && tables[0] === "challenges", tables.join(","));

  // ===== 3) 状态机：落子校验 / 胜负 / 认输（内存库 + 真实 SQL）=====
  const db = newDb();
  const env = { DB: d1Shim(db) };
  const cookieA = seedUser(db, "ua", "10000001", "挑战甲");
  const cookieB = seedUser(db, "ub", "10000002", "应战乙");
  const cookieC = seedUser(db, "uc", "10000003", "路人丙");

  const created = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { game: "gomoku", opponentUid: "10000002" } });
  const cid = created.data?.challenge?.id || "";
  check("发起挑战书返回 201 且编号格式正确",
    created.status === 201 && C.CHALLENGE_ID_RE.test(cid), String(created.status) + " " + cid);
  const c0 = created.data.challenge || {};
  check("新挑战书：发起方（黑）先手、棋盘全空、时限从现在起算",
    c0.status === "active" && c0.turn === 1 && c0.move_count === 0
    && c0.me.seat === 1 && c0.me.is_turn === true
    && c0.board.length === 15 && c0.board.every((r) => r.every((x) => x === 0))
    && c0.turn_deadline === c0.turn_started_at + C.TURN_MS);
  check("状态字段齐全且不返回 user_id",
    ["id", "game", "status", "turn", "move_count", "winner", "reason", "challenger", "opponent",
      "me", "board", "moves", "win_line", "last_move", "turn_started_at", "turn_deadline",
      "remaining_ms", "created_at", "updated_at", "finished_at", "server_time", "turn_ms", "note"]
      .every((k) => k in c0)
    && !JSON.stringify(c0).includes("user_id"));

  // 不是你的回合 / 位置非法 / 已有棋子
  const notMine = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieB, body: { row: 7, col: 7 } });
  check("不是你的回合不能走", notMine.status === 409 && /还没轮到你/.test(notMine.data.error || ""), String(notMine.status));
  const badPos = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieA, body: { row: 15, col: 0 } });
  check("越界落子被拒", badPos.status === 400 && /落子位置无效/.test(badPos.data.error || ""), String(badPos.status));
  const badType = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieA, body: { row: "7", col: 7 } });
  check("非整数落子被拒（字符串坐标不会被悄悄转成数字）", badType.status === 400, String(badType.status));

  const mv1 = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieA, body: { row: 7, col: 7 } });
  check("发起方走一步成功，轮次翻转并重新计时",
    mv1.status === 200 && mv1.data.challenge.turn === 2 && mv1.data.challenge.move_count === 1
    && mv1.data.challenge.board[7][7] === 1 && mv1.data.challenge.me.is_turn === false
    && mv1.data.challenge.turn_deadline > c0.turn_deadline);
  const dupCell = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieB, body: { row: 7, col: 7 } });
  check("已有棋子的位置被拒", dupCell.status === 400 && /已经有棋子/.test(dupCell.data.error || ""), String(dupCell.status));

  // 状态同步：应战方读到的棋盘与发起方写的一致
  const seenByB = await call(env, `/api/challenges/${cid}`, { cookie: cookieB });
  check("对方读到的状态与写入一致（状态同步）",
    seenByB.status === 200 && seenByB.data.challenge.board[7][7] === 1
    && seenByB.data.challenge.turn === 2 && seenByB.data.challenge.me.seat === 2
    && seenByB.data.challenge.me.is_turn === true
    && JSON.stringify(seenByB.data.challenge.moves) === JSON.stringify([[7, 7, 1]]));

  // 走完一局：黑棋五连
  const line = [[7, 7], [7, 8], [7, 9], [7, 10], [7, 11]];
  let lastA = null;
  for (let i = 1; i < 5; i++) {
    const b = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieB, body: { row: 12, col: i } });
    if (b.status !== 200) break;
    lastA = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieA, body: { row: line[i][0], col: line[i][1] } });
  }
  check("五连即判胜（服务端判定）",
    lastA?.status === 200 && lastA.data.finished === true && lastA.data.challenge.status === "finished"
    && lastA.data.challenge.winner === 1 && lastA.data.challenge.reason === "five"
    && lastA.data.challenge.win_line.length === 5
    && lastA.data.challenge.turn_deadline === 0 && lastA.data.challenge.finished_at > 0,
    JSON.stringify(lastA?.data?.challenge?.win_line || []));
  const afterEnd = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieB, body: { row: 0, col: 0 } });
  check("结束后的对局不能再走", afterEnd.status === 409, String(afterEnd.status));
  const endByB = await call(env, `/api/challenges/${cid}`, { cookie: cookieB });
  check("双方看到的终局一致", endByB.data.challenge.winner === 1 && endByB.data.challenge.reason === "five"
    && endByB.data.challenge.me.seat === 2);

  // 认输
  const c2 = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { opponentUid: "10000002" } });
  const cid2 = c2.data?.challenge?.id || "";
  await call(env, `/api/challenges/${cid2}/move`, { method: "POST", cookie: cookieA, body: { row: 0, col: 0 } });
  const resigned = await call(env, `/api/challenges/${cid2}/resign`, { method: "POST", cookie: cookieB });
  check("认输：认输方判负",
    resigned.status === 200 && resigned.data.challenge.status === "finished"
    && resigned.data.challenge.winner === 1 && resigned.data.challenge.reason === "resign");
  const resignAgain = await call(env, `/api/challenges/${cid2}/resign`, { method: "POST", cookie: cookieA });
  check("结束后不能重复认输", resignAgain.status === 409, String(resignAgain.status));

  // 棋盘下满 → 平局（合成局面：任何方向都最多两连，只剩最后一格）
  const full = fullBoardExcept(14, 14);
  check("合成局面里没有现成的五连", !hasFive(full.board));
  const drawRow = C.newChallengeRow({ id: "c" + "2".repeat(16), challengerUserId: "ua", opponentUserId: "ub", now: 1000 });
  drawRow.board_json = JSON.stringify(full.board);
  drawRow.moves_json = JSON.stringify(full.moves);
  drawRow.move_count = full.moves.length;
  drawRow.turn = 2;
  const drawRes = C.applyMove(drawRow, 2, 14, 14, 2000);
  check("棋盘下满（225 手）判平局",
    drawRes.ok && drawRes.finished && drawRes.reason === "draw" && drawRes.winner === 3
    && !hasFive(C.parseBoard(drawRow.board_json)) && drawRow.turn_deadline === 0);

  // 乐观写回：并发保护（异步对弈最容易撞车）
  const optDb = newDb();
  const optEnv = { DB: d1Shim(optDb) };
  const optRow = C.newChallengeRow({ id: "c" + "3".repeat(16), challengerUserId: "u1", opponentUserId: "u2", now: 1000 });
  await C.insertChallenge(optEnv.DB, optRow);
  const first = { ...optRow, move_count: 1, turn: 2, moves_json: "[[0,0,1]]", board_json: JSON.stringify(C.newBoard()) };
  check("用当前步数写回成功", (await C.saveChallenge(optEnv.DB, first, 0, 1)) === true);
  const second = { ...optRow, move_count: 2, turn: 1, moves_json: "[[0,0,1],[1,1,2]]" };
  check("同一手再写一次会被拒（同一手不会被落两次）",
    (await C.saveChallenge(optEnv.DB, second, 0, 1)) === false);
  check("步数对但轮次对不上也会被拒",
    (await C.saveChallenge(optEnv.DB, second, 1, 1)) === false);
  check("步数与轮次都对得上才写成功",
    (await C.saveChallenge(optEnv.DB, second, 1, 2)) === true);
  const fresh = C.newChallengeRow({ id: "c" + "3".repeat(16), challengerUserId: "u1", opponentUserId: "u2", now: 1000 });
  let dupKey = false;
  try { await C.insertChallenge(optEnv.DB, fresh); } catch (e) { dupKey = true; }
  check("主键唯一：同一个编号不能插两行", dupKey);

  // ===== 4) 超时与放弃：不能留下永久挂起的对局 =====
  const tDb = newDb();
  const tEnv = { DB: d1Shim(tDb) };
  const expired = [];
  for (let i = 0; i < 3; i++) {
    const row = C.newChallengeRow({
      id: "c" + String(i).repeat(16), challengerUserId: "u1", opponentUserId: "u2_" + i, now: 1000
    });
    row.turn = i === 2 ? 2 : 1;
    row.turn_deadline = 1000 + i;      // 早已过期
    await C.insertChallenge(tEnv.DB, row);
    expired.push(row);
  }
  const alive = C.newChallengeRow({ id: "c" + "9".repeat(16), challengerUserId: "u1", opponentUserId: "u2_alive", now: Date.now() });
  await C.insertChallenge(tEnv.DB, alive);
  const done = C.newChallengeRow({ id: "c" + "8".repeat(16), challengerUserId: "u1", opponentUserId: "u2_done", now: 1000 });
  done.status = "finished"; done.winner = 1; done.reason = "five"; done.turn_deadline = 0; done.finished_at = 1000;
  await C.insertChallenge(tEnv.DB, done);

  const swept2 = await C.sweepExpiredChallenges(tEnv.DB, 2000, 2);
  check("超时扫描有界：limit=2 时只结算 2 局", swept2.length === 2, String(swept2.length));
  const sweptAll = await C.sweepExpiredChallenges(tEnv.DB, 2000, 50);
  check("再扫一次把剩下的过期对局也结算掉", sweptAll.length === 1, String(sweptAll.length));
  const row0 = await C.loadChallenge(tEnv.DB, expired[0].id);
  const row2 = await C.loadChallenge(tEnv.DB, expired[2].id);
  check("超时判负：当前该走的一方判负",
    row0.status === "finished" && row0.reason === "timeout" && row0.winner === 2 && row0.turn_deadline === 0
    && row2.status === "finished" && row2.reason === "timeout" && row2.winner === 1);
  const stillAlive = await C.loadChallenge(tEnv.DB, alive.id);
  const stillDone = await C.loadChallenge(tEnv.DB, done.id);
  check("未过期与已结束的对局不受扫描影响",
    stillAlive.status === "active" && stillAlive.turn_deadline === alive.turn_deadline
    && stillDone.reason === "five" && stillDone.winner === 1);
  check("扫描幂等：已结算的对局不会被再判一次",
    (await C.sweepExpiredChallenges(tEnv.DB, 999999, 50)).length === 0);

  // 惰性判定
  const lazyRow = C.newChallengeRow({ id: "c" + "7".repeat(16), challengerUserId: "u1", opponentUserId: "u2", now: 1000 });
  await C.insertChallenge(tEnv.DB, lazyRow);
  check("未过期的对局惰性判定返回 null", (await C.settleIfExpired(tEnv.DB, lazyRow, 2000)) === null);
  const lazySettled = await C.settleIfExpired(tEnv.DB, lazyRow, 1000 + C.TURN_MS);
  check("过期的对局惰性判定立刻判负", !!lazySettled && lazySettled.status === "finished"
    && lazySettled.reason === "timeout" && lazySettled.winner === 2);

  // HTTP 层：过期的对局，走一步会被判负而不是落子
  const hDb = newDb();
  const hEnv = { DB: d1Shim(hDb) };
  const hA = seedUser(hDb, "ha", "10000021", "超时甲");
  const hB = seedUser(hDb, "hb", "10000022", "超时乙");
  const hRow = C.newChallengeRow({
    id: "c" + "a".repeat(16), challengerUserId: "ha", challengerName: "超时甲", challengerUid: "10000021",
    opponentUserId: "hb", opponentName: "超时乙", opponentUid: "10000022", now: 1000
  });
  await C.insertChallenge(hEnv.DB, hRow);
  const late = await call(hEnv, `/api/challenges/${hRow.id}/move`, { method: "POST", cookie: hA, body: { row: 7, col: 7 } });
  check("过期的对局走一步：先判负，不落子",
    late.status === 409 && late.data.challenge.status === "finished"
    && late.data.challenge.reason === "timeout"
    && late.data.challenge.winner === 2 && late.data.challenge.move_count === 0
    && late.data.challenge.board[7][7] === 0,
    String(late.status) + " " + JSON.stringify(late.data.error || ""));
  const lateRead = await call(hEnv, `/api/challenges/${hRow.id}`, { cookie: hB });
  check("对方读到的也是超时判负的终局",
    lateRead.data.challenge.status === "finished" && lateRead.data.challenge.reason === "timeout");

  // ===== 5) 权限与边界（HTTP 处理函数 + 内存库）=====
  const noAuth = await call(env, "/api/challenges");
  check("未登录不能看挑战书", noAuth.status === 401, String(noAuth.status));
  const noAuthMove = await call(env, `/api/challenges/${cid}/move`, { method: "POST", body: { row: 0, col: 0 } });
  check("未登录不能走一步", noAuthMove.status === 401, String(noAuthMove.status));
  const other = await call(env, `/api/challenges/${cid}`, { cookie: cookieC });
  check("第三方不能看别人的挑战书", other.status === 403, String(other.status));
  const otherMove = await call(env, `/api/challenges/${cid}/move`, { method: "POST", cookie: cookieC, body: { row: 0, col: 0 } });
  check("第三方不能走一步", otherMove.status === 403, String(otherMove.status));
  const badGame = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { game: "uno", opponentUid: "10000002" } });
  check("只支持五子棋（其它游戏明确拒绝，不假装支持）",
    badGame.status === 400 && /只支持五子棋/.test(badGame.data.error || ""), String(badGame.status));
  const badUid = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { opponentUid: "abc" } });
  check("UID 格式错被拒", badUid.status === 400, String(badUid.status));
  const ghost = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { opponentUid: "99999999" } });
  check("找不到的 UID 返回 404", ghost.status === 404, String(ghost.status));
  const self = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { opponentUid: "10000001" } });
  check("不能向自己发起", self.status === 400, String(self.status));
  const freshPair = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { opponentUid: "10000002" } });
  const dupPair = await call(env, "/api/challenges", { method: "POST", cookie: cookieA, body: { opponentUid: "10000002" } });
  check("同一对、同一款游戏只允许一局进行中",
    freshPair.status === 201 && dupPair.status === 409, `${freshPair.status}/${dupPair.status}`);
  const listA = await call(env, "/api/challenges", { cookie: cookieA });
  const listC = await call(env, "/api/challenges", { cookie: cookieC });
  check("列表只返回我参与的挑战书",
    listA.status === 200 && listA.data.challenges.length >= 2
    && listA.data.challenges.every((c) => c.me.seat === 1 || c.me.seat === 2)
    && listC.data.challenges.length === 0);
  check("列表不带棋盘（只给摘要）",
    listA.data.challenges.every((c) => !("board" in c) && "last_move" in c && "remaining_ms" in c));
  const limitList = await call(env, "/api/challenges?limit=1", { cookie: cookieA });
  check("列表条数夹到 1–30", limitList.data.challenges.length === 1 && limitList.data.limit === 1);
  const badId = await call(env, "/api/challenges/not-an-id", { cookie: cookieA });
  check("编号格式错返回 400", badId.status === 400, String(badId.status));
  const ghostId = await call(env, "/api/challenges/c" + "f".repeat(16), { cookie: cookieA });
  check("不存在的挑战书返回 404", ghostId.status === 404, String(ghostId.status));
  const badAction = await call(env, `/api/challenges/${cid}/chat`, { method: "POST", cookie: cookieA, body: {} });
  check("未知动作返回 404（挑战书没有聊天入口）", badAction.status === 404, String(badAction.status));
  const wrongMethod = await call(env, `/api/challenges/${cid}/move`, { cookie: cookieA });
  check("走一步只接受 POST", wrongMethod.status === 405, String(wrongMethod.status));
  const wrongMethod2 = await call(env, `/api/challenges/${cid}`, { method: "POST", cookie: cookieA, body: {} });
  check("详情只接受 GET", wrongMethod2.status === 405, String(wrongMethod2.status));
  const wrongMethod3 = await call(env, "/api/challenges", { method: "DELETE", cookie: cookieA });
  check("挑战书没有删除入口", wrongMethod3.status === 405, String(wrongMethod3.status));

  // 上限：一个人最多同时 3 局自己发起的挑战书
  const capDb = newDb();
  const capEnv = { DB: d1Shim(capDb) };
  const capA = seedUser(capDb, "ca", "10000031", "上限甲");
  seedUser(capDb, "cb", "10000032", "上限乙");
  seedUser(capDb, "cc", "10000033", "上限丙");
  seedUser(capDb, "cd", "10000034", "上限丁");
  seedUser(capDb, "ce", "10000035", "上限戊");
  let capStatuses = [];
  for (const uid of ["10000032", "10000033", "10000034", "10000035"]) {
    const r = await call(capEnv, "/api/challenges", { method: "POST", cookie: capA, body: { opponentUid: uid } });
    capStatuses.push(r.status);
  }
  check("自己发起的未完成挑战书最多 3 局",
    capStatuses.slice(0, 3).every((s) => s === 201) && capStatuses[3] === 429, capStatuses.join(","));

  // ===== 6) 独立存储与"DO 不承载状态"（静态）=====
  const writeTargets = [...challengesSrc.matchAll(/(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/gi)]
    .map((m) => m[1].toLowerCase());
  check("挑战书模块的写操作只针对 challenges 一张表",
    writeTargets.length > 0 && writeTargets.every((t) => t === "challenges"), writeTargets.join(","));
  check("挑战书模块不碰主积分 / 战绩 / 排行榜",
    !/game_stats|INSERT\s+INTO\s+games|rating|leaderboard/i.test(challengesSrc.replace(/\/\/.*$/gm, "")));
  const roomCore = read("worker/room-core.js");
  const notifyBody = roomCore.slice(roomCore.indexOf("async handleInternalNotify"),
    roomCore.indexOf("// ===== 通信 ====="));
  check("DO 的通知入口不写任何状态（不 setState、不 storage.put）",
    notifyBody.length > 0 && !/setState|storage\.put|storage\.delete/.test(notifyBody));
  check("四个房间的 fetch 都接了通知入口",
    roomCore.includes("async fetch(request)")
    && roomCore.includes("await this.handleInternalNotify(request)")
    && ["worker/game-room.js", "worker/go-room.js", "worker/uno-room.js", "worker/ludo-room.js"]
      .every((f) => {
        const s = read(f);
        return s.includes("extends RoomCore")
          && (!/async\s+fetch\s*\(/.test(s) || s.includes("await this.handleInternalNotify(request)"));
      }));
  check("挑战书路由挂在 worker/index.js",
    /import \{[^}]*handleChallenges[^}]*\} from "\.\/challenges\.js";/.test(read("worker/index.js"))
    && read("worker/index.js").includes("await handleChallenges(pathname, request, env)"));

  // ===== 7) 前端静态 =====
  const page = read("web/challenge.html");
  const front = read("web/challenge.js");
  const headers = read("web/_headers").replace(/\r\n/g, "\n");
  check("挑战书页面同源加载脚本、无内联脚本",
    page.includes('src="challenge.js?v=') && !/<script(?![^>]*\bsrc=)/i.test(page));
  check("前端不拼 HTML、不 eval、不引外部资源",
    !/innerHTML|document\.write|eval\(|https?:\/\//.test(front));
  check("_headers 给挑战书页面与脚本都配了头",
    headers.includes("/challenge\n  Cache-Control: no-cache")
    && /\/challenge\.js\n\s+Cache-Control: public, max-age=31536000, immutable/.test(headers));
  check("首页有挑战书入口", read("web/index.html").includes("challenge.html"));

  // ===== 8) 真实服务器：发起 → 对方走一步 → 状态同步 → 完成一局 =====
  const A = await registerAccount(unique("chA"), "挑战甲");
  const B = await registerAccount(unique("chB"), "应战乙");
  const Cc = await registerAccount(unique("chC"), "路人丙");
  const uidOf = async (cookie) => (await get("/api/me", { cookie })).data?.user?.uid || "";
  const uidA = await uidOf(A.cookie);
  const uidB = await uidOf(B.cookie);

  const mk = await post("/api/challenges", { game: "gomoku", opponentUid: uidB }, { cookie: A.cookie });
  const rid = mk.data?.challenge?.id || "";
  check("真实服务器：发起挑战书 201", mk.status === 201 && C.CHALLENGE_ID_RE.test(rid), String(mk.status));
  const listB0 = await get("/api/challenges", { cookie: B.cookie });
  check("真实服务器：对方列表里能看到这封挑战书",
    listB0.status === 200 && listB0.data.challenges.some((c) => c.id === rid && c.me.seat === 2));

  const step1 = await post(`/api/challenges/${rid}/move`, { row: 7, col: 7 }, { cookie: A.cookie });
  check("真实服务器：发起方走一步 200", step1.status === 200 && step1.data.challenge.turn === 2, String(step1.status));
  const sync = await get(`/api/challenges/${rid}`, { cookie: B.cookie });
  check("真实服务器：对方读到同一份棋盘与轮次（状态同步）",
    sync.status === 200 && sync.data.challenge.board[7][7] === 1
    && sync.data.challenge.turn === 2 && sync.data.challenge.me.is_turn === true);
  const wrongTurn = await post(`/api/challenges/${rid}/move`, { row: 0, col: 0 }, { cookie: A.cookie });
  check("真实服务器：不是你的回合被拒", wrongTurn.status === 409, String(wrongTurn.status));
  const outsider = await get(`/api/challenges/${rid}`, { cookie: Cc.cookie });
  check("真实服务器：第三方 403", outsider.status === 403, String(outsider.status));
  const anon = await get(`/api/challenges/${rid}`);
  check("真实服务器：未登录 401", anon.status === 401, String(anon.status));

  // 走完一局：黑棋（发起方）横五连
  const row5 = [[7, 7], [7, 8], [7, 9], [7, 10], [7, 11]];
  let finalA = null;
  for (let i = 1; i < 5; i++) {
    await post(`/api/challenges/${rid}/move`, { row: 12, col: i }, { cookie: B.cookie });
    finalA = await post(`/api/challenges/${rid}/move`, { row: row5[i][0], col: row5[i][1] }, { cookie: A.cookie });
  }
  const finA = await get(`/api/challenges/${rid}`, { cookie: A.cookie });
  const finB = await get(`/api/challenges/${rid}`, { cookie: B.cookie });
  check("真实服务器：完成一局（五连判胜，双方看到同一个结果）",
    finalA?.status === 200 && finalA.data.finished === true
    && finA.data.challenge.winner === 1 && finA.data.challenge.reason === "five"
    && finB.data.challenge.winner === 1 && finB.data.challenge.reason === "five"
    && finA.data.challenge.move_count === 9);

  // 认输（真实服务器）
  const mk2 = await post("/api/challenges", { opponentUid: uidB }, { cookie: A.cookie });
  const rid2 = mk2.data?.challenge?.id || "";
  await post(`/api/challenges/${rid2}/move`, { row: 3, col: 3 }, { cookie: A.cookie });
  const rs = await post(`/api/challenges/${rid2}/resign`, {}, { cookie: B.cookie });
  check("真实服务器：认输判负", rs.status === 200 && rs.data.challenge.winner === 1
    && rs.data.challenge.reason === "resign", String(rs.status));

  // 真实服务器（象棋）：发起 → 对方走一步 → 状态同步 → 完成一局
  const mkX = await post("/api/challenges", { game: "chess", opponentUid: uidB }, { cookie: A.cookie });
  const ridX = mkX.data?.challenge?.id || "";
  check("真实服务器：发起象棋挑战书 201", mkX.status === 201 && mkX.data.challenge.game === "chess", String(mkX.status));
  const xStep1 = await post(`/api/challenges/${ridX}/move`, { from: { r: 7, c: 7 }, to: { r: 7, c: 4 } }, { cookie: A.cookie });
  check("真实服务器：象棋发起方走一步 200（炮二平五）",
    xStep1.status === 200 && xStep1.data.challenge.turn === 2 && xStep1.data.challenge.move_count === 1, String(xStep1.status));
  const xSync = await get(`/api/challenges/${ridX}`, { cookie: B.cookie });
  check("真实服务器：对方读到同一份局面与轮次（状态同步）",
    xSync.status === 200 && xSync.data.challenge.turn === 2 && xSync.data.challenge.me.is_turn === true
    && !!xSync.data.challenge.board[7][4] && xSync.data.challenge.board[7][4].type === "C"
    && typeof xSync.data.challenge.fen === "string");
  const xIllegal = await post(`/api/challenges/${ridX}/move`, { from: { r: 0, c: 1 }, to: { r: 1, c: 3 } }, { cookie: B.cookie });
  check("真实服务器：蹩马腿被拒，局面不变",
    xIllegal.status === 400 && /不合规则/.test(xIllegal.data.error || "")
    && xIllegal.data.challenge.move_count === 1, String(xIllegal.status));
  const xStep2 = await post(`/api/challenges/${ridX}/move`, { from: { r: 0, c: 7 }, to: { r: 2, c: 6 } }, { cookie: B.cookie });
  check("真实服务器：应战方走一步 200（馬8进7）",
    xStep2.status === 200 && xStep2.data.challenge.turn === 1 && xStep2.data.challenge.move_count === 2, String(xStep2.status));
  const xResign = await post(`/api/challenges/${ridX}/resign`, {}, { cookie: A.cookie });
  const xEndA = await get(`/api/challenges/${ridX}`, { cookie: A.cookie });
  const xEndB = await get(`/api/challenges/${ridX}`, { cookie: B.cookie });
  check("真实服务器：完成一局（认输判负，双方看到同一个结果）",
    xResign.status === 200 && xResign.data.finished === true
    && xEndA.data.challenge.status === "finished" && xEndA.data.challenge.winner === 2
    && xEndA.data.challenge.reason === "resign"
    && xEndB.data.challenge.winner === 2 && xEndB.data.challenge.reason === "resign");

  // 主积分 / 排行榜零变化
  const profA = (await get(`/api/user/${uidA}`, { cookie: A.cookie })).data?.profile || {};
  const profB = (await get(`/api/user/${uidB}`, { cookie: B.cookie })).data?.profile || {};
  check("挑战书不写主积分与历史战绩",
    profA.wins === 0 && profA.losses === 0 && profA.draws === 0 && profA.rating === 1000
    && profB.wins === 0 && profB.losses === 0 && profB.draws === 0 && profB.rating === 1000,
    JSON.stringify({ a: [profA.wins, profA.losses, profA.draws, profA.rating], b: [profB.wins, profB.losses, profB.draws, profB.rating] }));
  const lb = await get("/api/leaderboard?game=gomoku");
  check("排行榜结构不含任何挑战书字段",
    Array.isArray(lb.data) && lb.data.every((r) => !("challenge" in r) && !("turn_deadline" in r)));

  // ===== 8b) 中国象棋挑战书：规则复用 / 状态机 / 超时（内存库）+ 走完一局 =====
  {
    const R = await import("../worker/chess-rules.js");
    const { RED, INIT_FEN } = R;
    const xDb = newDb();
    const xEnv = { DB: d1Shim(xDb) };
    const xA = seedUser(xDb, "xa", "10000051", "象棋甲");
    const xB = seedUser(xDb, "xb", "10000052", "象棋乙");
    const xC = seedUser(xDb, "xc", "10000053", "象棋丙");

    const made = await call(xEnv, "/api/challenges", { method: "POST", cookie: xA, body: { game: "chess", opponentUid: "10000052" } });
    const xid = made.data?.challenge?.id || "";
    const x0 = made.data?.challenge || {};
    check("象棋挑战书：发起成功、发起方执红先手、棋盘是初始局面",
      made.status === 201 && x0.game === "chess" && x0.turn === 1 && x0.move_count === 0
      && x0.me.seat === 1 && x0.me.is_turn === true
      && x0.board.length === 10 && x0.board[0].length === 9
      && R.boardToFen(x0.board, RED) === INIT_FEN
      && x0.turn_deadline === x0.turn_started_at + C.TURN_MS,
      JSON.stringify({ status: made.status, game: x0.game, turn: x0.turn }));
    check("象棋挑战书：对外字段带 fen，last_move 用 from/to，且不返回 user_id",
      typeof x0.fen === "string" && x0.last_move === null && !JSON.stringify(x0).includes("user_id"));

    const notMine = await call(xEnv, `/api/challenges/${xid}/move`, { method: "POST", cookie: xB, body: { from: { r: 0, c: 0 }, to: { r: 1, c: 0 } } });
    check("象棋：不是你的回合不能走", notMine.status === 409 && /还没轮到你/.test(notMine.data.error || ""), String(notMine.status));
    const badPos = await call(xEnv, `/api/challenges/${xid}/move`, { method: "POST", cookie: xA, body: { from: { r: 9, c: 1 }, to: { r: 12, c: 3 } } });
    check("象棋：越界坐标被拒", badPos.status === 400 && /坐标无效/.test(badPos.data.error || ""), String(badPos.status));
    const blocked = await call(xEnv, `/api/challenges/${xid}/move`, { method: "POST", cookie: xA, body: { from: { r: 9, c: 1 }, to: { r: 8, c: 3 } } });
    check("象棋：蹩马腿的走法被服务端拒绝（局面不变）",
      blocked.status === 400 && /不合规则/.test(blocked.data.error || "") && blocked.data.challenge.move_count === 0,
      String(blocked.status) + " " + JSON.stringify(blocked.data.error || ""));

    const mv1 = await call(xEnv, `/api/challenges/${xid}/move`, { method: "POST", cookie: xA, body: { from: { r: 7, c: 7 }, to: { r: 7, c: 4 } } });
    check("象棋：合法走法生效（炮二平五），轮次翻转并重新计时",
      mv1.status === 200 && mv1.data.challenge.turn === 2 && mv1.data.challenge.move_count === 1
      && !!mv1.data.challenge.board[7][4] && mv1.data.challenge.board[7][4].type === "C"
      && mv1.data.challenge.turn_deadline > x0.turn_deadline);
    const seenByB = await call(xEnv, `/api/challenges/${xid}`, { cookie: xB });
    check("象棋：对方读到的局面与写入一致（状态同步）",
      seenByB.status === 200 && !!seenByB.data.challenge.board[7][4]
      && seenByB.data.challenge.board[7][4].type === "C"
      && seenByB.data.challenge.turn === 2 && seenByB.data.challenge.me.seat === 2
      && seenByB.data.challenge.me.is_turn === true
      && JSON.stringify(seenByB.data.challenge.moves) === JSON.stringify([[7, 7, 7, 4, 1]])
      && seenByB.data.challenge.last_move.from.r === 7 && seenByB.data.challenge.last_move.to.c === 4,
      JSON.stringify(seenByB.data.challenge.moves || []));
    const outsider = await call(xEnv, `/api/challenges/${xid}`, { cookie: xC });
    check("象棋：第三方不能看别人的挑战书", outsider.status === 403, String(outsider.status));
    const otherGame = await call(xEnv, "/api/challenges", { method: "POST", cookie: xA, body: { game: "uno", opponentUid: "10000052" } });
    check("象棋：仍然只支持五子棋与中国象棋（其它游戏明确拒绝）",
      otherGame.status === 400 && /只支持五子棋/.test(otherGame.data.error || ""), String(otherGame.status));

    // 认输：应战方认输 → 发起方（红）胜；这一局就此结束，后面才能再发新的挑战书
    const resigned = await call(xEnv, `/api/challenges/${xid}/resign`, { method: "POST", cookie: xB });
    check("象棋：认输判负",
      resigned.status === 200 && resigned.data.challenge.status === "finished"
      && resigned.data.challenge.winner === 1 && resigned.data.challenge.reason === "resign");
    const resignAgain = await call(xEnv, `/api/challenges/${xid}/resign`, { method: "POST", cookie: xA });
    check("象棋：结束后不能重复认输", resignAgain.status === 409, String(resignAgain.status));

    // 走完一局：43 手配合局，第 43 手红方将死（与实时房间同一份判定）
    const made2 = await call(xEnv, "/api/challenges", { method: "POST", cookie: xA, body: { game: "chess", opponentUid: "10000052" } });
    const xid2 = made2.data?.challenge?.id || "";
    check("象棋：上一局结束后可以再发一封新的挑战书", made2.status === 201 && C.CHALLENGE_ID_RE.test(xid2), String(made2.status));
    const X_MATE = [
      [7, 1, 0, 1], [2, 1, 2, 6], [7, 7, 0, 7], [2, 7, 2, 8], [0, 1, 0, 3], [0, 4, 1, 4],
      [0, 3, 0, 0], [1, 4, 2, 4], [0, 0, 0, 5], [3, 4, 4, 4], [0, 5, 8, 5], [3, 0, 4, 0],
      [0, 7, 0, 2], [2, 6, 2, 7], [0, 2, 0, 8], [2, 7, 2, 6], [0, 8, 3, 8], [2, 8, 0, 8],
      [3, 8, 3, 2], [2, 6, 2, 8], [9, 0, 7, 0], [2, 8, 3, 8], [3, 2, 3, 8], [3, 6, 4, 6],
      [7, 0, 7, 3], [2, 4, 1, 4], [9, 8, 8, 8], [1, 4, 2, 4], [7, 3, 1, 3], [2, 4, 2, 5],
      [9, 1, 7, 2], [2, 5, 2, 4], [9, 7, 7, 6], [2, 4, 2, 5], [6, 2, 5, 2], [2, 5, 2, 4],
      [6, 6, 5, 6], [2, 4, 2, 5], [5, 6, 4, 6], [2, 5, 2, 4], [8, 8, 8, 7], [2, 4, 2, 5],
      [8, 7, 2, 7]
    ];
    let lastMove = null;
    let allOk = true;
    for (let i = 0; i < X_MATE.length; i++) {
      const [fr, fc, tr, tc] = X_MATE[i];
      const cookie = i % 2 === 0 ? xA : xB;
      const res = await call(xEnv, `/api/challenges/${xid2}/move`, {
        method: "POST", cookie, body: { from: { r: fr, c: fc }, to: { r: tr, c: tc } }
      });
      if (res.status !== 200) { allOk = false; break; }
      lastMove = res;
    }
    const endA = await call(xEnv, `/api/challenges/${xid2}`, { cookie: xA });
    const endB = await call(xEnv, `/api/challenges/${xid2}`, { cookie: xB });
    check("象棋：43 手走完一局，服务端判将死（红方胜），双方看到同一个结果",
      allOk && !!lastMove && lastMove.data.finished === true
      && endA.data.challenge.status === "finished" && endA.data.challenge.winner === 1
      && endA.data.challenge.reason === "checkmate" && endA.data.challenge.move_count === X_MATE.length
      && endB.data.challenge.winner === 1 && endB.data.challenge.reason === "checkmate"
      && endA.data.challenge.turn_deadline === 0 && endA.data.challenge.finished_at > 0,
      JSON.stringify({ allOk, status: endA.data.challenge.status, winner: endA.data.challenge.winner, reason: endA.data.challenge.reason }));
    const afterEnd = await call(xEnv, `/api/challenges/${xid2}/move`, { method: "POST", cookie: xB, body: { from: { r: 0, c: 0 }, to: { r: 1, c: 0 } } });
    check("象棋：结束后的对局不能再走", afterEnd.status === 409, String(afterEnd.status));

    // 三次重复局面：双方各走一步马出去再回来，8 手后初始局面第三次出现 → 判和
    const rep = await call(xEnv, "/api/challenges", { method: "POST", cookie: xA, body: { game: "chess", opponentUid: "10000052" } });
    const rid2 = rep.data?.challenge?.id || "";
    const REP = [
      [9, 1, 7, 2], [0, 1, 2, 2], [7, 2, 9, 1], [2, 2, 0, 1],
      [9, 1, 7, 2], [0, 1, 2, 2], [7, 2, 9, 1], [2, 2, 0, 1]
    ];
    let repLast = null;
    let repOk = true;
    for (let i = 0; i < REP.length; i++) {
      const [fr, fc, tr, tc] = REP[i];
      const res = await call(xEnv, `/api/challenges/${rid2}/move`, {
        method: "POST", cookie: i % 2 === 0 ? xA : xB, body: { from: { r: fr, c: fc }, to: { r: tr, c: tc } }
      });
      if (res.status !== 200) { repOk = false; break; }
      repLast = res;
    }
    check("象棋：同一局面第三次出现判和（重复局面由 moves 重放判定，不落库）",
      repOk && !!repLast && repLast.data.finished === true
      && repLast.data.challenge.winner === 3 && repLast.data.challenge.reason === "repetition",
      JSON.stringify({ repOk, winner: repLast?.data?.challenge?.winner, reason: repLast?.data?.challenge?.reason }));

    // 认输
    const rs1 = await call(xEnv, "/api/challenges", { method: "POST", cookie: xA, body: { game: "chess", opponentUid: "10000052" } });
    const rid3 = rs1.data?.challenge?.id || "";
    const rs2 = await call(xEnv, `/api/challenges/${rid3}/move`, { method: "POST", cookie: xA, body: { from: { r: 7, c: 7 }, to: { r: 7, c: 4 } } });
    check("象棋：第三封挑战书可以正常走子", rs2.status === 200 && rs2.data.challenge.move_count === 1, String(rs2.status));

    // 超时（象棋）：过期的对局走一步先判负，不落子
    const tDb = newDb();
    const tEnv = { DB: d1Shim(tDb) };
    const tA = seedUser(tDb, "ta", "10000061", "超时甲");
    const tB = seedUser(tDb, "tb", "10000062", "超时乙");
    const tRow = C.newChallengeRow({
      id: "c" + "b".repeat(16), game: "chess",
      challengerUserId: "ta", challengerName: "超时甲", challengerUid: "10000061",
      opponentUserId: "tb", opponentName: "超时乙", opponentUid: "10000062", now: 1000
    });
    await C.insertChallenge(tEnv.DB, tRow);
    const late = await call(tEnv, `/api/challenges/${tRow.id}/move`, {
      method: "POST", cookie: tA, body: { from: { r: 7, c: 7 }, to: { r: 7, c: 4 } }
    });
    check("象棋：过期的对局走一步先判负，不落子",
      late.status === 409 && late.data.challenge.status === "finished"
      && late.data.challenge.reason === "timeout" && late.data.challenge.winner === 2
      && late.data.challenge.move_count === 0
      && R.boardToFen(late.data.challenge.board, RED) === INIT_FEN,
      String(late.status) + " " + JSON.stringify(late.data.error || ""));
    const lateRead = await call(tEnv, `/api/challenges/${tRow.id}`, { cookie: tB });
    check("象棋：对方读到的也是超时判负的终局",
      lateRead.data.challenge.status === "finished" && lateRead.data.challenge.reason === "timeout");
    const swept = await C.sweepExpiredChallenges(tEnv.DB, 1000 + C.TURN_MS + 1, 10);
    check("象棋：超时扫描对已结算的对局幂等（不会重复结算）", swept.length === 0, String(swept.length));

    // 挑战书（象棋）同样不写主积分与历史战绩
    const writeTargets2 = [...challengesSrc.matchAll(/(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+([a-z_]+)/gi)]
      .map((m) => m[1].toLowerCase());
    check("象棋接入后写操作仍然只针对 challenges 一张表",
      writeTargets2.length > 0 && writeTargets2.every((t) => t === "challenges"), writeTargets2.join(","));
  }

  // ===== 9) WS 只做在线通知 =====
  const mk3 = await post("/api/challenges", { opponentUid: uidB }, { cookie: A.cookie });
  const rid3 = mk3.data?.challenge?.id || "";
  const room = await createRoom(A.cookie);
  const wa = await connect(A.cookie, room);
  await wait(150);
  const wb = await connect(B.cookie, room);
  await wait(500);
  const before = wb.msgs.filter((m) => m.type === "challengeUpdate").length;
  const notified = await post(`/api/challenges/${rid3}/move`, { row: 7, col: 7 }, { cookie: A.cookie });
  await wait(600);
  const got = wb.msgs.filter((m) => m.type === "challengeUpdate");
  check("对手走一步 → 对方在线连接收到 challengeUpdate 通知",
    notified.status === 200 && got.length === before + 1
    && got[got.length - 1].challengeId === rid3 && got[got.length - 1].kind === "move",
    JSON.stringify(got[got.length - 1] || {}));
  check("通知只发给对方（走棋的人自己收不到）",
    wa.msgs.filter((m) => m.type === "challengeUpdate").length === 0);
  const roomState = last(wb, "state") || {};
  const notifyMsg = got[got.length - 1] || {};
  check("通知不承载对局状态（房间状态与通知里都没有棋盘 / 轮次 / 时限）",
    !("challenges" in roomState) && !("challenge" in roomState)
    && !JSON.stringify(roomState).includes("turn_deadline")
    && !("board" in notifyMsg) && !("moves" in notifyMsg) && !("turn" in notifyMsg)
    && !("turn_deadline" in notifyMsg) && notifyMsg.type === "challengeUpdate");
  closeAll([wa, wb]);
  await wait(400);
  const afterClose = await get(`/api/challenges/${rid3}`, { cookie: B.cookie });
  check("房间连接断开后挑战书状态仍完整（对局数据在 D1，不依赖 DO）",
    afterClose.status === 200 && afterClose.data.challenge.board[7][7] === 1
    && afterClose.data.challenge.move_count === 1 && afterClose.data.challenge.turn === 2);

  // ===== 10) cron 兜底：全站没人访问时也不留永久挂起的对局 =====
  {
    const IDX = await import("../worker/index.js");
    const wranglerNoComments = read("wrangler.jsonc").replace(/\/\/.*$/gm, "");
    const indexSrc = read("worker/index.js");
    check("wrangler.jsonc 配了 cron 触发器（每 15 分钟一次）",
      /"triggers"\s*:\s*\{[\s\S]*?"crons"\s*:\s*\[\s*"\*\/15 \* \* \* \*"\s*\]/.test(wranglerNoComments),
      wranglerNoComments.slice(0, 200));
    check("worker/index.js 同时导出 fetch 与 scheduled（cron 不影响请求路由）",
      typeof IDX.default.fetch === "function" && typeof IDX.default.scheduled === "function");
    check("cron 复用 challenges.js 的有界扫描与同一套超时判负（不另写一套判定）",
      indexSrc.includes("sweepExpiredChallenges(db, now, SWEEP_LIMIT)")
      && !/applyTimeout|isExpired|function\s+checkWinner/.test(indexSrc));
    const scheduledBody = indexSrc.slice(indexSrc.indexOf("async scheduled("), indexSrc.indexOf("async function sweepExpiredForCron"));
    check("scheduled 只做扫描与通知，不碰任何请求路由",
      scheduledBody.length > 0 && !/handleRequest|handleChallenges|env\.ASSETS/.test(scheduledBody));

    // 直接调 scheduled：过期的判负、未过期与已结束的不受影响
    const cDb = newDb();
    const cEnv = { DB: d1Shim(cDb) };
    const expiredRows = [];
    for (let i = 0; i < 3; i++) {
      const row = C.newChallengeRow({
        id: C.newChallengeId(), challengerUserId: "cu1", challengerName: "定时甲",
        challengerUid: "10000041", opponentUserId: "cu2_" + i, opponentName: "定时乙",
        opponentUid: "10000042", now: 1000
      });
      row.turn = i === 2 ? 2 : 1;
      row.turn_deadline = 1000;                 // 早已过期
      await C.insertChallenge(cEnv.DB, row);
      expiredRows.push(row);
    }
    const aliveRow = C.newChallengeRow({
      id: C.newChallengeId(), challengerUserId: "cu1", opponentUserId: "cu2_alive", now: Date.now()
    });
    await C.insertChallenge(cEnv.DB, aliveRow);
    const doneRow = C.newChallengeRow({
      id: C.newChallengeId(), challengerUserId: "cu1", opponentUserId: "cu2", now: 1000
    });
    doneRow.status = "finished"; doneRow.winner = 1; doneRow.reason = "five";
    doneRow.turn_deadline = 0; doneRow.finished_at = Date.now();   // 保留期内的已结束对局
    await C.insertChallenge(cEnv.DB, doneRow);
    // 超过 30 天保留期的已结束对局：应被 cron 清理
    const oldRow = C.newChallengeRow({
      id: C.newChallengeId(), challengerUserId: "cu1", opponentUserId: "cu2", now: 1000
    });
    oldRow.status = "finished"; oldRow.winner = 1; oldRow.reason = "five";
    oldRow.turn_deadline = 0;
    oldRow.finished_at = Date.now() - 40 * 86400000;
    await C.insertChallenge(cEnv.DB, oldRow);

    let job = null;
    await IDX.default.scheduled({ cron: "*/15 * * * *" }, cEnv, { waitUntil: (p) => { job = p; } });
    check("scheduled 把扫描交给 ctx.waitUntil（不阻塞）", !!job);
    await job;

    const e0 = await C.loadChallenge(cEnv.DB, expiredRows[0].id);
    const e2 = await C.loadChallenge(cEnv.DB, expiredRows[2].id);
    check("cron 兜底：过期的挑战书被置为 finished，reason 是 timeout，胜者是对方",
      e0.status === "finished" && e0.reason === "timeout" && e0.winner === 2 && e0.turn_deadline === 0
      && e2.status === "finished" && e2.reason === "timeout" && e2.winner === 1,
      `${e0.status}/${e0.reason}/${e0.winner} ${e2.status}/${e2.reason}/${e2.winner}`);
    const stillAlive = await C.loadChallenge(cEnv.DB, aliveRow.id);
    const stillDone = await C.loadChallenge(cEnv.DB, doneRow.id);
    check("cron 兜底：未过期与保留期内的已结束对局不受影响",
      stillAlive.status === "active" && Number(stillAlive.turn_deadline) === Number(aliveRow.turn_deadline)
      && stillDone.reason === "five" && stillDone.winner === 1);
    const oldLeft = Number(cDb.prepare("SELECT COUNT(*) AS n FROM challenges WHERE id = ?").get(oldRow.id).n);
    check("cron 保留期清理：超过 30 天的已结束对局被删除", oldLeft === 0, String(oldLeft));
    const beforeAt = e0.finished_at;
    await IDX.default.scheduled({ cron: "*/15 * * * *" }, cEnv, null);
    const e0again = await C.loadChallenge(cEnv.DB, expiredRows[0].id);
    check("cron 兜底幂等：再跑一次不会重复结算", e0again.finished_at === beforeAt && e0again.reason === "timeout");

    // 有界：一次 cron 最多结算 SWEEP_LIMIT 局，不会全表扫
    const bDb = newDb();
    const bEnv = { DB: d1Shim(bDb) };
    const many = C.SWEEP_LIMIT + 5;
    for (let i = 0; i < many; i++) {
      const row = C.newChallengeRow({
        id: C.newChallengeId(), challengerUserId: "bu1", opponentUserId: "bu2_" + i, now: 1000
      });
      row.turn_deadline = 1000;
      await C.insertChallenge(bEnv.DB, row);
    }
    let job2 = null;
    await IDX.default.scheduled({ cron: "*/15 * * * *" }, bEnv, { waitUntil: (p) => { job2 = p; } });
    await job2;
    const settledN = Number(bDb.prepare("SELECT COUNT(*) AS n FROM challenges WHERE status = 'finished'").get().n);
    const activeN = Number(bDb.prepare("SELECT COUNT(*) AS n FROM challenges WHERE status = 'active'").get().n);
    check("cron 扫描有上限：一次最多结算 SWEEP_LIMIT 局，剩下的留待下一轮",
      settledN === C.SWEEP_LIMIT && activeN === many - C.SWEEP_LIMIT,
      `finished=${settledN} active=${activeN} limit=${C.SWEEP_LIMIT}`);
  }
}
