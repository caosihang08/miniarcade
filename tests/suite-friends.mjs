// M3.3 好友系统、在局状态、房内拉人邀请与游客权限边界验证
import { check, get, post, register, unique } from "./lib.mjs";

export default async function run() {
  console.log("\n[好友系统与房内邀请 · M3.3]");

  const A = await register(unique("frA"), "老友甲");
  const B = await register(unique("frB"), "老友乙");
  const meA = (await get("/api/me", { cookie: A.cookie })).data.user;
  const meB = (await get("/api/me", { cookie: B.cookie })).data.user;

  // 1) 未登录拦截
  const unauth = await get("/api/friends");
  check("未登录 GET /api/friends 返回 401", unauth.status === 401, `status=${unauth.status}`);

  // 2) 游客禁止加好友（403）
  const gRes = await post("/api/auth/guest", {});
  const gCookie = gRes.cookie || "";
  const gReq = await post("/api/friends/request", { uid: meA.uid }, { cookie: gCookie });
  check("游客发起好友申请被拦截（403）", gReq.status === 403, `status=${gReq.status}`);

  // 3) 不能加自己
  const selfReq = await post("/api/friends/request", { uid: meA.uid }, { cookie: A.cookie });
  check("不能添加自己为好友（400）", selfReq.status === 400, `status=${selfReq.status}`);

  // 4) A 向 B 发送申请 → B 在 incoming 看到 → B 同意 → 双方成为好友
  const req1 = await post("/api/friends/request", { uid: meB.uid }, { cookie: A.cookie });
  check("A 向 B 发起好友申请成功（pending）", req1.status === 200 && req1.data?.status === "pending", JSON.stringify(req1.data));

  const listB0 = await get("/api/friends", { cookie: B.cookie });
  check("B 在 incoming 列表看到 A 的申请",
    listB0.status === 200 && (listB0.data?.incoming || []).some((x) => x.uid === meA.uid),
    JSON.stringify(listB0.data?.incoming));

  // 非好友不能发房间邀请（403）
  const rm = await post("/api/room/new?game=gomoku", {}, { cookie: A.cookie });
  const preInv = await post("/api/friends/invite", { uid: meB.uid, roomId: rm.data.room, game: "gomoku" }, { cookie: A.cookie });
  check("非好友发起房内邀请被拒（403）", preInv.status === 403, `status=${preInv.status}`);

  const acc = await post("/api/friends/respond", { uid: meA.uid, action: "accept" }, { cookie: B.cookie });
  check("B 同意好友申请成功（accepted）", acc.status === 200 && acc.data?.status === "accepted", JSON.stringify(acc.data));

  const listA1 = await get("/api/friends", { cookie: A.cookie });
  check("同意后 A 的好友列表出现 B",
    listA1.status === 200 && (listA1.data?.friends || []).some((x) => x.uid === meB.uid),
    JSON.stringify(listA1.data?.friends));

  // 5) 好友发房内邀请 → B 轮询 /api/invites/poll 收到 → dismiss 后消失
  const inv = await post("/api/friends/invite", { uid: meB.uid, roomId: rm.data.room, game: "gomoku" }, { cookie: A.cookie });
  check("好友发起房内邀请成功", inv.status === 200 && inv.data?.ok === true && !!inv.data?.id, JSON.stringify(inv.data));

  const poll1 = await get("/api/invites/poll", { cookie: B.cookie });
  check("B 轮询 /api/invites/poll 收到 A 的房间邀请",
    poll1.status === 200 && (poll1.data?.invites || []).some((x) => x.id === inv.data.id && x.roomId === rm.data.room),
    JSON.stringify(poll1.data?.invites));

  const dis = await post("/api/invites/dismiss", { id: inv.data.id }, { cookie: B.cookie });
  const poll2 = await get("/api/invites/poll", { cookie: B.cookie });
  check("忽略邀请后 /api/invites/poll 不再返回该条",
    dis.status === 200 && !(poll2.data?.invites || []).some((x) => x.id === inv.data.id),
    JSON.stringify(poll2.data?.invites));

  // 6) 删除好友
  const rem = await post("/api/friends/respond", { uid: meB.uid, action: "remove" }, { cookie: A.cookie });
  const listA2 = await get("/api/friends", { cookie: A.cookie });
  check("删除好友后双方关系清空",
    rem.status === 200 && !(listA2.data?.friends || []).some((x) => x.uid === meB.uid),
    JSON.stringify(listA2.data?.friends));
}
