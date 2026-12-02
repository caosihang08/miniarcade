// UNO：发牌、轮次、出牌合法性、整局跑通、积分与记录
import { check, register, get, connect, last, wait, unique, closeAll, BASE } from "./lib.mjs";

function playable(card, top, color) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === color) return true;
  if (top && card.v === top.v) return true;
  return false;
}

export default async function run() {
  console.log("\n[UNO 规则]");

  const A = await register(unique("unA"), "UNO甲");
  const B = await register(unique("unB"), "UNO乙");
  check("两个 UNO 账号就绪", A.status === 200 && B.status === 200);

  const roomRes = await get("/api/room/new?game=uno", { cookie: A.cookie });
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
  await wait(500);
  const st = last(a, "state");
  check("开始后进入对局", st?.phase === "playing", st?.phase);
  check("每人 7 张牌", st?.hand?.length === 7 && last(b, "state")?.hand?.length === 7);
  check("有翻开的第一张牌", !!st?.top?.v, JSON.stringify(st?.top));
  check("双方手牌互不可见", JSON.stringify(st.hand) !== JSON.stringify(last(b, "state").hand));

  // 抢出牌被拒
  const notTurn = st.turn === 1 ? b : a;
  notTurn.send(JSON.stringify({ type: "play", cardId: "c999" }));
  await wait(200);
  check("非当前回合出牌被拒", !!last(notTurn, "error"));

  // 机器对局
  const wsOf = (seat) => (seat === 1 ? a : b);
  let actions = 0;
  let finished = false;
  while (actions < 240) {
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

  const recent = await get("/api/games/recent", { cookie: A.cookie });
  const unoGame = (recent.data || []).find((g) => g.game === "uno");
  check("UNO 对局进入最近对局", !!unoGame && unoGame.move_count > 0, JSON.stringify(unoGame || {}).slice(0, 80));

  // 观战者：座位满前第三人会坐 3 号位
  const C = await register(unique("unC"), "UNO丙");
  const c = await connect(C.cookie, room);
  await wait(400);
  check("第三人坐 3 号位", last(c, "state")?.you === 3, String(last(c, "state")?.you));
  check("对局结束后新加入者没有手牌", (last(c, "state")?.hand || []).length === 0);

  closeAll([a, b, c]);
  await wait(100);
}
