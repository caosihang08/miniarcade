// 第七款俄罗斯方块对战（tetris）：阶段 A 底座 + 阶段 C 联机 + 阶段 D 公共体系落库
// 规则单测在 suite-tetris-rules.mjs；这里全部走真实服务器与真实 WS 客户端。
import { check, register, post, get, connect, last, send, wait, waitFor, closeAll, unique } from "./lib.mjs";
import * as T from "../worker/tetris-rules.js";

const findErr = (ws, re) => [...ws.msgs].reverse().find((m) => m.type === "error" && re.test(String(m.text)));
const curState = (ws) => last(ws, "state");
const cellsOf = (board) => (board || []).reduce((n, row) => n + row.filter((v) => v !== 0).length, 0);

// 发一条操作：带上服务端当前的 actSeq；服务端没接（seq 过期 / 限频）就按最新状态重试
async function op(ws, msg, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const s = curState(ws);
    if (!s || s.phase !== "playing") return false;
    const seq = Number(s.actSeq) || 0;
    send(ws, { ...msg, seq });
    const done = await waitFor(() => {
      const st = curState(ws);
      if (!st) return null;
      if (st.phase !== "playing") return true;
      return (Number(st.actSeq) || 0) > seq ? true : null;
    }, 2500, 60);
    if (done) return true;
    await wait(90);
  }
  return false;
}

