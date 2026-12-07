// 第八款斗地主（doudizhu）：阶段 A 底座 + 阶段 C 三客户端联机 + 阶段 D 落库
// 规则单测在 suite-doudizhu-rules.mjs；这里全部走真实服务器与真实 WS 客户端。
import { check, register, post, get, connect, last, send, wait, waitFor, closeAll, unique } from "./lib.mjs";
import * as D from "../worker/doudizhu-rules.js";

const findErr = (ws, re) => [...ws.msgs].reverse().find((m) => m.type === "error" && re.test(String(m.text)));
const curState = (ws) => last(ws, "state");
const handOf = (ws) => [...ws.msgs].reverse().find((m) => m.type === "deal") || null;
const allMsgs = (ws) => ws.msgs;

// 本地维护某座位当前的手牌：deal 给全量、played 扣掉打出的牌（服务端不会重发剩余手牌）
function currentHand(ws, seat) {
  let hand = [];
  for (const m of ws.msgs) {
    if (m.type === "deal" && Number(m.seat) === Number(seat)) hand = (m.hand || []).slice();
    else if (m.type === "played" && Number(m.seat) === Number(seat)) {
      const used = new Set((m.cards || []).map((c) => String(c.id)));
      hand = hand.filter((c) => !used.has(String(c.id)));
    }
  }
  return hand;
}

// 用服务端下发的最新 actSeq 发一条消息；服务端回「操作已过期」就按最新状态重试
async function sendSeq(ws, msg, tries = 4) {
  for (let i = 0; i < tries; i++) {
    const s = curState(ws);
    const seq = s ? Number(s.actSeq) || 0 : 0;
    const errs = ws.msgs.filter((m) => m.type === "error").length;
    send(ws, { ...msg, seq });
    const stale = await waitFor(() => {
      if (ws.msgs.filter((m) => m.type === "error").length > errs) {
        const e = [...ws.msgs].reverse().find((m) => m.type === "error");
        return /操作已过期/.test(String(e && e.text)) ? true : null;
      }
      return null;
    }, 900, 60);
    if (!stale) return true;
    await wait(120);
  }
  return false;
}

