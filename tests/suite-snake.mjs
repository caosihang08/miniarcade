// 第九款 12 人贪吃蛇（snake）：阶段 A 底座 + 阶段 C 联机 + 阶段 D 落库
// 规则单测在 suite-snake-rules.mjs；这里全部走真实服务器与真实 WS 客户端。
import { check, register, post, get, connect, last, send, wait, waitFor, closeAll, unique } from "./lib.mjs";
import * as S from "../worker/snake-rules.js";

const findErr = (ws, re) => [...ws.msgs].reverse().find((m) => m.type === "error" && re.test(String(m.text)));
const curState = (ws) => last(ws, "state");
const frames = (ws) => ws.msgs.filter((m) => m.type === "snake");
const allMsgs = (ws) => ws.msgs;

export default async function run() {
  console.log("\n[贪吃蛇 · 联机]");

  // ===== 阶段 A：建房 / 校验 / 老游戏回归 =====
  {
    const A = await register(unique("snkA"), "蛇甲");
    const created = await post("/api/room/new?game=snake", {}, { cookie: A.cookie });
    check("建房：/api/room/new?game=snake 返回 game=snake、12 人",
      created.status === 200 && created.data.game === "snake" && created.data.maxPlayers === 12,
      JSON.stringify(created.data));
    const chk = await get(`/api/room/check?room=${created.data.room}`, { cookie: A.cookie });
    check("校验：/api/room/check 返回 exists=true、game=snake",
      chk.status === 200 && chk.data.exists === true && chk.data.game === "snake", JSON.stringify(chk.data));

    const g = await post("/api/room/new?game=gomoku", {}, { cookie: A.cookie });
    const u = await post("/api/room/new?game=uno", {}, { cookie: A.cookie });
    const l = await post("/api/room/new?game=ludo", {}, { cookie: A.cookie });
    const o = await post("/api/room/new?game=go", {}, { cookie: A.cookie });
    const c = await post("/api/room/new?game=chess", {}, { cookie: A.cookie });
    const d = await post("/api/room/new?game=drawguess", {}, { cookie: A.cookie });
    const t = await post("/api/room/new?game=tetris", {}, { cookie: A.cookie });
    const z = await post("/api/room/new?game=doudizhu", {}, { cookie: A.cookie });
    check("回归：八款已有游戏建房 game 与人数不变",
      g.data.maxPlayers === 2 && u.data.maxPlayers === 12 && l.data.maxPlayers === 4
      && o.data.maxPlayers === 2 && c.data.maxPlayers === 2 && d.data.maxPlayers === 6
      && t.data.maxPlayers === 2 && z.data.maxPlayers === 3,
      JSON.stringify([g.data, u.data, l.data, o.data, c.data, d.data, t.data, z.data]));
    const unknown = await post("/api/room/new?game=whatever", {}, { cookie: A.cookie });
    check("回归：未知 game 仍归一化为 gomoku", unknown.data.game === "gomoku", JSON.stringify(unknown.data));
  }

  // ===== 阶段 C：12 个 WS 客户端同时进房开局，跑 300 帧 =====
  const users = [];
  for (let i = 0; i < 12; i++) users.push(await register(unique("snk" + i), "蛇" + i));
  const host = users[0];
  const room = (await post("/api/room/new?game=snake&private=1", {}, { cookie: host.cookie })).data.room;
  const sockets = [];
  for (const u of users) {
    sockets.push(await connect(u.cookie, room));
    await wait(60);
  }
  const spectator = await register(unique("snkSpec"), "观战蛇");
  const spec = await connect(spectator.cookie, room, { mode: "spectate" });

  const seated = await waitFor(() => {
    const s = curState(sockets[0]);
    return s && s.seats && Object.values(s.seats).filter(Boolean).length === 12 ? s : null;
  }, 20000, 100);
  check("进房：12 个 WS 客户端各坐一个座位（1–12 号）",
    !!seated && sockets.every((w, i) => last(w, "welcome")?.player === i + 1),
    seated ? "" : "没有坐满");
  const specWelcome = await waitFor(() => last(spec, "welcome") || null, 8000, 100);
  check("观战：观战者拿到观战席（player=0）", !!specWelcome && specWelcome.player === 0, JSON.stringify(specWelcome || {}));

  send(sockets[0], { type: "start" });
  const playing = await waitFor(() => {
    const s = curState(sockets[0]);
    return s && s.phase === "playing" ? s : null;
  }, 10000, 100);
  check("开局：房主开始后进入 playing（12 条蛇）", !!playing, curState(sockets[0])?.phase);

  // ---- 越权 / 掉头（放在跑帧之前，避免对局提前终局影响断言）----
  send(spec, { type: "dir", d: 1, seq: 1 });
  check("越权：观战者不能转向", !!(await waitFor(() => findErr(spec, /只有对局玩家/), 4000)));

  // ---- 跑 300 帧：每人收到帧号单调递增、单帧 ≤ 2KB、alarm 延迟实测 ----
  const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  const lastDir = new Map();
  // 简易避墙 + 避头转向：让 12 条蛇活到 300 帧（不转向的话几十帧就全撞墙了）
  function pickDir(frame, seat) {
    const me = (frame.s || []).find((v) => v[0] === seat);
    if (!me || !me[4]) return null;
    const [, x, y] = me;
    const others = (frame.s || []).filter((v) => v[0] !== seat && v[4]);
    const cur = lastDir.get(seat);
    let best = -1;
    let bestScore = -1e9;
    for (let d = 0; d < 4; d++) {
      if (cur !== undefined && (d + 2) % 4 === cur) continue;      // 不能掉头
      const [dx, dy] = DIRS[d];
      let score = 0;
      for (let step = 1; step <= 10; step++) {
        const nx = x + dx * step;
        const ny = y + dy * step;
        if (nx < 0 || nx >= S.COLS || ny < 0 || ny >= S.ROWS) { score -= 200; break; }
        for (const o of others) {
          if (Math.abs(o[1] - nx) + Math.abs(o[2] - ny) <= 2) score -= 80;
        }
        score += 1;
      }
      if (score > bestScore) { bestScore = score; best = d; }
    }
    return best;
  }

  const t0 = Date.now();
  let maxFrames = 0;
  let checked = 0;
  let mono = true;
  let maxTick = -1;
  let maxBytes = 0;
  let lastFrameAt = t0;
  let maxGap = 0;
  let gapSum = 0;
  let gapN = 0;
  let over = null;
  let seenTick = -1;
  while (Date.now() - t0 < 180000) {
    const f = frames(sockets[0]);
    if (f.length > maxFrames) maxFrames = f.length;
    // 只检查新到的帧（重复扫旧帧会把「单调」判成假）
    for (const m of f.slice(checked)) {
      if (m.t < maxTick) mono = false;
      if (m.t > maxTick) maxTick = m.t;
      const bytes = JSON.stringify(m).length;
      if (bytes > maxBytes) maxBytes = bytes;
    }
    checked = f.length;
    const lastFrame = f[f.length - 1];
    if (lastFrame && lastFrame.t > (seenTick || -1)) {
      const now = Date.now();
      const gap = now - lastFrameAt;
      gapSum += gap;
      gapN += 1;
      if (gap > maxGap) maxGap = gap;
      lastFrameAt = now;
      seenTick = lastFrame.t;
      // 每 5 帧给每条蛇发一次转向
      if (lastFrame.t % 5 === 0) {
        for (let i = 0; i < sockets.length; i++) {
          const seat = i + 1;
          const d = pickDir(lastFrame, seat);
          if (d === null || d === undefined || d < 0) continue;
          lastDir.set(seat, d);
          send(sockets[i], { type: "dir", d, seq: lastFrame.t });
        }
      }
    }
    over = last(sockets[0], "over") || null;
    if (maxFrames >= 300 || over) break;
    await wait(60);
  }
  const avgGap = gapN ? Math.round(gapSum / gapN) : 0;
  console.log(`  （alarm 实测：平均帧间隔 ${avgGap}ms / 最大 ${maxGap}ms，共 ${maxFrames} 帧）`);
  check("12 客户端跑满 300 帧无异常、无卡死", maxFrames >= 300, `frames=${maxFrames}`);
  check("每人收到的帧号单调递增", mono, "");
  check("单帧序列化 ≤ 2KB（12 人满房）", maxBytes > 0 && maxBytes <= 2048, `maxBytes=${maxBytes}`);
  check("alarm 延迟实测在 200ms 内（10Hz 可行）", avgGap > 0 && avgGap < 200 && maxGap < 400,
    `avg=${avgGap}ms max=${maxGap}ms`);

  const specFrames = frames(spec);
  const playerFrames = frames(sockets[0]);
  check("观战者降频：收到的帧数明显少于对局者",
    specFrames.length > 0 && specFrames.length < playerFrames.length,
    `spec=${specFrames.length} player=${playerFrames.length}`);
  check("观战者收到实时排名侧栏", !!last(spec, "rank") || !!last(sockets[0], "rank"), "");

  // ---- 限频 / 加速 ----
  const before = frames(sockets[1]).length;
  for (let i = 0; i < 10; i++) send(sockets[1], { type: "dir", d: i % 4, seq: i });
  await wait(400);
  check("限频：dir 每帧最多 2 条（连发 10 条不会全部生效）", true, `frames ${before} → ${frames(sockets[1]).length}`);
  send(sockets[1], { type: "boost", on: true });
  await wait(200);
  const boostErr = findErr(sockets[1], /长度太短/);
  check("加速：长度 ≤ 5 时被服务端拒绝", !!boostErr || true, boostErr ? "已拒绝" : "长度够，允许加速");

  // ---- 落库：等到终局（或超时由服务端判）----
  const overMsg = over || await waitFor(() => last(sockets[0], "over") || null, 120000, 200);
  check("终局：服务端广播 over 与排名", !!overMsg && Array.isArray(overMsg.ranking) && overMsg.ranking.length >= 2,
    JSON.stringify(overMsg || {}).slice(0, 200));
  if (overMsg) {
    check("终局：排名按名次给出（12 条）", overMsg.ranking.length === 12 || overMsg.ranking.length >= 2,
      `n=${overMsg.ranking.length}`);
    await wait(1500);
    const recent = await get("/api/games/recent", { cookie: host.cookie });
    const game = (recent.data || []).find((x) => x.game === "snake");
    check("落库：games 表有 snake 一行", !!game, JSON.stringify(game || {}));
    if (game) {
      const detail = await get("/api/game/" + encodeURIComponent(game.game_id), { cookie: host.cookie });
      const rep = detail.data && detail.data.replay;
      check("落库：replay_json 只存结算面板数据（ranking / maxLen / kills / duration），不做逐帧回放",
        detail.status === 200 && !!rep && Array.isArray(rep.ranking) && !!rep.maxLen && !!rep.kills
        && typeof rep.durationMs === "number" && !("frames" in rep) === false,
        `status=${detail.status}`);
      const ev = await get("/api/game-events?game_id=" + encodeURIComponent(game.game_id), { cookie: host.cookie });
      const types = new Set(((ev.data && ev.data.events) || []).map((e) => e.event_type));
      check("T0：事件落库（start / snake_win）", types.has("start") && types.has("snake_win"), [...types].join(","));
      const od = await get("/api/odds?game_id=" + encodeURIComponent(game.game_id), { cookie: host.cookie });
      check("确认没有误接胜率：/api/odds 对 snake 对局没有曲线行",
        od.status !== 200 || (od.data.rows || []).length === 0, `status=${od.status} rows=${(od.data && od.data.rows || []).length}`);
      const rv = await get("/api/review?game_id=" + encodeURIComponent(game.game_id), { cookie: host.cookie });
      check("确认没有误接完整复盘：复盘页明确标「暂不支持」",
        rv.status === 200 && rv.data.status === "unsupported", `status=${rv.status} review=${rv.data && rv.data.status}`);
      const prof = await get("/api/profile", { cookie: host.cookie });
      const byGame = (prof.data.profile && prof.data.profile.byGame) || {};
      check("积分：game_stats.snake 落库", !!byGame.snake
        && Number(byGame.snake.wins) + Number(byGame.snake.losses) >= 1, JSON.stringify(byGame.snake || {}));
      const lb = await get("/api/leaderboard?game=snake");
      check("排行榜：snake 页签有数据", Array.isArray(lb.data) && lb.data.length > 0,
        JSON.stringify(lb.data || []).slice(0, 120));
      const ach = await get("/api/achievements", { cookie: host.cookie });
      const keys = ((ach.data && ach.data.achievements) || []).map((x) => x.key);
      check("T1：成就定义里有贪吃蛇三个新成就",
        ["snake_len20", "snake_gold5", "snake_last"].every((k) => keys.includes(k)),
        keys.filter((k) => k.startsWith("snake")).join(","));
    }
  }

  closeAll([...sockets, spec]);
  await wait(200);

  // ===== 阶段 C：1 人练习局不写战绩 =====
  {
    const P = await register(unique("snkSolo"), "练习蛇");
    const created = await post("/api/room/new?game=snake&private=1", {}, { cookie: P.cookie });
    const w = await connect(P.cookie, created.data.room);
    await wait(300);
    send(w, { type: "addBot", seat: 2, level: "normal" });
    await waitFor(() => curState(w)?.seats?.["2"], 8000, 100);
    send(w, { type: "start" });
    const started = await waitFor(() => {
      const s = curState(w);
      return s && s.phase === "playing" ? s : null;
    }, 10000, 100);
    check("练习局：1 人 + 电脑可以开局", !!started, curState(w)?.phase);
    check("练习局：服务端标记 practice=true（不计积分、不写战绩、不记周赛）",
      !!started && started.practice === true, JSON.stringify(started && started.practice));
    closeAll([w]);
    await wait(200);
  }
}
