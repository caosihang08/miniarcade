// 对局规则：落子同步、轮次校验、五连、认输、悔棋、积分与棋谱
import { check, register, get, post, connect, createRoom, last, send, wait, unique, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[对局规则与成长数据]");

  const A = await register(unique("gA"), "对局甲");
  const B = await register(unique("gB"), "对局乙");
  check("两个对局账号就绪", A.status === 200 && B.status === 200);

  const room = await createRoom(A.cookie);
  check("房间号分配成功", /^\d{6}$/.test(room || ""), String(room));

  const a = await connect(A.cookie, room);
  await wait(150);
  const b = await connect(B.cookie, room);
  await wait(300);

  check("先到的执黑、后到的执白",
    last(a, "welcome")?.player === 1 && last(b, "welcome")?.player === 2,
    `${last(a, "welcome")?.player}/${last(b, "welcome")?.player}`);
  check("两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

  // 轮次校验：白方抢下
  send(b, { type: "move", row: 1, col: 1 });
  await wait(200);
  check("没轮到时落子被拒", !!last(b, "error"), JSON.stringify(last(b, "error")));

  // 正常交替
  send(a, { type: "move", row: 7, col: 7 });
  await wait(200);
  check("黑棋落子同步给白方", last(b, "move")?.row === 7 && last(b, "move")?.player === 1);
  check("落子后计时数据下发", typeof last(b, "move")?.elapsed?.["1"] === "number");

  // 悔棋：请求 + 同意
  send(a, { type: "undoRequest" });
  await wait(200);
  check("对方收到悔棋请求", last(b, "undoRequested")?.by === 1);
  send(b, { type: "undoAccept" });
  await wait(350);
  const st = last(b, "state");
  check("同意后棋盘回退", st?.board?.[7]?.[7] === 0 && st?.currentPlayer === 1, JSON.stringify(st?.lastMove));

  // 五连取胜
  const blackLine = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]];
  for (let i = 0; i < 5; i++) {
    send(a, { type: "move", row: blackLine[i][0], col: blackLine[i][1] });
    await wait(140);
    if (i < 4) { send(b, { type: "move", row: 9, col: i }); await wait(140); }
  }
  await wait(500);
  const res = last(b, "result");
  check("五连判定为黑胜", res?.winner === 1 && res?.reason === "five", JSON.stringify(res));

  const profA = await get("/api/profile", { cookie: A.cookie });
  const profB = await get("/api/profile", { cookie: B.cookie });
  check("胜者战绩 +1 胜", profA.data.profile?.wins === 1, String(profA.data.profile?.wins));
  check("败者战绩 +1 负", profB.data.profile?.losses === 1, String(profB.data.profile?.losses));
  check("胜者积分上升", (profA.data.profile?.rating ?? 0) > 1000, String(profA.data.profile?.rating));
  check("败者积分下降", (profB.data.profile?.rating ?? 9999) < 1000, String(profB.data.profile?.rating));
  check("积分守恒（双方增减相等）",
    (profA.data.profile.rating - 1000) === (1000 - profB.data.profile.rating),
    `${profA.data.profile.rating} / ${profB.data.profile.rating}`);

  // 棋谱
  const recent = await get("/api/games/recent", { cookie: A.cookie });
  check("最近对局列表有记录", Array.isArray(recent.data) && recent.data.length >= 1, String(recent.data?.length));
  const gameId = recent.data?.[0]?.game_id;
  check("对局记录带结束原因与手数",
    recent.data?.[0]?.reason === "five" && recent.data?.[0]?.move_count === 9,
    JSON.stringify(recent.data?.[0] || {}).slice(0, 120));

  const detail = await get("/api/game/" + encodeURIComponent(gameId), { cookie: A.cookie });
  check("棋谱详情返回完整走子", detail.status === 200 && detail.data.moves?.length === 9, String(detail.data.moves?.length));
  check("棋谱记录双方身份", detail.data.black_user_id && detail.data.white_user_id);

  const other = await register(unique("gC"), "路人");
  const forbidden = await get("/api/game/" + encodeURIComponent(gameId), { cookie: other.cookie });
  check("非当事人看不到别人的棋谱（403）", forbidden.status === 403, String(forbidden.status));

  // 重开
  send(a, { type: "restartRequest" });
  await wait(150);
  send(b, { type: "restartAccept" });
  await wait(450);
  const fresh = last(b, "state");
  check("双方同意后重开，棋盘清空", fresh?.phase === "playing" && fresh?.board?.[0]?.[0] === 0, String(fresh?.phase));

  // 认输
  send(a, { type: "resign" });
  await wait(450);
  const rr = last(b, "result");
  check("认输后判对方胜", rr?.winner === 2 && rr?.reason === "resign", JSON.stringify(rr));
  const rec2 = await get("/api/games/recent", { cookie: B.cookie });
  check("认输局也写入棋谱", rec2.data?.[0]?.reason === "resign", JSON.stringify(rec2.data?.[0] || {}).slice(0, 120));

  const stats = await get("/api/stats");
  check("站点数据接口可访问", stats.status === 200 && stats.data.games >= 1, JSON.stringify(stats.data));

  closeAll([a, b]);
  await wait(100);
}
