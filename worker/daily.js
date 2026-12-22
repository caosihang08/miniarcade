// M3.1 每日任务 + 每日一题（残局/死活/消行挑战）
// 所有判定全部在服务端完成，写独立表 daily_progress / daily_puzzle_solves，绝不影响主积分与对局判定。
import { getCurrentUser, sha256, safeEqual } from "./auth.js";
import { json, runBatch } from "./http.js";
import { readJsonLimited } from "./security.js";
import { isBotPid } from "./ai-bot.js";
import { dayKey } from "./rating.js";
import { PUZZLES } from "./puzzle-data.js";
import { judgeDailyAchievements } from "./achievements.js";
import { parseFen, findLegalMove, applyMove, outcome, BLACK } from "./chess-rules.js";
import { createBoard, collide, SHAPES, TYPE_ID, ROWS, COLS } from "./tetris-rules.js";

const DAY_MS = 24 * 60 * 60 * 1000;
let _dailyTablesReady = false;

async function signDailyStart(env, userId, puzzleId, issuedAt) {
  const secret = String((env && env.ADMIN_UIDS) || "miniarcade-daily-v1");
  const sig = (await sha256(`daily:${secret}:${userId}:${puzzleId}:${issuedAt}`)).slice(0, 24);
  return `${issuedAt}.${sig}`;
}

async function verifyDailyStart(env, userId, puzzleId, token, now) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const issuedAt = Number(parts[0]);
  if (!Number.isFinite(issuedAt) || issuedAt <= 0 || issuedAt > now + 5000 || now - issuedAt > 6 * 3600 * 1000) {
    return null;
  }
  const expected = await signDailyStart(env, userId, puzzleId, issuedAt);
  if (!safeEqual(token, expected)) return null;
  return Math.max(500, Math.min(3600000, Math.round(now - issuedAt)));
}

export async function ensureDailyTables(env) {
  if (_dailyTablesReady || !env || !env.DB) return;
  try {
    await runBatch(env.DB, [
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS daily_progress (
           user_id TEXT NOT NULL,
           day_key TEXT NOT NULL,
           tasks_json TEXT NOT NULL,
           completed_all INTEGER NOT NULL DEFAULT 0,
           streak INTEGER NOT NULL DEFAULT 0,
           updated_at INTEGER NOT NULL,
           PRIMARY KEY (user_id, day_key)
         )`
      ),
      env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS daily_puzzle_solves (
           user_id TEXT NOT NULL,
           day_key TEXT NOT NULL,
           puzzle_id TEXT NOT NULL,
           elapsed_ms INTEGER NOT NULL DEFAULT 0,
           solved_at INTEGER NOT NULL,
           PRIMARY KEY (user_id, day_key)
         )`
      ),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_daily_solves_day ON daily_puzzle_solves(day_key)")
    ]);
    _dailyTablesReady = true;
  } catch (e) {
    console.error("[daily] 建表失败", (e && e.message) || e);
  }
}

