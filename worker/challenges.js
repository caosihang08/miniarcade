// T5 异步对弈（挑战书）：发起一局挑战书，对方不在线也能在方便时走一步。
//
// 铁律：
//  - 对局状态（棋盘 / 走子序列 / 轮次 / 时间戳）**全部存 D1 的 challenges 表**，
//    不复用实时房间的 DO 对局状态机 —— DO 休眠不会丢状态。
//  - WebSocket 只做"有对手走了一步"的在线通知：通知由现有房间 DO 转发（room-core.js 的
//    handleInternalNotify），DO 不承载任何挑战书状态；对方不在线时页面自己轮询。
//  - 胜负只由服务端判定：五子棋判定**只读复用** worker/game-room.js 的 checkWinner，
//    不另写一套规则；平局 / 认输 / 超时也都在这里判定。前端不上报任何结果。
//  - 与主积分、主排行榜、历史战绩、成就、胜率、周赛表完全独立：只写 challenges 一张表，
//    绝不写 game_stats、绝不影响 rating、绝不改 games 表。
//  - 不能留下永久挂起的对局：每一步都有 turn_deadline；任何 /api/challenges* 请求都会先做
//    一次有界全局超时扫描（sweepExpiredChallenges），详情 / 走一步 / 认输再各自惰性判一次。
import { getCurrentUser } from "./auth.js";
import { json } from "./http.js";
import { readJsonLimited } from "./security.js";
import { isBotPid } from "./ai-bot.js";
import { judgeSocialAchievements } from "./achievements.js";
import { liveRoomOf, roomStubFor } from "./room-db.js";
import { checkWinner, GOMOKU_SIZE } from "./game-room.js";
// 象棋：走子合法性 / 终局判定只读复用 worker/chess-rules.js（纯函数模块），不另写一套规则
import {
  INIT_FEN, RED, BLACK, ROWS, COLS,
  fenToBoard, boardToFen, findLegalMove, inCheck, outcome, notation,
  positionEntry, repetitionVerdict,
  applyMove as applyChessBoardMove, other as otherChessSide
} from "./chess-rules.js";

// ===== 规则常量 =====
export const CHALLENGE_GAMES = ["gomoku", "chess"];
const GAME_LABEL = { gomoku: "五子棋", chess: "中国象棋" };

// 每一步的时限：72 小时。超时即判当前该走的一方负（服务端判定）。
export const TURN_MS = 72 * 60 * 60 * 1000;
export const MAX_ACTIVE_AS_CHALLENGER = 3;   // 一个人最多同时挂着 3 局自己发起的挑战书
export const MAX_ACTIVE_AS_OPPONENT = 20;    // 一个人最多同时收到 20 局未完成的挑战书（防刷）
export const SWEEP_LIMIT = 50;               // 每次请求最多结算多少局已过期的挑战书（有界，不全表扫）
export const CHALLENGE_RETENTION_DAYS = 30;  // 已结束的挑战书保留天数
export const PRUNE_LIMIT = 200;              // 每次 cron 最多删除多少行（有界，避免长事务）
export const LIST_LIMIT = 30;
export const LIVE_TTL_MS = 2 * 60 * 60 * 1000;
export const UID_RE = /^\d{6,12}$/;
export const CHALLENGE_ID_RE = /^c[0-9a-f]{16}$/;

export const CHALLENGE_NOTE = "挑战书的对局状态存在服务端（与主积分、排行榜、历史战绩完全独立）；" +
  "每一步有 72 小时时限，超时自动判负。";

const COLUMNS = `id, game, challenger_user_id, challenger_name, challenger_uid,
  opponent_user_id, opponent_name, opponent_uid, status, board_json, moves_json,
  move_count, turn, winner, reason, win_line_json, turn_started_at, turn_deadline,
  created_at, updated_at, finished_at`;

