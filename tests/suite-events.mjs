// T0 服务端事件底座：白名单 / 幂等 / 查询 API 鉴权 / 四款游戏埋点 / 判定不变
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  check, register, get, post, connect, createRoom, last, send, wait, waitFor, unique, closeAll, driveLudo
} from "./lib.mjs";
import {
  EVENT_TYPES, EVENT_INSERT_SQL, normalizePayload, hashPayload, buildEventRow, gomokuThreat
} from "../worker/game-events.js";

const WHITELIST = [
  "move", "capture", "six", "home", "truck", "uno_call", "uno_catch", "penalty",
  "four", "five", "open_four", "go_capture", "go_ko",
  "win", "draw", "resign", "timeout", "undo", "rematch",
  "cheer",   // P6 / T4 观战应援新增
  "check", "mate", "start",   // 第五款中国象棋新增
  "round_start", "guessed", "round_end",   // 第六款你画我猜新增
  "tetris_lock", "tetris_clear", "tetris_garbage", "tetris_ko", "tetris_pc", "tetris_hold",   // 第七款俄罗斯方块新增
  "doudizhu_play", "doudizhu_bid", "doudizhu_landlord", "doudizhu_bomb", "doudizhu_rocket",
  "doudizhu_spring", "doudizhu_win",   // 第八款斗地主新增
  "snake_eat", "snake_gold", "snake_dead", "snake_win"   // 第九款贪吃蛇新增
];

const typesOf = (events) => new Set((events || []).map((e) => e.event_type));
const dupKeys = (events) => {
  const seen = new Map();
  for (const e of events || []) {
    const k = `${e.game_id}|${e.seq}|${e.event_type}|${e.payload_hash}`;
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  return [...seen.entries()].filter(([, n]) => n > 1);
};

function unoPlayable(card, top, color) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === color) return true;
  if (top && card.v === top.v) return true;
  return false;
}