export default async function run() {
  console.log("\n[斗地主 · 联机]");

  const A = await register(unique("ddzA"), "地主甲");
  const B = await register(unique("ddzB"), "农民乙");
  const C = await register(unique("ddzC"), "农民丙");
  const S = await register(unique("ddzS"), "观战丁");
  check("四个账号就绪", A.status === 200 && B.status === 200 && C.status === 200 && S.status === 200,
    `${A.status}/${B.status}/${C.status}/${S.status}`);

  // ===== 阶段 A：建房 / 校验 / 老游戏回归 =====
  {
    const created = await post("/api/room/new?game=doudizhu", {}, { cookie: A.cookie });
    check("建房：/api/room/new?game=doudizhu 返回 game=doudizhu、3 人",
      created.status === 200 && created.data.game === "doudizhu" && created.data.maxPlayers === 3,
      JSON.stringify(created.data));
    const chk = await get(`/api/room/check?room=${created.data.room}`, { cookie: B.cookie });
    check("校验：/api/room/check 返回 exists=true、game=doudizhu",
      chk.status === 200 && chk.data.exists === true && chk.data.game === "doudizhu", JSON.stringify(chk.data));

    const g = await post("/api/room/new?game=gomoku", {}, { cookie: A.cookie });
    const u = await post("/api/room/new?game=uno", {}, { cookie: A.cookie });
    const l = await post("/api/room/new?game=ludo", {}, { cookie: A.cookie });
    const o = await post("/api/room/new?game=go", {}, { cookie: A.cookie });
    const c = await post("/api/room/new?game=chess", {}, { cookie: A.cookie });
    const d = await post("/api/room/new?game=drawguess", {}, { cookie: A.cookie });
    const t = await post("/api/room/new?game=tetris", {}, { cookie: A.cookie });
    check("回归：七款已有游戏建房 game 与人数不变",
      g.data.game === "gomoku" && g.data.maxPlayers === 2
      && u.data.game === "uno" && u.data.maxPlayers === 12
      && l.data.game === "ludo" && l.data.maxPlayers === 4
      && o.data.game === "go" && o.data.maxPlayers === 2
      && c.data.game === "chess" && c.data.maxPlayers === 2
      && d.data.game === "drawguess" && d.data.maxPlayers === 6
      && t.data.game === "tetris" && t.data.maxPlayers === 2,
      JSON.stringify([g.data, u.data, l.data, o.data, c.data, d.data, t.data]));
    const unknown = await post("/api/room/new?game=whatever", {}, { cookie: A.cookie });
    check("回归：未知 game 仍归一化为 gomoku", unknown.data.game === "gomoku", JSON.stringify(unknown.data));
  }

  // ===== 阶段 C：人数不足不能开局 =====
  {
    const duo = (await post("/api/room/new?game=doudizhu&private=1", {}, { cookie: A.cookie })).data.room;
    const w1 = await connect(A.cookie, duo);
    await wait(200);
    const w2 = await connect(B.cookie, duo);
    await waitFor(() => {
      const s = curState(w1);
      return s && s.seats && s.seats["1"] && s.seats["2"] ? s : null;
    }, 8000, 100);
    send(w1, { type: "start" });
    check("开局：只有两人时不能开始（提示三人到齐）",
      !!(await waitFor(() => findErr(w1, /三人到齐/), 4000)));
    closeAll([w1, w2]);
    await wait(200);
  }

  // ===== 阶段 C：三个真实 WS 客户端完整一局 =====
  const room = (await post("/api/room/new?game=doudizhu&private=1", {}, { cookie: A.cookie })).data.room;
  const a = await connect(A.cookie, room);
  await wait(200);
  const b = await connect(B.cookie, room);
  await wait(200);
  const c = await connect(C.cookie, room);
  const sp = await connect(S.cookie, room, { mode: "spectate" });

  const seated = await waitFor(() => {
    const s = curState(a);
    return s && s.seats && s.seats["1"] && s.seats["2"] && s.seats["3"] ? s : null;
  }, 10000, 100);
  const spWelcome = await waitFor(() => last(sp, "welcome") || null, 8000, 100);
  check("进房：三个 WS 客户端分别坐 1 / 2 / 3 号位",
    !!seated && last(a, "welcome")?.player === 1 && last(b, "welcome")?.player === 2 && last(c, "welcome")?.player === 3,
    `${last(a, "welcome")?.player}/${last(b, "welcome")?.player}/${last(c, "welcome")?.player}`);
  check("观战：观战者拿到观战席（player=0）", !!spWelcome && spWelcome.player === 0, JSON.stringify(spWelcome || {}));

  send(b, { type: "start" });
  check("开局：非房主不能开始", !!(await waitFor(() => findErr(b, /只有房主/), 4000)));
  send(a, { type: "start" });
  const bidding = await waitFor(() => {
    const s = curState(a);
    return s && s.phase === "bidding" ? s : null;
  }, 10000, 100);
  check("开局：房主开始后进入叫分阶段", !!bidding, curState(a)?.phase);

  const wsOf = { 1: a, 2: b, 3: c };

  // ---- 手牌保密 ----
  {
    const ha = handOf(a), hb = handOf(b), hc = handOf(c);
    check("发牌：三方各收到 17 张手牌（只发本人）",
      !!ha && !!hb && !!hc && ha.hand.length === 17 && hb.hand.length === 17 && hc.hand.length === 17,
      `${ha && ha.hand.length}/${hb && hb.hand.length}/${hc && hc.hand.length}`);
    const idsA = new Set((ha ? ha.hand : []).map((x) => x.id));
    const leakB = (hb ? hb.hand : []).some((x) => idsA.has(x.id));
    check("手牌不泄露：A 的快照与广播里不含 B 的牌",
      !leakB && !JSON.stringify(allMsgs(a)).includes((hb.hand[0] || {}).id || "___none___"),
      leakB ? "A 收到了 B 的牌" : "");
    const spMsgs = JSON.stringify(allMsgs(sp));
    check("观战者收不到任何人的手牌", !spMsgs.includes((ha.hand[0] || {}).id || "___none___"), "");
    check("底牌在定地主前不下发（快照里 bottom 为空）",
      !!bidding && Array.isArray(bidding.bottom) && bidding.bottom.length === 0, JSON.stringify(bidding && bidding.bottom));
  }

  // ---- 叫分 ----
  {
    // 三方都不叫 → 重发；这里主动让 1 号位叫 3 分，直接成为地主
    const st = curState(a);
    const first = st && st.bid ? Number(st.bid.turn) : 1;
    const ws = wsOf[first];
    sendSeq(ws, { type: "bid", score: 3 });
    const landlord = await waitFor(() => {
      const s = curState(a);
      return s && s.phase === "playing" && s.landlord ? s : null;
    }, 10000, 100);
    check("叫分：叫 3 分立即成为地主并进入出牌阶段",
      !!landlord && Number(landlord.landlord) === first, JSON.stringify({ phase: landlord && landlord.phase, landlord: landlord && landlord.landlord }));
    check("定地主：底牌亮给所有人（3 张）",
      !!landlord && Array.isArray(landlord.bottom) && landlord.bottom.length === 3, "");
    const hl = handOf(wsOf[first]);
    check("定地主：地主拿到 20 张（17 + 3 张底牌）", !!hl && hl.hand.length === 20, String(hl && hl.hand.length));

    // 非自己回合出牌被拒
    const other = [1, 2, 3].find((n) => n !== first);
    sendSeq(wsOf[other], { type: "play", cards: [] });
    check("越权：不是自己的回合不能出牌",
      !!(await waitFor(() => findErr(wsOf[other], /还没轮到你/), 4000)));
  }

  // ---- 完整一局：三方按服务端下发的轮次出牌，直到终局 ----
  let result = null;
  const t0 = Date.now();
  let actions = 0;
  while (Date.now() - t0 < 150000 && !result) {
    result = last(a, "result") || null;
    if (result) break;
    const s = curState(a);
    if (!s || s.phase !== "playing") { await wait(120); continue; }
    const turn = Number(s.turn);
    const ws = wsOf[turn];
    if (!ws) { await wait(120); continue; }
    const hand = currentHand(ws, turn);
    if (!hand.length) { await wait(120); continue; }
    const prev = s.freePlay ? null : (s.lastPlay ? mkFromIds(s.lastPlay) : null);
    const options = D.legalPlays(hand, prev);
    if (s.freePlay) {
      // 自由出牌：能一把走完就走完，否则出最小的合法牌
      const finish = options.find((p) => p.cards.length === hand.length);
      const pick = finish || options.slice().sort((x, y) => (x.cards.length - y.cards.length) || (x.info.rank - y.info.rank))[0];
      if (!pick) { await wait(120); continue; }
      await sendSeq(ws, { type: "play", cards: pick.cards.map((x) => x.id) });
      actions++;
    } else if (options.length) {
      const pick = options.slice().sort((x, y) => x.info.rank - y.info.rank)[0];
      await sendSeq(ws, { type: "play", cards: pick.cards.map((x) => x.id) });
      actions++;
    } else {
      await sendSeq(ws, { type: "pass" });
      actions++;
    }
    await wait(220);
  }
  result = result || last(a, "result") || null;
  check("对局：三个真实 WS 客户端走完整局到终局", !!result, `actions=${actions} ${JSON.stringify(result || {})}`);

  if (result) {
    check("终局：服务端判定胜负（地主胜或农民胜）",
      typeof result.landlordWon === "boolean" && Number(result.landlord) >= 1
      && (result.reason === "landlord" || result.reason === "farmer"), JSON.stringify(result));
    check("终局：积分按固定值结算（地主 ±30、农民 ±15，没有倍数）",
      !!result.deltas && Object.values(result.deltas).every((v) => [30, -30, 15, -15, 0].includes(v)),
      JSON.stringify(result.deltas || {}));

    // ---- 落库（阶段 D）----
    await wait(1200);
    const recent = await get("/api/games/recent", { cookie: A.cookie });
    const game = (recent.data || []).find((x) => x.game === "doudizhu");
    check("落库：games 表有 doudizhu 一行", !!game, JSON.stringify(game || {}));
    if (game) {
      const detail = await get("/api/game/" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      const rep = detail.data && detail.data.replay;
      check("落库：replay_json 存了发牌结果 + 底牌 + 叫分 + 出牌序列 + 结算（可复盘）",
        detail.status === 200 && !!rep && !!rep.hands && !!rep.bottom && rep.bottom.length === 3
        && Array.isArray(rep.plays) && rep.plays.length > 0 && !!rep.result,
        `status=${detail.status} plays=${rep && rep.plays ? rep.plays.length : 0}`);
      check("落库：三家手牌合计 51 张 + 底牌 3 张 = 54 张",
        !!rep && [1, 2, 3].reduce((n, k) => n + ((rep.hands && rep.hands[String(k)]) || []).length, 0) === 51,
        rep ? String([1, 2, 3].reduce((n, k) => n + ((rep.hands && rep.hands[String(k)]) || []).length, 0)) : "");

      const ev = await get("/api/game-events?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      const types = new Set(((ev.data && ev.data.events) || []).map((e) => e.event_type));
      check("T0：事件落库（start / doudizhu_bid / doudizhu_landlord / doudizhu_win）",
        types.has("start") && types.has("doudizhu_bid") && types.has("doudizhu_landlord") && types.has("doudizhu_win"),
        [...types].join(","));

      const od = await get("/api/odds?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("T6：胜率按两方给出（地主方 / 农民方）且方法名是 doudizhu_hand_sigmoid_v1",
        od.status === 200 && (od.data.rows || []).length > 0
        && (od.data.methods || []).includes("doudizhu_hand_sigmoid_v1")
        && [...new Set((od.data.rows || []).map((r) => Number(r.seat)))].sort().join(",") === "1,2",
        `status=${od.status} rows=${(od.data.rows || []).length} methods=${JSON.stringify(od.data.methods || [])}`);
      check("T6：口径标注「估算」", String(od.data.note || "").includes("估算"), String(od.data.note || ""));

      const rv = await get("/api/review?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
      check("T3：复盘 doudizhu 分支可用（不报「暂不支持」）",
        rv.status === 200 && ["ok", "empty"].includes(rv.data.status)
        && !String(rv.data.reason || "").includes("不在复盘教练的范围内"),
        `status=${rv.status} review=${rv.data.status} reason=${rv.data.reason || ""}`);

      // 复盘必须能落缓存（game_reviews 有一行）：胜率按步号写全后，后续请求应命中缓存。
      // 曾经的坑：「不出」不计入步号 → 复盘的 totalPlies 永远大于 game_odds 的最大 ply
      // → oddsComplete 永远为 false → 报告永远不落缓存，每次打开复盘都重算一遍。
      let rv2 = null;
      for (let i = 0; i < 12; i++) {
        rv2 = await get("/api/review?game_id=" + encodeURIComponent(game.game_id), { cookie: A.cookie });
        if (rv2.status === 200 && rv2.data && rv2.data.cached === true) break;
        await wait(400);
      }
      check("T3：复盘报告落缓存（game_reviews 有 doudizhu 一行，后续请求命中缓存）",
        !!rv2 && rv2.status === 200 && rv2.data.cached === true && rv2.data.oddsComplete === true
        && ["ok", "empty"].includes(rv2.data.status),
        `status=${rv2 && rv2.status} cached=${rv2 && rv2.data && rv2.data.cached} oddsComplete=${rv2 && rv2.data && rv2.data.oddsComplete} review=${rv2 && rv2.data && rv2.data.status}`);

      const prof = await get("/api/profile", { cookie: A.cookie });
      const byGame = (prof.data.profile && prof.data.profile.byGame) || {};
      check("积分：game_stats.doudizhu 落库", !!byGame.doudizhu && Number(byGame.doudizhu.wins) + Number(byGame.doudizhu.losses) >= 1,
        JSON.stringify(byGame.doudizhu || {}));
      const lb = await get("/api/leaderboard?game=doudizhu");
      check("排行榜：doudizhu 页签有数据", Array.isArray(lb.data) && lb.data.length > 0,
        JSON.stringify(lb.data || []).slice(0, 120));

      // 胜者账号：A/B/C 三个里谁赢了就查谁
      const landlordSeat = Number(result.landlord);
      const winnerCookie = result.landlordWon
        ? ({ 1: A.cookie, 2: B.cookie, 3: C.cookie })[landlordSeat]
        : ({ 1: A.cookie, 2: B.cookie, 3: C.cookie })[[1, 2, 3].find((n) => n !== landlordSeat)];
      const ach = await get("/api/achievements", { cookie: winnerCookie });
      const unlocked = new Set(((ach.data && ach.data.achievements) || []).filter((x) => x.unlocked).map((x) => x.key));
      check("T1：胜者解锁 doudizhu_first_win",
        unlocked.has("doudizhu_first_win"), [...unlocked].join(","));
      check("T1：成就定义里有斗地主四个新成就",
        ["doudizhu_first_win", "doudizhu_bomb_win", "doudizhu_spring", "doudizhu_farmer_win"]
          .every((k) => ((ach.data && ach.data.achievements) || []).some((x) => x.key === k)),
        ((ach.data && ach.data.achievements) || []).map((x) => x.key).filter((k) => k.startsWith("doudizhu")).join(","));
    }
  }

  // ===== 阶段 C：补电脑（3 个电脑自对弈能跑完一局）=====
  {
    const H = await register(unique("ddzBot"), "斗地主人机");
    const created = await post("/api/room/new?game=doudizhu&private=1", {}, { cookie: H.cookie });
    const wh = await connect(H.cookie, created.data.room);
    await wait(250);
    send(wh, { type: "addBot", seat: 2, level: "normal" });
    await wait(200);
    send(wh, { type: "addBot", seat: 3, level: "hard" });
    await waitFor(() => {
      const s = curState(wh);
      return s && s.seats && s.seats["2"] && s.seats["3"] ? s : null;
    }, 8000, 100);
    send(wh, { type: "start" });
    const started = await waitFor(() => {
      const s = curState(wh);
      return s && s.phase !== "waiting" ? s : null;
    }, 10000, 100);
    check("人机：房主补两台电脑后可以开局", !!started, curState(wh)?.phase);
    // 房主（1 号位）如果轮到叫分 / 出牌就由测试代打，直到看到电脑出牌
    let botPlayed = null;
    const tb = Date.now();
    while (Date.now() - tb < 40000 && !botPlayed) {
      botPlayed = [...wh.msgs].reverse().find((m) => (m.type === "played" || m.type === "pass") && Number(m.seat) !== 1) || null;
      if (botPlayed) break;
      const s = curState(wh);
      if (s && s.phase === "bidding" && s.bid && Number(s.bid.turn) === 1) {
        send(wh, { type: "bid", score: 1 });
      } else if (s && s.phase === "playing" && Number(s.turn) === 1) {
        const hand = currentHand(wh, 1);
        const prev = s.freePlay ? null : (s.lastPlay ? mkFromIds(s.lastPlay) : null);
        const options = D.legalPlays(hand, prev);
        if (s.freePlay) {
          const pick = options.slice().sort((x, y) => (x.cards.length - y.cards.length) || (x.info.rank - y.info.rank))[0];
          if (pick) await sendSeq(wh, { type: "play", cards: pick.cards.map((x) => x.id) });
        } else if (options.length) {
          await sendSeq(wh, { type: "play", cards: options[0].cards.map((x) => x.id) });
        } else {
          await sendSeq(wh, { type: "pass" });
        }
      }
      await wait(250);
    }
    check("人机：电脑会自己叫分 / 出牌（服务端权威）", !!botPlayed, JSON.stringify(botPlayed || {}));
    closeAll([wh]);
    await wait(200);
  }

  // ===== 春天（端到端）：地主出完、两个农民全程只 pass =====
  // 回归：applyPass 会把 pass 记进 state.plays，旧判定把它当成"出过牌"，
  // 导致农民一张没出也永远不是春天。这里用真实 WS 三个客户端复现。
  {
    const A2 = await register(unique("ddzSA"), "春天地主");
    const B2 = await register(unique("ddzSB"), "春天农民乙");
    const C2 = await register(unique("ddzSC"), "春天农民丙");
    const room2 = (await post("/api/room/new?game=doudizhu&private=1", {}, { cookie: A2.cookie })).data.room;
    const a2 = await connect(A2.cookie, room2);
    await wait(200);
    const b2 = await connect(B2.cookie, room2);
    await wait(200);
    const c2 = await connect(C2.cookie, room2);
    const ws2 = { 1: a2, 2: b2, 3: c2 };
    await waitFor(() => {
      const s = curState(a2);
      return s && s.seats && s.seats["1"] && s.seats["2"] && s.seats["3"] ? s : null;
    }, 10000, 100);
    send(a2, { type: "start" });
    const bidding2 = await waitFor(() => {
      const s = curState(a2);
      return s && s.phase === "bidding" ? s : null;
    }, 10000, 100);
    check("春天局：进入叫分阶段", !!bidding2, curState(a2)?.phase);
    const first2 = bidding2 && bidding2.bid ? Number(bidding2.bid.turn) : 1;
    sendSeq(ws2[first2], { type: "bid", score: 3 });
    const playing2 = await waitFor(() => {
      const s = curState(a2);
      return s && s.phase === "playing" && s.landlord ? s : null;
    }, 10000, 100);
    const landlord2 = Number(playing2 && playing2.landlord);

    let springResult = null;
    const tSpring = Date.now();
    let acts = 0;
    while (Date.now() - tSpring < 240000 && !springResult && acts < 400) {
      springResult = last(a2, "result") || null;
      if (springResult) break;
      const s = curState(a2);
      if (!s || s.phase !== "playing") { await wait(100); continue; }
      const turn = Number(s.turn);
      const ws = ws2[turn];
      if (!ws) { await wait(100); continue; }
      if (turn !== landlord2) {
        await sendSeq(ws, { type: "pass" });        // 农民一张都不出
      } else {
        const hand = currentHand(ws, turn);
        if (!hand.length) { await wait(100); continue; }
        const prev = s.freePlay ? null : (s.lastPlay ? mkFromIds(s.lastPlay) : null);
        const options = D.legalPlays(hand, prev);
        const pick = s.freePlay
          ? options.slice().sort((x, y) => (x.cards.length - y.cards.length) || (x.info.rank - y.info.rank))[0]
          : options.slice().sort((x, y) => x.info.rank - y.info.rank)[0];
        if (pick) await sendSeq(ws, { type: "play", cards: pick.cards.map((x) => x.id) });
        else await sendSeq(ws, { type: "pass" });
      }
      acts++;
      await wait(80);
    }
    springResult = springResult || last(a2, "result") || null;
    check("春天端到端：地主出完、两农民全程 pass → 结算 spring=true",
      !!springResult && springResult.spring === true && Number(springResult.landlord) === landlord2,
      `acts=${acts} ${JSON.stringify(springResult || {})}`);

    if (springResult) {
      await wait(1500);
      const recent2 = await get("/api/games/recent", { cookie: A2.cookie });
      const game2 = (recent2.data || []).find((x) => x.game === "doudizhu");
      const ev2 = game2
        ? await get("/api/game-events?game_id=" + encodeURIComponent(game2.game_id), { cookie: A2.cookie })
        : { data: {} };
      const types2 = new Set(((ev2.data && ev2.data.events) || []).map((e) => e.event_type));
      check("春天端到端：game_events 里有 doudizhu_spring",
        types2.has("doudizhu_spring"), [...types2].join(","));
      // games.score_json 只存座位/名字/积分（不含 extra 成就标记），
      // 春天标记落在 game_events 与结算快照里，因此这里不再断言 score_json。
    }
    closeAll([a2, b2, c2]);
    await wait(200);
  }

  closeAll([a, b, c, sp]);
  await wait(200);
}

// 把服务端下发的 lastPlay 摘要还原成 canBeat 能用的形状（type / rank / len）
function mkFromIds(prev) {
  if (!prev) return null;
  return { type: prev.type, rank: Number(prev.rank) || 0, len: Number(prev.len) || 0, core: 0 };
}
