// T4 观战应援：应援白名单 / 独立节流 / T0 应援事件 / 大事件应援按钮 / 观战权限 / 两个应援成就补验 / 主积分不变
import fs from "node:fs";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import {
  check, register, get, post, connect, createRoom, last, send, wait, unique, closeAll
} from "./lib.mjs";
import {
  QUICK_TEXTS, EMOJIS, SAY_MIN_INTERVAL_MS, SAY_MAX_PER_MIN,
  CHEER_TEXTS, CHEER_POOLS, CHEER_TRIGGERS, CHEER_MIN_INTERVAL_MS, CHEER_MAX_PER_MIN,
  resolveSay, resolveCheer, cheerPromptFor, chatOptions
} from "../worker/chat.js";
import { EVENT_TYPES } from "../worker/game-events.js";
import {
  ACHIEVEMENTS, ACHIEVEMENT_MAP, CHEER_TARGET,
  CHEER_SENT_COUNT_SQL, CHEER_RECEIVED_COUNT_SQL, judgeCheer,
  CHEER_DAILY_CAP, CHEER_SENT_TODAY_SQL, CHEER_RECEIVED_TODAY_SQL, cheerDailyAllowed, dayStartMs
} from "../worker/achievements.js";

const read = (p) => fs.readFileSync(p, "utf8");

function d1Shim(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        bind(...args) {
          return {
            run: async () => stmt.run(...args),
            first: async () => stmt.get(...args),
            all: async () => ({ results: stmt.all(...args) })
          };
        }
      };
    }
  };
}

const unlockedMap = async (cookie) => {
  const res = await get("/api/achievements", { cookie });
  const list = (res.data && res.data.achievements) || [];
  const map = new Map();
  for (const a of list) if (a.unlocked) map.set(a.key, a);
  return { res, list, map };
};

const cheerEvents = async (cookie) => {
  const res = await get("/api/game-events?mine=1&limit=100", { cookie });
  return ((res.data && res.data.events) || []).filter((e) => e.event_type === "cheer");
};

