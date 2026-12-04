// 围棋：规则单测 + 人机 + 真实房间联机冒烟（落子、提子、劫、虚手、数子、积分、棋谱）
import { check, register, get, post, connect, last, send, wait, unique, closeAll } from "./lib.mjs";
import "../web/go-core.js";

const Go = globalThis.MiniArcadeGo;
const { BLACK, WHITE } = Go;

export default async function run() {
  console.log("\n[围棋]");

  // ===== 规则单测 =====
  {
    const s = Go.newState(9, 0);
    let last1 = null;
    for (const [r, c] of [[3, 4], [4, 4], [5, 4], [0, 0], [4, 3], [0, 1], [4, 5]]) last1 = Go.play(s, r, c);
    check("四边围住后提子", last1.ok && last1.captured.length === 1
      && s.board[4 * 9 + 4] === 0 && s.captures[BLACK] === 1, JSON.stringify(last1));
  }
  {
    const s = Go.newState(9, 0);
    s.board[0 * 9 + 1] = WHITE;
    s.board[1 * 9 + 0] = WHITE;
    s.current = BLACK;
    const r = Go.play(s, 0, 0);
    check("无气禁入点判非法", !r.ok && /禁入点/.test(r.reason), JSON.stringify(r));

    const t = Go.newState(9, 0);
    const put = (r, c, v) => { t.board[r * 9 + c] = v; };
    put(0, 1, WHITE); put(1, 0, WHITE);
    put(0, 2, BLACK); put(1, 1, BLACK); put(2, 0, BLACK);
    t.current = BLACK;
    const r2 = Go.play(t, 0, 0);
    check("提子后允许落子", r2.ok && r2.captured.length === 2, JSON.stringify(r2));
  }
  {
    const k = Go.newState(9, 0);
    const put = (r, c, v) => { k.board[r * 9 + c] = v; };
    put(0, 1, WHITE); put(2, 1, WHITE); put(1, 0, WHITE);
    put(0, 2, BLACK); put(2, 2, BLACK); put(1, 3, BLACK);
    put(1, 2, WHITE);
    k.current = BLACK;
    const r1 = Go.play(k, 1, 1);
    check("劫：黑落子提一子并形成劫点", r1.ok && r1.captured.length === 1 && k.ko === 1 * 9 + 2, JSON.stringify(r1));
    const r2 = Go.play(k, 1, 2);
    check("劫：不能立即回提", !r2.ok && /打劫/.test(r2.reason), JSON.stringify(r2));
    const r3 = Go.play(k, 8, 8);
    const r4 = Go.play(k, 8, 7);
    const r5 = Go.play(k, 1, 2);
    check("劫：别处落子后可以回提", r3.ok && r4.ok && r5.ok && r5.captured.length === 1,
      JSON.stringify([r3, r4, r5]));
  }
  {
    const s = Go.newState(9, 0);
    for (let r = 0; r < 9; r++) { s.board[r * 9 + 3] = BLACK; s.board[r * 9 + 5] = WHITE; }
    const d = Go.scoreState(s);
    check("数子：对称局面黑贴 7.5 目后白胜",
      d.black === 36 && d.white === 36 && d.diff === -7.5 && d.winner === WHITE && d.neutral === 9,
      JSON.stringify({ b: d.black, w: d.white, diff: d.diff, n: d.neutral }));

    const t = Go.newState(9, 0);
    for (let r = 0; r < 9; r++) { t.board[r * 9 + 2] = BLACK; t.board[r * 9 + 6] = WHITE; }
    t.board[4 * 9 + 7] = BLACK;
    const d2 = Go.scoreState(t);
    check("数子：陷在对方空里的孤子判死", d2.dead.includes(4 * 9 + 7), JSON.stringify(d2.dead));
    check("数子：活棋不会被判死", !d2.dead.some((i) => i % 9 === 2 || i % 9 === 6), JSON.stringify(d2.dead));
  }
  {
    const s = Go.newState(9, 0);
    Go.play(s, 2, 2);
    Go.play(s, 6, 6);
    const before = s.moveCount;
    Go.undo(s);
    check("悔棋后回到上一手", s.moveCount === before - 1 && s.board[6 * 9 + 6] === 0 && s.current === WHITE,
      JSON.stringify({ moveCount: s.moveCount, current: s.current }));
  }
  {
    const s = Go.newState(19, 4);
    const stones = s.board.filter((v) => v === BLACK).length;
    check("让子：按传统顺序摆 4 子、白先手、贴 0.5 目",
      stones === 4 && s.current === WHITE && s.komi === 0.5
      && s.board[3 * 19 + 15] === BLACK && s.board[15 * 19 + 3] === BLACK
      && s.board[15 * 19 + 15] === BLACK && s.board[3 * 19 + 3] === BLACK,
      JSON.stringify({ stones, current: s.current, komi: s.komi }));
    const snap = Go.snapshot(s);
    check("快照可 JSON 化且保留棋盘", JSON.parse(JSON.stringify(snap)).board.length === 361);
  }

  // ===== 人机 =====
  {
    // 能提子时优先提：白三子只剩一口气 (5,5)
    const s = Go.newState(9, 0);
    const put = (r, c, v) => { s.board[r * 9 + c] = v; };
    put(4, 4, WHITE); put(4, 5, WHITE); put(4, 6, WHITE);
    put(3, 4, BLACK); put(3, 5, BLACK); put(3, 6, BLACK);
    put(5, 4, BLACK); put(5, 6, BLACK);
    put(4, 3, BLACK); put(4, 7, BLACK);
    s.current = BLACK;
    const mv = Go.aiMove(s, "hard", { seed: 7, playouts: 400, timeMs: 500 });
    check("人机：能提子时优先提", !mv.pass && mv.row === 5 && mv.col === 5, JSON.stringify(mv));

    // 自对弈能终局（限时，规则不变）
    const g = Go.newState(9, 0);
    let n = 0;
    while (!g.over && n < 400) {
      const mv2 = Go.aiMove(g, "easy", { seed: 1000 + n, playouts: 20, timeMs: 40 });
      if (mv2.pass) Go.pass(g);
      else if (!Go.play(g, mv2.row, mv2.col).ok) Go.pass(g);
      n++;
    }
    check("人机自对弈能终局并数子", g.over && g.resultReason === "count" && !!g.score,
      `手数 ${n}，diff=${g.score && g.score.diff}`);
  }

  // ===== 房间联机冒烟 =====
  const A = await register(unique("goA"), "围棋甲");
  const B = await register(unique("goB"), "围棋乙");
  check("两个账号就绪", A.status === 200 && B.status === 200);

  const created = await post("/api/room/new?game=go&private=1", {}, { cookie: A.cookie });
  const room = created.data.room;
  check("能创建围棋房间",
    created.status === 200 && created.data.game === "go" && created.data.maxPlayers === 2,
    JSON.stringify(created.data));

  const chk = await get("/api/room/check?room=" + encodeURIComponent(room), { cookie: A.cookie });
  check("房间校验带游戏类型", chk.data?.exists && chk.data?.game === "go", JSON.stringify(chk.data));

  const a = await connect(A.cookie, room);
  await wait(200);
  const b = await connect(B.cookie, room);
  await wait(400);
  check("两位玩家分别入座",
    last(a, "welcome")?.player === 1 && last(b, "welcome")?.player === 2,
    `${last(a, "welcome")?.player}/${last(b, "welcome")?.player}`);
  check("两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);
  check("开局快照带棋盘与路数",
    last(b, "state")?.go?.board?.length === 361 && last(b, "state")?.size === 19
    && last(b, "state")?.go?.current === 1,
    JSON.stringify({ size: last(b, "state")?.size, current: last(b, "state")?.go?.current }));

  // 对局开始后不能改路数
  send(a, { type: "config", size: 9, handicap: 0 });
  await wait(200);
  check("对局开始后不能改路数与让子", !!last(a, "error"), JSON.stringify(last(a, "error")));

  // 轮次校验：白方抢下
  send(b, { type: "move", row: 3, col: 3 });
  await wait(200);
  check("没轮到时落子被拒", !!last(b, "error"), JSON.stringify(last(b, "error")));

  // 黑棋落子同步
  send(a, { type: "move", row: 3, col: 3 });
  await wait(220);
  check("黑棋落子同步给白方", last(b, "move")?.row === 3 && last(b, "move")?.player === 1);
  check("落子后轮到白棋", last(b, "move")?.go?.current === 2, String(last(b, "move")?.go?.current));

  // 落在已有棋子上
  send(b, { type: "move", row: 3, col: 3 });
  await wait(200);
  check("落在已有棋子上被拒", /已经有棋子/.test(last(b, "error")?.text || ""), JSON.stringify(last(b, "error")));

  // 提子：白 (4,4) 被黑围住（此刻轮到白棋，所以白先落子）
  const seq = [
    [4, 4, false], [3, 4, true], [0, 0, false], [5, 4, true],
    [0, 1, false], [4, 3, true], [0, 2, false], [4, 5, true]
  ];
  let captureMove = null;
  for (const [r, c, black] of seq) {
    send(black ? a : b, { type: "move", row: r, col: c });
    await wait(200);
    captureMove = last(b, "move");
  }
  check("围住后提子并同步提子数",
    captureMove?.captured?.length === 1 && captureMove?.go?.board?.[4 * 19 + 4] === 0
    && captureMove?.go?.captures?.["1"] === 1,
    JSON.stringify({ captured: captureMove?.captured, caps: captureMove?.go?.captures }));

  // 悔棋：请求 + 同意
  const before = captureMove?.go?.moves?.length || 0;
  send(a, { type: "undoRequest" });
  await wait(200);
  check("对方收到悔棋请求", last(b, "undoRequested")?.by === 1);
  send(b, { type: "undoAccept" });
  await wait(350);
  const after = last(b, "state");
  check("同意后撤回一步并轮到自己",
    (after?.go?.moves?.length || 0) === before - 1 && after?.go?.current === 1,
    JSON.stringify({ before, after: after?.go?.moves?.length, current: after?.go?.current }));

  // 双方连续虚手 → 终局数子
  send(a, { type: "pass" });
  await wait(220);
  check("虚手后轮到白棋", last(b, "pass")?.go?.current === 2, String(last(b, "pass")?.go?.current));
  send(b, { type: "pass" });
  await wait(500);
  const res = last(b, "result");
  check("双方连续虚手即终局数子", res?.reason === "count" && !!res?.score, JSON.stringify(res).slice(0, 180));
  check("数子结果带子、空、贴目与胜负",
    typeof res?.score?.black === "number" && typeof res?.score?.white === "number"
    && typeof res?.score?.komi === "number" && (res?.winner === 1 || res?.winner === 2),
    JSON.stringify(res?.score || {}).slice(0, 160));

  // 战绩与积分（围棋单独一份）
  const profA = await get("/api/profile", { cookie: A.cookie });
  const profB = await get("/api/profile", { cookie: B.cookie });
  const goA = profA.data.profile?.byGame?.go || {};
  const goB = profB.data.profile?.byGame?.go || {};
  check("围棋战绩单独统计",
    (goA.wins || 0) + (goA.losses || 0) === 1 && (goB.wins || 0) + (goB.losses || 0) === 1,
    JSON.stringify({ goA, goB }));
  check("围棋积分零和",
    Math.abs((goA.rating ?? 1000) - 1000) === Math.abs(1000 - (goB.rating ?? 1000))
    && (goA.rating ?? 1000) !== 1000,
    `${goA.rating} / ${goB.rating}`);

  // 棋谱与回放数据
  const recent = await get("/api/games/recent", { cookie: A.cookie });
  const goGame = (recent.data || []).find((g) => g.game === "go");
  check("围棋对局写入棋谱", !!goGame && goGame.reason === "count", JSON.stringify(goGame || {}).slice(0, 140));
  const detail = await get("/api/game/" + encodeURIComponent(goGame?.game_id || ""), { cookie: A.cookie });
  check("棋谱详情带路数、棋谱与数子结果",
    detail.status === 200 && detail.data.replay?.size === 19
    && Array.isArray(detail.data.replay?.moves) && detail.data.replay.moves.length > 0
    && !!detail.data.replay?.score,
    JSON.stringify({ size: detail.data.replay?.size, moves: detail.data.replay?.moves?.length }));

  const lb = await get("/api/leaderboard?game=go");
  check("围棋排行榜可用", lb.status === 200 && Array.isArray(lb.data), String(lb.status));

  // 重开 + 认输
  send(a, { type: "restartRequest" });
  await wait(150);
  send(b, { type: "restartAccept" });
  await wait(450);
  const fresh = last(b, "state");
  check("双方同意后重开，棋盘清空",
    fresh?.phase === "playing" && (fresh?.go?.moves?.length || 0) === 0
    && fresh?.go?.board?.every((v) => v === 0),
    JSON.stringify({ phase: fresh?.phase, moves: fresh?.go?.moves?.length }));
  send(a, { type: "resign" });
  await wait(450);
  const rr = last(b, "result");
  check("认输后判对方胜", rr?.winner === 2 && rr?.reason === "resign", JSON.stringify(rr));

  closeAll([a, b]);
  await wait(100);

  // ===== 人机房：补电脑后自动开局、电脑自动应手 =====
  const C = await register(unique("goC"), "围棋丙");
  const created2 = await post("/api/room/new?game=go&private=1", {}, { cookie: C.cookie });
  const c = await connect(C.cookie, created2.data.room);
  await wait(250);
  send(c, { type: "addBot", seat: 2, level: "easy" });
  await wait(900);
  check("补电脑后自动开局", last(c, "state")?.phase === "playing", last(c, "state")?.phase);
  send(c, { type: "move", row: 9, col: 9 });
  await wait(2600);
  const botMove = last(c, "move") || last(c, "pass");
  const botMoves = botMove?.go?.moves || [];
  const lastMover = botMoves.length ? botMoves[botMoves.length - 1][botMoves[botMoves.length - 1].length - 1] : 0;
  check("电脑自动应了一手", botMoves.length >= 2 && lastMover === 2, JSON.stringify(botMoves));
  closeAll([c]);
  await wait(100);
}
