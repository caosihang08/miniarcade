// 房间可见性与容量：公开/私密房间、首页列表、UNO 12 人座位
import { check, register, get, post, connect, wait, unique, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[房间可见性与容量]");

  const A = await register(unique("rmA"), "房主");
  const B = await register(unique("rmB"), "路人");
  const C = await register(unique("rmC"), "丙");
  const D = await register(unique("rmD"), "丁");
  const E = await register(unique("rmE"), "戊");
  check("五个账号就绪", [A, B, C, D, E].every((x) => x.status === 200));

  // 公开五子棋房
  const pubG = await post("/api/room/new", {}, { cookie: A.cookie });
  check("公开五子棋房创建成功", /^\d{6}$/.test(pubG.data.room || ""), JSON.stringify(pubG.data));
  check("五子棋上限 2 人", pubG.data.maxPlayers === 2, String(pubG.data.maxPlayers));

  // 私密 UNO 房
  const privU = await post("/api/room/new?game=uno&private=1", {}, { cookie: A.cookie });
  check("私密 UNO 房创建成功", privU.data.isPublic === false, JSON.stringify(privU.data));

  // 公开 UNO 房
  const pubU = await post("/api/room/new?game=uno", {}, { cookie: A.cookie });
  check("UNO 上限 12 人", pubU.data.maxPlayers === 12, String(pubU.data.maxPlayers));

  const list = await get("/api/rooms", { cookie: B.cookie });
  const ids = (list.data || []).map((r) => r.room_id);
  check("首页列表包含公开五子棋房", ids.includes(pubG.data.room), ids.join(","));
  check("首页列表包含公开 UNO 房", ids.includes(pubU.data.room));
  check("私密房不出现在首页列表", !ids.includes(privU.data.room));

  const row = (list.data || []).find((r) => r.room_id === pubU.data.room);
  check("列表展示房主与人数上限",
    row && row.host_name === "房主" && row.max_players === 12 && row.phase === "waiting",
    JSON.stringify(row || {}));

  // 私密房仍然可以凭房间号进入
  const chk = await get("/api/room/check?room=" + privU.data.room, { cookie: B.cookie });
  check("私密房凭房间号仍可校验通过", chk.data.exists === true && chk.data.game === "uno");

  // 未登录也能看到房间列表（方便先逛再登录）
  const anon = await get("/api/rooms");
  check("未登录可查看公开房间列表", anon.status === 200 && Array.isArray(anon.data));

  // UNO 12 人容量：第 5 个人应该拿到座位 5（以前会被当观众）
  const sockets = [];
  sockets.push(await connect(A.cookie, pubU.data.room));
  await wait(150);
  sockets.push(await connect(B.cookie, pubU.data.room));
  await wait(150);
  sockets.push(await connect(C.cookie, pubU.data.room));
  await wait(150);
  sockets.push(await connect(D.cookie, pubU.data.room));
  await wait(150);
  sockets.push(await connect(E.cookie, pubU.data.room));
  await wait(500);

  const seats = sockets.map((ws) => {
    const st = [...ws.msgs].reverse().find((m) => m.type === "state");
    return st ? st.you : -1;
  });
  check("5 人都拿到座位（UNO 已扩到 12 人）",
    seats.join(",") === "1,2,3,4,5", seats.join(","));

  const st5 = [...sockets[4].msgs].reverse().find((m) => m.type === "state");
  check("5 号位也能看到自己的手牌区（当前为未开局）", Array.isArray(st5?.hand), typeof st5?.hand);

  closeAll(sockets);
  await wait(150);
}