export default async function run() {
  console.log("\n[T4 观战应援]");

  // ===== 1) 应援白名单与独立节流常量 =====
  check("应援语池全部预设、无自由文本入口（8 条）",
    CHEER_TEXTS.length === 8 && CHEER_TEXTS.every((t) => t.id && t.text && t.tone)
    && new Set(CHEER_TEXTS.map((t) => t.id)).size === CHEER_TEXTS.length,
    CHEER_TEXTS.map((t) => t.id).join(","));
  check("应援内容解析：现有快捷语与表情仍可用（走 resolveSay 白名单）",
    resolveCheer({ id: "gg" })?.text === resolveSay({ id: "gg" })?.text
    && resolveCheer({ emoji: "🎉" })?.emoji === "🎉");
  check("应援内容解析：应援语池可用",
    resolveCheer({ id: "c_great" })?.text === "太强了"
    && resolveCheer({ id: "c_ouch" })?.tone === "taunt");
  check("应援内容解析：自由文本 / 未知 id / 未知表情一律被拒",
    resolveCheer({ text: "随便打字" }) === null
    && resolveCheer({ id: "free-text-hack" }) === null
    && resolveCheer({ emoji: "🍕" }) === null
    && resolveCheer({ content: "hi" }) === null
    && resolveCheer(null) === null);
  check("应援节流与对局发言节流是两套独立常量",
    CHEER_MIN_INTERVAL_MS === 1000 && CHEER_MAX_PER_MIN === 10
    && SAY_MIN_INTERVAL_MS === 1500 && SAY_MAX_PER_MIN === 12
    && (CHEER_MIN_INTERVAL_MS !== SAY_MIN_INTERVAL_MS || CHEER_MAX_PER_MIN !== SAY_MAX_PER_MIN));
  check("大事件触发按游戏分流：五子棋五连 / 围棋提子 / UNO +4 / 飞行棋吃子与进地道 / 象棋吃子将军将死 / 画猜猜对",
    !!cheerPromptFor("gomoku", "five") && !!cheerPromptFor("go", "go_capture")
    && !!cheerPromptFor("uno", "four") && !!cheerPromptFor("ludo", "capture")
    && !!cheerPromptFor("ludo", "home")
    && !!cheerPromptFor("chess", "capture") && !!cheerPromptFor("chess", "check")
    && !!cheerPromptFor("chess", "mate")
    && !!cheerPromptFor("drawguess", "guessed"),
    JSON.stringify(CHEER_TRIGGERS));
  check("五子棋的冲四（four）不会误触发 UNO 的 +4 应援；画猜的 guessed 不会串到别的游戏",
    cheerPromptFor("gomoku", "four") === null && cheerPromptFor("gomoku", "open_four") === null
    && cheerPromptFor("uno", "five") === null && cheerPromptFor("go", "capture") === null
    && cheerPromptFor("gomoku", "check") === null && cheerPromptFor("ludo", "check") === null
    && cheerPromptFor("ludo", "guessed") === null && cheerPromptFor("chess", "guessed") === null
    && cheerPromptFor("gomoku", "guessed") === null);
  check("画猜只有「有人猜对」触发应援（回合开始 / 回合结束不触发）",
    cheerPromptFor("drawguess", "round_start") === null && cheerPromptFor("drawguess", "round_end") === null);
  check("每个触发事件都给出 4 个预设应援语",
    Object.keys(CHEER_POOLS).every((k) => (CHEER_POOLS[k] || []).length === 4
      && cheerPromptFor(
        k === "four" ? "uno" : k === "five" ? "gomoku" : k === "go_capture" ? "go"
          : k === "guessed" ? "drawguess"
            : (k === "check" || k === "mate") ? "chess"
              : k.startsWith("tetris_") ? "tetris"
                : k.startsWith("doudizhu_") ? "doudizhu"
                  : k.startsWith("snake_") ? "snake"
                    : "ludo", k
      )?.options.length === 4));
  check("快捷语选项接口带上应援配置（前端只读，不产生内容）",
    chatOptions().cheer.texts.length === 8 && chatOptions().cheer.minIntervalMs === CHEER_MIN_INTERVAL_MS);
  check("应援事件类型已进 T0 白名单", EVENT_TYPES.has("cheer"));

  // ===== 2) 迁移：只增一个索引；T1 计数 SQL 在真实 DDL 上可跑 =====
  {
    const db = new DatabaseSync(":memory:");
    db.exec(read("migrate-v13.sql"));
    db.exec(read("migrate-v14.sql"));
    db.exec(read("migrate-v18.sql"));
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_game_events_type'").get();
    check("migrate-v18 只增一个按事件类型的索引（不动表结构）",
      !!idx && db.prepare("PRAGMA table_info('game_events')").all().map((c) => c.name).join(",")
      === "id,game_id,room_id,game,seq,actor_user_id,actor_name,event_type,payload_json,payload_hash,created_at");
    const ins = db.prepare(
      `INSERT OR IGNORE INTO game_events
        (game_id, room_id, game, seq, actor_user_id, actor_name, event_type, payload_json, payload_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const row = (game, seq, actor, toUser, n) => ins.run("g1", "r1", game, seq, actor, "观众", "cheer",
      JSON.stringify({ kind: "text", text: "太强了", to: 1, toUserId: toUser, trigger: "", n, at: 1 }),
      "h" + seq + "_" + actor + "_" + n, 1000 + n);
    for (let i = 1; i <= 10; i++) row("gomoku", 1, "u_spectator", "u_player", i);
    row("gomoku", 1, "u_spectator", "u_player", 11);
    row("gomoku", 1, "bot:r1:2:1", "u_player", 12);   // 人机不算
    const sent = db.prepare(CHEER_SENT_COUNT_SQL).get("u_spectator");
    const received = db.prepare(CHEER_RECEIVED_COUNT_SQL).get("u_player");
    check("送出计数按 actor 统计（11 条）", Number(sent.n) === 11, String(sent.n));
    check("收到计数按 payload.toUserId 统计（12 条，含人机发的 1 条）", Number(received.n) === 12, String(received.n));

    const env = { DB: d1Shim(db) };
    await judgeCheer(env, { fromUserId: "u_spectator", toUserId: "u_player", gameId: "g1" });
    await judgeCheer(env, { fromUserId: "u_spectator", toUserId: "u_player", gameId: "g1" });
    await judgeCheer(env, { fromUserId: "bot:r1:2:1", toUserId: "bot:r1:1:1", gameId: "g1" });
    const keys = db.prepare("SELECT user_id, ach_key, unlocked_at FROM user_achievements ORDER BY user_id, ach_key").all();
    check("两个应援成就按 T0 事件计数解锁，且重复触发不重复解锁",
      keys.length === 2
      && keys.some((r) => r.user_id === "u_spectator" && r.ach_key === "cheer_sent_10")
      && keys.some((r) => r.user_id === "u_player" && r.ach_key === "cheer_received_10"),
      JSON.stringify(keys));
    check("人机 pid 不解锁应援成就", !keys.some((r) => String(r.user_id).startsWith("bot:")));
    check("应援成就阈值是 10 次", CHEER_TARGET === 10);
  }

  // ===== 2b) 防刷：应援每日计数上限（P9，按北京时间自然日）=====
  {
    check("应援每日上限常量已定义", CHEER_DAILY_CAP > 0 && Number.isInteger(CHEER_DAILY_CAP), String(CHEER_DAILY_CAP));
    const db = new DatabaseSync(":memory:");
    db.exec(read("migrate-v13.sql"));
    db.exec(read("migrate-v14.sql"));
    db.exec(read("migrate-v18.sql"));
    const env = { DB: d1Shim(db) };
    const ins = db.prepare(
      `INSERT OR IGNORE INTO game_events
        (game_id, room_id, game, seq, actor_user_id, actor_name, event_type, payload_json, payload_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const row = (gameId, seq, actor, toUser, at) => ins.run(gameId, "r1", "gomoku", seq, actor, "观众", "cheer",
      JSON.stringify({ kind: "text", text: "太强了", to: 1, toUserId: toUser, trigger: "", n: seq, at }),
      "h" + gameId + "_" + seq + "_" + actor, at);
    const now = Date.now();
    const start = dayStartMs(now);
    // 昨天已经送满上限（跨天必须重置）
    for (let i = 0; i < CHEER_DAILY_CAP; i++) row("g_old", i + 1, "u_s", "u_p", start - 1000 - i);
    // 今天送 CHEER_DAILY_CAP - 1 条
    for (let i = 0; i < CHEER_DAILY_CAP - 1; i++) row("g_today", i + 1, "u_s", "u_p", start + 1 + i);

    const ok = await cheerDailyAllowed(env, { fromUserId: "u_s", toUserId: "u_p", now });
    check("未到每日上限：允许应援，且只统计当天的条数",
      ok.allowed === true && ok.sentToday === CHEER_DAILY_CAP - 1, JSON.stringify(ok));
    row("g_today", 1000, "u_s", "u_p", start + 5000);   // 今天送满上限
    const blocked = await cheerDailyAllowed(env, { fromUserId: "u_s", toUserId: "u_p", now });
    check("达到每日上限：送出方被拦（超限的应援不再写 T0、不再计入成就）",
      blocked.allowed === false && blocked.reason === "sent_cap" && blocked.sentToday === CHEER_DAILY_CAP,
      JSON.stringify(blocked));
    const recvBlocked = await cheerDailyAllowed(env, { fromUserId: "u_new", toUserId: "u_p", now });
    check("达到每日上限：收到方同样被拦",
      recvBlocked.allowed === false && recvBlocked.reason === "received_cap" && recvBlocked.receivedToday === CHEER_DAILY_CAP,
      JSON.stringify(recvBlocked));
    const tomorrow = await cheerDailyAllowed(env, { fromUserId: "u_s", toUserId: "u_p", now: now + 24 * 3600 * 1000 });
    check("跨天重置：第二天重新可以应援", tomorrow.allowed === true && tomorrow.sentToday === 0,
      JSON.stringify(tomorrow));
    const empty = await cheerDailyAllowed(env, { fromUserId: "", toUserId: "", now });
    check("没有身份时不做限制（不阻断应援）", empty.allowed === true);
    check("每日计数 SQL 只读 T0 事件表（不改成就判定口径）",
      CHEER_SENT_TODAY_SQL.includes("game_events") && CHEER_RECEIVED_TODAY_SQL.includes("game_events")
      && CHEER_SENT_COUNT_SQL === "SELECT COUNT(*) AS n FROM game_events WHERE event_type = 'cheer' AND actor_user_id = ?");
    db.close();
  }

  // ===== 3) 接线与前端静态断言 =====
  {
    const core = read("worker/room-core.js");
    const cheerBody = core.slice(core.indexOf("async handleCheer("), core.indexOf("// 应援写 T0 事件表"));
    check("观战者的 say 改走应援通道", /if \(a && a\.player === 0\) return this\.handleCheer\(ws, a, data\);/.test(core));
    check("应援路径不触发任何机器人回复（没有任何 scheduleBotReply 调用）", !cheerBody.includes("scheduleBotReply("));
    check("应援独立节流字段与发言节流字段互不重叠",
      cheerBody.includes("lastCheerAt") && cheerBody.includes("cheerWindowStart") && cheerBody.includes("cheerCount")
      && !cheerBody.includes("lastSayAt") && !cheerBody.includes("sayCount"));
    check("应援事件用独立埋点方法（actor 取 WS attachment，不走 state.seats）",
      core.includes("emitCheerEvent(") && core.includes('eventType: "cheer"')
      && core.includes("actorUserId: a && a.pid ? a.pid : \"\""));
    check("应援事件带每房间递增序号 n（同回合多条相同应援不被唯一键吞掉）",
      core.includes("state.cheerSeq") && core.includes("n: Number(state.cheerSeq) || 0"));
    check("应援按钮只发给观战连接", core.includes("broadcastToSpectators(") && core.includes("a.player !== 0"));
    check("四个房间都接了 cheer 消息",
      ["worker/game-room.js", "worker/go-room.js", "worker/uno-room.js", "worker/ludo-room.js"]
        .every((f) => read(f).includes('case "cheer"') && read(f).includes("this.handleCheer(ws, a, data)")));
    check("T0 大事件在埋点处统一触发应援按钮（四款共用一处）",
      core.includes("this.noteCheerPrompt(state, eventType, actorSeat)"));
    check("每日应援上限接在写 T0 之前（超限的应援不广播、不写事件、不计入成就）",
      cheerBody.includes("cheerDailyAllowed(this.env")
      && cheerBody.indexOf("cheerDailyAllowed(this.env") < cheerBody.indexOf("emitCheerEvent("));

    const cheerJs = read("web/cheer.js");
    check("前端应援模块同源、无内联脚本、无 innerHTML / eval / 外链",
      cheerJs.includes("window.MiniArcadeCheer = MiniArcadeCheer")
      && !cheerJs.includes("innerHTML") && !cheerJs.includes("document.write")
      && !cheerJs.includes("eval(") && !/https?:\/\//.test(cheerJs));
    check("应援条默认折叠、可展开，且整条不拦截点击",
      cheerJs.includes("let collapsed = true") && cheerJs.includes("cheer-bar-toggle")
      && read("web/style.css").includes(".cheer-bar {") && read("web/style.css").includes("pointer-events: none"));
    check("设置里可关闭应援条（沿用偏好开关）",
      read("web/prefs.js").includes("cheerBar: true")
      && read("web/settings.js").includes('switchRow("cheerBar"'));
    check("四个联机对局页都加载应援模块并接了 cheer / cheerPrompt",
      ["multiplayer", "go-online", "uno", "ludo"].every((p) =>
        read(`web/${p}.html`).includes("cheer.js?v=")
        && read(`web/${p}.js`).includes('case "cheer":')
        && read(`web/${p}.js`).includes('case "cheerPrompt":')
        && read(`web/${p}.js`).includes("MiniArcadeCheer.setSender(send)")));
    check("应援模块有长缓存头",
      /\/cheer\.js\n\s+Cache-Control: public, max-age=31536000, immutable/.test(read("web/_headers").replace(/\r\n/g, "\n")));

    // 应援条在最小浏览器桩里能跑：收到 cheer → 出现一行；收到 cheerPrompt → 出现按钮并能发出 cheer
    const noop = () => {};
    const mk = () => {
      const node = {
        style: {}, dataset: {}, children: [], textContent: "", className: "", parentNode: null,
        classList: {
          _s: new Set(),
          add(...c) { c.forEach((x) => this._s.add(x)); },
          remove(...c) { c.forEach((x) => this._s.delete(x)); },
          toggle(c, on) { if (on === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); } else if (on) this._s.add(c); else this._s.delete(c); },
          contains(c) { return this._s.has(c); }
        },
        setAttribute: noop, removeAttribute: noop, appendChild(c) { this.children.push(c); return c; },
        append(...c) { this.children.push(...c); },
        addEventListener(type, fn) { (this._h = this._h || {})[type] = fn; },
        insertBefore(c) { this.children.push(c); return c; }
      };
      return node;
    };
    const host = mk();
    const parent = mk();
    host.parentNode = parent;
    host.nextSibling = null;
    const win = {
      addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
      document: {
        getElementById: (id) => (id === "notice" ? host : null),
        createElement: () => mk(), body: mk()
      },
      localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      location: { href: "http://stub/" }, setTimeout, clearTimeout, console,
      MiniArcadePrefs: { get: () => true, subscribe: () => () => {} }
    };
    win.window = win;
    let sent = null;
    try {
      vm.runInContext(cheerJs, vm.createContext(win), { filename: "cheer.js" });
      win.MiniArcadeCheer.setSender((m) => { sent = m; });
      win.MiniArcadeCheer.onMessage({ type: "cheer", name: "观众甲", kind: "text", text: "太强了", toName: "黑方" });
      win.MiniArcadeCheer.onPrompt({
        type: "cheerPrompt", event: "five", label: "五连", seat: 1, name: "黑方",
        options: [{ id: "c_great", text: "太强了" }, { id: "c_666", text: "666" }]
      });
    } catch (e) { /* 桩里出错就在下面的断言里暴露 */ }
    const bar = parent.children[0];
    const prompt = bar && bar.children[2];
    const btn = prompt && prompt.children[1];
    if (btn && btn._h && btn._h.click) btn._h.click();
    check("应援条能渲染：收到应援出现一行、收到大事件出现应援按钮",
      !!bar && !bar.classList.contains("hidden") && !!btn);
    check("点应援按钮发出的是 cheer 消息（带 id / 目标座位 / 触发事件）",
      !!sent && sent.type === "cheer" && sent.id === "c_great" && sent.to === 1 && sent.trigger === "five",
      JSON.stringify(sent));
  }

  // ===== 4) 真实对局：应援显示 / 白名单 / 独立节流 / T0 事件 / 观战权限 =====
  const A = await register(unique("chA"), "应援甲");
  const B = await register(unique("chB"), "应援乙");
  const C = await register(unique("chC"), "应援观众");
  const baseProfileA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
  const baseBoard = (await get("/api/leaderboard?game=gomoku")).data || [];
  {
    const room = await createRoom(A.cookie);
    const a = await connect(A.cookie, room);
    await wait(150);
    const b = await connect(B.cookie, room);
    await wait(400);
    const c = await connect(C.cookie, room, { mode: "spectate" });
    await wait(400);
    check("观战者进入后仍是 player 0", last(c, "welcome")?.player === 0, String(last(c, "welcome")?.player));

    // 4.1 观战者发应援 → 双方与观战者都收到应援条消息
    send(c, { type: "cheer", id: "c_great", to: 1 });
    await wait(300);
    const cheerA = last(a, "cheer");
    const cheerC = last(c, "cheer");
    check("观战者应援能显示（对局双方与观战者都收到）",
      cheerA?.text === "太强了" && cheerA?.name === "应援观众" && cheerA?.to === 1 && cheerA?.toName === "应援甲"
      && cheerC?.text === "太强了",
      JSON.stringify(cheerA || {}));
    check("对局者不受干扰：应援是独立消息类型，不会当成发言气泡",
      !a.msgs.some((m) => m.type === "say" && m.name === "应援观众"));

    // 4.2 白名单：自由文本与未知 id 被拒
    await wait(1100);
    send(c, { type: "cheer", id: "free-text-hack" });
    await wait(250);
    check("白名单外的应援内容被拒", /不可用/.test(last(c, "error")?.text || ""), JSON.stringify(last(c, "error")));
    send(c, { type: "cheer", text: "随便打字" });
    await wait(250);
    check("自由文本应援被拒（不开放自由文本聊天）", /不可用/.test(last(c, "error")?.text || ""), JSON.stringify(last(c, "error")));
    send(c, { type: "cheer", emoji: "🍕" });
    await wait(250);
    check("白名单外的表情应援被拒", /不可用/.test(last(c, "error")?.text || ""), JSON.stringify(last(c, "error")));

    // 4.3 独立节流
    await wait(1100);
    send(c, { type: "cheer", id: "c_nice" });
    await wait(120);
    send(c, { type: "cheer", id: "c_666" });
    await wait(250);
    check("应援独立节流：1 秒内连发两条，第二条被拒",
      /太快/.test(last(c, "error")?.text || "") && last(c, "cheer")?.text === "好棋！",
      JSON.stringify(last(c, "error")));
    send(a, { type: "say", id: "gg" });
    await wait(250);
    check("应援与对局内发言互不影响：观战者刚被应援节流拦下，对局者发言仍成功",
      last(a, "say")?.text === "GG，打得不错" && last(c, "say")?.text === "GG，打得不错",
      JSON.stringify(last(a, "say") || {}));

    // 4.4 观战权限：不能落子 / 认输 / 重开；入座玩家不能发应援
    send(c, { type: "move", row: 0, col: 0 });
    await wait(250);
    check("观战者仍不能落子", /观战/.test(last(c, "error")?.text || ""), JSON.stringify(last(c, "error")));
    send(c, { type: "resign" });
    await wait(250);
    check("观战者仍不能认输", /观战/.test(last(c, "error")?.text || ""), JSON.stringify(last(c, "error")));
    send(c, { type: "restartRequest" });
    await wait(250);
    check("观战者仍不能重开", /观战/.test(last(c, "error")?.text || ""), JSON.stringify(last(c, "error")));
    send(a, { type: "cheer", id: "c_great" });
    await wait(250);
    check("入座玩家不能发应援（应援只给观战者）", /观战/.test(last(a, "error")?.text || ""), JSON.stringify(last(a, "error")));
    check("越权操作没有改变对局：仍是 playing 且棋盘为空",
      last(a, "state")?.phase === "playing" && (last(a, "state")?.moveCount || 0) === 0,
      `${last(a, "state")?.phase}/${last(a, "state")?.moveCount}`);

    // 4.5 T0 事件：应援写进事件表
    const events = await cheerEvents(C.cookie);
    check("应援事件进入 T0 表（按本人查得到，actor 是服务端身份）",
      events.length === 2 && events.every((e) => e.actor_name === "应援观众" && e.created_at > 0)
      && events.every((e) => e.payload.to === 1 && String(e.payload.toUserId || "").length > 0),
      JSON.stringify(events.map((e) => e.payload)).slice(0, 200));
    check("同一回合的多条应援没有被唯一键吞掉（n 递增）",
      new Set(events.map((e) => e.payload.n)).size === events.length);

    // 4.6 大事件触发应援按钮：黑棋五连 → 观战者收到 cheerPrompt，对局者收不到
    const line = [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]];
    for (let i = 0; i < 5; i++) {
      send(a, { type: "move", row: line[i][0], col: line[i][1] });
      await wait(150);
      if (i < 4) { send(b, { type: "move", row: 9, col: i }); await wait(150); }
    }
    await wait(900);
    check("五连仍判黑胜（应援接线未改判定）", last(b, "result")?.winner === 1 && last(b, "result")?.reason === "five",
      JSON.stringify(last(b, "result")));
    const prompt = last(c, "cheerPrompt");
    check("大事件触发应援按钮：观战者收到五连应援语池",
      prompt?.event === "five" && prompt?.label === "五连" && prompt?.seat === 1
      && Array.isArray(prompt?.options) && prompt.options.length === 4
      && prompt.options.every((o) => o.id && o.text),
      JSON.stringify(prompt || {}).slice(0, 200));
    check("对局双方收不到应援触发消息（对局者不受干扰）",
      !a.msgs.some((m) => m.type === "cheerPrompt") && !b.msgs.some((m) => m.type === "cheerPrompt"));

    // 4.7 一键发送：点按钮发的 cheer 走白名单并带上触发事件
    await wait(1100);
    send(c, { type: "cheer", id: prompt.options[0].id, to: prompt.seat, trigger: prompt.event });
    await wait(350);
    const oneClick = last(a, "cheer");
    check("一键应援发送成功（内容来自预设应援语池）",
      oneClick?.text === prompt.options[0].text && oneClick?.trigger === "five",
      JSON.stringify(oneClick || {}));
    const afterEvents = await cheerEvents(C.cookie);
    check("一键应援同样进入 T0 表并带触发事件",
      afterEvents.length === 3 && afterEvents.some((e) => e.payload.trigger === "five"),
      JSON.stringify(afterEvents.map((e) => e.payload.trigger)));

    // 4.8 两个应援成就：再送 7 次凑满 10 次 → 送出 / 收到各解锁一次；重复触发不重复解锁
    for (let i = 0; i < 7; i++) {
      await wait(1100);
      send(c, { type: "cheer", id: "c_clap", to: 1 });
    }
    await wait(1200);
    const mineC = await unlockedMap(C.cookie);
    const mineA = await unlockedMap(A.cookie);
    check("送出 10 次应援解锁「应援达人」（服务端按 T0 事件计数）",
      mineC.map.has("cheer_sent_10"), [...mineC.map.keys()].join(","));
    check("收到 10 次应援解锁「应援满堂」（服务端按 T0 事件计数）",
      mineA.map.has("cheer_received_10"), [...mineA.map.keys()].join(","));
    const sentAt = mineC.map.get("cheer_sent_10")?.unlockedAt || 0;
    const recvAt = mineA.map.get("cheer_received_10")?.unlockedAt || 0;
    const totalEvents = (await cheerEvents(C.cookie)).length;
    check("成就解锁时间与对局编号来自服务端", sentAt > 0 && recvAt > 0
      && String(mineC.map.get("cheer_sent_10")?.gameId || "").length > 0);
    check("这一分钟里该观战者正好送出 10 条应援（每分钟上限 10 条）", totalEvents === 10, String(totalEvents));

    // 重复触发：换一位观战者再送 2 条（同一连接已到每分钟上限），成就计数继续增长但不会重复解锁
    const D = await register(unique("chD"), "应援观众乙");
    const d = await connect(D.cookie, room, { mode: "spectate" });
    await wait(400);
    for (let i = 0; i < 2; i++) {
      send(d, { type: "cheer", id: "c_666", to: 1 });
      await wait(1150);
    }
    await wait(1200);
    const againC = await unlockedMap(C.cookie);
    const againA = await unlockedMap(A.cookie);
    check("重复触发不重复解锁：解锁时间与对局编号保持首次的值",
      againC.map.get("cheer_sent_10")?.unlockedAt === sentAt
      && againA.map.get("cheer_received_10")?.unlockedAt === recvAt
      && againC.map.get("cheer_sent_10")?.gameId === mineC.map.get("cheer_sent_10")?.gameId,
      `${sentAt} → ${againC.map.get("cheer_sent_10")?.unlockedAt}`);
    check("应援事件条数与实际发送条数一致（甲 10 条 + 乙 2 条）",
      (await cheerEvents(C.cookie)).length === 10 && (await cheerEvents(D.cookie)).length === 2,
      `${(await cheerEvents(C.cookie)).length}/${(await cheerEvents(D.cookie)).length}`);
    check("全部成就都有服务端判定路径（不再有 pending）",
      ACHIEVEMENTS.length >= 150 && ACHIEVEMENTS.every((a) => a.pending !== true)
      && againC.list.every((a) => a.pending === false));

    closeAll([a, b, c, d]);
    await wait(200);
  }

  // ===== 5) 机器人不对应援刷屏 =====
  {
    const H = await register(unique("chH"), "应援房主");
    const S = await register(unique("chS"), "应援看客");
    const room = (await post("/api/room/new?game=gomoku&private=1", {}, { cookie: H.cookie })).data.room;
    const h = await connect(H.cookie, room);
    await wait(300);
    send(h, { type: "addBot", seat: 2, level: "normal" });
    await wait(900);
    const s = await connect(S.cookie, room, { mode: "spectate" });
    await wait(1600);   // 等电脑的开局问候先发完
    const botSaysBefore = s.msgs.filter((m) => m.type === "say" && m.player === 2).length;
    for (let i = 0; i < 3; i++) {
      send(s, { type: "cheer", id: "c_great", to: 1 });
      await wait(1150);
    }
    await wait(1800);
    const botSaysAfter = s.msgs.filter((m) => m.type === "say" && m.player === 2).length;
    check("机器人不对应援做任何回复（应援不触发 scheduleBotReply）",
      botSaysAfter === botSaysBefore, `${botSaysBefore} → ${botSaysAfter}`);
    check("含电脑的房间里应援照常显示", s.msgs.filter((m) => m.type === "cheer").length === 3);
    closeAll([h, s]);
    await wait(200);
  }

  // ===== 6) 主积分与排行榜不变 =====
  {
    const profA = (await get("/api/profile", { cookie: A.cookie })).data.profile;
    const board = (await get("/api/leaderboard?game=gomoku")).data || [];
    const rowA = board.find((r) => r.name === "应援甲") || null;
    const baseRowA = baseBoard.find((r) => r.name === "应援甲") || null;
    check("应援不污染主积分（战绩与积分只随对局变化）",
      profA.wins === baseProfileA.wins + 1 && profA.losses === baseProfileA.losses,
      `${JSON.stringify(baseProfileA.byGame?.gomoku)} → ${JSON.stringify(profA.byGame?.gomoku)}`);
    check("排行榜结构不含应援字段",
      board.every((r) => !("cheer" in r) && !("cheerCount" in r) && !("score" in r))
      && (!rowA || !baseRowA || rowA.rating === baseRowA.rating || rowA.wins === baseRowA.wins + 1),
      JSON.stringify(rowA || {}));
    const mine = await unlockedMap(A.cookie);
    check("应援成就只写独立表（成就查询正常、无报错）", mine.res.status === 200 && mine.list.length === ACHIEVEMENTS.length);
  }
}
