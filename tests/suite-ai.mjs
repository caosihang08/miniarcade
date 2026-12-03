// 人机对战：决策单测 + 三种房间的真实 bot 链路
import { check, register, get, connect, last, send, wait, unique, closeAll } from "./lib.mjs";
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

async function openBotRoom(game, level) {
  const user = await register(unique("ai"), "人机测试");
  const r = await get(`/api/room/new?game=${game}&bot=${level}&private=1`, { cookie: user.cookie });
  const ws = await connect(user.cookie, r.data.room);
  await wait(500);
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
    const welcome = last(ws, "welcome");
    const botSeat = (welcome?.players || []).find((p) => p.name.includes("电脑"));
    check("五子棋房间自动加入 bot 座位", !!botSeat && botSeat.player === 2,
      JSON.stringify(welcome?.players || []));
    check("人机房自动开局", welcome?.phase === "playing", String(welcome?.phase));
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
    // 真人先出一张（按 AI 建议），随后 bot 应自动行动
    const decision = ai.unoMove({
      hand: state.hand || [], top: state.top, currentColor: state.currentColor,
      handCounts: state.handCounts || {}, nextCount: 7, canW4: true
    }, "easy", { seed: 6 });
    if (decision.type === "play") send(ws, { type: "play", cardId: decision.cardId, color: decision.color });
    else send(ws, { type: "draw" });
    await wait(400);
    state = last(ws, "state");
    if (decision.type === "draw" && state?.hasDrawn) {
      const second = ai.unoMove({
        hand: state.hand || [], top: state.top, currentColor: state.currentColor,
        handCounts: state.handCounts || {}, nextCount: 7, canW4: true, canPass: true
      }, "easy", { seed: 7 });
      if (second.type === "play") send(ws, { type: "play", cardId: second.cardId, color: second.color });
      else send(ws, { type: "pass" });
    }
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
    await wait(700);
    let state = last(ws, "state");
    check("飞行棋人机房可以开局", state?.phase === "playing", String(state?.phase));
    const hasBot = (state?.players || []).some((p) => p.name && p.name.includes("电脑"));
    check("飞行棋房间显示 bot 玩家", hasBot, JSON.stringify(state?.players || []));
    send(ws, { type: "roll" });
    await wait(400);
    state = last(ws, "state");
    if (state?.needPass) send(ws, { type: "pass" });
    else if (state?.dice) {
      const mine = state.pieces?.[String(state.you)] || [];
      let idx = state.dice === 6 ? mine.findIndex((p) => p.z === "base") : -1;
      if (idx < 0) idx = mine.findIndex((p) => p.z !== "base" && p.z !== "home");
      if (idx < 0) idx = 0;
      send(ws, { type: "move", piece: idx });
    }
    const acted = await waitFor(() => last(ws, "rolled")?.seat === 2 || last(ws, "moved")?.seat === 2
      ? (last(ws, "moved") || last(ws, "rolled")) : null, 8000);
    check("飞行棋 bot 自动掷骰/走棋", !!acted, JSON.stringify(acted || {}));
    closeAll([ws]);
  }

  // ---- 5) 难度配置持久化与房间回显 ----
  {
    const user = await register(unique("ai"), "难度测试");
    const r = await get("/api/room/new?game=ludo&bot=hard&private=1", { cookie: user.cookie });
    const chk = await get(`/api/room/check?room=${r.data.room}`, { cookie: user.cookie });
    check("房间记录人机难度，邀请链接可保留", chk.data?.botLevel === "hard", JSON.stringify(chk.data));
  }
}
