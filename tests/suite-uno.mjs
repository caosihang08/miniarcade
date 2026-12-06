// UNO：发牌、轮次、出牌合法性、整局跑通、积分与记录
import { check, register, get, post, connect, last, wait, unique, closeAll, BASE } from "./lib.mjs";

function playable(card, top, color) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === color) return true;
  if (top && card.v === top.v) return true;
  return false;
}

// 通用机器对局：支持 2-12 人，每个人只按自己收到的手牌决策
async function playToEnd(conns, maxActions = 420) {
  const wsOf = (seat) => (conns.find((x) => x.seat === seat) || {}).ws;
  let actions = 0;
  while (actions < maxActions) {
    const s = last(conns[0].ws, "state");
    if (!s) { await wait(80); actions++; continue; }
    if (s.phase !== "playing") break;
    const ws = wsOf(s.turn);
    if (!ws) break;
    const my = last(ws, "state");
    const h = my?.hand || [];
    const pick = h.find((c) => {
      if (!playable(c, s.top, s.currentColor)) return false;
      if (c.v === "w4" && h.some((x) => x.c === s.currentColor)) return false;
      return true;
    });
    if (pick) {
      ws.send(JSON.stringify({ type: "play", cardId: pick.i, color: pick.c === "w" ? "b" : undefined }));
    } else if (my?.hasDrawn) {
      ws.send(JSON.stringify({ type: "pass" }));
    } else {
      ws.send(JSON.stringify({ type: "draw" }));
    }
    actions++;
    await wait(75);
  }
  return actions;
}