export const CHALLENGE_INSERT_SQL = `INSERT INTO challenges (${COLUMNS})
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

// 乐观写回：只有"这一步还是我以为的那一步"时才生效。
// 异步对弈两边的请求可能隔了很久、也可能同时到，必须防住"同一手落两次"和"结算两次"。
export const CHALLENGE_UPDATE_SQL = `UPDATE challenges SET
  status = ?, board_json = ?, moves_json = ?, move_count = ?, turn = ?, winner = ?, reason = ?,
  win_line_json = ?, turn_started_at = ?, turn_deadline = ?, updated_at = ?, finished_at = ?
  WHERE id = ? AND status = 'active' AND move_count = ? AND turn = ?`;

export const SWEEP_SELECT_SQL = `SELECT ${COLUMNS} FROM challenges
  WHERE status = 'active' AND turn_deadline > 0 AND turn_deadline <= ?
  ORDER BY turn_deadline ASC LIMIT ?`;

// ===== 棋盘 / 走子序列（与 game-room.js 同一尺寸、同一格子取值）=====
export function newBoard() {
  return Array.from({ length: GOMOKU_SIZE }, () => new Array(GOMOKU_SIZE).fill(0));
}

export function parseBoard(raw, game = "gomoku") {
  let v;
  try { v = typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return null; }
  if (game === "chess") {
    if (!Array.isArray(v) || v.length !== ROWS) return null;
    for (const row of v) {
      if (!Array.isArray(row) || row.length !== COLS) return null;
      for (const cell of row) {
        if (cell === null) continue;
        if (!cell || typeof cell !== "object") return null;
        if (typeof cell.type !== "string" || (cell.side !== RED && cell.side !== BLACK)) return null;
      }
    }
    return v;
  }
  if (!Array.isArray(v) || v.length !== GOMOKU_SIZE) return null;
  for (const row of v) {
    if (!Array.isArray(row) || row.length !== GOMOKU_SIZE) return null;
    for (const cell of row) if (cell !== 0 && cell !== 1 && cell !== 2) return null;
  }
  return v;
}

// 走子序列：五子棋 [行, 列, 座位]；象棋 [起点行, 起点列, 终点行, 终点列, 座位]
export function parseMoves(raw, game = "gomoku") {
  let v;
  try { v = typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return []; }
  if (!Array.isArray(v)) return [];
  if (game === "chess") {
    return v.filter((m) => Array.isArray(m) && m.length >= 5
      && Number.isInteger(m[0]) && Number.isInteger(m[1])
      && Number.isInteger(m[2]) && Number.isInteger(m[3]) && (m[4] === 1 || m[4] === 2));
  }
  return v.filter((m) => Array.isArray(m) && m.length >= 3
    && Number.isInteger(m[0]) && Number.isInteger(m[1]) && (m[2] === 1 || m[2] === 2));
}

// 我在这局里是几号位：1 = 发起方（黑）2 = 应战方（白）0 = 无关的人
export function seatOf(row, userId) {
  const uid = String(userId || "");
  if (!uid || !row) return 0;
  if (String(row.challenger_user_id) === uid) return 1;
  if (String(row.opponent_user_id) === uid) return 2;
  return 0;
}

function otherSeat(seat) {
  return seat === 1 ? 2 : 1;
}

function otherUserId(row, seat) {
  return String(seat === 1 ? row.opponent_user_id : row.challenger_user_id);
}

export function newChallengeId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return "c" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newChallengeRow(info) {
  const now = Number(info.now) || Date.now();
  const game = info.game === "chess" ? "chess" : "gomoku";
  return {
    id: String(info.id),
    game,
    challenger_user_id: String(info.challengerUserId),
    challenger_name: String(info.challengerName || "").slice(0, 12),
    challenger_uid: String(info.challengerUid || ""),
    opponent_user_id: String(info.opponentUserId),
    opponent_name: String(info.opponentName || "").slice(0, 12),
    opponent_uid: String(info.opponentUid || ""),
    status: "active",
    board_json: JSON.stringify(game === "chess" ? fenToBoard(INIT_FEN) : newBoard()),
    moves_json: "[]",
    move_count: 0,
    turn: 1,                       // 发起方先走（五子棋执黑 / 象棋执红）
    winner: 0,
    reason: "",
    win_line_json: "[]",
    turn_started_at: now,
    turn_deadline: now + TURN_MS,
    created_at: now,
    updated_at: now,
    finished_at: 0
  };
}

export function isExpired(row, now = Date.now()) {
  return !!row && String(row.status) === "active"
    && Number(row.turn_deadline) > 0 && Number(row.turn_deadline) <= now;
}

function finish(row, winner, reason, now, winLine = []) {
  row.status = "finished";
  row.winner = winner;
  row.reason = reason;
  row.win_line_json = JSON.stringify(winLine);
  row.turn_started_at = 0;
  row.turn_deadline = 0;
  row.updated_at = now;
  row.finished_at = now;
}

// 走一步：直接改传入的 row（调用方负责落库）。判定只读复用 game-room.js 的 checkWinner。
export function applyMove(row, seat, r, c, now = Date.now()) {
  if (!row || String(row.status) !== "active") {
    return { ok: false, error: "这局挑战书已经结束", status: 409 };
  }
  if (seat !== 1 && seat !== 2) return { ok: false, error: "只能操作自己参与的挑战书", status: 403 };
  if (Number(row.turn) !== seat) return { ok: false, error: "还没轮到你", status: 409 };
  if (!Number.isInteger(r) || !Number.isInteger(c)
    || r < 0 || r >= GOMOKU_SIZE || c < 0 || c >= GOMOKU_SIZE) {
    return { ok: false, error: "落子位置无效", status: 400 };
  }
  const board = parseBoard(row.board_json);
  if (!board) return { ok: false, error: "棋盘数据异常", status: 500 };
  if (board[r][c] !== 0) return { ok: false, error: "这里已经有棋子了", status: 400 };

  board[r][c] = seat;
  const moves = parseMoves(row.moves_json);
  moves.push([r, c, seat]);
  row.board_json = JSON.stringify(board);
  row.moves_json = JSON.stringify(moves);
  row.move_count = moves.length;
  row.updated_at = now;

  const line = checkWinner(board, r, c, seat);   // 只读复用实时房间的同一份判定
  if (line) {
    finish(row, seat, "five", now, line);
    return { ok: true, finished: true, winner: seat, reason: "five", line };
  }
  if (moves.length >= GOMOKU_SIZE * GOMOKU_SIZE) {
    finish(row, 3, "draw", now, []);
    return { ok: true, finished: true, winner: 3, reason: "draw", line: [] };
  }
  row.turn = otherSeat(seat);
  row.turn_started_at = now;
  row.turn_deadline = now + TURN_MS;
  return { ok: true, finished: false, winner: 0, reason: "", line: [] };
}

// ===== 象棋：走一步（判定只读复用 worker/chess-rules.js）=====
// 座位 1 = 发起方执红（先手）、座位 2 = 应战方执黑。
// 局面记录（重复局面 / 长将判定用）不落库：由 moves_json 从初始局面重放得到（纯函数、确定性）。
function validCoord(p) {
  return !!p && Number.isInteger(p.r) && Number.isInteger(p.c)
    && p.r >= 0 && p.r < ROWS && p.c >= 0 && p.c < COLS;
}

export function chessPositions(moves) {
  let board = fenToBoard(INIT_FEN);
  let side = RED;
  const history = [positionEntry(board, side)];
  for (const m of moves) {
    const mv = findLegalMove(board, side, { r: m[0], c: m[1] }, { r: m[2], c: m[3] });
    if (!mv) break;
    board = applyChessBoardMove(board, mv);
    side = otherChessSide(side);
    history.push(positionEntry(board, side));
  }
  return history;
}

export function applyChessMove(row, seat, from, to, now = Date.now()) {
  if (!row || String(row.status) !== "active") {
    return { ok: false, error: "这局挑战书已经结束", status: 409 };
  }
  if (seat !== 1 && seat !== 2) return { ok: false, error: "只能操作自己参与的挑战书", status: 403 };
  if (Number(row.turn) !== seat) return { ok: false, error: "还没轮到你", status: 409 };
  if (!validCoord(from) || !validCoord(to)) return { ok: false, error: "走法坐标无效", status: 400 };
  const board = parseBoard(row.board_json, "chess");
  if (!board) return { ok: false, error: "棋盘数据异常", status: 500 };
  const side = seat === 1 ? RED : BLACK;
  const move = findLegalMove(board, side, from, to);   // 服务端校验：非法走法与送将都被拒绝
  if (!move) return { ok: false, error: "这一步不合规则（不能送将，也不能走被蹩住的路）", status: 400 };

  const note = notation(board, move);
  const next = applyChessBoardMove(board, move);
  const nextSide = otherChessSide(side);
  const check = inCheck(next, nextSide);
  const moves = parseMoves(row.moves_json, "chess");
  moves.push([from.r, from.c, to.r, to.c, seat]);
  row.board_json = JSON.stringify(next);
  row.moves_json = JSON.stringify(moves);
  row.move_count = moves.length;
  row.updated_at = now;

  const oc = outcome(next, nextSide);
  if (oc.over) {
    const win = oc.winner === RED ? 1 : 2;
    finish(row, win, oc.reason, now, []);
    return { ok: true, finished: true, winner: win, reason: oc.reason, notation: note, check };
  }
  const rv = repetitionVerdict(chessPositions(moves));
  if (rv.repeated) {
    if (rv.verdict === "loss") {
      const win = rv.loser === RED ? 2 : 1;
      finish(row, win, "perpetual_check", now, []);
      return { ok: true, finished: true, winner: win, reason: "perpetual_check", notation: note, check };
    }
    finish(row, 3, "repetition", now, []);
    return { ok: true, finished: true, winner: 3, reason: "repetition", notation: note, check };
  }
  row.turn = otherSeat(seat);
  row.turn_started_at = now;
  row.turn_deadline = now + TURN_MS;
  return { ok: true, finished: false, winner: 0, reason: "", notation: note, check };
}

// 认输：认输方判负
export function applyResign(row, seat, now = Date.now()) {
  if (!row || String(row.status) !== "active") {
    return { ok: false, error: "这局挑战书已经结束", status: 409 };
  }
  if (seat !== 1 && seat !== 2) return { ok: false, error: "只能操作自己参与的挑战书", status: 403 };
  finish(row, otherSeat(seat), "resign", now, []);
  return { ok: true, finished: true, winner: otherSeat(seat), reason: "resign" };
}

// 超时：当前该走的一方判负
export function applyTimeout(row, now = Date.now()) {
  if (!row || String(row.status) !== "active") return false;
  const loser = Number(row.turn) === 2 ? 2 : 1;
  finish(row, otherSeat(loser), "timeout", now, []);
  return true;
}

// ===== D1 读写（只碰 challenges 一张表）=====
function changesOf(res) {
  if (!res) return 0;
  if (res.meta && res.meta.changes != null) return Number(res.meta.changes) || 0;
  if (res.changes != null) return Number(res.changes) || 0;
  return 0;
}

export async function insertChallenge(db, row) {
  await db.prepare(CHALLENGE_INSERT_SQL).bind(
    row.id, row.game, row.challenger_user_id, row.challenger_name, row.challenger_uid,
    row.opponent_user_id, row.opponent_name, row.opponent_uid, row.status,
    row.board_json, row.moves_json, row.move_count, row.turn, row.winner, row.reason,
    row.win_line_json, row.turn_started_at, row.turn_deadline,
    row.created_at, row.updated_at, row.finished_at
  ).run();
  return true;
}

export async function loadChallenge(db, id) {
  return await db.prepare(`SELECT ${COLUMNS} FROM challenges WHERE id = ?`).bind(String(id)).first();
}

// 乐观写回：返回 false 表示这一步已经被别人改过（调用方应让客户端刷新）
export async function saveChallenge(db, row, expectedMoveCount, expectedTurn) {
  const res = await db.prepare(CHALLENGE_UPDATE_SQL).bind(
    row.status, row.board_json, row.moves_json, row.move_count, row.turn, row.winner, row.reason,
    row.win_line_json, row.turn_started_at, row.turn_deadline, row.updated_at, row.finished_at,
    row.id, Number(expectedMoveCount) || 0, Number(expectedTurn) || 1
  ).run();
  return changesOf(res) === 1;
}

// 有界全局超时扫描：把已经过期、但两人都没来读过的对局批量判负（1 次 batch 取代最多 50 次串行往返）
export async function sweepExpiredChallenges(db, now = Date.now(), limit = SWEEP_LIMIT) {
  const settled = [];
  if (!db) return settled;
  const { results } = await db.prepare(SWEEP_SELECT_SQL)
    .bind(now, Math.max(1, Math.trunc(Number(limit) || SWEEP_LIMIT))).all();
  const candidates = [];
  const stmts = [];
  for (const raw of results || []) {
    const row = { ...raw };
    const expectedMoveCount = Number(row.move_count) || 0;
    const expectedTurn = Number(row.turn) || 1;
    if (!applyTimeout(row, now)) continue;
    candidates.push(row);
    stmts.push(db.prepare(CHALLENGE_UPDATE_SQL).bind(
      row.status, row.board_json, row.moves_json, row.move_count, row.turn, row.winner, row.reason,
      row.win_line_json, row.turn_started_at, row.turn_deadline, row.updated_at, row.finished_at,
      row.id, expectedMoveCount, expectedTurn
    ));
  }
  if (!stmts.length) return settled;
  if (typeof db.batch === "function") {
    const resList = await db.batch(stmts);
    for (let i = 0; i < candidates.length; i++) {
      if (changesOf(resList[i]) === 1) settled.push(candidates[i]);
    }
  } else {
    for (let i = 0; i < candidates.length; i++) {
      if (changesOf(await stmts[i].run()) === 1) settled.push(candidates[i]);
    }
  }
  return settled;
}

// 保留期清理：已结束的对局只保留最近 30 天，有界删除，避免 challenges 表无限增长。
// 用等值条件 status = 'finished' 命中 idx_challenges_finished(status, finished_at) 复合索引。
export async function pruneFinishedChallenges(db, now = Date.now(), days = CHALLENGE_RETENTION_DAYS, limit = PRUNE_LIMIT) {
  if (!db) return 0;
  const span = Math.max(1, Number(days) || CHALLENGE_RETENTION_DAYS) * 86400000;
  const cutoff = now - span;
  const res = await db.prepare(
    `DELETE FROM challenges WHERE rowid IN (
       SELECT rowid FROM challenges
       WHERE status = 'finished' AND finished_at > 0 AND finished_at < ?
       LIMIT ?
     )`
  ).bind(cutoff, Math.max(1, Math.trunc(Number(limit) || PRUNE_LIMIT))).run();
  return Number(res?.meta?.changes ?? res?.changes ?? 0) || 0;
}
// 惰性判定：这一行已经过期就立刻判负；返回结算后的权威行（没过期返回 null）
export async function settleIfExpired(db, row, now = Date.now()) {
  if (!db || !isExpired(row, now)) return null;
  const expectedMoveCount = Number(row.move_count) || 0;
  const expectedTurn = Number(row.turn) || 1;
  if (!applyTimeout(row, now)) return null;
  const saved = await saveChallenge(db, row, expectedMoveCount, expectedTurn);
  return saved ? row : null;
}

// ===== 在线通知：只把一条已经算好的通知交给现有房间 DO 转发，不承载对局状态 =====
export async function notifyChallenge(env, userIds, message) {
  const ids = [...new Set((userIds || []).map((x) => String(x || "")).filter(Boolean))];
  let sent = 0;
  for (const userId of ids) {
    try {
      const live = await liveRoomOf(env, userId, LIVE_TTL_MS, { publicOnly: false });
      if (!live) continue;                       // 对方不在线：页面自己轮询
      const stub = roomStubFor(env, live.game, live.room);
      if (!stub) continue;
      const res = await stub.fetch(new Request("https://challenge.internal/notify", {
        method: "POST",
        headers: { "X-Internal-Notify": "1", "Content-Type": "application/json" },
        body: JSON.stringify({ userId, message: { type: "challengeUpdate", ...message } })
      }));
      if (res && res.ok) {
        const data = await res.json().catch(() => ({}));
        sent += Number(data && data.sent) || 0;
      }
    } catch (e) {
      console.error("[challenges] 在线通知失败", userId, (e && e.message) || e);
    }
  }
  return sent;
}

// ===== 对外状态字段（不返回 user_id，与排行榜 / 周榜一致只给昵称 + UID）=====
export function publicChallenge(row, viewerUserId, now = Date.now(), full = true) {
  const seat = seatOf(row, viewerUserId);
  const game = String(row.game || "gomoku");
  const isChess = game === "chess";
  const moves = parseMoves(row.moves_json, game);
  const lastMove = moves.length ? moves[moves.length - 1] : null;
  const active = String(row.status) === "active";
  const deadline = Number(row.turn_deadline) || 0;
  const base = {
    id: String(row.id),
    game,
    gameLabel: GAME_LABEL[game] || game,
    status: String(row.status || "active"),
    turn: Number(row.turn) || 1,
    move_count: Number(row.move_count) || 0,
    winner: Number(row.winner) || 0,
    reason: String(row.reason || ""),
    challenger: { name: String(row.challenger_name || ""), uid: String(row.challenger_uid || "") },
    opponent: { name: String(row.opponent_name || ""), uid: String(row.opponent_uid || "") },
    me: { seat, is_turn: seat > 0 && active && Number(row.turn) === seat },
    last_move: lastMove
      ? (isChess
        ? { from: { r: lastMove[0], c: lastMove[1] }, to: { r: lastMove[2], c: lastMove[3] }, seat: lastMove[4] }
        : { row: lastMove[0], col: lastMove[1], seat: lastMove[2] })
      : null,
    turn_started_at: Number(row.turn_started_at) || 0,
    turn_deadline: deadline,
    remaining_ms: active ? Math.max(0, deadline - now) : 0,
    created_at: Number(row.created_at) || 0,
    updated_at: Number(row.updated_at) || 0,
    finished_at: Number(row.finished_at) || 0,
    server_time: now
  };
  if (!full) return base;
  let winLine = [];
  try {
    const v = JSON.parse(row.win_line_json || "[]");
    if (Array.isArray(v)) winLine = v;
  } catch (e) { /* 坏数据按空数组 */ }
  const board = parseBoard(row.board_json, game) || (isChess ? fenToBoard(INIT_FEN) : newBoard());
  return {
    ...base,
    board,
    moves,
    win_line: winLine,
    turn_ms: TURN_MS,
    note: CHALLENGE_NOTE,
    ...(isChess ? { fen: boardToFen(board, Number(row.turn) === 2 ? BLACK : RED) } : {})
  };
}

function methodNotAllowed(allow) {
  return new Response("Method Not Allowed", { status: 405, headers: { Allow: allow } });
}

// ===== HTTP 接口 =====
//   GET  /api/challenges                 我的挑战书（我发起的 + 我收到的）
//   POST /api/challenges                 发起挑战书 { game, opponentUid }
//   GET  /api/challenges/<id>            查看进度（只有当事人）
//   POST /api/challenges/<id>/move       走一步 { row, col }
//   POST /api/challenges/<id>/resign     认输
// 全部需要登录；前端无法上报任何结果。
const CHALLENGE_CTX = new WeakMap();

export function bindChallengeCtx(request, ctx) {
  if (request && ctx && typeof ctx.waitUntil === "function") {
    CHALLENGE_CTX.set(request, ctx);
  }
}

export async function handleChallenges(pathname, request, env) {
  if (pathname !== "/api/challenges" && !pathname.startsWith("/api/challenges/")) return null;
  const db = env && env.DB;
  if (!db) return json({ error: "数据库暂不可用" }, 500);
  const user = await getCurrentUser(request, env);
  if (!user) return json({ error: "请先登录" }, 401);
  const now = Date.now();
  const ctx = CHALLENGE_CTX.get(request) || null;
  const dispatchNotify = (userIds, message) => {
    const p = notifyChallenge(env, userIds, message).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  };

  // 触发点 1：任何挑战书请求都先做一次有界全局超时扫描（不留永久挂起的对局；在线通知走 waitUntil 不阻塞请求）
  try {
    const swept = await sweepExpiredChallenges(db, now, SWEEP_LIMIT);
    for (const row of swept) {
      dispatchNotify([row.challenger_user_id, row.opponent_user_id], {
        challengeId: String(row.id),
        kind: "timeout",
        text: "挑战书超时判负：这一步已经超过时限",
        at: now
      });
      if (row.winner === 1 || row.winner === 2) {
        const winnerUid = row.winner === 1 ? row.challenger_user_id : row.opponent_user_id;
        const achJob = judgeSocialAchievements(env, winnerUid, "challenge_wins").catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(achJob);
      }
    }
  } catch (e) {
    console.error("[challenges] 超时扫描失败", (e && e.message) || e);
  }

  const url = new URL(request.url);
  if (pathname === "/api/challenges") {
    if (request.method === "GET") return listChallenges(db, user, now, url);
    if (request.method === "POST") return createChallenge(db, env, user, request, now);
    return methodNotAllowed("GET, POST");
  }

  const m = pathname.match(/^\/api\/challenges\/([^/]+)(?:\/([a-z]+))?$/);
  if (!m) return json({ error: "挑战书接口不存在" }, 404);
  let id = "";
  try { id = decodeURIComponent(m[1]); } catch (e) { return json({ error: "挑战书编号格式不正确" }, 400); }
  const action = m[2] || "";
  if (!CHALLENGE_ID_RE.test(id)) return json({ error: "挑战书编号格式不正确" }, 400);
  if (action && action !== "move" && action !== "resign") return json({ error: "挑战书接口不存在" }, 404);

  const row = await loadChallenge(db, id);
  if (!row) return json({ error: "挑战书不存在" }, 404);
  const seat = seatOf(row, user.userId);
  if (!seat) return json({ error: "只能查看自己参与的挑战书" }, 403);

  // 触发点 2：详情 / 走一步 / 认输都先惰性判一次超时（明确触发点，不依赖别人来读）
  const wasExpired = isExpired(row, now);
  const settled = await settleIfExpired(db, row, now);
  const cur = settled || (wasExpired ? ((await loadChallenge(db, id)) || row) : row);
  if (settled) {
    dispatchNotify([cur.challenger_user_id, cur.opponent_user_id], {
      challengeId: String(cur.id),
      kind: "timeout",
      text: "挑战书超时判负：这一步已经超过时限",
      at: now
    });
    if (cur.winner === 1 || cur.winner === 2) {
      const winnerUid = cur.winner === 1 ? cur.challenger_user_id : cur.opponent_user_id;
      const achJob = judgeSocialAchievements(env, winnerUid, "challenge_wins").catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(achJob);
    }
  }

  if (!action) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return json({ challenge: publicChallenge(cur, user.userId, now, true) });
  }
  if (request.method !== "POST") return methodNotAllowed("POST");

  const expectedMoveCount = Number(cur.move_count) || 0;
  const expectedTurn = Number(cur.turn) || 1;

  if (action === "move") {
    const parsed = await readJsonLimited(request);
    if (parsed.error) return json({ error: parsed.error }, 400);
    const data = parsed.data || {};
    if (settled) {
      return json({
        error: "这一步已经超时，按规则判负",
        challenge: publicChallenge(cur, user.userId, now, true)
      }, 409);
    }
    const res = String(cur.game || "gomoku") === "chess"
      ? applyChessMove(cur, seat, data.from, data.to, now)
      : applyMove(cur, seat, data.row, data.col, now);
    if (!res.ok) {
      return json({
        error: res.error,
        challenge: publicChallenge(cur, user.userId, now, true)
      }, res.status || 400);
    }
    if (!await saveChallenge(db, cur, expectedMoveCount, expectedTurn)) {
      return json({ error: "这一步已经被别人走过了，请刷新后再试" }, 409);
    }
    await notifyChallenge(env, [otherUserId(cur, seat)], {
      challengeId: String(cur.id),
      kind: res.finished ? "finished" : "move",
      text: res.finished ? "挑战书已分出胜负" : "挑战书：对手走了一步",
      at: now
    });
    if (res.finished && (cur.winner === 1 || cur.winner === 2)) {
      const winnerUid = cur.winner === 1 ? cur.challenger_user_id : cur.opponent_user_id;
      await judgeSocialAchievements(env, winnerUid, "challenge_wins");
    }
    return json({ challenge: publicChallenge(cur, user.userId, now, true), finished: res.finished });
  }

  // action === "resign"
  if (settled) {
    return json({
      error: "这一步已经超时，按规则判负",
      challenge: publicChallenge(cur, user.userId, now, true)
    }, 409);
  }
  const res = applyResign(cur, seat, now);
  if (!res.ok) {
    return json({ error: res.error, challenge: publicChallenge(cur, user.userId, now, true) }, res.status || 409);
  }
  if (!await saveChallenge(db, cur, expectedMoveCount, expectedTurn)) {
    return json({ error: "状态已经变化，请刷新后再试" }, 409);
  }
  await notifyChallenge(env, [otherUserId(cur, seat)], {
    challengeId: String(cur.id),
    kind: "resign",
    text: "挑战书：对手认输了",
    at: now
  });
  if (cur.winner === 1 || cur.winner === 2) {
    const winnerUid = cur.winner === 1 ? cur.challenger_user_id : cur.opponent_user_id;
    await judgeSocialAchievements(env, winnerUid, "challenge_wins");
  }
  return json({ challenge: publicChallenge(cur, user.userId, now, true), finished: true });
}

async function listChallenges(db, user, now, url) {
  const rawLimit = parseInt(url.searchParams.get("limit") || String(LIST_LIMIT), 10);
  const limit = Math.min(LIST_LIMIT, Math.max(1, Number.isNaN(rawLimit) ? LIST_LIMIT : rawLimit));
  const { results } = await db.prepare(
    `SELECT ${COLUMNS} FROM challenges
      WHERE challenger_user_id = ? OR opponent_user_id = ?
      ORDER BY updated_at DESC LIMIT ?`
  ).bind(user.userId, user.userId, limit).all();
  return json({
    server_time: now,
    turn_ms: TURN_MS,
    limit,
    challenges: (results || []).map((r) => publicChallenge(r, user.userId, now, false)),
    note: CHALLENGE_NOTE
  });
}

async function createChallenge(db, env, user, request, now) {
  if (user.isGuest) return json({ error: "游客账号暂不能发起挑战书，升级为正式账号后即可使用" }, 403);
  const parsed = await readJsonLimited(request);
  if (parsed.error) return json({ error: parsed.error }, 400);
  const data = parsed.data || {};
  const game = String(data.game || "gomoku").toLowerCase();
  if (!CHALLENGE_GAMES.includes(game)) return json({ error: "目前只支持五子棋与中国象棋挑战书" }, 400);
  const opponentUid = String(data.opponentUid || "").trim();
  if (!UID_RE.test(opponentUid)) return json({ error: "对手 UID 格式不正确" }, 400);

  const opp = await db.prepare(
    "SELECT user_id, uid, display_name, COALESCE(is_guest, 0) AS is_guest FROM users WHERE uid = ?"
  ).bind(opponentUid).first();
  if (!opp) return json({ error: "找不到这个 UID" }, 404);
  if (String(opp.user_id) === String(user.userId)) return json({ error: "不能向自己发起挑战书" }, 400);
  if (isBotPid(opp.user_id)) return json({ error: "不能向电脑发起挑战书" }, 400);
  if (opp.is_guest) return json({ error: "对方是游客账号，暂不能发起挑战书" }, 400);

  const dup = await db.prepare(
    `SELECT id FROM challenges
      WHERE status = 'active' AND game = ? AND challenger_user_id = ? AND opponent_user_id = ?`
  ).bind(game, user.userId, opp.user_id).first();
  if (dup) return json({ error: "你们已经有一局进行中的挑战书", challengeId: String(dup.id) }, 409);

  const mine = await db.prepare(
    "SELECT COUNT(*) AS n FROM challenges WHERE status = 'active' AND challenger_user_id = ?"
  ).bind(user.userId).first();
  if ((Number(mine && mine.n) || 0) >= MAX_ACTIVE_AS_CHALLENGER) {
    return json({ error: `你还有 ${MAX_ACTIVE_AS_CHALLENGER} 局挑战书没下完，先下一局吧` }, 429);
  }
  const theirs = await db.prepare(
    "SELECT COUNT(*) AS n FROM challenges WHERE status = 'active' AND opponent_user_id = ?"
  ).bind(opp.user_id).first();
  if ((Number(theirs && theirs.n) || 0) >= MAX_ACTIVE_AS_OPPONENT) {
    return json({ error: "对方的挑战书太多了，等他下完几局再发" }, 429);
  }

  const id = newChallengeId();
  const row = newChallengeRow({
    id,
    game,
    challengerUserId: user.userId,
    challengerName: user.displayName,
    challengerUid: user.uid,
    opponentUserId: opp.user_id,
    opponentName: opp.display_name,
    opponentUid: opp.uid,
    now
  });
  try {
    await insertChallenge(db, row);
  } catch (e) {
    if (/UNIQUE/i.test(String((e && e.message) || e))) {
      return json({ error: "你们已经有一局进行中的挑战书" }, 409);
    }
    console.error("[challenges] 发起失败", (e && e.message) || e);
    return json({ error: "发起挑战书失败，请重试" }, 500);
  }
  await notifyChallenge(env, [opp.user_id], {
    challengeId: id,
    kind: "created",
    text: `${user.displayName} 给你发来一封挑战书`,
    at: now
  });
  return json({ challenge: publicChallenge(row, user.userId, now, true) }, 201);
}
