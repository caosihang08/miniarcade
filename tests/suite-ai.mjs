// 人机对战：决策单测 + 三种房间的真实 bot 链路
import { check, register, get, post, connect, last, send, wait, unique, closeAll } from "./lib.mjs";
import "../web/ai-core.js";

const ai = globalThis.MiniArcadeAI;

async function waitFor(fn, ms = 5000, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await wait(step);
  }
  return null;
}

// 建房不再指定人机难度：进房后由房主在座位面板给空位「＋电脑」
async function openBotRoom(game, level) {
  const user = await register(unique("ai"), "人机测试");
  const r = await post(`/api/room/new?game=${game}&private=1`, {}, { cookie: user.cookie });
  const ws = await connect(user.cookie, r.data.room);
  await wait(400);
  send(ws, { type: "addBot", seat: 2, level });
  await wait(800);
  return { user, room: r.data.room, ws };
}

export default async function run() {
  console.log("\n[人机对战]");

  // ---- 1) 共享难度与决策器 ----
  check("三档难度齐备且强度递增",
    ai.LEVEL_KEYS.join(",") === "easy,normal,hard"
    && ai.profile("easy").depth < ai.profile("normal").depth
    && ai.profile("normal").depth < ai.profile("hard").depth
    && ai.profile("easy").noise > ai.profile("hard").noise);

  const board = Array.from({ length: 15 }, () => new Array(15).fill(0));
  for (let i = 0; i < 4; i++) board[7][3 + i] = 1;
  const win = ai.gomokuMove(board, 1, "hard", { seed: 1 });
  check("五子棋 AI 一步成五必走",
    (win.row === 7 && (win.col === 2 || win.col === 7)), JSON.stringify(win));
  const block = ai.gomokuMove(board, 2, "hard", { seed: 2 });
  check("五子棋 AI 必挡对手成五",
    (block.row === 7 && (block.col === 2 || block.col === 7)), JSON.stringify(block));

  const hand = [
    { i: "n1", c: "r", v: "3" }, { i: "n2", c: "r", v: "6" },
    { i: "w1", c: "w", v: "wild" }
  ];
  const uno = ai.unoMove({
    hand, top: { c: "r", v: "9" }, currentColor: "r",
    handCounts: { 1: 3, 2: 5 }, nextCount: 5, canW4: true
  }, "normal", { seed: 3 });
  check("UNO AI 出同色牌并保留万能牌",
    uno.type === "play" && (uno.cardId === "n1" || uno.cardId === "n2"), JSON.stringify(uno));
  const wild = ai.unoMove({
    hand, top: { c: "g", v: "9" }, currentColor: "g",
    handCounts: { 1: 3, 2: 5 }, nextCount: 5, canW4: true
  }, "normal", { seed: 4 });
  check("UNO AI 出万能牌时选手上最多的颜色",
    wild.type === "play" && wild.cardId === "w1" && wild.color === "r", JSON.stringify(wild));

  const ludoPick = ai.ludoMove({
    moves: [
      { idx: 0, progress: 12, capture: 0 },
      { idx: 1, progress: 4, capture: 1 },
      { idx: 2, progress: 8, truck: 1 }
    ]
  }, "hard", { seed: 5 });
  check("飞行棋 AI 优先吃子与直达", ludoPick === 1 || ludoPick === 2, String(ludoPick));

  // ---- 2) 联机五子棋：bot 自动应手 ----
  {
    const { ws } = await openBotRoom("gomoku", "easy");
    const st0 = last(ws, "state");
    const botSeat = (st0?.players || []).find((p) => p.name.includes("电脑"));
    check("五子棋空位补上电脑座位", !!botSeat && botSeat.player === 2,
      JSON.stringify(st0?.players || []));
    check("补满两人后自动开局", st0?.phase === "playing", String(st0?.phase));
    send(ws, { type: "move", row: 7, col: 7 });
    const reply = await waitFor(() => {
      const m = last(ws, "move");
      return m && m.player === 2 ? m : null;
    }, 6000);
    check("五子棋 bot 自动落子", !!reply, JSON.stringify(reply || {}));
    closeAll([ws]);
  }

  // ---- 3) UNO：bot 自动出牌 ----
  {
    const { ws } = await openBotRoom("uno", "normal");
    send(ws, { type: "start" });
    await wait(700);
    let state = last(ws, "state");
    check("UNO 人机房可以开局", state?.phase === "playing", String(state?.phase));
    // 真人固定"摸一张再过牌"，不依赖具体手牌，随后 bot 必须自动行动
    send(ws, { type: "draw" });
    await waitFor(() => {
      const s2 = last(ws, "state");
      return s2 && (s2.hasDrawn || s2.turn !== 1);
    }, 4000);
    state = last(ws, "state");
    if (state?.hasDrawn) send(ws, { type: "pass" });
    await wait(300);
    const acted = await waitFor(() => {
      for (const t of ["played", "drew", "passed", "unoCalled"]) {
        const m = last(ws, t);
        if (m && m.seat === 2) return m;
      }
      return null;
    }, 7000);
    check("UNO bot 自动行动", !!acted, JSON.stringify(acted || {}));
    closeAll([ws]);
  }

  // ---- 4) 飞行棋：bot 自动掷骰走棋 ----
  {
    const { ws } = await openBotRoom("ludo", "hard");
    send(ws, { type: "start" });
    await waitFor(() => last(ws, "state")?.phase === "playing", 15000, 100);
    let state = last(ws, "state");
    check("飞行棋人机房可以开局", state?.phase === "playing", String(state?.phase));
    const hasBot = (state?.players || []).some((p) => p.name && p.name.includes("电脑"));
    check("飞行棋房间显示 bot 玩家", hasBot, JSON.stringify(state?.players || []));
    // 真人可能掷出 6 获得额外回合：最多走三次，直到轮到电脑
    for (let round = 0; round < 3; round++) {
      state = last(ws, "state");
      if (state?.turn !== 1) break;
      send(ws, { type: "roll" });
      await wait(450);
      state = last(ws, "state");
      if (state?.needPass) send(ws, { type: "pass" });
      else if (state?.dice) {
        const mine = state.pieces?.[String(state.you)] || [];
        let idx = state.dice === 6 ? mine.findIndex((p) => p.z === "base") : -1;
        if (idx < 0) idx = mine.findIndex((p) => p.z !== "base" && p.z !== "home");
        if (idx < 0) idx = 0;
        send(ws, { type: "move", piece: idx });
      }
      await wait(500);
      if (last(ws, "state")?.turn !== 1) break;
    }
    const acted = await waitFor(() => last(ws, "rolled")?.seat === 2 || last(ws, "moved")?.seat === 2
      ? (last(ws, "moved") || last(ws, "rolled")) : null, 8000);
    check("飞行棋 bot 自动掷骰/走棋", !!acted, JSON.stringify(acted || {}));
    closeAll([ws]);
  }

  // ---- 5) 任意空位补电脑：多个电脑 + 多个真人同房 ----
  {
    const host = await register(unique("aiH"), "房主");
    const guest = await register(unique("aiG"), "客人");
    const r = await post("/api/room/new?game=ludo&private=1", {}, { cookie: host.cookie });
    const room = r.data.room;
    const a = await connect(host.cookie, room);
    await wait(300);
    a.send(JSON.stringify({ type: "addBot", seat: 3, level: "normal" }));
    a.send(JSON.stringify({ type: "addBot", seat: 4, level: "easy" }));
    await wait(900);
    let st = last(a, "state");
    const bots = (st?.players || []).filter((p) => p.isBot);
    check("飞行棋任意空位可补电脑（一次补两个）", bots.length === 2,
      JSON.stringify(st?.players || []));
    check("每个电脑保留自己的难度", bots.some((b) => b.botLevel === "normal")
      && bots.some((b) => b.botLevel === "easy"), JSON.stringify(bots));

    // 第二个真人进来后仍能开局（1 真人 + 2 电脑 + 1 空位）
    const b = await connect(guest.cookie, room);
    await wait(500);
    b.send(JSON.stringify({ type: "addBot", seat: 1, level: "hard" }));
    await wait(300);
    check("非房主不能安排电脑", /房主/.test(last(b, "error")?.text || ""), JSON.stringify(last(b, "error")));
    a.send(JSON.stringify({ type: "start" }));
    await wait(700);
    st = last(a, "state");
    check("多人机多真人房间可以开局", st?.phase === "playing",
      `${st?.phase} seated=${st?.seatedCount}`);

    // 五子棋：房主补一个电脑到 2 号位，应自动开局
    const g = await post("/api/room/new?game=gomoku&private=1", {}, { cookie: host.cookie });
    const gw = await connect(host.cookie, g.data.room);
    await wait(300);
    gw.send(JSON.stringify({ type: "addBot", seat: 2, level: "hard" }));
    await wait(700);
    const gs = last(gw, "state");
    check("五子棋补电脑后自动开局", gs?.phase === "playing", String(gs?.phase));
    check("五子棋电脑座位带回难度", (gs?.players || []).some((p) => p.isBot && p.botLevel === "hard"),
      JSON.stringify(gs?.players || []));
    closeAll([a, b, gw]);
  }

  // ---- 8) 机器人接住快捷语 ----
  {
    const { ws } = await openBotRoom("gomoku", "normal");
    send(ws, { type: "say", id: "thanks" });
    // 开局问候也是电脑发的（"开局了，多指教"），这里只认回复表里的那句
    const reply = await waitFor(() => {
      const m = last(ws, "say");
      return m && m.player === 2 && m.text !== "开局了，多指教" ? m : null;
    }, 4000);
    check("电脑按回复表接话（承让 → 承让）", reply?.text === "承让", JSON.stringify(reply || {}));

    // 真人发言本身有 1.5 秒冷却，等过了再发第二条
    await wait(1600);
    // 真人发言本身有 1.5 秒冷却，等过了再发第二条
    await wait(1600);
    send(ws, { type: "say", emoji: "🎉" });
    const emoji = await waitFor(() => {
      return ws.msgs.find((m) => m.type === "say" && m.player === 2 && m.kind === "emoji") || null;
    }, 5000);
    check("电脑会回表情", emoji?.emoji === "🎉", JSON.stringify(emoji || {}));
    closeAll([ws]);
  }

  // ---- 9) 人机对局：电脑接受再来一局（同房间重开） ----
  {
    const { ws, room, user } = await openBotRoom("gomoku", "easy");
    send(ws, { type: "resign" });
    const finished = await waitFor(() => last(ws, "result"), 6000);
    check("认输后对局结束", !!finished, JSON.stringify(finished || {}));

    // 铁律：结算完成后本局的临时人机立即销毁，不留身份、不留数据
    const cleared = await waitFor(() => {
      const st = last(ws, "state");
      return st && !(st.players || []).some((p) => p.isBot) ? st : null;
    }, 4000);
    check("结算后本局临时人机已销毁", !!cleared, JSON.stringify(last(ws, "state")?.players || []));

    const before = last(ws, "state")?.roomId || room;
    send(ws, { type: "restartRequest" });
    const restarted = await waitFor(() => {
      const st = last(ws, "state");
      return st && st.phase === "playing" && st.moveCount === 0 ? st : null;
    }, 6000);
    check("电脑自动接受再来一局", !!restarted, JSON.stringify(last(ws, "error")));
    check("重开仍在原房间（房间号不变）", restarted?.roomId === before, `${restarted?.roomId} vs ${before}`);
    const emptyBoard = (restarted?.board || []).every((row) => row.every((v) => v === 0));
    check("重开后棋盘已清空", emptyBoard);
    const freshBot = (restarted?.players || []).find((p) => p.isBot);
    check("新一局补上一台全新的临时人机", !!freshBot && freshBot.player === 2,
      JSON.stringify(restarted?.players || []));

    // 铁律：排行榜只有真人数据 —— 电脑自己的数据从不写入；真人的结算照常落库
    const lb = await get("/api/leaderboard?game=gomoku");
    const rows = Array.isArray(lb.data) ? lb.data : [];
    const botRows = rows.filter((p) => String(p.name || "").startsWith("电脑"));
    check("排行榜不含人机数据且不超过 20 行",
      rows.length <= 20 && botRows.length === 0,
      `rows=${rows.length} bots=${botRows.length}`);

    const me = await get("/api/me", { cookie: user.cookie });
    const myUid = String(me.data?.user?.uid || "");
    const myRow = rows.find((p) => String(p.uid || "") === myUid);
    // 排行榜**只取前 20 名**（按积分降序）：全套 30 个套件跑下来，gomoku 的账号数已经超过 20，
    // 一个刚输一局的新账号（积分 ≈ 984）完全可能被挤出榜外 —— 那不是「战绩没落库」。
    // 所以「真人战绩照常计入」改查本人主页的分游戏战绩（权威、不受前 20 名上限影响）；
    // 榜上那一行如果存在，它的负场必须与主页一致。
    const prof = await get("/api/profile", { cookie: user.cookie });
    const myStats = (prof.data?.profile?.byGame || {}).gomoku || {};
    check("真人打人机的战绩照常计入（本人主页分游戏战绩，权威且不受排行榜前 20 名上限影响）",
      Number(myStats.losses) === 1 && (!myRow || Number(myRow.losses) === 1),
      JSON.stringify({ stats: myStats, row: myRow || null }));
    closeAll([ws]);
  }

  // ---- 10) 房间解散：观战入口消失、连接被关闭 ----
  {
    const host = await register(unique("dh"), "解散房主");
    const guest = await register(unique("dg"), "解散客人");
    const r = await post("/api/room/new?game=gomoku&private=1", {}, { cookie: host.cookie });
    const room = r.data.room;
    const a = await connect(host.cookie, room);
    const b = await connect(guest.cookie, room, { mode: "spectate" });
    await wait(500);
    send(a, { type: "leave" });
    const closed = await waitFor(() => last(a, "roomClosed"), 6000);
    const closedB = await waitFor(() => last(b, "roomClosed"), 6000);
    check("解散会通知房主与观战者", !!closed && !!closedB, `${!!closed}/${!!closedB}`);
    await wait(400);
    const chk = await get(`/api/room/check?room=${room}`, { cookie: host.cookie });
    check("解散后房间号立即失效（排行榜不会再出现观战入口）", chk.data?.exists === false,
      JSON.stringify(chk.data));
    closeAll([a, b]);
  }

  // ---- 7) 建房不再指定人机难度（旧链接的 bot 参数被忽略）----
  {
    const user = await register(unique("ai"), "难度测试");
    const r = await post("/api/room/new?game=ludo&bot=hard&private=1", {}, { cookie: user.cookie });
    const chk = await get(`/api/room/check?room=${r.data.room}`, { cookie: user.cookie });
    check("建房忽略 bot 参数且不再回显难度",
      r.data?.botLevel === undefined && chk.data?.botLevel === undefined,
      JSON.stringify({ room: r.data, check: chk.data }));
    const ws = await connect(user.cookie, r.data.room);
    await wait(500);
    const st = last(ws, "state");
    check("带 bot 参数建的房间不会自动放电脑",
      !(st?.players || []).some((p) => p.isBot), JSON.stringify(st?.players || []));
    closeAll([ws]);
  }

  // ---- 11) 回归：UNO 补电脑后不自动开局，且可继续补第二台不同难度 ----
  {
    const user = await register(unique("aiU"), "UNO 房主");
    const r = await post("/api/room/new?game=uno&private=1", {}, { cookie: user.cookie });
    const ws = await connect(user.cookie, r.data.room);
    await wait(400);
    send(ws, { type: "addBot", seat: 2, level: "easy" });
    await wait(700);
    let st = last(ws, "state");
    check("UNO 补一台电脑后不会自动开局", st?.phase === "waiting", String(st?.phase));
    send(ws, { type: "addBot", seat: 3, level: "hard" });
    await wait(700);
    st = last(ws, "state");
    const bots = (st?.players || []).filter((p) => p.isBot);
    check("UNO 可连续补两台不同难度的电脑",
      bots.length === 2 && bots.some((b) => b.botLevel === "easy") && bots.some((b) => b.botLevel === "hard")
      && st?.phase === "waiting", JSON.stringify(st?.players || []));
    send(ws, { type: "start" });
    await wait(800);
    check("补完电脑后房主仍可正常开局", last(ws, "state")?.phase === "playing",
      String(last(ws, "state")?.phase));
    closeAll([ws]);
  }
}