export default async function run() {
  console.log("\n[UNO 规则]");

  const A = await register(unique("unA"), "UNO甲");
  const B = await register(unique("unB"), "UNO乙");
  check("两个 UNO 账号就绪", A.status === 200 && B.status === 200);

  const roomRes = await post("/api/room/new?game=uno", {}, { cookie: A.cookie });
  const room = roomRes.data.room;
  check("分配到的房间属于 UNO", /^\d{6}$/.test(room || "") && roomRes.data.game === "uno", String(room));

  const chk = await get("/api/room/check?room=" + room, { cookie: A.cookie });
  check("房间校验带游戏类型", chk.data.exists === true && chk.data.game === "uno");

  const a = await connect(A.cookie, room);
  await wait(200);
  const b = await connect(B.cookie, room);
  await wait(400);

  check("先到的坐 1 号位", last(a, "state")?.you === 1, String(last(a, "state")?.you));
  check("后到的坐 2 号位", last(b, "state")?.you === 2, String(last(b, "state")?.you));
  check("开局前为等待状态", last(b, "state")?.phase === "waiting", last(b, "state")?.phase);

  // 未开局不能操作
  b.send(JSON.stringify({ type: "draw" }));
  await wait(200);
  check("未开局操作被拒", !!last(b, "error"));

  a.send(JSON.stringify({ type: "start" }));
  // 等两家都收到开局快照：D1/DO 冷启动时广播可能慢半拍，避免偶发误判
  for (let i = 0; i < 50; i++) {
    const sa = last(a, "state");
    const sb = last(b, "state");
    // 起始牌若是 +2，首位玩家会多摸 2 张，因此用 >=7 判断
    if (sa?.phase === "playing" && sa?.hand?.length >= 7 && sb?.hand?.length >= 7) break;
    await wait(100);
  }
  const st = last(a, "state");
  check("开始后进入对局", st?.phase === "playing", st?.phase);
  check("每人至少 7 张牌（起始 +2 会多摸）",
    st?.hand?.length >= 7 && last(b, "state")?.hand?.length >= 7,
    `a=${st?.hand?.length} b=${last(b, "state")?.hand?.length} top=${st?.top?.v}`);
  check("有翻开的第一张牌", !!st?.top?.v, JSON.stringify(st?.top));
  check("双方手牌互不可见", JSON.stringify(st.hand) !== JSON.stringify(last(b, "state").hand));

  // 抢出牌被拒
  const notTurn = st.turn === 1 ? b : a;
  notTurn.send(JSON.stringify({ type: "play", cardId: "c999" }));
  await wait(200);
  check("非当前回合出牌被拒", !!last(notTurn, "error"));

  // 机器对局
  // 动作上限只是测试资源上限（不是产品要求）：UNO 一局偶尔会拖到 300+ 手，
  // 原来 240 的上限会把它截断成「对局没结束」的假失败（两次全量测试失败项不同已证实是抖动）。
  const wsOf = (seat) => (seat === 1 ? a : b);
  let actions = 0;
  let finished = false;
  while (actions < 600) {
    const s1 = last(a, "state");
    if (!s1 || s1.phase === "finished") { finished = true; break; }
    if (s1.phase !== "playing") break;

    const ws = wsOf(s1.turn);
    const my = last(ws, "state");
    const hand = my?.hand || [];
    const pick = hand.find((c) => {
      if (!playable(c, s1.top, s1.currentColor)) return false;
      if (c.v === "w4" && hand.some((x) => x.c === s1.currentColor)) return false;
      return true;
    });

    if (pick) {
      ws.send(JSON.stringify({ type: "play", cardId: pick.i, color: pick.c === "w" ? "b" : undefined }));
    } else if (my?.hasDrawn) {
      ws.send(JSON.stringify({ type: "pass" }));
    } else {
      ws.send(JSON.stringify({ type: "draw" }));
    }
    actions++;
    await wait(110);
    if (last(a, "state")?.phase === "finished") { finished = true; break; }
  }

  const fin = last(a, "state");
  check("对局能在有限步内结束", finished && fin?.phase === "finished", `phase=${fin?.phase} 步数=${actions}`);
  const finishMsg = last(a, "finished") || last(b, "finished");
  check("结束广播带胜者", !!finishMsg && [1, 2].includes(finishMsg.winner), JSON.stringify(finishMsg));

  // 综合评分结算表：名次、淘汰人数、表现分、积分变动
  const board = Array.isArray(finishMsg?.scoreboard) ? finishMsg.scoreboard : [];
  check("结束广播带综合评分结算表", board.length === 2 && board[0].rank === 1 && board[1].rank === 2,
    JSON.stringify(board.map((r) => ({ rank: r.rank, delta: r.delta }))));
  check("结算表积分变动零和", board.reduce((s, r) => s + (r.delta || 0), 0) === 0,
    board.map((r) => r.delta).join(","));
  check("胜者加分、败者扣分", board[0]?.delta > 0 && board[1]?.delta < 0,
    board.map((r) => r.delta).join(","));
  check("结算表带淘汰人数与表现维度",
    board[0]?.outlasted === 1 && board[1]?.outlasted === 0
    && typeof board[0]?.pressure === "number" && typeof board[0]?.efficiency === "number"
    && typeof board[0]?.discipline === "number",
    JSON.stringify(board[0] || {}).slice(0, 160));
  check("重连 / 新加入者也能拿到结算表",
    (last(a, "state")?.scoreboard || []).length === 2,
    String((last(a, "state")?.scoreboard || []).length));

  // 积分与战绩
  const pa = await get("/api/profile", { cookie: A.cookie });
  const pb = await get("/api/profile", { cookie: B.cookie });
  const winner = finishMsg?.winner === 1 ? pa : pb;
  const loser = finishMsg?.winner === 1 ? pb : pa;
  check("UNO 胜者 +1 胜", winner.data.profile?.byGame?.uno?.wins === 1, JSON.stringify(winner.data.profile?.byGame?.uno));
  check("UNO 败者 +1 负", loser.data.profile?.byGame?.uno?.losses === 1, JSON.stringify(loser.data.profile?.byGame?.uno));
  check("UNO 积分胜负分明",
    winner.data.profile.byGame.uno.rating > 1000 && loser.data.profile.byGame.uno.rating < 1000,
    `${winner.data.profile.byGame.uno.rating}/${loser.data.profile.byGame.uno.rating}`);
  check("五子棋战绩不受 UNO 影响",
    pa.data.profile.byGame?.gomoku?.wins === 0 && pa.data.profile?.rating === 1000,
    JSON.stringify(pa.data.profile?.byGame?.gomoku));

  const lb = await get("/api/leaderboard?game=uno", { cookie: A.cookie });
  check("UNO 排行榜可用且带积分",
    Array.isArray(lb.data) && lb.data.length >= 2 && typeof lb.data[0].rating === "number",
    JSON.stringify(lb.data?.[0] || {}).slice(0, 80));

  const gomokuLb = await get("/api/leaderboard?game=gomoku", { cookie: A.cookie });
  const gomokuNames = (gomokuLb.data || []).map((p) => p.name);
  check("五子棋排行榜不含 UNO 玩家", !gomokuNames.includes("UNO甲") && !gomokuNames.includes("UNO乙"),
    gomokuNames.join(","));

  const recent = await get("/api/games/recent?limit=20", { cookie: A.cookie });
  check("一局只写一条战绩（结算不重复）",
    (recent.data || []).filter((g) => g.game === "uno").length === 1,
    String((recent.data || []).filter((g) => g.game === "uno").length));
  const unoGame = (recent.data || []).find((g) => g.game === "uno");
  check("UNO 对局进入最近对局", !!unoGame && unoGame.move_count > 0, JSON.stringify(unoGame || {}).slice(0, 80));
  let savedBoard = [];
  try { savedBoard = JSON.parse(unoGame?.score_json || "[]"); } catch (e) { savedBoard = []; }
  check("结算明细写入对局记录", savedBoard.length === 2 && savedBoard[0].rank === 1,
    JSON.stringify(savedBoard.map((r) => r.rank)));

  // 观战者：座位满前第三人会坐 3 号位
  const C = await register(unique("unC"), "UNO丙");
  const c = await connect(C.cookie, room);
  await wait(400);
  check("第三人坐 3 号位", last(c, "state")?.you === 3, String(last(c, "state")?.you));
  check("对局结束后新加入者没有手牌", (last(c, "state")?.hand || []).length === 0);

  // ===== 3 人局：多人加分 / 多人减分 与结算明细 =====
  a.send(JSON.stringify({ type: "start" }));
  await wait(800);
  check("终局后可以直接开下一局（3 人）", last(a, "state")?.phase === "playing",
    last(a, "state")?.phase);
  // 先让当前回合主动摸一张（规则允许主动摸牌），这样回放里确定有一条 draw 事件，
  // 不依赖发牌运气——之前这条断言会因为"整局都摸得到可出的牌"偶发失败
  const conns3 = [{ seat: 1, ws: a }, { seat: 2, ws: b }, { seat: 3, ws: c }];
  const firstTurn = last(a, "state")?.turn;
  const firstWs = conns3.find((x) => x.seat === firstTurn)?.ws;
  if (firstWs) { firstWs.send(JSON.stringify({ type: "draw" })); await wait(300); }
  const actions3 = await playToEnd(conns3);
  check("3 人局能跑完", last(a, "state")?.phase === "finished", `步数=${actions3}`);

  const fin3 = last(a, "finished");
  const board3 = Array.isArray(fin3?.scoreboard) ? fin3.scoreboard : [];
  check("3 人局结算表覆盖 3 个座位且名次连续",
    board3.length === 3 && board3.map((r) => r.rank).join(",") === "1,2,3",
    board3.map((r) => r.rank).join(","));
  check("3 人局积分变动零和",
    board3.reduce((s, r) => s + (r.delta || 0), 0) === 0,
    board3.map((r) => r.delta).join(","));
  check("3 人局冠军加分、末位扣分", board3[0]?.delta > 0 && board3[2]?.delta < 0,
    board3.map((r) => r.delta).join(","));
  check("3 人局淘汰人数依次递减",
    board3[0]?.outlasted === 2 && board3[1]?.outlasted === 1 && board3[2]?.outlasted === 0,
    board3.map((r) => r.outlasted).join(","));

  const recentC = await get("/api/games/recent", { cookie: C.cookie });
  const g3 = (recentC.data || []).find((x) => x.game === "uno");
  check("3 号位的最近对局里有这局 UNO", !!g3 && !!g3.game_id, JSON.stringify(g3 || {}).slice(0, 80));
  if (g3) {
    const detail = await get("/api/game/" + encodeURIComponent(g3.game_id), { cookie: C.cookie });
    check("3 号位也能打开自己的对局详情（不再被 403）",
      detail.status === 200 && Array.isArray(detail.data?.scoreboard) && detail.data.scoreboard.length === 3,
      `status=${detail.status} rows=${detail.data?.scoreboard?.length}`);
    const rep = detail.data?.replay;
    check("对局详情带完整回放（初始牌局 + 事件）",
      !!rep && !!rep.initial && Array.isArray(rep.events) && rep.events.length > 0,
      JSON.stringify(rep ? Object.keys(rep) : null));
    check("回放记录三家初始手牌与牌堆顺序",
      !!rep && Object.keys(rep.initial.hands || {}).length === 3
      && Array.isArray(rep.initial.deck) && rep.initial.deck.length > 0,
      rep ? `hands=${Object.keys(rep.initial.hands || {}).length} deck=${rep.initial.deck?.length}` : "");
    check("回放包含出牌/摸牌等操作事件",
      !!rep && rep.events.some((e) => e.t === "play") && rep.events.some((e) => e.t === "draw" || e.t === "pass"),
      rep ? rep.events.map((e) => e.t).slice(0, 12).join(",") : "");
  }

  closeAll([a, b, c]);
  await wait(100);
}
