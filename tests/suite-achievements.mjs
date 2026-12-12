// T1 全站成就系统：定义 / 幂等 / 查询 API / 真实对局触发并查库 / 主积分与排行榜无变化
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  check, register, get, post, connect, createRoom, last, send, wait, waitFor, unique, closeAll, driveLudo
} from "./lib.mjs";
import {
  ACHIEVEMENTS, ACHIEVEMENT_MAP, CATEGORIES, RARITY_TIERS, FIRST_TASTE_KEYS,
  UNLOCK_SQL, rarityOf, QUICK_WIN_MS, COMEBACK_DEFICIT, CAPTURES_IN_GAME
} from "../worker/achievements.js";

const PENDING_KEYS = ["cheer_received_10", "cheer_sent_10"];

function unoPlayable(card, top, color) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === color) return true;
  if (top && card.v === top.v) return true;
  return false;
}

const unlockedMap = async (cookie, uid = "") => {
  const res = await get("/api/achievements" + (uid ? "?uid=" + encodeURIComponent(uid) : ""), { cookie });
  const list = (res.data && res.data.achievements) || [];
  const map = new Map();
  for (const a of list) if (a.unlocked) map.set(a.key, a);
  return { res, list, map };
};

export default async function run() {
  console.log("\n[T1 全站成就系统]");

  // ===== 1) 定义模块：成就 / 五类 / 内联 SVG / 稀有度分档 =====
  // 口径随游戏数同步：第七款俄罗斯方块 +4、第八款斗地主 +4、第九款贪吃蛇 +3（19 → 30），仍然要求「每个成就都有服务端判定路径」
  check("成就定义不少于 150 个（多角度多难度多层次）", ACHIEVEMENTS.length >= 150, String(ACHIEVEMENTS.length));
  check("成就 key 唯一", new Set(ACHIEVEMENTS.map((a) => a.key)).size === ACHIEVEMENTS.length);
  check("每个成就都有中文名 / 描述 / 条件提示 / 分类",
    ACHIEVEMENTS.every((a) => a.name && a.desc && a.hint && a.category));
  check("每个成就都有内联 SVG 徽章（无外部素材、无脚本）",
    ACHIEVEMENTS.every((a) => typeof a.svg === "string"
      && a.svg.startsWith("<svg") && a.svg.includes("</svg>")
      && !a.svg.includes("<script") && !a.svg.includes("http://www.w3.org/1999/xlink")),
    ACHIEVEMENTS.filter((a) => !String(a.svg).startsWith("<svg")).map((a) => a.key).join(","));
  check("五个分类都被用到",
    CATEGORIES.every((c) => ACHIEVEMENTS.some((a) => a.category === c.key)),
    CATEGORIES.map((c) => c.key).join(","));
  check("首尝类 5 个 key 齐全",
    FIRST_TASTE_KEYS.length === 5 && FIRST_TASTE_KEYS.every((k) => ACHIEVEMENT_MAP.get(k)?.category === "first"));
  check("全部成就都有服务端判定路径（不再有 pending）",
    PENDING_KEYS.every((k) => ACHIEVEMENT_MAP.get(k) && ACHIEVEMENT_MAP.get(k).pending !== true)
    && ACHIEVEMENTS.filter((a) => a.pending).length === 0
    && ACHIEVEMENTS.filter((a) => !a.pending).length === ACHIEVEMENTS.length,
    ACHIEVEMENTS.filter((a) => a.pending).map((a) => a.key).join(","));
  check("稀有度按已解锁人数分档",
    rarityOf(0, 0).key === "legendary"
    && rarityOf(60, 100).key === "common"
    && rarityOf(25, 100).key === "uncommon"
    && rarityOf(8, 100).key === "rare"
    && rarityOf(2, 100).key === "epic"
    && rarityOf(0, 100).key === "legendary",
    RARITY_TIERS.map((t) => t.key).join(","));
  check("判定阈值：读秒反杀 < 10 秒 / 逆转胜落后 ≥ 3 / 一局吃子 3 次",
    QUICK_WIN_MS === 10000 && COMEBACK_DEFICIT === 3 && CAPTURES_IN_GAME === 3);

  // ===== 2) 幂等：用 migrate-v14.sql 的真实 DDL + 模块的真实 SQL =====
  {
    const db = new DatabaseSync(":memory:");
    db.exec(fs.readFileSync("migrate-v14.sql", "utf8"));
    const pk = db.prepare("PRAGMA index_list('user_achievements')").all()
      .filter((r) => Number(r.unique) === 1)
      .map((r) => db.prepare(`PRAGMA index_info('${r.name}')`).all().map((c) => c.name).join(","));
    check("user_achievements 主键是 (user_id, ach_key)",
      pk.some((c) => c === "user_id,ach_key"), pk.join(" | "));

    const ins = db.prepare(UNLOCK_SQL);
    const first = ins.run("u1", "first_five", 1700000000000, "g-1");
    const second = ins.run("u1", "first_five", 1700000009999, "g-2");
    const rows = db.prepare("SELECT COUNT(*) AS n FROM user_achievements").get();
    check("重复触发同一成就不重复解锁（只留一行）",
      Number(rows.n) === 1 && Number(second.changes) === 0,
      `rows=${rows.n} first=${first.changes} second=${second.changes}`);
    const kept = db.prepare("SELECT unlocked_at, game_id FROM user_achievements").get();
    check("重复触发不覆盖首次解锁时间",
      Number(kept.unlocked_at) === 1700000000000 && kept.game_id === "g-1",
      JSON.stringify(kept));

    const bump = db.prepare(
      `INSERT INTO achievement_progress (user_id, ach_key, value, updated_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(user_id, ach_key) DO UPDATE SET value = achievement_progress.value + 1, updated_at = excluded.updated_at`
    );
    bump.run("u1", "bot_streak", 1);
    bump.run("u1", "bot_streak", 2);
    const streak = db.prepare("SELECT value FROM achievement_progress WHERE user_id = ? AND ach_key = ?").get("u1", "bot_streak");
    check("跨局进度可累加（人机连胜计数）", Number(streak.value) === 2, String(streak.value));
    db.close();
  }

  // ===== 3) 查询 API：鉴权边界 + 未登录 / 无成就不报错 =====
  {
    const anon = await get("/api/achievements");
    check("未登录查询成就也返回定义列表（不报错）",
      anon.status === 200 && Array.isArray(anon.data.achievements)
      && anon.data.achievements.length === ACHIEVEMENTS.length && anon.data.unlocked === 0,
      `status=${anon.status} n=${(anon.data.achievements || []).length}`);
    const badUid = await get("/api/achievements?uid=abc");
    check("UID 格式非法返回 400", badUid.status === 400, String(badUid.status));
    const noUser = await get("/api/achievements?uid=999999999999");
    check("UID 不存在返回 404", noUser.status === 404, String(noUser.status));
    const viaPost = await post("/api/achievements", {});
    check("非 GET 方法返回 405", viaPost.status === 405, String(viaPost.status));

    const N = await register(unique("achN"), "成就新号");
    const fresh = await unlockedMap(N.cookie);
    check("新账号：30 个成就全部未解锁且带条件提示与稀有度",
      fresh.res.status === 200 && fresh.map.size === 0
      && fresh.list.every((a) => !a.unlocked && a.hint && a.rarityLabel && a.svg),
      `status=${fresh.res.status} unlocked=${fresh.map.size}`);
    const pending = fresh.list.filter((a) => a.pending).map((a) => a.key);
    check("新账号：不再有「待事件源」的成就（两个应援成就已回补）", pending.length === 0, pending.join(","));
  }

  // ===== 4) 真实对局触发成就并查库确认 =====
  const A = await register(unique("achA"), "成就甲");
  const B = await register(unique("achB"), "成就乙");
  const all = new Set();

  // 4.1 五子棋：黑棋五连取胜 → 「五子连珠」+「读秒反杀」
  {
    const room = await createRoom(A.cookie);
    const a = await connect(A.cookie, room);
    await wait(150);
    const b = await connect(B.cookie, room);
    await wait(400);
    check("五子棋：两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

    const blackLine = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]];
    for (let i = 0; i < 5; i++) {
      send(a, { type: "move", row: blackLine[i][0], col: blackLine[i][1] });
      await wait(140);
      if (i < 4) { send(b, { type: "move", row: 9, col: i }); await wait(140); }
    }
    await wait(1200);
    const res = last(b, "result");
    check("五子棋：五连仍判黑胜（成就埋点未改判定）",
      res?.winner === 1 && res?.reason === "five", JSON.stringify(res));

    const mine = await unlockedMap(A.cookie);
    check("五子棋：胜者解锁「五子连珠」", mine.map.has("first_five"), [...mine.map.keys()].join(","));
    check("五子棋：制胜一步 < 10 秒解锁「读秒反杀」", mine.map.has("quick_win"), [...mine.map.keys()].join(","));
    const five = mine.map.get("first_five");
    check("查库：解锁记录带服务端解锁时间与触发对局编号",
      !!five && Number(five.unlockedAt) > 0 && String(five.gameId || "").length > 0,
      JSON.stringify(five || {}).slice(0, 140));
    for (const k of mine.map.keys()) all.add(k);
    closeAll([a, b]);
    await wait(200);
  }

  // 主积分基线：记录五子棋战绩与排行榜（之后用来证明成就写入不污染主积分）
  const baseProfileA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
  const baseBoard = (await get("/api/leaderboard?game=gomoku")).data || [];
  const baseRowA = baseBoard.find((r) => r.name === "成就甲") || null;

  // 4.2 围棋：黑先吃 1 子 → 白吃 4 子 → 白认输（黑胜）
  //     黑方曾落后 3 子（白 4 − 黑 1）后取胜 → 「逆转胜」；双方各解锁「初次提子」
  {
    const created = await post("/api/room/new?game=go&private=1", {}, { cookie: A.cookie });
    const a = await connect(A.cookie, created.data.room);
    await wait(250);
    send(a, { type: "config", size: 9, handicap: 0 });
    await wait(250);
    const b = await connect(B.cookie, created.data.room);
    await wait(500);
    check("围棋：两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

    // 阶段一：黑 (3,3) 先手，随后白 (4,4) 被黑四面围住提子
    send(a, { type: "move", row: 3, col: 3 });
    await wait(220);
    const phase1 = [
      [4, 4, false], [3, 4, true], [0, 0, false], [5, 4, true],
      [0, 1, false], [4, 3, true], [0, 2, false], [4, 5, true]
    ];
    let cap1 = null;
    for (const [r, c, black] of phase1) {
      send(black ? a : b, { type: "move", row: r, col: c });
      await wait(200);
      cap1 = last(b, "move");
    }
    check("围棋：黑方提掉 1 枚白子（判定未被成就埋点改变）",
      cap1?.captured?.length === 1, JSON.stringify(cap1?.captured || []));

    // 阶段二：白棋把黑棋底边 4 子（8,0)-(8,3) 围死，一次提 4 子
    const phase2 = [
      [7, 0, false], [8, 0, true], [7, 1, false], [8, 1, true],
      [7, 2, false], [8, 2, true], [7, 3, false], [8, 3, true],
      [8, 4, false]
    ];
    let cap2 = null;
    for (const [r, c, black] of phase2) {
      send(black ? a : b, { type: "move", row: r, col: c });
      await wait(200);
      cap2 = last(b, "move");
    }
    check("围棋：白方一次提掉 4 枚黑子", cap2?.captured?.length === 4, JSON.stringify(cap2?.captured || []));

    // 白认输 → 黑胜（黑方落后 3 子后翻盘）
    send(b, { type: "resign" });
    await wait(1200);
    const res = last(b, "result");
    check("围棋：白认输判黑胜（判定未被成就埋点改变）",
      res?.winner === 1 && res?.reason === "resign", JSON.stringify(res));

    const mineA = await unlockedMap(A.cookie);
    const mineB = await unlockedMap(B.cookie);
    check("围棋：提子方解锁「初次提子」",
      mineA.map.has("first_go_capture") && mineB.map.has("first_go_capture"),
      `A=${mineA.map.has("first_go_capture")} B=${mineB.map.has("first_go_capture")}`);
    check("围棋：落后 3 子后取胜解锁「逆转胜」",
      mineA.map.has("comeback_win"), [...mineA.map.keys()].join(","));
    for (const k of mineA.map.keys()) all.add(k);
    for (const k of mineB.map.keys()) all.add(k);
    closeAll([a, b]);
    await wait(200);
  }

  check("真实对局共触发至少 4 个不同成就",
    all.size >= 4, `${all.size} 个：${[...all].join(",")}`);

  // ===== 5) 主积分与排行榜不因成就写入而变化 =====
  {
    const profA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
    const board = (await get("/api/leaderboard?game=gomoku")).data || [];
    const rowA = board.find((r) => r.name === "成就甲") || null;
    check("成就解锁后主积分未变（五子棋战绩与积分）",
      profA.wins === baseProfileA.wins && profA.losses === baseProfileA.losses
      && profA.rating === baseProfileA.rating,
      `${JSON.stringify(baseProfileA.byGame?.gomoku)} → ${JSON.stringify(profA.byGame?.gomoku)}`);
    check("成就解锁后排行榜条目未变",
      !!rowA && !!baseRowA && rowA.rating === baseRowA.rating && rowA.wins === baseRowA.wins,
      `${JSON.stringify(baseRowA)} → ${JSON.stringify(rowA)}`);
    check("成就与主积分分表存储：排行榜结构不含成就字段",
      board.every((r) => !("ach_key" in r) && !("achievements" in r)));
  }

  // ===== 6) 重复触发不重复解锁：同一人再赢一局五子棋 =====
  {
    const before = await unlockedMap(A.cookie);
    const room = await createRoom(A.cookie);
    const a = await connect(A.cookie, room);
    await wait(150);
    const b = await connect(B.cookie, room);
    await wait(400);
    const blackLine = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]];
    for (let i = 0; i < 5; i++) {
      send(a, { type: "move", row: blackLine[i][0], col: blackLine[i][1] });
      await wait(140);
      if (i < 4) { send(b, { type: "move", row: 9, col: i }); await wait(140); }
    }
    await wait(1200);
    check("五子棋：第二局仍判黑胜", last(b, "result")?.winner === 1, JSON.stringify(last(b, "result")));

    const after = await unlockedMap(A.cookie);
    const b4 = before.map.get("first_five");
    const a4 = after.map.get("first_five");
    check("重复触发不重复解锁：解锁时间与对局编号保持首次的值",
      !!b4 && !!a4 && a4.unlockedAt === b4.unlockedAt && a4.gameId === b4.gameId,
      `${b4?.unlockedAt}/${b4?.gameId} → ${a4?.unlockedAt}/${a4?.gameId}`);
    const unlockedKeysAfter = after.list.filter((x) => x.unlocked).map((x) => x.key);
    check("重复触发后已解锁成就集合没有新增重复项",
      after.list.filter((x) => x.key === "first_five").length === 1
      && new Set(unlockedKeysAfter).size === unlockedKeysAfter.length,
      `first_five=${after.list.filter((x) => x.key === "first_five").length} totalUnlocked=${unlockedKeysAfter.length}`);

    const profA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
    const profB = (await get("/api/profile", { cookie: B.cookie })).data.profile;
    check("战绩只随对局变化：甲 2 胜、乙 2 负",
      profA.wins === 2 && profB.losses === 2,
      `A=${profA.wins}/${profA.losses} B=${profB.wins}/${profB.losses}`);
    closeAll([a, b]);
    await wait(200);
  }

  // ===== 7) 公开主页按 UID 查询：只读展示，不泄露登录账号 =====
  {
    const profA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
    const pub = await unlockedMap("", profA.uid);
    check("按 UID 查公开主页的成就（无需登录）",
      pub.res.status === 200 && pub.map.size >= 3,
      `status=${pub.res.status} unlocked=${pub.map.size}`);
    check("公开查询不返回登录账号信息",
      !pub.list.some((a) => "username" in a || "userId" in a));
  }

  // ===== 8) UNO 与飞行棋：事件点接线不改变判定（成就视对局内容而定，只做信息统计）=====
  {
    const U = await register(unique("achU"), "成就UNO");
    const V = await register(unique("achV"), "成就UNO乙");
    const roomRes = await post("/api/room/new?game=uno&private=1", {}, { cookie: U.cookie });
    const a = await connect(U.cookie, roomRes.data.room);
    await wait(200);
    const b = await connect(V.cookie, roomRes.data.room);
    await wait(400);
    send(a, { type: "start" });
    for (let i = 0; i < 50; i++) {
      const sa = last(a, "state");
      const sb = last(b, "state");
      if (sa?.phase === "playing" && sa?.hand?.length >= 7 && sb?.hand?.length >= 7) break;
      await wait(100);
    }
    const wsOf = (seat) => (seat === 1 ? a : b);
    let actions = 0;
    let finished = false;
    while (actions < 260) {
      const s = last(a, "state");
      if (!s || s.phase === "finished") { finished = true; break; }
      if (s.phase !== "playing") break;
      const ws = wsOf(s.turn);
      const my = last(ws, "state");
      const hand = my?.hand || [];
      const pick = hand.find((c) => {
        if (!unoPlayable(c, s.top, s.currentColor)) return false;
        if (c.v === "w4" && hand.some((x) => x.c === s.currentColor)) return false;
        return true;
      });
      if (pick) ws.send(JSON.stringify({ type: "play", cardId: pick.i, color: pick.c === "w" ? "b" : undefined }));
      else if (my?.hasDrawn) ws.send(JSON.stringify({ type: "pass" }));
      else ws.send(JSON.stringify({ type: "draw" }));
      actions++;
      await wait(80);
      // 剩 1 张就喊 UNO（服务端判定是否在窗口内）
      const after = last(ws, "state");
      if (after?.hand?.length === 1) ws.send(JSON.stringify({ type: "uno" }));
    }
    await wait(1000);
    check("UNO：对局能跑到终局（成就埋点未改判定）",
      finished && last(a, "state")?.phase === "finished", `actions=${actions}`);
    const unoMine = await unlockedMap(U.cookie);
    const unoMine2 = await unlockedMap(V.cookie);
    console.log(`  （UNO 本局观测：甲解锁 ${unoMine.map.size} 个、乙解锁 ${unoMine2.map.size} 个：`
      + `${[...new Set([...unoMine.map.keys(), ...unoMine2.map.keys()])].join(",") || "无"}）`);
    closeAll([a, b]);
    await wait(200);
  }

  {
    const L = await register(unique("achL"), "成就大运");
    const M = await register(unique("achM"), "成就大运乙");
    const created = await post("/api/room/new?game=ludo&private=1", {}, { cookie: L.cookie });
    const a = await connect(L.cookie, created.data.room);
    await wait(300);
    const b = await connect(M.cookie, created.data.room);
    await wait(500);
    send(a, { type: "start" });
    await waitFor(() => last(a, "state")?.phase === "playing", 15000, 100);
    check("飞行棋：开局进入 playing", last(a, "state")?.phase === "playing", last(a, "state")?.phase);

    // 等待策略（P9 修抖动）：轮询服务端状态 + 毫秒级时间上限，不再用"固定 55ms × 固定次数"。
    // 推进到一定回合数就停手（够触发埋点即可），不把整局打完。
    // 同时要等到甲（1 号位）真的出校门：掷出 6 是随机的，只跑 40 个回合有约 6.5% 的概率一次都没掷出 6。
    const drive = await driveLudo(a, b, {
      maxMs: 60000,
      stopWhen: (s, r) => (Number(s.turnSeq) || 0) >= 40 && !!r.seatTookOff[String(r.seatA)]
    });
    await wait(900);
    check("飞行棋：至少有一枚大运离开营地（成就埋点未改判定）", drive.moved);
    const ludoMine = await unlockedMap(L.cookie);
    const ludoMine2 = await unlockedMap(M.cookie);
    const keys = [...new Set([...ludoMine.map.keys(), ...ludoMine2.map.keys()])];
    console.log(`  （飞行棋本局观测到的成就：${keys.join(",") || "无"}）`);
    check("飞行棋：成就查询不报错",
      ludoMine.res.status === 200 && ludoMine2.res.status === 200,
      `${ludoMine.res.status}/${ludoMine2.res.status}`);
    closeAll([a, b]);
    await wait(200);
  }
}
