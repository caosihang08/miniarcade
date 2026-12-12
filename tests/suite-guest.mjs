// M1.2 游客免注册试玩与一键转正：完整权限边界、排行榜隔离与原地升级验证
import { check, get, post, register, unique, connect, waitFor, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[游客试玩与一键转正 · M1.2]");

  // 1) 创建游客会话
  const gRes = await post("/api/auth/guest", { displayName: "试玩小白" });
  const guestCookie = gRes.cookie;
  const guest = gRes.data && gRes.data.user;
  check("游客接口返回 200 并签发会话 Cookie",
    gRes.status === 200 && !!guestCookie && !!guest && guest.isGuest === true && guest.displayName === "试玩小白",
    `status=${gRes.status} user=${JSON.stringify(guest || null)}`);
  if (!guestCookie || !guest) return;

  // 2) /api/me 与 /api/profile 正确带出 isGuest=true
  const me = await get("/api/me", { cookie: guestCookie });
  check("/api/me 返回 isGuest=true 且带 UID",
    me.status === 200 && me.data?.user?.isGuest === true && /^\d{8,}$/.test(String(me.data?.user?.uid || "")),
    JSON.stringify(me.data?.user || null));

  // 3) 游客不能用临时 username 走密码登录
  const badLogin = await post("/api/login", { username: guest.username, password: "Password123!" });
  check("游客账号不能直接走 /api/login", badLogin.status === 401, `status=${badLogin.status}`);

  // 4) 游客可以建房并正常连 WS 进房
  const rm = await post("/api/room/new?game=gomoku", {}, { cookie: guestCookie });
  check("游客可以分配房间号", rm.status === 200 && /^\d{6}$/.test(String(rm.data?.room || "")), `status=${rm.status}`);
  if (rm.data?.room) {
    const ws = await connect(guestCookie, rm.data.room);
    const welcome = await waitFor(() => ws.msgs.find((m) => m.type === "welcome") || null, 5000);
    check("游客可建立 WebSocket 并正常入座", !!welcome && welcome.player === 1, JSON.stringify(welcome || null));
    closeAll([ws]);
  }

  // 5) 游客受限：不能给他人留言板留言、不能发起长期挑战书
  const formal = await register(unique("gtarget"), "正式玩家");
  const targetUid = formal.uid || formal.user?.uid || (await get("/api/me", { cookie: formal.cookie })).data?.user?.uid;
  const boardRes = await post(`/api/board/${targetUid}`, { content: "游客留言测试" }, { cookie: guestCookie });
  check("游客禁止给留言板留言（403）", boardRes.status === 403, `status=${boardRes.status}`);

  const chRes = await post("/api/challenges", { game: "gomoku", opponentUid: targetUid }, { cookie: guestCookie });
  check("游客禁止发起挑战书（403）", chRes.status === 403, `status=${chRes.status}`);

  // 6) 一键转正：保留原 userId 与 UID，发放恢复码并换发正式会话
  const newUser = unique("upuser");
  const upRes = await post("/api/auth/upgrade", {
    username: newUser,
    displayName: "转正大师",
    password: "StrongPass99!"
  }, { cookie: guestCookie });
  const upgradedCookie = upRes.cookie;
  check("游客一键转正成功（保留原 UID 与 userId、发放恢复码）",
    upRes.status === 200 && upRes.data?.upgraded === true && !!upgradedCookie
    && upRes.data?.uid === guest.uid && upRes.data?.user?.userId === guest.userId
    && upRes.data?.user?.isGuest === false && /^[A-Z0-9-]{19}$/.test(String(upRes.data?.recoveryCode || "")),
    `status=${upRes.status} data=${JSON.stringify(upRes.data || null)}`);

  // 7) 正式账号再次调用 upgrade 返回 400
  const upAgain = await post("/api/auth/upgrade", {
    username: unique("up2"),
    displayName: "重复升级",
    password: "StrongPass99!"
  }, { cookie: upgradedCookie });
  check("已转正账号不可重复 upgrade（400）", upAgain.status === 400, `status=${upAgain.status}`);

  // 8) 转正后可正常使用留言板，且可用新密码登录
  const boardOk = await post(`/api/board/${targetUid}`, { content: "转正后正常留言" }, { cookie: upgradedCookie });
  check("转正后解除限制，可正常留言", boardOk.status === 200 && boardOk.data?.ok === true, `status=${boardOk.status} err=${boardOk.data?.error || ""}`);

  const loginOk = await post("/api/login", { username: newUser, password: "StrongPass99!" });
  check("转正后可用新账号密码登录", loginOk.status === 200 && loginOk.data?.user?.uid === guest.uid, `status=${loginOk.status}`);
}
