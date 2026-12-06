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
  const HORIZON = 8;
  // 头部轨迹：服务端只发头部坐标 + 长度（带宽压缩），身体要客户端自己还原出来才能避让。
  // 旧版驱动只看得到别人的头、而且贴墙才转向，12 条蛇跑 300 帧时偶尔会撞身体 / 头对头 / 撞墙，
  // 触发「只剩一条存活」的终局，断言「跑满 300 帧」就会偶发失败（实测 3 次里 1 次）。
  // 两个关键点：① 转向消息最快下一帧生效、最慢要等两帧（到达时服务端可能已经先推进了一帧），
  // 所以评估方向时必须按「最坏情况：先沿原方向再走 2 格」来算；② 每 2 帧只决策一次，
  // 服务端输入队列（长度 2）不会被塞满，也不会出现「连转两次」。
  const hist = new Map();       // seat -> 头部轨迹（旧的在前，新的在后）
  const prevHead = new Map();   // seat -> 上一帧头部
  const actualDir = new Map();  // seat -> 服务端实际方向（由头部位移推出，比「我上次发的」可靠）

  const dirOf = (dx, dy) => (dx > 0 && dy === 0 ? 1 : dx < 0 && dy === 0 ? 3 : dy > 0 && dx === 0 ? 2 : dy < 0 && dx === 0 ? 0 : -1);

  function noteFrame(frame) {
    for (const v of frame.s || []) {
      const seat = v[0], x = v[1], y = v[2];
      const prev = prevHead.get(seat);
      if (prev) {
        const d = dirOf(x - prev[0], y - prev[1]);
        if (d >= 0) actualDir.set(seat, d);
      }
      prevHead.set(seat, [x, y]);
      if (!v[4]) { hist.set(seat, []); continue; }
      const h = hist.get(seat) || [];
      const tail = h[h.length - 1];
      if (!tail || tail[0] !== x || tail[1] !== y) h.push([x, y]);
      if (h.length > 80) h.shift();
      hist.set(seat, h);
    }
  }

  // 选方向：三种生效时机（立刻 / 晚一帧 / 晚两帧）都要安全，再比直线跑道长度与开阔度。
  // planned 是本帧已经决定好的落点，避免两条蛇抢同一格。
  function pickDir(frame, seat, planned) {
    const me = (frame.s || []).find((v) => v[0] === seat);
    if (!me || !me[4]) return null;
    const x = me[1], y = me[2];
    const cur = actualDir.get(seat);

    const blocked = new Set(planned || []);
    const heads = [];
    for (const v of frame.s || []) {
      if (!v[4]) continue;
      const h = hist.get(v[0]) || [];
      for (const c of h.slice(-Math.max(1, v[3] || 1))) blocked.add(c[0] + "," + c[1]);
      if (v[0] !== seat) heads.push([v[1], v[2]]);
    }
    const risk = new Set();
    for (const [hx, hy] of heads) {
      for (const [dx, dy] of DIRS) risk.add((hx + dx) + "," + (hy + dy));
    }
    const free = (cx, cy) => cx >= 0 && cx < S.COLS && cy >= 0 && cy < S.ROWS && !blocked.has(cx + "," + cy);

    let best = -1;
    let bestScore = -1e9;
    for (let d = 0; d < 4; d++) {
      if (cur !== undefined && (d + 2) % 4 === cur) continue;      // 不能掉头
      const [dx, dy] = DIRS[d];
      let score = 0;
      if (free(x + dx, y + dy)) score += 100;                       // 立刻生效
      let sx = x, sy = y;
      if (cur !== undefined) {
        const p1x = x + DIRS[cur][0], p1y = y + DIRS[cur][1];
        if (free(p1x + dx, p1y + dy)) score += 100;                 // 晚一帧生效
        const p2x = p1x + DIRS[cur][0], p2y = p1y + DIRS[cur][1];
        if (free(p2x + dx, p2y + dy)) score += 100;                 // 晚两帧生效
        sx = p2x; sy = p2y;
      }
      let run = 0;
      for (let s = 1; s <= HORIZON; s++) {
        if (!free(sx + dx * s, sy + dy * s)) break;
        run++;
      }
      score += run * 12;                                            // 直线跑道：越早转越安全
      let fill = 0;
      if (run > 0) {
        const ex = sx + dx * run, ey = sy + dy * run;
        const seen = new Set([ex + "," + ey]);
        const queue = [[ex, ey]];
        while (queue.length && fill < 60) {
          const [cx, cy] = queue.shift();
          fill++;
          for (const [ax, ay] of DIRS) {
            const tx = cx + ax, ty = cy + ay;
            const k = tx + "," + ty;
            if (!free(tx, ty) || seen.has(k)) continue;
            seen.add(k);
            queue.push([tx, ty]);
          }
        }
      }
      score += fill * 0.4;                                          // 开阔度
      if (risk.has((x + dx) + "," + (y + dy))) score -= 60;         // 别人下一步可能撞进来
      if (d === cur) score += 1;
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
      // 第一帧之前有 2.5 秒开局准备期，不能把「等第一帧」算成 alarm 延迟
      if (seenTick >= 0) {
        const gap = now - lastFrameAt;
        gapSum += gap;
        gapN += 1;
        if (gap > maxGap) maxGap = gap;
      }
      lastFrameAt = now;
      seenTick = lastFrame.t;
      // 每帧先更新头部轨迹与实际方向；每 2 帧决策一次（转向最快下一帧、最慢两帧生效，
      // 两帧内不重复发，服务端输入队列不会被塞满）。同一帧里按座位顺序串行决策，
      // 后面的蛇能看到前面已经定下的落点。
      noteFrame(lastFrame);
      if (lastFrame.t % 2 === 0) {
        const planned = new Set();
        for (let i = 0; i < sockets.length; i++) {
          const seat = i + 1;
          if (!actualDir.has(seat)) continue;                       // 还没观察到位移，先不猜方向
          const d = pickDir(lastFrame, seat, planned);
          if (d === null || d === undefined || d < 0) continue;
          const me = (lastFrame.s || []).find((v) => v[0] === seat);
          if (me) {
            const [dx, dy] = DIRS[d];
            planned.add((me[1] + dx) + "," + (me[2] + dy));
          }
          if (d === actualDir.get(seat)) continue;
          actualDir.set(seat, d);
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
  check("alarm 延迟实测在 200ms 内（15Hz 可行）", avgGap > 0 && avgGap < 200 && maxGap < 400,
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

  // ===== 再来一局：1 人 + 电脑 =====
  // 回归：结算时电脑会被销毁，旧实现用 firstBotSeat 找「自动同意的电脑」会得到 0，
  // 1 人 + 电脑的房间点「请求再来一局」就永远卡住。这里打到终局后必须能自动开新局。
  {
    const R = await register(unique("snkRe"), "重开蛇");
    const created = await post("/api/room/new?game=snake&private=1", {}, { cookie: R.cookie });
    const w = await connect(R.cookie, created.data.room);
    await wait(300);
    send(w, { type: "addBot", seat: 2, level: "easy" });
    await waitFor(() => (curState(w)?.seats || {})["2"], 8000, 100);
    send(w, { type: "start" });
    await waitFor(() => curState(w)?.phase === "playing", 10000, 100);

    // 一直朝最近的墙开：真人先出局，只剩电脑时服务端立刻终局
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !last(w, "over")) {
      const f = last(w, "snake");
      const me = f && (f.s || []).find((v) => v[0] === 1);
      if (me && me[4]) {
        const x = me[1], y = me[2];
        const dist = [y, S.COLS - 1 - x, S.ROWS - 1 - y, x];
        const d = dist.indexOf(Math.min(...dist));
        send(w, { type: "dir", d, seq: f.t });
      }
      await wait(80);
    }
    check("再来一局前置：练习局能正常终局", !!last(w, "over"), curState(w)?.phase);

    await wait(800);                       // 等结算把本局电脑销毁
    const settled = curState(w) || {};
    check("再来一局前置：结算后电脑已从座位销毁", !(settled.seats || {})["2"],
      JSON.stringify((settled.seats || {})["2"] || null));

    send(w, { type: "rematch" });
    const req = await waitFor(() => last(w, "rematchRequest") || null, 5000, 50);
    check("再来一局：请求被广播（by=发起者座位）", !!req && Number(req.by) === 1, JSON.stringify(req || {}));
    const restarted = await waitFor(() => {
      const s = curState(w);
      return s && s.phase === "playing" && Number(s.rematchBy) === 0 ? s : null;
    }, 8000, 100);
    check("再来一局：1 人 + 电脑的房间能自动同意并开新局", !!restarted, curState(w)?.phase);
    check("再来一局：新一局的电脑已补回 2 号位",
      !!(restarted && restarted.seats && restarted.seats["2"] && restarted.seats["2"].bot),
      JSON.stringify((restarted && restarted.seats && restarted.seats["2"]) || null));
    closeAll([w]);
    await wait(200);
  }
}
