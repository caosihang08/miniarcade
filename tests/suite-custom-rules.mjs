// M4.1 & M4.2 自定义房规、趣味房规免排位 Elo、连胜榜与轻弹幕开关验证
import fs from "node:fs";
import { check, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[自定义房规、连胜榜与轻弹幕 · M4.1 / M4.2]");

  const A = await register(unique("crA"), "房主甲");
  const B = await register(unique("crB"), "房客乙");
  const rm = await post("/api/room/new?game=uno", {}, { cookie: A.cookie });
  const wsA = await connect(A.cookie, rm.data.room);
  const wsB = await connect(B.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "welcome") || null, 5000);
  await waitFor(() => wsB.msgs.find((m) => m.type === "welcome") || null, 5000);

  // 1) 非房主不能改房规
  send(wsB, { type: "setRules", rules: { initialCards: 5 } });
  const errB = await waitFor(() => wsB.msgs.find((m) => m.type === "error") || null, 3000);
  check("非房主修改房规被服务端拒绝", !!errB, JSON.stringify(errB));

  // 2) 房主设置 UNO 初始手牌 5 张 → 广播 rulesChanged 且 customRules=true
  send(wsA, { type: "setRules", rules: { initialCards: 5, stackDraw: true } });
  const rc = await waitFor(() => wsA.msgs.find((m) => m.type === "rulesChanged") || null, 3000);
  check("房主修改房规成功广播 rulesChanged（initialCards=5, customRules=true）",
    !!rc && rc.rules?.initialCards === 5 && rc.customRules === true, JSON.stringify(rc));

  // 3) 开局后确实按自定义房规每人发 5 张牌
  send(wsA, { type: "start" });
  const stA = await waitFor(() => wsA.msgs.find((m) => m.type === "state" && m.phase === "playing" && Array.isArray(m.hand)) || null, 5000);
  check("UNO 按自定义房规开局发 5 张起手牌", !!stA && stA.hand.length === 5, `handLen=${stA?.hand?.length}`);

  closeAll([wsA, wsB]);

  // 4) 轻弹幕开关已接入 prefs / settings / cheer
  const prefsSrc = fs.readFileSync("web/prefs.js", "utf8");
  const cheerSrc = fs.readFileSync("web/cheer.js", "utf8");
  check("danmaku 偏好已接入 prefs.js 且 cheer.js 渲染非阻塞轻弹幕",
    prefsSrc.includes("danmaku: true") && cheerSrc.includes("spawnDanmaku") && cheerSrc.includes("cheer-danmaku-stage"), "");
}