// 北京自然日序数（距 2024-01-01 的整天数），用于稳定轮换题目与任务
function dayIndex(dk) {
  const parts = String(dk || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return 0;
  const ms = Date.UTC(parts[0], parts[1] - 1, parts[2]) - Date.UTC(2024, 0, 1);
  return Math.max(0, Math.floor(ms / DAY_MS));
}

export function todayPuzzle(now = Date.now()) {
  const dk = dayKey(now);
  const idx = dayIndex(dk) % PUZZLES.length;
  return { dayKey: dk, index: idx, puzzle: PUZZLES[idx] };
}

export function dailyQuestTemplates(dk) {
  const idx = dayIndex(dk);
  const q2 = idx % 2 === 0
    ? { id: "win_any", title: "首胜达人", desc: "赢下 1 局任意联机对局", target: 1, progress: 0 }
    : { id: "play_two", title: "意犹未尽", desc: "完成 2 局任意联机对局", target: 2, progress: 0 };
  return [
    { id: "play_any", title: "每日开局", desc: "完成 1 局任意联机对局", target: 1, progress: 0 },
    q2,
    { id: "solve_puzzle", title: "每日一题", desc: "攻克今日残局 / 死活 / 方块挑战", target: 1, progress: 0 }
  ];
}

function parseTasks(raw, dk) {
  const base = dailyQuestTemplates(dk);
  try {
    const arr = JSON.parse(raw || "[]");
    if (Array.isArray(arr) && arr.length) {
      const byId = new Map(arr.map((t) => [String(t.id), Number(t.progress) || 0]));
      return base.map((t) => ({ ...t, progress: Math.min(t.target, Math.max(0, byId.get(t.id) || 0)) }));
    }
  } catch (e) { /* 默认 */ }
  return base;
}

// 供前端展示的题目结构（不含内部字段，但前端需要棋盘与提示）
function publicPuzzle(p, index, isToday) {
  return {
    id: p.id,
    index,
    total: PUZZLES.length,
    isToday,
    type: p.type,
    title: p.title,
    hint: p.hint,
    fen: p.fen || "",
    size: p.size || 0,
    minCaptures: p.minCaptures || 0,
    stones: p.stones || null,
    piece: p.piece || "",
    goalLines: p.goalLines || 0,
    rows: p.rows || null
  };
}

// ===== 服务端残局解法校验 =====
function verifyGo(puzzle, move) {
  const r = Number(move && move.r);
  const c = Number(move && move.c);
  const size = puzzle.size || 9;
  if (!Number.isInteger(r) || !Number.isInteger(c) || r < 0 || r >= size || c < 0 || c >= size) {
    return { correct: false, message: "落子坐标超出棋盘范围" };
  }
  const b = new Uint8Array(size * size);
  for (const [sr, sc, col] of puzzle.stones || []) b[sr * size + sc] = col;
  if (b[r * size + c] !== 0) return { correct: false, message: "这个位置已有棋子" };
  b[r * size + c] = 1;
  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
  const groupInfo = (sr, sc) => {
    const col = b[sr * size + sc];
    const vis = new Set([sr * size + sc]);
    const stack = [[sr, sc]];
    const libs = new Set();
    while (stack.length) {
      const [cr, cc] = stack.pop();
      for (const [dr, dc] of dirs) {
        const nr = cr + dr, nc = cc + dc;
        if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
        const idx = nr * size + nc;
        if (b[idx] === 0) libs.add(idx);
        else if (b[idx] === col && !vis.has(idx)) { vis.add(idx); stack.push([nr, nc]); }
      }
    }
    return { cells: [...vis], libs: libs.size };
  };
  let captured = 0;
  const capturedCells = [];
  for (const [dr, dc] of dirs) {
    const nr = r + dr, nc = c + dc;
    if (nr < 0 || nr >= size || nc < 0 || nc >= size) continue;
    if (b[nr * size + nc] === 2) {
      const g = groupInfo(nr, nc);
      if (g.libs === 0) {
        for (const idx of g.cells) { b[idx] = 0; captured++; capturedCells.push(idx); }
      }
    }
  }
  const self = groupInfo(r, c);
  if (self.libs === 0 && captured === 0) return { correct: false, message: "禁着点：落子后无气且未提子" };
  if (captured >= (puzzle.minCaptures || 1)) {
    return { correct: true, captured, capturedCells, message: `漂亮！一子提吃 ${captured} 枚白子` };
  }
  return { correct: false, captured, message: captured > 0 ? `只提掉了 ${captured} 子，再找找能吃掉 ${puzzle.minCaptures} 子的点位` : "这一步没有提掉目标白子，再仔细数数气" };
}

function verifyChess(puzzle, move) {
  const from = move && move.from;
  const to = move && move.to;
  if (!from || !to) return { correct: false, message: "请选择起止坐标" };
  const fr = Number(from.r), fc = Number(from.c), tr = Number(to.r), tc = Number(to.c);
  if (![fr, fc, tr, tc].every(Number.isInteger)) return { correct: false, message: "走法坐标无效" };
  const { board, turn } = parseFen(puzzle.fen);
  const legal = findLegalMove(board, turn, { r: fr, c: fc }, { r: tr, c: tc });
  if (!legal) return { correct: false, message: "这步棋不符合中国象棋规则" };
  const next = applyMove(board, legal);
  const res = outcome(next, BLACK);
  if (res.over && res.winner === "r") {
    return { correct: true, message: "绝杀！黑方无解" };
  }
  return { correct: false, message: "黑方还有解围手段，再想一步直接绝杀的着法" };
}

function verifyTetris(puzzle, move) {
  const rawRot = Number(move && move.rot);
  if (!Number.isFinite(rawRot)) return { correct: false, message: "旋转角度无效" };
  const rot = ((Math.trunc(rawRot) % 4) + 4) % 4;
  const x = Math.trunc(Number(move && move.x));
  if (!Number.isFinite(x) || x < -3 || x > COLS + 2) return { correct: false, message: "落点位置无效" };
  const board = createBoard();
  const rows = puzzle.rows || [];
  const base = ROWS - rows.length;
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < COLS; c++) {
      board[base + r][c] = Number(rows[r][c]) || 0;
    }
  }
  let y = base - 4;
  if (collide(board, puzzle.piece, rot, x, y)) {
    return { correct: false, message: "方块超出左右边界或位置被阻挡" };
  }
  while (!collide(board, puzzle.piece, rot, x, y + 1)) y++;
  const cells = SHAPES[puzzle.piece][rot];
  const id = TYPE_ID[puzzle.piece];
  for (const [dy, dx] of cells) board[y + dy][x + dx] = id;
  let cleared = 0;
  for (let r = 0; r < ROWS; r++) {
    if (board[r].every((v) => v !== 0)) cleared++;
  }
  if (cleared >= (puzzle.goalLines || 1)) {
    return { correct: true, cleared, message: `完美！一次性消除 ${cleared} 行` };
  }
  return { correct: false, cleared, message: `当前落点仅消除 ${cleared} 行，目标是 ${puzzle.goalLines} 行，换个旋转或列位试试` };
}