export default async function run() {
  console.log("\n[俄罗斯方块 · 联机]");

  const A = await register(unique("tetA"), "方块甲");
  const B = await register(unique("tetB"), "方块乙");
  const C = await register(unique("tetC"), "方块丙");
  check("三个账号就绪", A.status === 200 && B.status === 200 && C.status === 200,
    `${A.status}/${B.status}/${C.status}`);

  // ===== 阶段 A：建房 / 校验 / 老游戏回归 =====
  {
    const created = await post("/api/room/new?game=tetris", {}, { cookie: A.cookie });
    check("建房：/api/room/new?game=tetris 返回 game=tetris、2 人",
      created.status === 200 && created.data.game === "tetris" && created.data.maxPlayers === 2,
      JSON.stringify(created.data));
    const chk = await get(`/api/room/check?room=${created.data.room}`, { cookie: B.cookie });
    check("校验：/api/room/check 返回 exists=true、game=tetris",
      chk.status === 200 && chk.data.exists === true && chk.data.game === "tetris", JSON.stringify(chk.data));

    const g = await post("/api/room/new?game=gomoku", {}, { cookie: A.cookie });
    const u = await post("/api/room/new?game=uno", {}, { cookie: A.cookie });
    const l = await post("/api/room/new?game=ludo", {}, { cookie: A.cookie });
    const o = await post("/api/room/new?game=go", {}, { cookie: A.cookie });
    const c = await post("/api/room/new?game=chess", {}, { cookie: A.cookie });
    const d = await post("/api/room/new?game=drawguess", {}, { cookie: A.cookie });
    check("回归：六款老游戏建房 game 与人数不变",
      g.data.game === "gomoku" && g.data.maxPlayers === 2
      && u.data.game === "uno" && u.data.maxPlayers === 12
      && l.data.game === "ludo" && l.data.maxPlayers === 4
      && o.data.game === "go" && o.data.maxPlayers === 2
      && c.data.game === "chess" && c.data.maxPlayers === 2
      && d.data.game === "drawguess" && d.data.maxPlayers === 6,
      JSON.stringify([g.data, u.data, l.data, o.data, c.data, d.data]));
    const unknown = await post("/api/room/new?game=whatever", {}, { cookie: A.cookie });
    check("回归：未知 game 仍归一化为 gomoku", unknown.data.game === "gomoku", JSON.stringify(unknown.data));
  }

  // ===== 阶段 C：人数不足不能开局 =====
  {
    const solo = (await post("/api/room/new?game=tetris&private=1", {}, { cookie: A.cookie })).data.room;
    const w = await connect(A.cookie, solo);
    await waitFor(() => curState(w)?.seats?.["1"], 8000, 100);
    send(w, { type: "start" });
    check("开局：只有一人时不能开始（提示两人到齐）",
      !!(await waitFor(() => findErr(w, /两人到齐/), 4000)));
    closeAll([w]);
    await wait(200);
  }

  // ===== 阶段 C：两个真实 WS 客户端完整一局 =====
  const room = (await post("/api/room/new?game=tetris&private=1", {}, { cookie: A.cookie })).data.room;
  let a = await connect(A.cookie, room);
  await wait(200);
  const b = await connect(B.cookie, room);
  const sp = await connect(C.cookie, room, { mode: "spectate" });

  const seated = await waitFor(() => {
    const s = curState(a);
    return s && s.seats && s.seats["1"] && s.seats["2"] ? s : null;
  }, 10000, 100);
  const spWelcome = await waitFor(() => last(sp, "welcome") || null, 8000, 100);
  check("进房：两个 WS 客户端分别坐 1 / 2 号位",
    !!seated && last(a, "welcome")?.player === 1 && last(b, "welcome")?.player === 2,
    `${last(a, "welcome")?.player}/${last(b, "welcome")?.player}`);
  check("观战：观战者拿到观战席（player=0）", !!spWelcome && spWelcome.player === 0,
    JSON.stringify(spWelcome || {}));
  check("开局前：phase=waiting 且没有盘面", !!seated && seated.phase === "waiting" && !seated.me && !seated.foe,
    JSON.stringify({ phase: seated && seated.phase, me: !!(seated && seated.me) }));

  send(b, { type: "start" });
  check("开局：非房主不能开始", !!(await waitFor(() => findErr(b, /只有房主/), 4000)));

  send(a, { type: "start" });
  const playing = await waitFor(() => {
    const s = curState(a);
    return s && s.phase === "playing" && s.me ? s : null;
  }, 10000, 100);
  check("开局：房主开始后进入 playing", !!playing, curState(a)?.phase);

  if (playing) {
    const me = playing.me;
    check("快照：自己拿到完整 40×10 盘面 + 当前块 + Next 5 + Hold",
      Array.isArray(me.board) && me.board.length === 40 && me.board[0].length === 10
      && !!me.cur && Array.isArray(me.queue) && me.queue.length >= 5 && me.hold === null,
      JSON.stringify({ rows: me.board && me.board.length, queue: me.queue && me.queue.length, hold: me.hold }));
    check("快照：对手只给摘要（列高度 + 可见区字符串），不给完整矩阵",
      !!playing.foe && !("board" in playing.foe) && Array.isArray(playing.foe.heights)
      && typeof playing.foe.rows === "string",
      JSON.stringify(Object.keys(playing.foe || {})));
    const spState = curState(sp);
    check("观战：能同时看到两边盘面进度（两边摘要），但拿不到完整矩阵",
      !!spState && !!spState.both && !!spState.both["1"] && !!spState.both["2"]
      && !("board" in spState.both["1"]) && !spState.me,
      JSON.stringify(spState && spState.both ? Object.keys(spState.both["1"]) : null));
    check("开局：单局上限 5 分钟", playing.matchLeftMs > 4 * 60 * 1000, String(playing.matchLeftMs));

    // ---- seq 过期 / 观战者越权 ----
    send(a, { type: "move", dir: -1, seq: 999 });
    check("seq：过期的操作被服务端丢弃", !!(await waitFor(() => findErr(a, /操作已过期/), 4000)));
    send(sp, { type: "harddrop", seq: 0 });
    check("越权：观战者不能操作", !!(await waitFor(() => findErr(sp, /只有对局双方/), 4000)));

    // ---- 移动 / 旋转 / 软降 ----
    const x0 = curState(a).me.cur.x;
    await op(a, { type: "move", dir: -1 });
    check("移动：左移一格生效（服务端判边界）", curState(a).me.cur.x === x0 - 1,
      `${x0} → ${curState(a).me.cur.x}`);
    for (let i = 0; i < 8; i++) await op(a, { type: "move", dir: -1 });
    {
      const c = curState(a).me.cur;
      const cells = T.SHAPES[c.type][((c.rot % 4) + 4) % 4];
      const cols = cells.map(([, dx]) => c.x + dx);
      check("移动：贴左墙后继续左移无效（方块不出界）",
        Math.min(...cols) >= 0 && Math.max(...cols) <= T.COLS - 1,
        `x=${c.x} cols=${Math.min(...cols)}..${Math.max(...cols)}`);
    }

    const rot0 = curState(a).me.cur.rot;
    await op(a, { type: "rotate", dir: 1 });
    check("旋转：朝向 +1", curState(a).me.cur.rot === (rot0 + 1) % 4,
      `${rot0} → ${curState(a).me.cur.rot}`);

    const y0 = curState(a).me.cur.y;
    await op(a, { type: "softdrop" });
    check("软降：下落一格", curState(a).me.cur.y === y0 + 1, `${y0} → ${curState(a).me.cur.y}`);

    // ---- Hold 只能用一次 ----
    const holdType = curState(a).me.cur.type;
    await op(a, { type: "hold" });
    check("Hold：存块生效（hold 区出现当前块类型）",
      curState(a).me.hold === holdType && curState(a).me.holdUsed === true,
      JSON.stringify({ hold: curState(a).me.hold, used: curState(a).me.holdUsed }));
    send(a, { type: "hold", seq: Number(curState(a).actSeq) });
    check("Hold：同一块只能存一次", !!(await waitFor(() => findErr(a, /已经存过/), 4000)));

    // ---- 硬降锁定 ----
    const before = curState(a);
    const cellsBefore = cellsOf(before.me.board);
    await op(a, { type: "harddrop" });
    const lockedMsg = await waitFor(() => [...a.msgs].reverse().find((m) => m.type === "locked" && m.seat === 1) || null, 4000);
    check("硬降：立刻锁定并广播 locked", !!lockedMsg, JSON.stringify(lockedMsg || {}));
    const after = curState(a);
    check("硬降：盘面被写入且出下一块",
      cellsOf(after.me.board) > cellsBefore && !!after.me.cur,
      `${cellsBefore} → ${cellsOf(after.me.board)}`);

    // ---- 限频：每秒最多 30 条 ----
    {
      const s0 = curState(a);
      const seq0 = Number(s0.actSeq) || 0;
      for (let i = 0; i < 45; i++) send(a, { type: "softdrop", seq: seq0 + i });
      await wait(1600);
      const advanced = (Number(curState(a).actSeq) || 0) - seq0;
      check("限频：1 秒内超过 30 条的操作被直接丢弃（有丢包）",
        advanced > 0 && advanced < 45, `advanced=${advanced}/45`);
      const ok = await op(a, { type: "softdrop" });
      check("限频：窗口过去后操作恢复正常", ok, "");
    }

    // ---- 重连：回到原座位与局面 ----
    {
      const snap = curState(a);
      const cells = cellsOf(snap.me.board);
      const lines = snap.me.lines;
      a.close();
      await wait(400);
      a = await connect(A.cookie, room);
      const back = await waitFor(() => {
        const s = curState(a);
        return s && s.phase === "playing" && s.me ? s : null;
      }, 8000, 100);
      check("重连：回到原座位（1 号位）", !!back && last(a, "welcome")?.player === 1,
        String(last(a, "welcome")?.player));
      check("重连：盘面与消行数没有重置",
        !!back && cellsOf(back.me.board) === cells && back.me.lines === lines,
        back ? `${cells}→${cellsOf(back.me.board)} lines=${back.me.lines}` : "no state");
    }

    // ---- 观战者能看到双方进度 ----
    {
      const spState = curState(sp);
      check("观战：对局中能看到双方的列高度与消行数",
        !!spState && !!spState.both && Array.isArray(spState.both["1"].heights)
        && typeof spState.both["1"].lines === "number",
        JSON.stringify(spState && spState.both ? spState.both["1"] : null));
    }

    // ---- KO：一方不停硬降直到顶出 ----
    const t0 = Date.now();
    let locks = 0;
    while (Date.now() - t0 < 90000) {
      const s = curState(a);
      if (!s || s.phase !== "playing") break;
      const ok = await op(a, { type: "harddrop" }, 2);
      if (ok) locks++;
      else await wait(120);
    }
    const res = await waitFor(() => last(b, "result") || null, 8000, 100);
    check("KO：一方顶出后服务端判对手胜",
      !!res && res.winner === 2 && res.reason === "ko",
      `locks=${locks} ${JSON.stringify(res || {})}`);
    const fin = curState(a);
    check("终局：phase=finished 且双方不再有当前块",
      !!fin && fin.phase === "finished" && !fin.me.cur, JSON.stringify({ phase: fin && fin.phase }));

    // ---- 再来一局 ----
    send(b, { type: "rematch" });
    await waitFor(() => last(a, "rematchRequest") || null, 4000);
    send(a, { type: "rematchAccept" });
    const again = await waitFor(() => {
      const s = curState(a);
      return s && s.phase === "playing" && s.me && Number(s.actSeq) === 0 ? s : null;
    }, 8000, 100);
    check("再来一局：双方同意后重新开局（actSeq 归零、盘面清空）",
      !!again && cellsOf(again.me.board) === 0 && again.me.lines === 0,
      again ? `cells=${cellsOf(again.me.board)}` : "no state");

    // ---- 落库（阶段 D）----
    await wait(1200);
    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const game = (recent.data || []).find((x) => x.game === "tetris");
    check("落库：games 表有 tetris 一行（reason=ko、胜方 2 号位）",
      !!game && game.reason === "ko" && Number(game.winner) === 2, JSON.stringify(game || {}));
    if (game) {
      const detail = await get("/api/game/" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      const rep = detail.data && detail.data.replay;
      check("落库：replay_json 存了 bags / ops / locks / result（回放靠 bags 复现）",
        detail.status === 200 && !!rep && Array.isArray(rep.bags && rep.bags["1"])
        && Array.isArray(rep.ops && rep.ops["1"]) && Array.isArray(rep.locks) && rep.locks.length > 0
        && !!rep.result && Number(rep.result.winner) === 2,
        `status=${detail.status} locks=${rep && rep.locks ? rep.locks.length : 0}`);
      check("落库：moves 是锁定序列（每手一条）",
        Array.isArray(detail.data.moves) && detail.data.moves.length > 0
        && Number(game.move_count) === detail.data.moves.length,
        `moves=${(detail.data.moves || []).length} move_count=${game.move_count}`);

      // 真实对局的回放可复现：用存下来的 bags + ops 重演，与服务端最终盘面逐格一致
      const finalBoard = fin && fin.me ? fin.me.board : null;
      if (finalBoard && rep) {
        const replayed = T.replayBoard(rep.bags["1"], rep.ops["1"]);
        check("回放：用落库的 bags + ops 重演，与服务端最终盘面逐格一致",
          JSON.stringify(replayed.board) === JSON.stringify(finalBoard),
          `cells=${cellsOf(replayed.board)} vs ${cellsOf(finalBoard)}`);
      }

      const ev = await get("/api/game-events?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      const types = new Set(((ev.data && ev.data.events) || []).map((e) => e.event_type));
      check("T0：事件落库（start / tetris_lock / tetris_ko / win）",
        types.has("start") && types.has("tetris_lock") && types.has("tetris_ko") && types.has("win"),
        [...types].join(","));

      const od = await get("/api/odds?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("T6：胜率曲线有行且方法名是 tetris_stack_sigmoid_v1",
        od.status === 200 && (od.data.rows || []).length > 0
        && (od.data.methods || []).includes("tetris_stack_sigmoid_v1"),
        `status=${od.status} rows=${(od.data.rows || []).length} methods=${JSON.stringify(od.data.methods || [])}`);
      check("T6：真实对局没有触发降级", Number(od.data.degradedRows) === 0,
        `degradedRows=${od.data.degradedRows}`);

      const rv = await get("/api/review?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("T3：复盘 tetris 分支可用（不报「暂不支持」）",
        rv.status === 200 && ["ok", "empty"].includes(rv.data.status)
        && !String(rv.data.reason || "").includes("不在复盘教练的范围内"),
        `status=${rv.status} review=${rv.data.status} reason=${rv.data.reason || ""}`);

      const prof = await get("/api/profile", { cookie: B.cookie });
      const byGame = (prof.data.profile && prof.data.profile.byGame) || {};
      check("积分：game_stats.tetris 落库（胜方 1 胜）",
        Number(byGame.tetris && byGame.tetris.wins) === 1, JSON.stringify(byGame.tetris || {}));
      const lb = await get("/api/leaderboard?game=tetris");
      check("排行榜：tetris 页签有数据", Array.isArray(lb.data) && lb.data.length > 0,
        JSON.stringify(lb.data || []).slice(0, 120));

      const ach = await get("/api/achievements", { cookie: B.cookie });
      const unlocked = new Set(((ach.data && ach.data.achievements) || []).filter((x) => x.unlocked).map((x) => x.key));
      check("T1：以顶出方式取胜解锁 tetris_ko_win", unlocked.has("tetris_ko_win"), [...unlocked].join(","));
      check("T1：成就定义里有 tetris 四个新成就",
        ["tetris_quad", "tetris_pc", "tetris_combo8", "tetris_ko_win"]
          .every((k) => ((ach.data && ach.data.achievements) || []).some((x) => x.key === k)),
        ((ach.data && ach.data.achievements) || []).map((x) => x.key).filter((k) => k.startsWith("tetris")).join(","));
    }
  }

  // ===== 阶段 C：补电脑（单机练习）能自己走 =====
  {
    const H = await register(unique("tetBot"), "方块人机");
    const created = await post("/api/room/new?game=tetris&private=1", {}, { cookie: H.cookie });
    const wh = await connect(H.cookie, created.data.room);
    await wait(250);
    send(wh, { type: "addBot", seat: 2, level: "normal" });
    await waitFor(() => curState(wh)?.seats?.["2"], 8000, 100);
    send(wh, { type: "start" });     // 俄罗斯方块由房主点「开始」开局（补完电脑再开）
    const started = await waitFor(() => {
      const s = curState(wh);
      return s && s.phase === "playing" ? s : null;
    }, 10000, 100);
    check("人机：房主补电脑后可以开局（单机练习）", !!started, curState(wh)?.phase);
    const botLocked = await waitFor(() => [...wh.msgs].reverse().find((m) => m.type === "locked" && m.seat === 2) || null, 15000, 100);
    check("人机：电脑会自己落块（服务端权威，收到 seat=2 的 locked）", !!botLocked, JSON.stringify(botLocked || {}));
    const botSeat = curState(wh)?.seats?.["2"];
    check("人机：电脑座位被标记为 bot", !!botSeat && botSeat.bot === true, JSON.stringify(botSeat || {}));
    closeAll([wh]);
    await wait(200);
  }

  closeAll([a, b, sp]);
  await wait(200);
}
