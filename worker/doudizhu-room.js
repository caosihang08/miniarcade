// MiniArcade 第八款：斗地主（doudizhu，3 座）
//
// 架构要点（任务书 7.2）：
//  - **纯回合制**：不需要 tick、不需要 advanceTo；回合倒计时一律走 queueTimer + alarm（setTimeout 会被丢弃）
//  - **手牌保密**：手牌只通过 ws.send 单发；broadcast 出去的消息里绝不含任何人的手牌。
//    底牌在定地主前一个字都不能进任何消息体（包括快照与日志）
//  - 状态机：waiting → bidding → playing → finished
//  - 合规：只计积分与胜负；结算用固定值（地主 ±30、农民 ±15），**没有倍数 / 翻倍**
//  - 结算幂等：settledAt 标记 + 失败时 queueTimer("settle", now+3000) 重试
import { RoomCore } from "./room-core.js";
import {
  doudizhuDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, dayKey, weekStartKey, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import {
  isBotPid, botLevelAt, BotScheduler, firstBotSeat, othersAllBots, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";
import * as D from "./doudizhu-rules.js";

const SEATS = [1, 2, 3];
const MAX_PLAYERS = 3;
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", BIDDING: "bidding", PLAYING: "playing", FINISHED: "finished" };
const BID_MS = 30 * 1000;         // 叫分超时 → 自动不叫
const PLAY_MS = 45 * 1000;        // 出牌超时 → 自动不出（自由出牌轮 → 自动出最小单张）
const PLAY_MIN_INTERVAL_MS = 200;   // 出牌带宽限 200ms 1 次（防双击/脚本刷包，同时不卡手）
const BOT_DELAY_MS = { easy: 900, normal: 600, hard: 400 };

export class DoudizhuRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "doudizhu", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  seatLocked(state) {
    return state.phase === PHASE.BIDDING || state.phase === PHASE.PLAYING;
  }

  // 复用 RoomCore.runExclusive，所有入口共享同一条房间串行链

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      hands: {}, bottom: [], landlord: 0,
      bid: null, bids: [], redeals: 0,
      turn: 0, lastPlay: null, passCount: 0, freePlay: true,
      plays: [], startedAt: 0, finishedAt: 0,
      winner: 0, landlordWon: false, spring: false, antiSpring: false,
      reason: "", settledAt: 0, rematchBy: 0, actSeq: 0, ply: 0
    };
  }

  // ===== 连接入口 =====
  async fetch(request) {
    const internal = await this.handleInternalNotify(request);
    if (internal) return internal;
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const ctx = await this.acceptConnection(request);
    if (!ctx) return new Response("请先登录", { status: 401 });
    if (ctx.dissolved) return new Response("房间已解散", { status: 409 });
    await this.afterConnect(ctx);
    return new Response(null, { status: 101, webSocket: ctx.client });
  }

  async afterConnect({ server, state, player, name }) {
    // 欢迎消息：带完整快照（**不含任何人的手牌**，手牌走单独的 deal 消息单发）
    server.send(JSON.stringify({
      ...this.snapshotFor(state, player),
      type: "welcome",
      player,
      roomId: state.roomId
    }));
    // 重连：把自己的手牌补发一次（只有本人收得到）
    if (player > 0) this.sendHand(server, state, player);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
  }

  getPlayerList(state) {
    const list = [];
    for (const num of this.seatNumbers()) {
      const s = state.seats[String(num)];
      if (!s) continue;
      list.push({
        player: num, name: s.name, uid: s.uid || "", connected: s.connected,
        isBot: this.isBotSeat(state, num), botLevel: botLevelAt(state, num),
        isHost: s.pid === state.hostPid, joinedAt: s.joinedAt || 0
      });
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== 0) continue;
      const key = a.pid || a.name;
      const prev = spectators.get(key);
      if (!prev) {
        spectators.set(key, {
          name: a.name, uid: a.uid || "", silent: !!a.silent,
          isHost: a.pid === state.hostPid, joinedAt: a.joinedAt || 0
        });
      } else {
        prev.silent = prev.silent || !!a.silent;
      }
    }
    for (const info of spectators.values()) {
      if (info.silent) continue;
      list.push({
        player: 0, name: info.name, uid: info.uid, connected: true,
        isHost: info.isHost, joinedAt: info.joinedAt
      });
    }
    return list;
  }

  // ===== 消息入口（走串行链）=====
  async webSocketMessage(ws, message) {
    if (typeof message === "string" && message.length > 32768) return;
    if (this.tryFastPong(ws, message)) return;
    await this.runExclusive(() => this.dispatch(ws, message));
  }

  async dispatch(ws, message) {
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a || a.kicked) return;
    const state = await this.getState();
    const expired = await this.settleExpiredSeats(state);
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "start": await this.handleStart(ws, a, state); break;
      case "bid": await this.handleBid(ws, a, state, data); break;
      case "play": await this.handlePlay(ws, a, state, data); break;
      case "pass": await this.handlePass(ws, a, state, data); break;
      case "hint": await this.handleHint(ws, a, state); break;
      case "resign": await this.handleResign(ws, a, state); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "rematchAccept": await this.handleRematchAccept(ws, a, state); break;
      case "rematchDecline": await this.handleRematchDecline(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
      case "say": await this.handleSay(ws, a, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
    }
  }

  async onTimer(t) {
    if (!t || !t.kind) return;
    await this.runExclusive(() => {
      if (t.kind === "bid") return this.onBidTimeout();
      if (t.kind === "turn") return this.onTurnTimeout();
      if (t.kind === "bot") return this.runBotTurn();
      if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
      if (t.kind === "settle") return this.retrySettle();
    });
  }

  // ===== 开局 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "对局已经开始了");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");
    if (this.seatedSeats(state).length < 3) return this.err(ws, "三人到齐（含电脑）才能开始");
    await this.beginGame(state, false);
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcastHands(state);
    this.broadcast({ type: "system", text: "对局开始：叫分最高者成为地主" });
    botGreeting(this, state);
    await this.kickBotIfTurn(state);
  }

  async beginGame(state, sendHands = true) {
    this.beginEventStream(state);
    state.phase = PHASE.BIDDING;
    state.startedAt = Date.now();
    state.finishedAt = 0;
    state.winner = 0;
    state.landlordWon = false;
    state.spring = false;
    state.antiSpring = false;
    state.reason = "";
    state.settledAt = 0;
    state.rematchBy = 0;
    state.actSeq = 0;
    state.ply = 0;
    state.landlord = 0;
    state.lastPlay = null;
    state.passCount = 0;
    state.freePlay = true;
    state.plays = [];
    state.bids = [];
    await this.dealCards(state, sendHands);
  }

  // 发牌 + 进入叫分（redeal 时只重发牌与叫分状态，不重置整局）
  async dealCards(state, sendHands = true) {
    await this.cancelTimer("bid");           // 上一轮的叫分超时不能带到新一轮
    const d = D.deal();
    state.hands = { 1: d.hands[0], 2: d.hands[1], 3: d.hands[2] };
    state.bottom = d.bottom;                     // 底牌：定地主前谁都不能看
    // 复盘要的是「发牌时的原始手牌」，不是终局时的剩余手牌
    state.dealt = {
      1: d.hands[0].map((c) => c.id),
      2: d.hands[1].map((c) => c.id),
      3: d.hands[2].map((c) => c.id)
    };
    const first = SEATS[Math.floor(Math.random() * SEATS.length)];
    state.bid = D.createBidding(first, Number(state.redeals) || 0);
    state.bids = [];
    state.turn = first;
    state.phase = PHASE.BIDDING;
    await this.queueTimer("bid", Date.now() + BID_MS);
    if (sendHands) this.broadcastHands(state);
    this.emitGameEvent(state, "start", 0, { first, redeals: state.redeals });
    this.noteOdds(state, 0, this.oddsSnapshot(state));
  }

  broadcastHands(state) {
    // 手牌只单发给本人（底牌绝不下发）
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player === 0) continue;
      this.sendHand(ws, state, a.player);
    }
  }

  sendHand(ws, state, seat) {
    const hand = state.hands[String(seat)];
    if (!Array.isArray(hand)) return;
    try {
      ws.send(JSON.stringify({ type: "deal", seat, hand: hand.map((c) => ({ id: c.id, rank: c.rank, suit: c.suit })) }));
    } catch (e) { /* 已断 */ }
  }

  // ===== 叫分 =====
  async handleBid(ws, a, state, data) {
    if (state.phase !== PHASE.BIDDING) return this.err(ws, "现在不是叫分阶段");
    const seat = a.player;
    if (seat !== 1 && seat !== 2 && seat !== 3) return this.err(ws, "只有对局三方可以叫分");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    if (!this.takePlayQuota(a, ws)) return;
    await this.applyBid(state, seat, Number(data && data.score));
    await this.afterAction(state);
  }

  async applyBid(state, seat, score) {
    const r = D.applyBid(state.bid, seat, score);
    if (!r.ok) {
      const ws = this.wsOfSeat(seat);
      if (ws) this.err(ws, r.reason);
      return null;
    }
    state.bid = r.state;
    state.bids.push({ seat, score: Number(score) || 0 });
    this.emitGameEvent(state, "doudizhu_bid", seat, { seat, score: Number(score) || 0, highest: state.bid.highest });
    this.broadcast({
      type: "bid_state",
      turn: state.bid.turn,
      bids: state.bid.bids,
      highest: state.bid.highest,
      highestSeat: state.bid.highestSeat,
      seat, score: Number(score) || 0
    });
    if (state.bid.done) return await this.startPlaying(state);
    if (state.bid.allPassed) return await this.redealOrForce(state);
    await this.cancelTimer("bid");
    await this.queueTimer("bid", Date.now() + BID_MS);
    return null;
  }

  // 三人都不叫：还能重发就重发（最多 2 次），第 3 次强制先叫者以 1 分成为地主
  async redealOrForce(state) {
    const r = D.resolveAllPassed(state.bid);
    if (r.redeal) {
      state.redeals = r.state.redeals;
      this.broadcast({ type: "system", text: `三人都不叫，重新发牌（第 ${state.redeals} 次重发）` });
      await this.dealCards(state);
      return;
    }
    state.bid = r.state;
    this.broadcast({ type: "system", text: "重发次数用完：先叫者以 1 分成为地主" });
    await this.startPlaying(state);
  }

  async onBidTimeout() {
    const state = await this.getState();
    if (state.phase !== PHASE.BIDDING || !state.bid) return;
    const seat = state.bid.turn;
    if (!seat) return;
    this.broadcast({ type: "system", text: `${this.seatName(state, seat)} 叫分超时，按不叫处理` });
    await this.applyBid(state, seat, 0);
    await this.afterAction(state);
  }

  // ===== 定地主 → 进入出牌 =====
  async startPlaying(state) {
    const landlord = state.bid.landlordSeat;
    state.landlord = landlord;
    state.phase = PHASE.PLAYING;
    state.turn = landlord;
    state.freePlay = true;
    state.passCount = 0;
    state.lastPlay = null;
    // 叫分阶段切入出牌阶段：清空每条连接的 1s 出牌冷却，避免地主刚叫完 3 分立刻出第一手被静默限频
    for (const sock of this.ctx.getWebSockets()) {
      const att = sock.deserializeAttachment();
      if (att && att.lastPlayAt) {
        try { sock.serializeAttachment({ ...att, lastPlayAt: 0 }); } catch (e) { /* 已断 */ }
      }
    }
    // 地主拿走 3 张底牌（20 张），底牌同时亮给所有人
    state.hands[String(landlord)] = D.sortHand([...(state.hands[String(landlord)] || []), ...state.bottom]);
    await this.cancelTimer("bid");
    this.emitGameEvent(state, "doudizhu_landlord", landlord, {
      seat: landlord, bottom: state.bottom.map((c) => c.id), score: state.bid.highest, forced: !!state.bid.forced
    });
    this.broadcast({
      type: "landlord", seat: landlord,
      bottom: state.bottom.map((c) => ({ id: c.id, rank: c.rank, suit: c.suit })),
      score: state.bid.highest, forced: !!state.bid.forced
    });
    this.broadcastHands(state);
    await this.cancelTimer("turn");
    await this.queueTimer("turn", Date.now() + PLAY_MS);
    this.noteOdds(state, state.ply, this.oddsSnapshot(state));
  }

  // ===== 出牌 / 不出 =====
  async handlePlay(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "现在不是出牌阶段");
    const seat = a.player;
    if (seat !== state.turn) return this.err(ws, "还没轮到你");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    const seq = Number(data && data.seq);
    if (Number.isFinite(seq) && seq !== state.actSeq) return this.err(ws, "操作已过期，请重新操作");
    const ids = Array.isArray(data && data.cards) ? data.cards.map((x) => String(x)) : [];
    const hand = state.hands[String(seat)] || [];
    const cards = ids.map((id) => hand.find((c) => String(c.id) === id)).filter(Boolean);
    if (cards.length !== ids.length) return this.err(ws, "你手里没有这些牌");
    const prev = state.freePlay ? null : (state.lastPlay ? state.lastPlay.info : null);
    const v = D.validatePlay(hand, cards, prev);
    if (!v.ok) return this.err(ws, v.reason);
    if (!this.takePlayQuota(a, ws)) return this.err(ws, "操作过快，请稍后再试");
    await this.applyPlay(state, seat, cards, v.info);
    await this.afterAction(state);
  }

  async handlePass(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "现在不是出牌阶段");
    const seat = a.player;
    if (seat !== state.turn) return this.err(ws, "还没轮到你");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    const seq = Number(data && data.seq);
    if (Number.isFinite(seq) && seq !== state.actSeq) return this.err(ws, "操作已过期，请重新操作");
    if (state.freePlay) return this.err(ws, "这一轮由你自由出牌，不能不出");
    if (!this.takePlayQuota(a, ws)) return this.err(ws, "操作过快，请稍后再试");
    await this.applyPass(state, seat);
    await this.afterAction(state);
  }

  // 「提示」：服务端算一手能压的牌（只回本人）
  async handleHint(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "现在不是出牌阶段");
    if (a.player !== state.turn) return this.err(ws, "还没轮到你");
    const hand = state.hands[String(a.player)] || [];
    const prev = state.freePlay ? null : (state.lastPlay ? state.lastPlay.info : null);
    const options = D.legalPlays(hand, prev);
    const pick = options.length ? options[0].cards : null;
    try {
      ws.send(JSON.stringify({ type: "hint", cards: pick ? pick.map((c) => c.id) : [] }));
    } catch (e) { /* 已断 */ }
  }

  async applyPlay(state, seat, cards, info) {
    const hand = state.hands[String(seat)] || [];
    state.hands[String(seat)] = D.removeCards(hand, cards);
    state.lastPlay = { seat, cards, info };
    state.passCount = 0;
    state.freePlay = false;
    state.actSeq += 1;
    state.ply += 1;
    state.plays.push({ seat, cards: cards.map((c) => c.id), type: info.type, rank: info.rank, len: info.len });
    this.emitGameEvent(state, "doudizhu_play", seat, { seat, type: info.type, len: info.len, rank: info.rank, ply: state.ply });
    if (info.type === D.TYPE.BOMB) this.emitGameEvent(state, "doudizhu_bomb", seat, { seat, rank: info.rank, ply: state.ply });
    if (info.type === D.TYPE.ROCKET) this.emitGameEvent(state, "doudizhu_rocket", seat, { seat, ply: state.ply });
    this.broadcast({
      type: "played", seat,
      cards: cards.map((c) => ({ id: c.id, rank: c.rank, suit: c.suit })),
      playType: info.type, typeLabel: D.TYPE_LABEL[info.type] || info.type,
      remain: state.hands[String(seat)].length
    });
    this.noteOdds(state, state.ply, this.oddsSnapshot(state));

    // 出完牌 → 终局
    if (state.hands[String(seat)].length === 0) {
      const landlordWon = seat === state.landlord;
      state.landlordWon = landlordWon;
      state.spring = D.isSpring(state.plays, state.landlord, landlordWon);
      state.antiSpring = D.isAntiSpring(state.plays, state.landlord, landlordWon);
      this.finishSync(state, landlordWon ? state.landlord : seat, landlordWon ? "landlord" : "farmer");
      return;
    }
    await this.advanceTurn(state);
  }

  async applyPass(state, seat) {
    state.passCount += 1;
    state.actSeq += 1;
    state.plays.push({ seat, cards: [], type: "pass" });
    // 步号必须等于 state.plays 的条数：复盘按 plays 逐条编号（ply = i + 1），胜率也按步号落库。
    // 「不出」如果不算一步，复盘的 totalPlies 会永远大于 game_odds 的最大 ply，
    // 报告就永远达不到「胜率已写全」，game_reviews 永远不会落缓存（每次打开复盘都重算一遍）。
    state.ply = state.plays.length;
    this.broadcast({ type: "pass", seat, remain: (state.hands[String(seat)] || []).length });
    this.noteOdds(state, state.ply, this.oddsSnapshot(state));
    // 连续两人不出 → 上一手出牌者获得自由出牌权
    if (state.passCount >= 2) {
      state.freePlay = true;
      state.passCount = 0;
      state.turn = state.lastPlay ? state.lastPlay.seat : state.turn;
      this.broadcast({ type: "turn", seat: state.turn, mustPlay: true });
      await this.cancelTimer("turn");
      await this.queueTimer("turn", Date.now() + PLAY_MS);
      return;
    }
    await this.advanceTurn(state);
  }

  async advanceTurn(state) {
    state.turn = D.nextSeat(state.turn);
    this.broadcast({ type: "turn", seat: state.turn, mustPlay: state.freePlay });
    await this.cancelTimer("turn");
    await this.queueTimer("turn", Date.now() + PLAY_MS);
  }

  async onTurnTimeout() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return;
    const seat = state.turn;
    if (!seat || this.isBotSeat(state, seat)) return;
    if (state.freePlay) {
      // 自由出牌轮超时：自动出最小单张（避免卡死）
      const pick = D.smallestSingle(state.hands[String(seat)] || []);
      if (!pick) return;
      const info = D.analyze(pick);
      this.broadcast({ type: "system", text: `${this.seatName(state, seat)} 出牌超时，自动出最小单张` });
      await this.applyPlay(state, seat, pick, info);
    } else {
      this.broadcast({ type: "system", text: `${this.seatName(state, seat)} 出牌超时，按不出处理` });
      await this.applyPass(state, seat);
    }
    await this.afterAction(state);
  }

  // ===== 电脑 =====
  async kickBotIfTurn(state) {
    if (state.phase !== PHASE.BIDDING && state.phase !== PHASE.PLAYING) return;
    const seat = state.phase === PHASE.BIDDING ? (state.bid && state.bid.turn) : state.turn;
    if (!seat || !this.isBotSeat(state, seat)) return;
    const level = botLevelAt(state, seat) || "normal";
    await this.bot.schedule(BOT_DELAY_MS[level] || BOT_DELAY_MS.normal);
  }

  async runBotTurn() {
    const state = await this.getState();
    if (state.phase === PHASE.BIDDING) {
      const seat = state.bid && state.bid.turn;
      if (!seat || !this.isBotSeat(state, seat)) return;
      const level = botLevelAt(state, seat) || "normal";
      const hand = state.hands[String(seat)] || [];
      let score = D.suggestBid(hand);
      if (level === "easy") score = Math.random() < 0.4 ? 0 : Math.min(3, Math.max(0, score + (Math.random() < 0.5 ? -1 : 1)));
      if (score !== 0 && score <= state.bid.highest) score = 0;
      await this.applyBid(state, seat, score);
      await this.afterAction(state);
      return;
    }
    if (state.phase !== PHASE.PLAYING) return;
    const seat = state.turn;
    if (!seat || !this.isBotSeat(state, seat)) return;
    const level = botLevelAt(state, seat) || "normal";
    const hand = state.hands[String(seat)] || [];
    const prev = state.freePlay ? null : (state.lastPlay ? state.lastPlay.info : null);
    const landlord = state.landlord;
    const teammate = seat === landlord ? 0 : SEATS.find((n) => n !== landlord && n !== seat);
    const remain = {};
    for (const n of SEATS) remain[n] = (state.hands[String(n)] || []).length;
    const pick = D.choosePlay(hand, prev, {
      level, mySeat: seat, isLandlord: seat === landlord, teammateSeat: teammate,
      lastSeat: state.lastPlay ? state.lastPlay.seat : 0, remain,
      played: state.plays.flatMap((p) => p.cards || [])
    });
    if (!pick) {
      if (state.freePlay) {
        const single = D.smallestSingle(hand);
        if (!single) return;
        await this.applyPlay(state, seat, single, D.analyze(single));
      } else {
        await this.applyPass(state, seat);
      }
    } else {
      const info = D.analyze(pick);
      if (!info) return;
      await this.applyPlay(state, seat, pick, info);
    }
    await this.afterAction(state);
  }

  // ===== 限频：每连接 1 秒最多 1 条出牌类消息 =====
  takePlayQuota(a, ws) {
    const now = Date.now();
    if (now - (a.lastPlayAt || 0) < PLAY_MIN_INTERVAL_MS) {
      this.playRejected = (this.playRejected || 0) + 1;
      return false;
    }
    ws.serializeAttachment({ ...a, lastPlayAt: now });
    return true;
  }

  // ===== 认输：地主认输 → 农民胜；农民认输 → 地主胜 =====
  async handleResign(ws, a, state) {
    if (state.phase !== PHASE.PLAYING && state.phase !== PHASE.BIDDING) return this.err(ws, "对局还没开始");
    if (a.player !== 1 && a.player !== 2 && a.player !== 3) return this.err(ws, "只有对局三方可以认输");
    if (this.isBotSeat(state, a.player)) return this.err(ws, "电脑的回合由服务端处理");
    const landlord = state.landlord;
    if (!landlord) {
      // 还没定地主就认输：本局作废
      this.finishSync(state, 0, "abort");
      await this.afterAction(state);
      return;
    }
    const landlordWon = a.player !== landlord;
    state.landlordWon = landlordWon;
    this.finishSync(state, landlordWon ? landlord : D.nextSeat(a.player), "resign");
    await this.afterAction(state);
  }

  // ===== 终局 =====
  finishSync(state, winnerSeat, reason) {
    if (state.phase === PHASE.FINISHED) return;
    state.phase = PHASE.FINISHED;
    state.winner = winnerSeat;
    state.reason = reason;
    state.finishedAt = Date.now();
    this.ctx.waitUntil(this.runExclusive(() => this.afterFinish(state)));
  }

  async afterFinish(state) {
    try {
      await this.cancelTimer("bid");
      await this.cancelTimer("turn");
      await this.cancelTimer("bot");
      const st = await this.getState();
      if (st.phase === PHASE.FINISHED && st.finishedAt === state.finishedAt) await this.setState(state);
      await this.settle(st.phase === PHASE.FINISHED ? st : state);
    } catch (e) {
      console.error("[doudizhu] 终局处理失败", (e && e.message) || e);
    }
  }

  // ===== 有人离席 =====
  onSeatsExpired(state) {
    if (state.phase !== PHASE.BIDDING && state.phase !== PHASE.PLAYING) return false;
    const gone = SEATS.filter((n) => !state.seats[String(n)]);
    if (!gone.length) return false;
    // 3 人局少一个人就没法继续：直接作废本局（不判胜负、不写战绩）
    this.finishSync(state, 0, "abort");
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    if (state.phase !== PHASE.BIDDING && state.phase !== PHASE.PLAYING) return false;
    this.finishSync(state, 0, "abort");
    await this.setState(state);
    await this.clearLive(state);
    return true;
  }

  // ===== 重开 =====
  async handleRematch(ws, a, state) {
    if (a.player === 0) return this.err(ws, "只有对局三方可以发起再来一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "这一局还没结束");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (state.rematchBy) return this.err(ws, "已经有人发起了，等对方回应");
    const botWillAgree = othersAllBots(state, a.player);
    if (this.seatedSeats(state).length < 3 && !botWillAgree) {
      return this.err(ws, "需要三人到齐才能再来一局");
    }
    state.rematchBy = a.player;
    await this.setState(state);
    this.broadcast({ type: "rematchRequest", by: a.player, name: a.name, bot: botWillAgree });
    this.broadcast({ type: "system", text: `${a.name} 想再来一局` });
    if (botWillAgree) await this.queueTimer("rematch", Date.now() + 750, { a: { player: a.player, pid: a.pid } });
  }

  async handleRematchAccept(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能代玩家同意");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "这一局还没结束");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.rematchBy || state.rematchBy === a.player) return this.err(ws, "没有需要你回应的邀请");
    if (!(await this.applyRestart(state))) return;
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRematchDecline(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能代玩家拒绝");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.rematchBy || state.rematchBy === a.player) return this.err(ws, "没有需要你回应的邀请");
    state.rematchBy = 0;
    await this.cancelTimer("rematch");
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", by: a.player });
    this.broadcast({ type: "system", text: `${a.name} 拒绝了再来一局` });
  }

  async applyRestart(state) {
    if (state.phase !== PHASE.FINISHED) return false;
    const by = state.rematchBy;
    const prevGameId = state.eventGameId || "";
    this.reseatBotsForNewGame(state);
    if (this.seatedSeats(state).length < 3) return false;
    state.redeals = 0;
    await this.beginGame(state, false);
    this.emitGameEvent(state, "rematch", by, { by, prevGameId });
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcastHands(state);
    botGreeting(this, state);
    await this.kickBotIfTurn(state);
    return true;
  }

  async autoAgreeRematch(p) {
    if (!p || !p.a) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.rematchBy !== p.a.player) return;
    if (!this.isSeatOwner(st, p.a.player, p.a.pid)) return;
    if (!othersAllBots(st, p.a.player)) return;
    if (!(await this.applyRestart(st))) return;
    const botSeat = firstBotSeat(st, p.a.player);
    if (botSeat) botRematchLine(this, st, botSeat);
  }

  // ===== 结算（幂等 + 失败重试）=====
  async settle(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    try {
      await this.settleResult(state);
    } catch (e) {
      console.error("[doudizhu] 结算失败，排重试", (e && e.message) || e);
      await this.queueTimer("settle", Date.now() + 3000);
      return;
    }
    const fresh = await this.getState();
    const cur = fresh.phase === PHASE.FINISHED ? fresh : state;
    await this.broadcastState(cur);
    this.broadcast({
      type: "result",
      gameId: cur.eventGameId || "",
      winner: cur.winner, landlord: cur.landlord, landlordWon: cur.landlordWon,
      spring: cur.spring, antiSpring: cur.antiSpring, reason: cur.reason,
      deltas: cur.deltas || {},
      eloDeltas: cur.eloDeltas || {}
    });
    await this.destroyBotsAfterSettle(cur);
  }

  async retrySettle() {
    const state = await this.getState();
    if (state.phase !== PHASE.FINISHED) return;
    state.settledAt = 0;
    await this.settle(state);
  }

  async settleResult(state) {
    const landlord = state.landlord;
    const landlordWon = !!state.landlordWon;
    const aborted = state.reason === "abort" || !landlord;
    botFinishLine(this, state, state.winner);

    // T0 终局事件
    if (aborted) {
      this.emitGameEvent(state, "draw", 0, { reason: state.reason });
    } else {
      this.emitGameEvent(state, "doudizhu_win", state.winner, {
        winner: state.winner, landlord, landlordWon, spring: state.spring, antiSpring: state.antiSpring
      });
      this.emitGameEvent(state, "win", state.winner, { winner: state.winner, landlord, landlordWon });
      if (state.spring) this.emitGameEvent(state, "doudizhu_spring", landlord, { landlord, spring: true });
    }
    // 固定积分（没有倍数）：地主胜 +30 / 农民各 −15；农民胜 地主 −30 / 农民各 +15
    const fixed = aborted ? { 1: 0, 2: 0, 3: 0 } : D.settleScores(landlord, landlordWon);
    state.deltas = fixed;
    state.eloDeltas = {};
    const db = this.env.DB;
    if (db) {
      const now = Date.now();
      const humans = SEATS.map((n) => state.seats[String(n)])
        .filter((s) => s && s.pid && !isBotPid(s.pid));
      if (humans.length) {
        await this.clearLive(state);
        // 作废局不写战绩、不计积分、不进 games 表
        if (aborted) return;

        // 队伍 Elo：地主 1 人 vs 农民 2 人
        const rows = {};
        try {
          const ids = humans.map((s) => s.pid);
          const ph = ids.map(() => "?").join(",");
          const { results } = await db.prepare(
            `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
              WHERE game = 'doudizhu' AND user_id IN (${ph})`
          ).bind(...ids).all();
          for (const r of results || []) rows[r.user_id] = r;
        } catch (e) { /* 读失败按初始分算 */ }

        const side = SEATS.map((n) => {
          const s = state.seats[String(n)];
          const bot = !!(s && s.pid && isBotPid(s.pid));
          const row = (!bot && s && rows[s.pid]) || null;
          return {
            num: n, s, bot,
            rating: bot ? botVirtualRating(botLevelAt(state, n)) : (row ? (row.rating ?? BASE_RATING) : BASE_RATING),
            games: bot ? BOT_VIRTUAL_GAMES : (row ? gamesPlayed(row) : 0),
            botDay: row ? (row.bot_day || "") : "",
            botGain: row ? (row.bot_gain || 0) : 0
          };
        });
        const landlordSide = side.find((p) => p.num === landlord);
        const farmerSides = side.filter((p) => p.num !== landlord);
        const elo = doudizhuDeltas({
          landlordRating: landlordSide ? landlordSide.rating : BASE_RATING,
          farmerRatings: farmerSides.map((p) => p.rating),
          landlordGames: landlordSide ? landlordSide.games : 0,
          farmerGames: farmerSides.map((p) => p.games),
          landlordWon
        });
        const rawDeltas = side.map((p) => {
          if (p.num === landlord) return elo.landlord;
          const idx = farmerSides.findIndex((f) => f.num === p.num);
          return idx >= 0 ? (elo.farmers[idx] ?? 0) : 0;
        });
        const settled = settleWithBots(rawDeltas, side.map((p) => p.bot), humans.length, SEATS.length).applied;
        const applied = {};
        side.forEach((p, i) => { applied[p.num] = settled[i] ?? 0; });

        // 人机加分上限
        const hasBot = side.some((p) => p.bot);
        if (hasBot) {
          const weeklyGain = new Map();
          try {
            const ids = humans.map((s) => s.pid);
            const ph = ids.map(() => "?").join(",");
            const { results } = await db.prepare(
              `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
                WHERE game = 'doudizhu' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
            ).bind(weekStartKey(now), ...ids).all();
            for (const r of results || []) weeklyGain.set(r.user_id, Number(r.gain) || 0);
          } catch (e) { /* 读失败按 0 算 */ }
          const today = dayKey(now);
          for (const p of side) {
            if (p.bot || !p.s || !p.s.pid) continue;
            const c = capBotGain(applied[p.num] || 0, today, p.botDay, p.botGain, weeklyGain.get(p.s.pid) || 0);
            applied[p.num] = c.delta;
            p.botDay = c.day;
            p.botGain = c.gain;
          }
        }
        state.eloDeltas = {};
        for (const p of side) {
          state.eloDeltas[String(p.num)] = p.bot ? 0 : (applied[p.num] || 0);
        }

        const statements = [];
        for (const p of side) {
          if (p.bot || !p.s || !p.s.pid) continue;
          const d = applied[p.num] || 0;
          const win = ((p.num === landlord) === landlordWon) ? 1 : 0;
          const loss = win ? 0 : 1;
          statements.push(
            db.prepare(
              `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
               VALUES (?, 'doudizhu', ?, ?, ?, 0, ?, ?, ?, ?)
               ON CONFLICT(user_id, game) DO UPDATE SET
                 name = excluded.name,
                 wins = wins + excluded.wins,
                 losses = losses + excluded.losses,
                 rating = MAX(100, rating + ?),
                 bot_day = CASE WHEN excluded.bot_day != '' THEN excluded.bot_day ELSE game_stats.bot_day END,
                 bot_gain = CASE WHEN excluded.bot_day != '' THEN excluded.bot_gain ELSE game_stats.bot_gain END,
                 updated_at = excluded.updated_at`
            ).bind(p.s.pid, p.s.name, win, loss, clampRating(BASE_RATING + d),
              p.botDay || "", p.botGain || 0, now, d)
          );
          if (hasBot && d > 0) {
            statements.push(
              db.prepare(
                `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
                 VALUES (?, 'doudizhu', ?, ?, ?)
                 ON CONFLICT(user_id, game, day) DO UPDATE SET gain = gain + excluded.gain, updated_at = excluded.updated_at`
              ).bind(p.s.pid, dayKey(now), d, now)
            );
          }
        }

        // 对局记录 + 复盘（发牌结果原样落库：shuffle 不可种子化）
        const participants = SEATS.map((n) => state.seats[String(n)]?.pid)
          .filter((pid) => pid && !isBotPid(pid));
        const scoreboard = SEATS.map((n) => {
          const s = state.seats[String(n)] || {};
          const bot = !!(s.pid && isBotPid(s.pid));
          return {
            seat: n, name: s.name || "玩家", uid: bot ? "" : (s.uid || ""), isBot: bot,
            isLandlord: n === landlord, isWinner: ((n === landlord) === landlordWon),
            remain: (state.hands[String(n)] || []).length,
            points: fixed[n] || 0, delta: bot ? 0 : (applied[n] || 0)
          };
        });
        const replay = {
          hands: state.dealt || {
            1: (state.hands["1"] || []).map((c) => c.id),
            2: (state.hands["2"] || []).map((c) => c.id),
            3: (state.hands["3"] || []).map((c) => c.id)
          },
          bottom: (state.bottom || []).map((c) => c.id),
          bids: state.bids || [],
          plays: state.plays || [],
          result: {
            winner: state.winner, landlord, landlordWon, spring: state.spring, antiSpring: state.antiSpring,
            reason: state.reason, points: fixed,
            durationMs: Math.max(0, (state.finishedAt || now) - (state.startedAt || now))
          }
        };
        statements.push(
          db.prepare(
            `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                                black_name, white_name, winner, reason,
                                move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
             VALUES (?, ?, 'doudizhu', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            state.eventGameId || `${state.roomId}-${now}`,
            state.roomId,
            state.seats["1"]?.pid && !isBotPid(state.seats["1"].pid) ? state.seats["1"].pid : null,
            state.seats["2"]?.pid && !isBotPid(state.seats["2"].pid) ? state.seats["2"].pid : null,
            state.seats["1"]?.name || "",
            state.seats["2"]?.name || "",
            state.winner,
            state.reason || "farmer",
            (state.plays || []).length,
            Math.max(0, (state.finishedAt || now) - (state.startedAt || now)),
            JSON.stringify(state.plays || []),
            JSON.stringify(participants),
            JSON.stringify(scoreboard),
            JSON.stringify(replay),
            now
          )
        );

        try {
          await db.batch(statements);
        } catch (e) {
          this.broadcast({ type: "leaderboardStale" });
          throw e;
        }
        this.broadcast({ type: "leaderboardUpdated" });
      }
    }

    // T2 周赛 / T1 成就：在 db.batch 落库之后执行
    if (!aborted) {
      for (const n of SEATS) {
        if (((n === landlord) === landlordWon)) this.noteSeasonScore(state, "wins", n);
      }
    }
    const lastPlay = state.plays.length ? state.plays[state.plays.length - 1] : null;
    const bombWin = !aborted && lastPlay && (lastPlay.type === D.TYPE.BOMB || lastPlay.type === D.TYPE.ROCKET);
    this.judgeSettle(state, SEATS.map((n) => {
      const won = !aborted && ((n === landlord) === landlordWon);
      return {
        seat: n,
        won,
        quickMs: -1,
        deficit: 0,
        extra: [
          ...(won ? ["doudizhu_first_win"] : []),
          ...(bombWin && n === state.winner ? ["doudizhu_bomb_win"] : []),
          ...(!aborted && state.spring && n === landlord ? ["doudizhu_spring"] : []),
          ...(won && n !== landlord ? ["doudizhu_farmer_win"] : [])
        ]
      };
    }));
  }

  // ===== T6 胜率快照（地主方 vs 农民方两方；座位号 1 = 地主方、2 = 农民方）=====
  oddsSnapshot(state) {
    const landlord = state.landlord || 0;
    const remain = {};
    for (const n of SEATS) remain[n] = (state.hands[String(n)] || []).length;
    const farmerRemain = SEATS.filter((n) => n !== landlord).reduce((a, n) => a + remain[n], 0);
    return {
      seats: [1, 2],
      sides: [
        {
          seat: 1, landlord: 1,
          remain: landlord ? remain[landlord] : 0,
          strength: landlord ? D.handStrength(state.hands[String(landlord)] || []) : 0
        },
        { seat: 2, landlord: 0, remain: farmerRemain, strength: 0 }
      ],
      bombsPlayed: (state.plays || []).filter((p) => p.type === D.TYPE.BOMB || p.type === D.TYPE.ROCKET).length
    };
  }

  // ===== 快照（手牌只给自己）=====
  seatSnapshot(state) {
    const out = {};
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      out[String(n)] = s
        ? { name: s.name, uid: s.uid || "", connected: !!s.connected, bot: this.isBotSeat(state, n) }
        : null;
    }
    return out;
  }

  snapshotFor(state, seat, shared = null) {
    const me = (seat === 1 || seat === 2 || seat === 3) ? seat : 0;
    if (shared) {
      return { ...shared, seat: me };
    }
    const remain = {};
    for (const n of SEATS) remain[String(n)] = (state.hands[String(n)] || []).length;
    const landlordKnown = state.phase === PHASE.PLAYING || state.phase === PHASE.FINISHED;
    const host = hostInfo(state);
    return {
      type: "state",
      phase: state.phase,
      seat: me,
      gameId: state.eventGameId || "",
      startedAt: state.startedAt || 0,
      finishedAt: state.finishedAt || 0,
      actSeq: state.actSeq || 0,
      turn: state.turn || 0,
      landlord: landlordKnown ? state.landlord : 0,
      // 底牌：定地主前**一个字都不下发**（含 id 与点数）
      bottom: landlordKnown ? (state.bottom || []).map((c) => ({ id: c.id, rank: c.rank, suit: c.suit })) : [],
      remain,
      bid: state.bid ? { turn: state.bid.turn, bids: state.bid.bids, highest: state.bid.highest, highestSeat: state.bid.highestSeat, done: state.bid.done } : null,
      bids: state.bids || [],
      redeals: state.redeals || 0,
      lastPlay: state.lastPlay
        ? {
            seat: state.lastPlay.seat,
            type: state.lastPlay.info.type,
            len: state.lastPlay.info.len,
            rank: state.lastPlay.info.rank,
            core: state.lastPlay.info.core || 0,
            wings: state.lastPlay.info.wings || "",
            cards: (state.lastPlay.cards || []).map((c) => ({ id: c.id, rank: c.rank, suit: c.suit }))
          }
        : null,
      freePlay: !!state.freePlay,
      winner: state.winner || 0,
      landlordWon: !!state.landlordWon,
      spring: !!state.spring,
      antiSpring: !!state.antiSpring,
      reason: state.reason || "",
      eloDeltas: state.phase === PHASE.FINISHED ? (state.eloDeltas || {}) : {},
      rematchBy: state.rematchBy || 0,
      sessionBoard: this.sessionBoardList(state),
      seats: this.seatSnapshot(state),
      players: this.getPlayerList(state),
      host,
      ...host
    };
  }

  sendStateTo(ws, state, shared = null) {
    const a = ws.deserializeAttachment();
    const seat = a ? a.player : 0;
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat, shared))); } catch (e) { /* 已断 */ }
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    // 公共快照循环外只拼一次，所有观战者复用同一份序列化字符串（消除 O(N^2)）
    const base = this.snapshotFor(state, 0);
    let spectatorJson = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const seat = a ? a.player : 0;
      if (seat !== 1 && seat !== 2 && seat !== 3) {
        if (spectatorJson === null) spectatorJson = JSON.stringify(base);
        try { ws.send(spectatorJson); } catch (e) { /* 已断 */ }
      } else {
        try { ws.send(JSON.stringify({ ...base, seat })); } catch (e) { /* 已断 */ }
      }
    }
    await this.syncRoomRow(state);
  }

  async afterAction(state) {
    await this.setState(state);
    await this.broadcastState(state);
    if (state.phase === PHASE.FINISHED) return;
    await this.kickBotIfTurn(state);
  }

  // 找到某个座位当前的连接（电脑没有连接）
  wsOfSeat(seat) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && Number(a.player) === Number(seat)) return ws;
    }
    return null;
  }
}