export function verifyPuzzleSolution(puzzle, move) {
  if (!puzzle) return { correct: false, message: "题目不存在" };
  if (puzzle.type === "chess") return verifyChess(puzzle, move);
  if (puzzle.type === "go") return verifyGo(puzzle, move);
  if (puzzle.type === "tetris") return verifyTetris(puzzle, move);
  return { correct: false, message: "未知题型" };
}

// ===== 每日进度更新（支持单事件或事件数组，避免同局 play_any + win_any 并发写互相覆盖）=====
// kinds: "play_any" | "win_any" | "solve_puzzle" | string[]
export async function recordDailyProgress(env, userId, kindOrKinds, amount = 1, now = Date.now()) {
  if (!env || !env.DB || !userId || isBotPid(userId)) return null;
  await ensureDailyTables(env);
  const kinds = Array.isArray(kindOrKinds) ? kindOrKinds : [kindOrKinds];
  const dk = dayKey(now);
  const prevDk = dayKey(now - DAY_MS);
  const inc = Math.max(1, Math.trunc(Number(amount) || 1));

  try {
    // 乐观并发重试（最多 3 次）：防止同日对局结算与每日一题并发写入互相覆盖 tasks_json
    for (let attempt = 0; attempt < 3; attempt++) {
      const [curRes, prevRes] = await runBatch(env.DB, [
        env.DB.prepare("SELECT tasks_json, completed_all, streak, updated_at FROM daily_progress WHERE user_id = ? AND day_key = ?").bind(userId, dk),
        env.DB.prepare("SELECT completed_all, streak FROM daily_progress WHERE user_id = ? AND day_key = ?").bind(userId, prevDk)
      ]);
      const existing = curRes?.results?.[0] || null;
      const prev = prevRes?.results?.[0] || null;
      const tasks = parseTasks(existing && existing.tasks_json, dk);
      let changed = false;
      for (const kind of kinds) {
        for (const t of tasks) {
          const match = (kind === "play_any" && (t.id === "play_any" || t.id === "play_two"))
            || (kind === "win_any" && t.id === "win_any")
            || (kind === "solve_puzzle" && t.id === "solve_puzzle");
          if (match && t.progress < t.target) {
            t.progress = Math.min(t.target, t.progress + inc);
            changed = true;
          }
        }
      }
      const doneAll = tasks.every((t) => t.progress >= t.target) ? 1 : 0;
      const newlyCompletedAll = doneAll && !(existing && existing.completed_all);
      let streak = existing ? Number(existing.streak) || 0 : 0;
      if (newlyCompletedAll) {
        streak = prev && prev.completed_all ? (Number(prev.streak) || 0) + 1 : 1;
        changed = true;
      } else if (!existing) {
        streak = prev && prev.completed_all ? (Number(prev.streak) || 0) : 0;
        changed = true;
      }

      const writeTs = Math.max(now, (Number(existing && existing.updated_at) || 0) + 1);
      if (changed || !existing) {
        let saved = false;
        if (!existing) {
          const res = await env.DB.prepare(
            `INSERT OR IGNORE INTO daily_progress (user_id, day_key, tasks_json, completed_all, streak, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).bind(userId, dk, JSON.stringify(tasks), doneAll, streak, writeTs).run();
          saved = (Number(res?.meta?.changes ?? res?.changes ?? 0) || 0) === 1;
        } else {
          const res = await env.DB.prepare(
            `UPDATE daily_progress
                SET tasks_json = ?, completed_all = ?, streak = ?, updated_at = ?
              WHERE user_id = ? AND day_key = ? AND updated_at = ?`
          ).bind(JSON.stringify(tasks), doneAll, streak, writeTs, userId, dk, existing.updated_at).run();
          saved = (Number(res?.meta?.changes ?? res?.changes ?? 0) || 0) === 1;
        }
        if (!saved && attempt < 2) continue;
      }
      if (newlyCompletedAll) {
        await judgeDailyAchievements(env, userId, { streak });
      }
      return { dayKey: dk, quests: tasks, completedAll: !!doneAll, streak };
    }
    return null;
  } catch (e) {
    console.error("[daily] 更新任务进度失败", (e && e.message) || e);
    return null;
  }
}

async function loadUserDaily(env, userId, now = Date.now()) {
  const dk = dayKey(now);
  const prevDk = dayKey(now - DAY_MS);
  if (!userId) {
    return { dayKey: dk, quests: dailyQuestTemplates(dk), completedAll: false, streak: 0, solvedToday: false, myElapsedMs: 0 };
  }
  await ensureDailyTables(env);
  const [cur, prev, solve] = await runBatch(env.DB, [
    env.DB.prepare("SELECT tasks_json, completed_all, streak FROM daily_progress WHERE user_id = ? AND day_key = ?").bind(userId, dk),
    env.DB.prepare("SELECT completed_all, streak FROM daily_progress WHERE user_id = ? AND day_key = ?").bind(userId, prevDk),
    env.DB.prepare("SELECT elapsed_ms, solved_at FROM daily_puzzle_solves WHERE user_id = ? AND day_key = ?").bind(userId, dk)
  ]);
  const row = cur?.results?.[0] || null;
  const prevRow = prev?.results?.[0] || null;
  const solveRow = solve?.results?.[0] || null;
  const quests = parseTasks(row && row.tasks_json, dk);
  const completedAll = !!(row && row.completed_all);
  const streak = row
    ? (Number(row.streak) || 0)
    : (prevRow && prevRow.completed_all ? (Number(prevRow.streak) || 0) : 0);
  return {
    dayKey: dk,
    quests,
    completedAll,
    streak,
    solvedToday: !!solveRow,
    myElapsedMs: solveRow ? (Number(solveRow.elapsed_ms) || 0) : 0
  };
}

export async function handleDaily(pathname, request, env) {
  if (pathname !== "/api/daily" && pathname !== "/api/daily/puzzle/solve") return null;
  await ensureDailyTables(env);
  const now = Date.now();

  if (pathname === "/api/daily") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
    }
    const url = new URL(request.url);
    const user = await getCurrentUser(request, env);
    const today = todayPuzzle(now);
    const rawIdx = url.searchParams.get("index");
    let useIdx = today.index;
    let isToday = true;
    if (rawIdx !== null && rawIdx !== "") {
      const n = Math.trunc(Number(rawIdx));
      if (Number.isInteger(n) && n >= 0 && n < PUZZLES.length) {
        useIdx = n;
        isToday = n === today.index;
      }
    }
    const p = PUZZLES[useIdx];
    const [personal, statsRow] = await Promise.all([
      loadUserDaily(env, user ? user.userId : "", now),
      env.DB.prepare(
        "SELECT COUNT(*) AS n, AVG(CASE WHEN elapsed_ms > 0 THEN elapsed_ms END) AS avg_ms FROM daily_puzzle_solves WHERE day_key = ?"
      ).bind(today.dayKey).first().catch(() => null)
    ]);
    const startedToken = user && isToday ? await signDailyStart(env, user.userId, p.id, now) : "";
    return json({
      dayKey: today.dayKey,
      todayIndex: today.index,
      loggedIn: !!user,
      puzzle: publicPuzzle(p, useIdx, isToday),
      startedToken,
      ...personal,
      solveStats: {
        totalSolves: Number(statsRow?.n) || 0,
        avgElapsedMs: Math.round(Number(statsRow?.avg_ms) || 0)
      }
    });
  }

  // POST /api/daily/puzzle/solve
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const parsed = await readJsonLimited(request);
  if (parsed.error) return json({ error: parsed.error }, parsed.status || 400);
  const body = parsed.data || {};
  const puzzleId = String(body.puzzleId || "");
  const puzzle = PUZZLES.find((x) => x.id === puzzleId);
  if (!puzzle) return json({ error: "题目不存在" }, 404);

  const verdict = verifyPuzzleSolution(puzzle, body.move);
  if (!verdict.correct) {
    return json({ correct: false, message: verdict.message });
  }

  const today = todayPuzzle(now);
  const isToday = puzzle.id === today.puzzle.id;
  const user = await getCurrentUser(request, env);
  const clientElapsed = Math.max(0, Math.min(3600000, Math.trunc(Number(body.elapsedMs) || 0)));
  // 优先用服务端签发时间戳计算权威用时，彻底封堵伪造 elapsedMs=1 刷极速成就
  const verifiedElapsed = user && isToday
    ? await verifyDailyStart(env, user.userId, puzzle.id, body.startedToken, now)
    : null;
  const elapsedMs = verifiedElapsed !== null ? verifiedElapsed : Math.max(1000, clientElapsed);

  let personal = null;
  if (user && isToday) {
    let firstSolve = false;
    try {
      const ins = await env.DB.prepare(
        `INSERT OR IGNORE INTO daily_puzzle_solves (user_id, day_key, puzzle_id, elapsed_ms, solved_at)
         VALUES (?, ?, ?, ?, ?)`
      ).bind(user.userId, today.dayKey, puzzle.id, elapsedMs, now).run();
      firstSolve = (Number(ins?.meta?.changes ?? ins?.changes ?? 0) || 0) === 1;
    } catch (e) { /* 忽略重复 */ }
    await recordDailyProgress(env, user.userId, "solve_puzzle", 1, now);
    personal = await loadUserDaily(env, user.userId, now);
    if (firstSolve) {
      await judgeDailyAchievements(env, user.userId, {
        puzzleId: puzzle.id,
        puzzleType: puzzle.type,
        // 仅服务端签发令牌核验过的首次通关才参与极速成就判定
        elapsedMs: verifiedElapsed !== null ? verifiedElapsed : 0,
        streak: personal ? personal.streak : 0
      });
    }
  } else if (user) {
    personal = await loadUserDaily(env, user.userId, now);
  }

  return json({
    correct: true,
    isToday,
    message: verdict.message,
    explanation: puzzle.explanation || "",
    capturedCells: verdict.capturedCells || null,
    quests: personal ? personal.quests : null,
    completedAll: personal ? personal.completedAll : false,
    streak: personal ? personal.streak : 0,
    solvedToday: personal ? personal.solvedToday : false
  });
}
