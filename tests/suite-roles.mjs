// 座位选择 / 房主转移 / 观战看手牌
import { check, register, get, post, connect, last, wait, unique, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[座位 / 房主 / 观战看牌]");

  const A = await register(unique("rlA"), "房主甲");
  const B = await register(unique("rlB"), "玩家乙");
  const C = await register(unique("rlC"), "观战丙");
  const pa = await get("/api/profile", { cookie: A.cookie });
  const pb = await get("/api/profile", { cookie: B.cookie });
  const uidB = pb.data.profile.uid;

  // ===== 五子棋：观战身份、指定空位、房主转移 =====
  const room = (await post("/api/room/new", {}, { cookie: A.cookie })).data.room;
  const a = await connect(A.cookie, room, { mode: "play" });
  await wait(250);
  check("房主自动坐 1 号位", last(a, "welcome")?.player === 1, String(last(a, "welcome")?.player));
  check("房主标识随快照下发",
    last(a, "state")?.players?.find((p) => p.player === 1)?.isHost === true,
    JSON.stringify(last(a, "state")?.players?.[0] || {}));

  const b = await connect(B.cookie, room, { mode: "spectate" });
  await wait(350);
  check("选择观战进入时不占座", last(b, "welcome")?.player === 0, String(last(b, "welcome")?.player));
  b.send(JSON.stringify({ type: "sit", seat: 2 }));
  await wait(300);
  check("观战者可以点空位入座", last(b, "seat")?.player === 2, String(last(b, "seat")?.player));
  check("两人到齐自动开局", last(a, "state")?.phase === "playing", last(a, "state")?.phase);
  b.send(JSON.stringify({ type: "stand" }));
  await wait(250);
  check("对局中不能退出座位", !!last(b, "error"), JSON.stringify(last(b, "error")));

  a.send(JSON.stringify({ type: "leave" }));
  await wait(600);
  check("房主离开后转交给最早的玩家",
    last(b, "hostChanged")?.hostUid === uidB,
    JSON.stringify(last(b, "hostChanged")));
  check("新房主标识更新",
    last(b, "state")?.players?.find((p) => p.player === 2)?.isHost === true,
    JSON.stringify(last(b, "state")?.players || []));
  closeAll([a, b]);
  await wait(200);

  // ===== 房主独自离开：房间解散 =====
  const room2 = (await post("/api/room/new", {}, { cookie: A.cookie })).data.room;
  const d = await connect(A.cookie, room2, { mode: "play" });
  await wait(250);
  d.send(JSON.stringify({ type: "leave" }));
  await wait(600);
  check("房主独自离开会解散房间", !!last(d, "roomClosed"), JSON.stringify(last(d, "roomClosed")));
  const gone = await get("/api/room/check?room=" + room2, { cookie: A.cookie });
  check("解散后房间号失效", gone.data.exists === false, JSON.stringify(gone.data));

  // ===== UNO：观战入座 / 看指定玩家手牌 =====
  const uroom = (await post("/api/room/new?game=uno", {}, { cookie: A.cookie })).data.room;
  const ua = await connect(A.cookie, uroom, { mode: "play" });
  await wait(250);
  const ub = await connect(B.cookie, uroom, { mode: "play" });
  await wait(300);
  const uc = await connect(C.cookie, uroom, { mode: "spectate" });
  await wait(300);
  check("UNO 观战者不占座", last(uc, "state")?.you === 0, String(last(uc, "state")?.you));

  uc.send(JSON.stringify({ type: "sit", seat: 3 }));
  await wait(250);
  check("UNO 观战者可以入座 3 号位", last(uc, "state")?.you === 3, String(last(uc, "state")?.you));
  uc.send(JSON.stringify({ type: "stand" }));
  await wait(250);
  check("UNO 等待阶段可以转回观战", last(uc, "state")?.you === 0, String(last(uc, "state")?.you));

  ua.send(JSON.stringify({ type: "start" }));
  await wait(900);
  const handA = last(ua, "state")?.hand || [];
  check("UNO 开局成功", last(ua, "state")?.phase === "playing", last(ua, "state")?.phase);

  uc.send(JSON.stringify({ type: "peek", seat: 1 }));
  await wait(350);
  const peek = last(uc, "peek");
  check("观战者可以查看指定玩家手牌",
    !!peek && peek.seat === 1 && Array.isArray(peek.hand) && peek.hand.length === handA.length,
    JSON.stringify(peek || {}).slice(0, 100));
  check("看手牌不会附带牌堆信息",
    !!peek && !("deck" in peek) && !("deckCount" in peek) && !("top" in peek),
    Object.keys(peek || {}).join(","));

  ua.send(JSON.stringify({ type: "peek", seat: 2 }));
  await wait(250);
  check("玩家不能查看别人手牌", !!last(ua, "error"), JSON.stringify(last(ua, "error")));

  closeAll([ua, ub, uc]);
  await wait(200);
}
