// M4.3 第十一款游戏：霓虹桌面冰球（Neon Air Hockey）物理引擎单测、镜像一致与实时 30Hz WS 联机验证
import fs from "node:fs";
import crypto from "node:crypto";
import { check, post, register, unique, connect, send, waitFor, closeAll } from "./lib.mjs";
import * as H from "../worker/hockey-rules.js";

const md5 = (p) => crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex");

export default async function run() {
  console.log("\n[霓虹桌面冰球 Air Hockey · M4.3 Game #11]");

  // 1) 规则镜像字节级一致
  check("web/hockey-core.js 与 worker/hockey-rules.js 逐字节一致",
    md5("web/hockey-core.js") === md5("worker/hockey-rules.js"), "");

  // 2) 物理引擎单测：球拍撞击、速度上限、边壁反弹与破门得分
  const g = H.createMatch();
  g.freeze = 0;
  g.puck = { x: H.W / 2, y: H.H - 150, vx: 0, vy: 5 };
  g.mallets[1].x = H.W / 2; g.mallets[1].y = H.H - 110;
  g.mallets[1].tx = H.W / 2; g.mallets[1].ty = H.H - 140;
  let hitSeen = false;
  for (let i = 0; i < 6; i++) {
    const r = H.stepPhysics(g);
    if (r.hit) hitSeen = true;
  }
  check("球拍撞击冰球产生向上反向冲量且速度受上限保护",
    hitSeen && g.puck.vy < 0 && Math.hypot(g.puck.vx, g.puck.vy) <= H.MAX_PUCK_SPEED + 0.01,
    JSON.stringify(g.puck));

  // 模拟直射球门得分
  g.freeze = 0;
  g.puck = { x: H.W / 2, y: 12, vx: 0, vy: -14 };
  let scored = 0;
  for (let i = 0; i < 6; i++) {
    const r = H.stepPhysics(g);
    if (r.goalBy) { scored = r.goalBy; break; }
  }
  check("冰球进入顶部球门判定 1 号位得分并重置发球",
    scored === 1 && g.scores[1] === 1 && g.freeze > 0, JSON.stringify({ scored, scores: g.scores }));

  // 3) 真实 WS 房间联机：建房 → 补电脑 → 开局 → 收到实时物理帧 frame
  const A = await register(unique("hkA"), "冰球手");
  const rm = await post("/api/room/new?game=hockey", {}, { cookie: A.cookie });
  check("桌面冰球建房成功且 maxPlayers=2", rm.status === 200 && rm.data?.game === "hockey" && rm.data?.maxPlayers === 2, JSON.stringify(rm.data));

  const wsA = await connect(A.cookie, rm.data.room);
  await waitFor(() => wsA.msgs.find((m) => m.type === "welcome") || null, 5000);
  send(wsA, { type: "addBot", level: "normal" });
  await waitFor(() => wsA.msgs.find((m) => m.type === "state" && (m.players || []).filter((p) => p.player > 0).length === 2) || null, 4000);

  send(wsA, { type: "start" });
  const frame1 = await waitFor(() => wsA.msgs.find((m) => m.type === "frame" && m.f >= 3) || null, 5000);
  check("开局后服务端 30Hz 权威物理循环持续广播 frame",
    !!frame1 && typeof frame1.px === "number" && typeof frame1.m1x === "number", JSON.stringify(frame1));

  // 发送球拍移动意图 + ping/pong
  send(wsA, { type: "move", x: 180, y: 620 });
  const t0 = Date.now();
  send(wsA, { type: "ping", t: t0 });
  const pong = await waitFor(() => wsA.msgs.find((m) => m.type === "pong" && m.t === t0) || null, 3000);
  check("冰球房间高频物理期间零锁 ping/pong 照常瞬时响应", !!pong && pong.t === t0, JSON.stringify(pong));

  closeAll([wsA]);
}