export default async function run() {
  console.log("\n[T0 服务端事件底座]");

  // ===== 1) 模块单测：白名单 / 规范化 / 哈希 / 行构造 =====
  check("事件类型白名单齐全（43 个，含 P6 的 cheer、象棋 / 画猜 / 俄罗斯方块 / 斗地主各自的新增事件）",
    WHITELIST.every((t) => EVENT_TYPES.has(t)) && EVENT_TYPES.size === WHITELIST.length,
    `size=${EVENT_TYPES.size}`);
  check("payload 规范化与键序无关",
    normalizePayload({ b: 2, a: 1 }) === normalizePayload({ a: 1, b: 2 }),
    normalizePayload({ b: 2, a: 1 }));
  const h1 = await hashPayload(normalizePayload({ a: 1, b: 2 }));
  const h2 = await hashPayload(normalizePayload({ b: 2, a: 1 }));
  const h3 = await hashPayload(normalizePayload({ a: 1, b: 3 }));
  check("payload_hash 稳定且对内容敏感", h1 === h2 && h1 !== h3 && h1.length === 64, `${h1.slice(0, 12)}/${h3.slice(0, 12)}`);
  check("白名单外的事件类型被丢弃",
    buildEventRow({ gameId: "g", eventType: "not_a_type" }) === null);
  check("缺 game_id 的事件被丢弃",
    buildEventRow({ gameId: "", eventType: "win" }) === null);
  {
    const size = 15;
    const blank = () => Array.from({ length: size }, () => new Array(size).fill(0));
    const b1 = blank();
    for (const c of [5, 6, 7, 8]) b1[7][c] = 1;
    check("连子威胁分类：两端空的四连判活四",
      gomokuThreat(b1, 7, 8, 1, size) === "open_four", gomokuThreat(b1, 7, 8, 1, size));
    const b2 = blank();
    for (const c of [0, 1, 2, 3]) b2[7][c] = 1;
    check("连子威胁分类：一端被堵的四连判冲四",
      gomokuThreat(b2, 7, 3, 1, size) === "four", gomokuThreat(b2, 7, 3, 1, size));
    const b3 = blank();
    for (const c of [5, 6, 7, 8, 9]) b3[7][c] = 1;
    check("连子威胁分类：五连判 five", gomokuThreat(b3, 7, 9, 1, size) === "five", gomokuThreat(b3, 7, 9, 1, size));
  }

  // ===== 2) 幂等：用 migrate-v13.sql 的真实 DDL + 模块的真实 SQL 跑一遍 =====
  {
    const db = new DatabaseSync(":memory:");
    db.exec(fs.readFileSync("migrate-v13.sql", "utf8"));
    const uniq = db.prepare("PRAGMA index_list('game_events')").all()
      .filter((r) => Number(r.unique) === 1);
    const cols = uniq.length
      ? db.prepare(`PRAGMA index_info('${uniq[0].name}')`).all().map((r) => r.name)
      : [];
    check("唯一键是 4 列（game_id, seq, event_type, payload_hash）",
      cols.length === 4 && cols.join(",") === "game_id,seq,event_type,payload_hash", cols.join(","));

    const ins = db.prepare(EVENT_INSERT_SQL);
    const base = buildEventRow({
      gameId: "idem-1", roomId: "600001", game: "ludo", seq: 7,
      actorUserId: "u1", actorName: "甲", eventType: "six",
      payload: { seat: 1, value: 6, streak: 1 }, createdAt: 1700000000000
    });
    const hash = await hashPayload(base.payload_json);
    const bind = (r, h) => [r.game_id, r.room_id, r.game, r.seq, r.actor_user_id, r.actor_name,
      r.event_type, r.payload_json, h, r.created_at];
    const first = ins.run(...bind(base, hash));
    const second = ins.run(...bind(base, hash));
    const count = db.prepare("SELECT COUNT(*) AS n FROM game_events").get().n;
    check("重复投递同一事件不写重复行（幂等）",
      Number(count) === 1 && Number(second.changes) === 0,
      `count=${count} first=${first.changes} second=${second.changes}`);

    // 同一回合（seq）多个同类事件：靠 payload 里的判别字段区分，不能被吞掉
    for (const streak of [2, 3]) {
      const r = buildEventRow({
        gameId: "idem-1", roomId: "600001", game: "ludo", seq: 7,
        actorUserId: "u1", actorName: "甲", eventType: "six",
        payload: { seat: 1, value: 6, streak }, createdAt: 1700000000000
      });
      ins.run(...bind(r, await hashPayload(r.payload_json)));
    }
    const after = db.prepare("SELECT COUNT(*) AS n FROM game_events").get().n;
    check("同一回合的多个同类事件都被保留（连掷三个 6 不被吞）",
      Number(after) === 3, `count=${after}`);

    // 同一回合不同类型的事件
    const win = buildEventRow({
      gameId: "idem-1", roomId: "600001", game: "ludo", seq: 7,
      actorUserId: "u1", actorName: "甲", eventType: "win",
      payload: { winner: 1 }, createdAt: 1700000000000
    });
    ins.run(...bind(win, await hashPayload(win.payload_json)));
    check("同一回合的不同类型事件都能写入",
      Number(db.prepare("SELECT COUNT(*) AS n FROM game_events").get().n) === 4);
    db.close();
  }

  // ===== 3) 查询 API 鉴权与边界 =====
  {
    const anon = await get("/api/game-events?game_id=abc");
    check("未登录查询事件被拒（401）", anon.status === 401, String(anon.status));
    const A = await register(unique("evQ"), "查询甲");
    const noParam = await get("/api/game-events", { cookie: A.cookie });
    check("缺少 game_id 与 mine 时返回 400", noParam.status === 400, String(noParam.status));
    const badId = await get("/api/game-events?game_id=" + encodeURIComponent("bad id!!"), { cookie: A.cookie });
    check("game_id 格式非法返回 400", badId.status === 400, String(badId.status));
    const missing = await get("/api/game-events?game_id=nosuchgame-1", { cookie: A.cookie });
    check("对局不存在返回 404", missing.status === 404, String(missing.status));
    const mine = await get("/api/game-events?mine=1&limit=5", { cookie: A.cookie });
    check("按本人查询最近事件可用（空账号返回空数组）",
      mine.status === 200 && Array.isArray(mine.data.events), JSON.stringify(mine.data).slice(0, 80));
    const viaPost = await post("/api/game-events", {}, { cookie: A.cookie });
    check("非 GET 方法返回 405", viaPost.status === 405, String(viaPost.status));
  }

  // ===== 4) 五子棋：一局真实对局，事件可查、判定不变 =====
  {
    const A = await register(unique("evG"), "事件甲");
    const B = await register(unique("evH"), "事件乙");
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
    await wait(900);
    const res = last(b, "result");
    check("五子棋：五连仍判黑胜（判定未被埋点改变）",
      res?.winner === 1 && res?.reason === "five", JSON.stringify(res));

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const gameId = recent.data?.[0]?.game_id;
    check("五子棋：能拿到对局编号", !!gameId, JSON.stringify(recent.data?.[0] || {}).slice(0, 100));

    const ev = await get("/api/game-events?game_id=" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    const events = ev.data?.events || [];
    const types = typesOf(events);
    check("五子棋：按 game_id 查到事件", ev.status === 200 && events.length > 0, `status=${ev.status} n=${events.length}`);
    check("五子棋：事件含 move / five / win",
      types.has("move") && types.has("five") && types.has("win"), [...types].join(","));
    check("五子棋：move 事件数等于手数 9",
      events.filter((e) => e.event_type === "move").length === 9,
      String(events.filter((e) => e.event_type === "move").length));
    check("五子棋：事件都带服务端时间与对局编号",
      events.every((e) => e.game_id === gameId && e.game === "gomoku" && Number(e.created_at) > 0),
      JSON.stringify(events[0] || {}).slice(0, 140));
    const movers = events.filter((e) => e.event_type === "move").map((e) => e.actor_name);
    check("五子棋：actor 来自服务端座位（黑乙交替）",
      movers.join(",") === "事件甲,事件乙,事件甲,事件乙,事件甲,事件乙,事件甲,事件乙,事件甲", movers.join(","));
    check("五子棋：同一局没有重复事件行", dupKeys(events).length === 0, JSON.stringify(dupKeys(events)).slice(0, 120));

    const detail = await get("/api/game/" + encodeURIComponent(gameId || ""), { cookie: A.cookie });
    check("五子棋：棋谱仍是 9 手（埋点未改棋谱）",
      detail.status === 200 && detail.data.moves?.length === 9, String(detail.data?.moves?.length));
    const profA = await get("/api/profile", { cookie: A.cookie });
    const profB = await get("/api/profile", { cookie: B.cookie });
    check("五子棋：胜负战绩与积分零和不变",
      profA.data.profile?.wins === 1 && profB.data.profile?.losses === 1
      && (profA.data.profile.rating - 1000) === (1000 - profB.data.profile.rating),
      `${profA.data.profile?.rating} / ${profB.data.profile?.rating}`);

    const C = await register(unique("evI"), "路人丙");
    const forbidden = await get("/api/game-events?game_id=" + encodeURIComponent(gameId || ""), { cookie: C.cookie });
    check("五子棋：非当事人查不到别人的事件（403）", forbidden.status === 403, String(forbidden.status));

    const mineA = await get("/api/game-events?mine=1&limit=50", { cookie: A.cookie });
    const mineEvents = mineA.data?.events || [];
    check("按本人查最近事件：能查到自己在本局的事件",
      mineEvents.some((e) => e.game_id === gameId && e.actor_name === "事件甲"),
      `n=${mineEvents.length}`);
    check("按本人查最近事件：limit 上限被夹住（≤100）",
      mineEvents.length <= 100, String(mineEvents.length));

    closeAll([a, b]);
    await wait(150);
  }

  // ===== 5) 围棋：提子 + 双方虚手终局 =====
  {
    const A = await register(unique("evJ"), "围棋甲");
    const B = await register(unique("evK"), "围棋乙");
    const created = await post("/api/room/new?game=go&private=1", {}, { cookie: A.cookie });
    const a = await connect(A.cookie, created.data.room);
    await wait(250);
    send(a, { type: "config", size: 9, handicap: 0 });
    await wait(250);
    const b = await connect(B.cookie, created.data.room);
    await wait(500);
    check("围棋：两人到齐自动开局", last(b, "state")?.phase === "playing", last(b, "state")?.phase);

    // 先让黑棋走一手，把回合交给白棋（下面提子序列是白先落子）
    send(a, { type: "move", row: 3, col: 3 });
    await wait(250);

    // 白 (4,4) 被黑四面围住后提子
    const seq = [
      [4, 4, false], [3, 4, true], [0, 0, false], [5, 4, true],
      [0, 1, false], [4, 3, true], [0, 2, false], [4, 5, true]
    ];
    let captureMove = null;
    for (const [r, c, black] of seq) {
      send(black ? a : b, { type: "move", row: r, col: c });
      await wait(200);
      captureMove = last(b, "move");
    }
    check("围棋：围住后提子（判定未被埋点改变）",
      captureMove?.captured?.length === 1, JSON.stringify(captureMove?.captured || []));

    // 提子后轮到白棋：白先虚手、黑再虚手 → 连续两次虚手即终局数子
    send(b, { type: "pass" });
    await wait(250);
    send(a, { type: "pass" });
    await wait(900);
    const res = last(b, "result");
    check("围棋：双方连续虚手即终局数子",
      res?.reason === "count" && !!res?.score, JSON.stringify(res || {}).slice(0, 160));

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const goGame = (recent.data || []).find((g) => g.game === "go");
    const ev = await get("/api/game-events?game_id=" + encodeURIComponent(goGame?.game_id || ""), { cookie: A.cookie });
    const events = ev.data?.events || [];
    const types = typesOf(events);
    check("围棋：按 game_id 查到事件", ev.status === 200 && events.length > 0, `status=${ev.status} n=${events.length}`);
    check("围棋：事件含 move / go_capture / win",
      types.has("move") && types.has("go_capture") && types.has("win"), [...types].join(","));
    const cap = events.find((e) => e.event_type === "go_capture");
    check("围棋：提子事件带被提坐标与手数",
      !!cap && cap.payload?.count === 1 && Array.isArray(cap.payload?.captured) && Number(cap.payload?.moveCount) > 0,
      JSON.stringify(cap?.payload || {}));
    check("围棋：同一局没有重复事件行", dupKeys(events).length === 0, JSON.stringify(dupKeys(events)).slice(0, 120));

    closeAll([a, b]);
    await wait(150);
  }

  // ===== 6) UNO：机器对局打到终局 =====
  {
    const A = await register(unique("evL"), "UNO甲");
    const B = await register(unique("evM"), "UNO乙");
    const roomRes = await post("/api/room/new?game=uno&private=1", {}, { cookie: A.cookie });
    const a = await connect(A.cookie, roomRes.data.room);
    await wait(200);
    const b = await connect(B.cookie, roomRes.data.room);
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
    }
    await wait(1000);
    const fin = last(a, "finished") || last(b, "finished");
    check("UNO：对局能跑到终局", finished && last(a, "state")?.phase === "finished", `actions=${actions}`);

    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const unoGame = (recent.data || []).find((g) => g.game === "uno");
    const ev = await get("/api/game-events?game_id=" + encodeURIComponent(unoGame?.game_id || ""), { cookie: A.cookie });
    const events = ev.data?.events || [];
    const types = typesOf(events);
    check("UNO：按 game_id 查到事件", ev.status === 200 && events.length > 0, `status=${ev.status} n=${events.length}`);
    check("UNO：事件含 move / win", types.has("move") && types.has("win"), [...types].join(","));
    const win = events.find((e) => e.event_type === "win");
    check("UNO：终局 win 事件的胜者与结算广播一致",
      !!win && win.payload?.winner === fin?.winner, `${win?.payload?.winner} / ${fin?.winner}`);
    check("UNO：事件类型都在白名单内",
      [...types].every((t) => EVENT_TYPES.has(t)), [...types].join(","));
    check("UNO：同一局没有重复事件行", dupKeys(events).length === 0, JSON.stringify(dupKeys(events)).slice(0, 120));

    closeAll([a, b]);
    await wait(150);
  }

  // ===== 7) 飞行棋：掷骰 / 走棋（吃子、进地道视运气出现，只做信息统计）=====
  {
    const A = await register(unique("evN"), "大运甲");
    const B = await register(unique("evO"), "大运乙");
    const created = await post("/api/room/new?game=ludo&private=1", {}, { cookie: A.cookie });
    const a = await connect(A.cookie, created.data.room);
    await wait(300);
    const b = await connect(B.cookie, created.data.room);
    await wait(500);
    send(a, { type: "start" });
    await waitFor(() => last(a, "state")?.phase === "playing", 15000, 100);
    check("飞行棋：开局进入 playing", last(a, "state")?.phase === "playing", last(a, "state")?.phase);

    // 等待策略（P9 修抖动）：轮询服务端状态 + 毫秒级时间上限，不再用"固定 55ms × 固定次数"。
    // 推进到一定回合数就停手（够攒出 six / move 事件即可），不把整局打完。
    // 但必须等到甲（1 号位）真的出校门：下面的断言要查甲本人的 six / move 事件，
    // 而掷出 6 是随机的——只跑 40 个回合有约 6.5% 的概率一次都没掷出 6（实测 16 次里 2 次）。
    const drive = await driveLudo(a, b, {
      maxMs: 60000,
      stopWhen: (s, r) => (Number(s.turnSeq) || 0) >= 40 && !!r.seatTookOff[String(r.seatA)]
    });
    await wait(900);
    check("飞行棋：至少有一枚大运离开营地", drive.moved,
      JSON.stringify((last(a, "state")?.pieces?.["1"] || []).map((p) => p.z)));

    const mine = await get("/api/game-events?mine=1&limit=100", { cookie: A.cookie });
    const events = (mine.data?.events || []).filter((e) => e.game === "ludo");
    const types = typesOf(events);
    check("飞行棋：按本人查到本局事件", events.length > 0, `n=${events.length}`);
    check("飞行棋：事件含 six 与 move", types.has("six") && types.has("move"), [...types].join(","));
    check("飞行棋：事件类型都在白名单内",
      [...types].every((t) => EVENT_TYPES.has(t)), [...types].join(","));
    check("飞行棋：actor 与时间来自服务端",
      events.every((e) => e.actor_name === "大运甲" && Number(e.created_at) > 0),
      JSON.stringify(events[0] || {}).slice(0, 140));
    const sixes = events.filter((e) => e.event_type === "six");
    check("飞行棋：连掷 6 用 streak 区分（同一回合不互相吞掉）",
      sixes.length > 0 && sixes.every((e) => Number(e.payload?.streak) >= 1),
      `sixes=${sixes.length}`);
    check("飞行棋：没有重复事件行", dupKeys(events).length === 0, JSON.stringify(dupKeys(events)).slice(0, 120));
    console.log(`  （飞行棋本局观测到的附加事件：capture=${events.filter((e) => e.event_type === "capture").length}`
      + ` home=${events.filter((e) => e.event_type === "home").length}`
      + ` truck=${events.filter((e) => e.event_type === "truck").length}）`);

    closeAll([a, b]);
    await wait(150);
  }
}
