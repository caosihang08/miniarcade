// M1.3 快速匹配队列（Matchmaker DO）：鉴权、2人/3人凑桌、空位秒进、取消与兜底开房
import { check, get, post, register, unique, connect, waitFor, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[一键快速匹配 · M1.3]");

  // 1) 未登录调用匹配接口返回 401
  const noAuth = await post("/api/match/join", { game: "snake" });
  check("未登录调用 /api/match/join 被拒（401）", noAuth.status === 401, `status=${noAuth.status}`);

  const A = await register(unique("mmA"), "匹配甲");
  const B = await register(unique("mmB"), "匹配乙");
  const C = await register(unique("mmC"), "匹配丙");

  // 2) 两人匹配贪吃蛇：第 1 人进入队列，第 2 人立刻撮合成功并拿到同一房间号
  const j1 = await post("/api/match/join", { game: "snake" }, { cookie: A.cookie });
  check("首位玩家进入队列（waiting，1/2）",
    j1.status === 200 && j1.data?.matched === false && j1.data?.status === "waiting" && !!j1.data?.ticket,
    JSON.stringify(j1.data || null));

  const j2 = await post("/api/match/join", { game: "snake" }, { cookie: B.cookie });
  check("第二位玩家加入后立刻撮合成局",
    j2.status === 200 && j2.data?.matched === true && /^\d{6}$/.test(String(j2.data?.room || "")),
    JSON.stringify(j2.data || null));

  const st1 = await get(`/api/match/status?ticket=${encodeURIComponent(j1.data.ticket)}`, { cookie: A.cookie });
  check("首位玩家轮询状态拿到同一房间号",
    st1.status === 200 && st1.data?.matched === true && st1.data?.room === j2.data?.room,
    JSON.stringify(st1.data || null));

  // 3) 三人游戏（斗地主）：前两人等待，第三人撮合全部三人
  const d1 = await post("/api/match/join", { game: "doudizhu" }, { cookie: A.cookie });
  const d2 = await post("/api/match/join", { game: "doudizhu" }, { cookie: B.cookie });
  const d3 = await post("/api/match/join", { game: "doudizhu" }, { cookie: C.cookie });
  check("斗地主需 3 人凑齐：前 2 人等待、第 3 人立刻成桌",
    d1.data?.matched === false && d2.data?.matched === false && d2.data?.queued === 2 && d2.data?.need === 3
    && d3.data?.matched === true && /^\d{6}$/.test(String(d3.data?.room || "")),
    `d1=${d1.data?.matched} d2=${d2.data?.queued}/${d2.data?.need} d3=${d3.data?.room}`);

  const dst1 = await get(`/api/match/status?ticket=${encodeURIComponent(d1.data.ticket)}`, { cookie: A.cookie });
  const dst2 = await get(`/api/match/status?ticket=${encodeURIComponent(d2.data.ticket)}`, { cookie: B.cookie });
  check("斗地主 3 人拿到同一个房间号",
    dst1.data?.room === d3.data?.room && dst2.data?.room === d3.data?.room,
    `${dst1.data?.room} / ${dst2.data?.room} / ${d3.data?.room}`);

  // 4) 公开等座房秒进（open_room）
  const openRm = await post("/api/room/new?game=tetris", {}, { cookie: A.cookie });
  const wsA = await connect(A.cookie, openRm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "welcome") || null, 5000);
  const fast = await post("/api/match/join", { game: "tetris" }, { cookie: B.cookie });
  check("存在公开有人的等座房时秒进该房（source=open_room）",
    fast.status === 200 && fast.data?.matched === true && fast.data?.room === openRm.data.room && fast.data?.source === "open_room",
    JSON.stringify(fast.data || null));
  closeAll([wsA]);

  // 5) 取消匹配 + 超时兜底开房
  const w = await post("/api/match/join", { game: "go" }, { cookie: C.cookie });
  const cRes = await post("/api/match/cancel", {}, { cookie: C.cookie });
  const afterCancel = await get(`/api/match/status?ticket=${encodeURIComponent(w.data.ticket)}`, { cookie: C.cookie });
  check("取消匹配后票据失效",
    cRes.status === 200 && afterCancel.data?.status === "expired",
    JSON.stringify(afterCancel.data || null));

  const fb = await post("/api/match/fallback", { game: "go" }, { cookie: C.cookie });
  check("兜底开房接口分配有效公开房间",
    fb.status === 200 && fb.data?.ok === true && /^\d{6}$/.test(String(fb.data?.room || "")),
    JSON.stringify(fb.data || null));
}
