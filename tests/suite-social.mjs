// 社交能力：公开主页、静默行动、观战入口、留言板、局内快捷发言
import { check, register, get, post, connect, createRoom, last, send, wait, unique, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[社交：观战 / 静默 / 留言板 / 发言]");

  const A = await register(unique("soA"), "甲");
  const B = await register(unique("soB"), "乙");
  const C = await register(unique("soC"), "丙");
  check("三个账号就绪", A.status === 200 && B.status === 200 && C.status === 200);
  const uidA = A.data.uid, uidB = B.data.uid;

  // ---- 公开主页 ----
  const pub = await get("/api/user/" + uidB, { cookie: A.cookie });
  check("可按 UID 打开他人主页", pub.status === 200 && pub.data.profile.displayName === "乙", String(pub.status));
  check("公开主页不含登录账号", !JSON.stringify(pub.data).includes(B.username));
  check("他人看不到对方的静默设置", pub.data.profile.silent === false && pub.data.profile.isSelf === false);
  const badUid = await get("/api/user/abc", { cookie: A.cookie });
  check("非法 UID 返回 400", badUid.status === 400, String(badUid.status));

  // ---- 静默行动 ----
  const on = await post("/api/profile", { silent: true }, { cookie: C.cookie });
  check("可以开启静默行动", on.status === 200 && on.data.silent === true, JSON.stringify(on.data));

  // ---- 建房对局，观察观战列表 ----
  const room = await createRoom(A.cookie);
  const a = await connect(A.cookie, room);
  await wait(150);
  const b = await connect(B.cookie, room);
  await wait(300);
  check("两人到齐开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

  const c = await connect(C.cookie, room); // 静默观战者
  await wait(350);
  const names = (last(b, "state")?.players || []).map(p => p.name);
  check("静默观战者不出现在观战列表", !names.includes("丙"), names.join(","));
  check("对局双方始终在列表里", names.includes("甲") && names.includes("乙"), names.join(","));
  check("列表项带 UID（可点开主页）", (last(b, "state")?.players || []).every(p => typeof p.uid === "string"));

  // 关掉静默后重连，应重新可见
  await post("/api/profile", { silent: false }, { cookie: C.cookie });
  const c2 = await connect(C.cookie, room);
  await wait(500);
  const names2 = (last(b, "state")?.players || []).map(p => p.name);
  check("关闭静默后重新可见", names2.includes("丙"), names2.join(","));

  // ---- 观战入口：对局中的玩家带出房间号 ----
  // 排行榜**只取前 20 名**：全套 30 个套件跑下来，gomoku 账号数已超过 20，
  // 一个新账号完全可能不在榜上 —— 那不代表「没有观战入口」。
  // 所以改查本人主页的 inGame / activeRoom（权威、不受前 20 名上限影响）；
  // 榜上那一行如果存在，它的 active_room 必须等于房间号。
  const lb = await get("/api/leaderboard");
  const rowA = (lb.data || []).find(p => p.name === "甲");
  const profA = await get("/api/profile", { cookie: A.cookie });
  const pA = profA.data?.profile || {};
  check("对局中带出房间号（本人主页 inGame / activeRoom，权威且不受排行榜前 20 名上限影响）",
    pA.inGame === true && pA.activeRoom === room && (!rowA || rowA.active_room === room),
    JSON.stringify({ profile: { inGame: pA.inGame, activeRoom: pA.activeRoom }, row: rowA || null }).slice(0, 160));

  // ---- 局内快捷发言 ----
  const opts = await get("/api/chat/options");
  check("快捷语白名单可获取", opts.status === 200 && opts.data.texts.length >= 10 && opts.data.emojis.length >= 10);
  send(a, { type: "say", id: "gg" });
  await wait(250);
  check("快捷语广播给观战者", !!last(c2, "say")?.text, JSON.stringify(last(c2, "say")));
  send(a, { type: "say", id: "free-text-hack" });
  await wait(200);
  check("白名单外内容被拒", !!last(a, "error"));
  send(a, { type: "say", emoji: "🍕" });
  await wait(200);
  check("白名单外表情被拒", !!last(a, "error"));

  // ---- 留言板 ----
  const post1 = await post("/api/board/" + uidB, { content: "你好，第一次来" }, { cookie: A.cookie });
  check("可以给别人的留言板留言", post1.status === 200, JSON.stringify(post1.data).slice(0, 80));

  const list = await get("/api/board/" + uidB, { cookie: C.cookie });
  check("任何人都能查看留言", list.status === 200 && list.data.messages.length === 1);
  check("留言显示昵称与时间", list.data.messages[0]?.from_name === "甲" && list.data.messages[0]?.created_at > 0);

  const link = await post("/api/board/" + uidB, { content: "看 https://x.example" }, { cookie: A.cookie });
  check("链接被拦下", link.status === 400, JSON.stringify(link.data));
  const ad = await post("/api/board/" + uidB, { content: "代练上分找我" }, { cookie: A.cookie });
  check("广告被拦下", ad.status === 400, JSON.stringify(ad.data));
  const contact = await post("/api/board/" + uidB, { content: "我微信 abc123" }, { cookie: A.cookie });
  check("联系方式被拦下", contact.status === 400, JSON.stringify(contact.data));
  const fullLink = await post("/api/board/" + uidB, { content: "看 ｈｔｔｐｓ：／／ｘ．ｅｘａｍｐｌｅ" }, { cookie: A.cookie });
  check("全角字符不能绕过链接拦截", fullLink.status === 400, JSON.stringify(fullLink.data));
  const fullPhone = await post("/api/board/" + uidB, { content: "我手机 １３８００１３８０００" }, { cookie: A.cookie });
  check("全角数字不能绕过联系方式拦截", fullPhone.status === 400, JSON.stringify(fullPhone.data));

  const mild = await post("/api/board/" + uidB, { content: "这局真他妈刺激" }, { cookie: A.cookie });
  check("轻度粗俗只打码不拦截",
    mild.status === 200 && mild.data.masked === true && !mild.data.message.content.includes("他妈"),
    JSON.stringify(mild.data.message || {}));
  const fullMild = await post("/api/board/" + uidB, { content: "这局真傻ｂ" }, { cookie: C.cookie });
  check("全角字母的轻度粗俗词也会被打码",
    fullMild.status === 200 && fullMild.data.masked === true && !fullMild.data.message.content.includes("ｂ"),
    JSON.stringify(fullMild.data.message || {}));

  const normal = await post("/api/board/" + uidB, { content: "下次一起下棋" }, { cookie: C.cookie });
  check("正常留言顺利发出", normal.status === 200 && normal.data.masked === false);

  // 每天上限 10 条（甲已发 2 条）
  let hitLimit = false;
  for (let i = 0; i < 10; i++) {
    const r = await post("/api/board/" + uidB, { content: "第 " + i + " 条" }, { cookie: A.cookie });
    if (r.status === 429) { hitLimit = true; break; }
  }
  check("同一块留言板每天最多 10 条", hitLimit);

  const anon = await post("/api/board/" + uidB, { content: "游客" });
  check("未登录不能留言", anon.status === 401, String(anon.status));
  const empty = await post("/api/board/" + uidB, { content: "   " }, { cookie: A.cookie });
  check("空内容被拒", empty.status === 400, String(empty.status));

  const boardBad = await get("/api/board/99999999");
  check("不存在的留言板返回 404", boardBad.status === 404, String(boardBad.status));

  closeAll([a, b, c, c2]);
  await wait(100);
}
