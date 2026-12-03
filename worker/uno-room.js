// Durable Object：一个实例 = 一个 UNO 房间
// 规则按最常见的 UNO 玩法：108 张牌、每人 7 张、同色或同数字/功能牌可出、
// 万能牌指定颜色、跳过/反转/+2/+4、剩 1 张要喊 UNO（可被抓）、先出完者胜
import { DurableObject } from "cloudflare:workers";
import { resolveSay, SAY_MIN_INTERVAL_MS, SAY_MAX_PER_MIN } from "./chat.js";
import {
  unoDeltas, unoStandings, unoCardPoints, gamesPlayed, clampRating,
  BASE_RATING, RATING_FLOOR
} from "./rating.js";
import { markLive as markLiveDb, clearLive as clearLiveDb, syncRoomRow as syncRoomRowDb } from "./room-db.js";
import {
  initHost, pickEarliest, setHost, saveHost, hostInfo, dissolveRoom
} from "./room-host.js";
import {
  ai, levelFromHeaders, ensureBot, addBot, removeBot, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, scheduleBotReply, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";

const MAX_SEATS = 12;                       // 兼容聚会场景：最多 12 人同房
const SEATS = Array.from({ length: MAX_SEATS }, (_, i) => i + 1);
const HAND_SIZE = 7;
const GRACE_MS = 60 * 1000;

const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };
const COLORS = ["r", "y", "g", "b"];
const COLOR_NAME = { r: "红", y: "黄", g: "绿", b: "蓝", w: "万能" };
const VALUE_NAME = {
  skip: "跳过", rev: "反转", d2: "+2", wild: "变色", w4: "+4 变色"
};

export class UnoRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // ===== 连接入口 =====
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const pid = request.headers.get("X-User-Id") || "";
    if (!pid) return new Response("请先登录", { status: 401 });
    let name = "玩家";
    try { name = decodeURIComponent(request.headers.get("X-Display-Name") || "") || "玩家"; } catch (e) { /* 默认值 */ }
    name = name.trim().slice(0, 12) || "玩家";
    const uid = request.headers.get("X-User-Uid") || "";
    const silent = request.headers.get("X-Silent") === "1";
    const roomId = request.headers.get("X-Room-Id") || "";
    const mode = new URL(request.url).searchParams.get("mode") || "auto";
    let hostName = "";
    try { hostName = decodeURIComponent(request.headers.get("X-Host-Name") || ""); } catch (e) { /* 忽略 */ }

    const state = await this.getState();
    state.roomId = roomId;
    initHost(state, request.headers.get("X-Host-Id") || "", "", hostName);
    if (state.hostPid === pid) { state.hostUid = uid; state.hostName = name; }
    // 人机房：第一个真人进房时放一个 bot，之后按普通房间流程
    const botLevel = levelFromHeaders(request);
    if (botLevel) ensureBot(state, 2, botLevel);
    this.expireSeats(state);

    await this.ctx.storage.deleteAlarm();
    if (roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("UPDATE rooms SET last_active_at = ? WHERE room_id = ?")
          .bind(Date.now(), roomId).run();
      } catch (e) { /* 忽略 */ }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // 同账号新窗口顶掉旧窗口
    for (const old of this.ctx.getWebSockets()) {
      const oa = old.deserializeAttachment();
      if (oa && oa.pid === pid) {
        old.serializeAttachment({ ...oa, kicked: true, silent });
        try {
          old.send(JSON.stringify({ type: "kicked", text: "该账号已在其他窗口进入房间，本窗口已下线" }));
        } catch (e) { /* 已断 */ }
        try { old.close(1000, "kicked"); } catch (e) { /* 已关 */ }
      }
    }

    this.ctx.acceptWebSocket(server);
    const player = this.assignSeat(state, pid, name, uid, mode === "spectate");
    server.serializeAttachment({ pid, name, uid, silent, player, joinedAt: Date.now() });

    if (!state.hostPid && player > 0) {
      setHost(state, { pid, uid, name });
      await saveHost(this.env, state.roomId, state);
    }
    await this.setState(state);
    if (await this.hostVacancy(state)) {
      return new Response("房间已解散", { status: 409 });
    }

    this.sendStateTo(server, state);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    this.broadcastState(state);

    return new Response(null, { status: 101, webSocket: client });
  }

  // ===== 消息入口 =====
  async webSocketMessage(ws, message) {
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a) return;

    const state = await this.getState();
    const before = JSON.stringify(state.seats);
    this.expireSeats(state);
    if (JSON.stringify(state.seats) !== before) {
      await this.setState(state);
      await this.broadcastState(state);
    }
    if (before !== JSON.stringify(state.seats) && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "start": await this.handleStart(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "rematchAccept": await this.handleRematchAccept(ws, a, state); break;
      case "rematchDecline": await this.handleRematchDecline(ws, a, state); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "play": await this.handlePlay(ws, a, state, data); break;
      case "draw": await this.handleDraw(ws, a, state); break;
      case "pass": await this.handlePass(ws, a, state); break;
      case "uno": await this.handleUno(ws, a, state); break;
      case "catch": await this.handleCatch(ws, a, state); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
      case "peek": await this.handlePeek(ws, a, state, data); break;
      case "say": await this.handleSay(ws, a, data); break;
    }
  }

  // ===== 电脑座位：房主可给任意空位补人机，支持多个电脑同房 =====
  async handleBot(ws, a, state, data, adding) {
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以安排电脑");
    const result = adding
      ? addBot(state, data && data.seat, data && data.level, MAX_SEATS)
      : removeBot(state, data && data.seat);
    if (!result.ok) return this.err(ws, result.error);
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({
      type: "system",
      text: adding ? `${result.name} 坐上了 ${data.seat} 号位` : `电脑离开了 ${data.seat} 号位`
    });
  }

  async webSocketClose(ws) {
    if (this._dissolving) return;
    const a = ws.deserializeAttachment();
    try { ws.close(); } catch (e) { /* 已关 */ }
    if (a && a.kicked) return;

    const state = await this.getState();
    if (!a || a.player === 0) {
      this.broadcast({ type: "presence", action: "leave", player: 0, name: a ? a.name : "" }, ws);
      if (await this.hostVacancy(state)) return;
      await this.broadcastState(state);
      if (this.seatedCount(state) === 0) await this.scheduleReclaim();
      return;
    }

    const seat = state.seats[String(a.player)];
    const already = seat && seat.pid === a.pid && seat.connected === false;
    if (seat && seat.pid === a.pid && !already) {
      seat.connected = false;
      seat.disconnectedAt = Date.now();
      await this.setState(state);
      this.broadcast({ type: "presence", action: "leave", player: a.player, name: a.name }, ws);
      this.broadcast({ type: "opponentLeft", text: `${a.name} 掉线了，60 秒内可重连回原座位` });
    }
    if (already) return;
    await this.broadcastState(state);
    await this.scheduleReclaim();
  }

  async webSocketError() { /* 交给 close 统一处理 */ }

  // ===== 开始游戏 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "至少两人到齐才能开始");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");

    await this.beginGame(state);
    this.broadcast({ type: "system", text: "游戏开始，每人 7 张牌" });
  }

  // 开一局（首次开始与再来一局共用）
  async beginGame(state) {
    state.rematchBy = 0;
    this.startGame(state);
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    botGreeting(this, state);
    this.kickBot();
  }

  // ===== 再来一局：有电脑时直接开，有真人时按请求/同意走 =====
  async handleRematch(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能邀请重开");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "本局还没结束");
    const seat = state.seats[String(a.player)];
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (state.rematchBy && state.rematchBy !== a.player) return this.err(ws, "已经有人在邀请了");

    state.rematchBy = a.player;
    await this.setState(state);
    this.broadcast({
      type: "rematchRequested",
      by: a.player,
      name: a.name,
      bot: othersAllBots(state, a.player)
    });

    if (othersAllBots(state, a.player)) {
      const botSeat = firstBotSeat(state, a.player);
      setTimeout(async () => {
        const st = await this.getState();
        if (st.phase !== PHASE.FINISHED || st.rematchBy !== a.player) return;
        await this.beginGame(st);
        if (botSeat) botRematchLine(this, st, botSeat);
      }, 750);
    }
  }

  async handleRematchAccept(ws, a, state) {
    if (a.player === 0) return;
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "本局还没结束");
    if (!state.rematchBy) return this.err(ws, "当前没有邀请");
    if (state.rematchBy === a.player) return this.err(ws, "需要等对方同意");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    await this.beginGame(state);
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRematchDecline(ws, a, state) {
    if (a.player === 0) return;
    if (!state.rematchBy || state.rematchBy === a.player) return;
    state.rematchBy = 0;
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", text: "对方拒绝了重开邀请" });
  }

  startGame(state) {
    this._settling = false;      // 新的一局允许再次结算
    const deck = buildDeck();
    shuffle(deck);
    state.hands = {};
    state.perf = {};
    state.scoreboard = [];
    for (const seat of this.seatedSeats(state)) {
      state.hands[String(seat)] = deck.splice(0, HAND_SIZE);
      state.perf[String(seat)] = this.emptyPerf();
    }
    // 翻开第一张：按常见做法，遇到万能牌就塞回牌堆重抽
    let top = null;
    while (deck.length) {
      const card = deck.shift();
      if (card.c === "w") { deck.push(card); shuffle(deck); continue; }
      top = card;
      break;
    }
    state.discard = top ? [top] : [];
    state.deck = deck;
    state.currentColor = top ? top.c : COLORS[Math.floor(Math.random() * 4)];
    state.direction = 1;
    state.phase = PHASE.PLAYING;
    state.winner = 0;
    state.unoPending = null;
    state.hasDrawn = 0;
    state.history = [];
    state.startedAt = Date.now();
    state.lastAction = `开局：翻开 ${cardName(top)}`;

    // 起始牌若是功能牌，按规则影响第一位玩家
    const first = this.seatedSeats(state)[0];
    state.turn = first;
    if (top && top.v === "skip") {
      state.turn = this.nextSeat(state, first, 1);
      state.lastAction += "，首位玩家被跳过";
    } else if (top && top.v === "rev") {
      state.direction = -1;
      state.turn = this.seatedSeats(state).length === 2
        ? this.nextSeat(state, first, 1) // 两人时反转等价于跳过
        : this.nextSeat(state, first, 1);
      state.lastAction += "，方向反转";
    } else if (top && top.v === "d2") {
      // 起始牌造成的罚摸属于规则本身，不计入任何人的压制
      this.perfOf(state, first).forcedCards += this.drawCards(state, first, 2).length;
      state.turn = this.nextSeat(state, first, 1);
      state.lastAction += `，首位玩家摸 2 张并跳过`;
    }

    // 完整回放：初始牌局（各家手牌/牌堆顺序/弃牌堆）+ 后续操作事件
    state.replay = {
      v: 1,
      initial: {
        hands: JSON.parse(JSON.stringify(state.hands)),
        deck: state.deck.map((c) => ({ ...c })),
        discard: state.discard.map((c) => ({ ...c })),
        currentColor: state.currentColor,
        direction: state.direction,
        turn: state.turn,
        seats: this.seatedSeats(state).map((n) => ({
          seat: n,
          name: state.seats[String(n)].name,
          uid: state.seats[String(n)].uid || ""
        })),
        startedAt: state.startedAt
      },
      events: []
    };
  }

  // ===== 出牌 =====
  async handlePlay(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (seat === 0) return this.err(ws, "观战者不能出牌");
    if (state.turn !== seat) return this.err(ws, "还没轮到你");
    if (!this.isSeatOwner(state, seat, a.pid)) return this.err(ws, "座位已失效");

    const hand = state.hands[String(seat)] || [];
    const idx = hand.findIndex((c) => c.i === data.cardId);
    if (idx < 0) return this.err(ws, "你手里没有这张牌");
    const card = hand[idx];
    const top = state.discard[state.discard.length - 1];

    if (!isPlayable(card, top, state.currentColor)) {
      return this.err(ws, "这张牌和当前颜色、数字都不匹配");
    }
    // +4 的正规限制：手上还有当前颜色的牌时不能出
    if (card.v === "w4" && hand.some((c) => c.c === state.currentColor)) {
      return this.err(ws, "手上还有当前颜色的牌，不能出 +4");
    }
    if (card.c === "w") {
      const color = String(data.color || "");
      if (!COLORS.includes(color)) return this.err(ws, "万能牌需要先选一个颜色");
      state.currentColor = color;
    } else {
      state.currentColor = card.c;
    }

    // 出牌
    hand.splice(idx, 1);
    this.perfOf(state, seat).plays += 1;
    state.discard.push(card);
    state.history.push({ seat, card: { c: card.c, v: card.v }, color: state.currentColor });
    state.hasDrawn = 0;
    state.lastAction = `${a.name} 打出 ${cardName(card)}${card.c === "w" ? ` → ${COLOR_NAME[state.currentColor]}` : ""}`;

    // 抓到别人没喊 UNO 之前，先把上一个未喊的结算掉
    if (state.unoPending && state.unoPending.seat !== seat) {
      state.unoPending = null;
    }

    // 出完了 → 胜利
    if (hand.length === 0) {
      this.recordEvent(state, {
        t: "play", seat, card: { ...card }, color: state.currentColor,
        turn: 0, dir: state.direction, draws: [], skipped: [], win: true
      });
      this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v }, color: state.currentColor, effect: card.v, win: true });
      await this.finishGame(state, seat);
      return;
    }

    // 剩最后一张：进入"可被抓"状态
    state.unoPending = hand.length === 1 ? { seat, at: Date.now(), called: false } : null;

    const effects = this.applyEffect(state, card, seat);
    this.recordEvent(state, {
      t: "play", seat, card: { ...card }, color: state.currentColor,
      turn: state.turn, dir: state.direction,
      draws: effects.draws, skipped: effects.skipped
    });
    this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v }, color: state.currentColor, effect: card.v });
    await this.setState(state);
    await this.broadcastState(state);
    this.kickBot();
  }

  // 功能牌效果 + 轮转；同时记录谁压制了谁，供终局表现分使用
  applyEffect(state, card, seat) {
    const seated = this.seatedSeats(state);
    const effects = { draws: [], skipped: [] };
    if (card.v === "skip") {
      const victim = this.nextSeat(state, seat, 1);
      effects.skipped.push(victim);
      this.markPressure(state, seat, victim, 0);
      state.turn = this.nextSeat(state, seat, 2);
      state.lastAction += `，${this.seatName(state, victim)} 被跳过`;
    } else if (card.v === "rev") {
      const two = seated.length === 2;
      const victim = two ? this.nextSeat(state, seat, 1) : 0;
      state.direction *= -1;
      state.turn = this.nextSeat(state, seat, two ? 2 : 1);
      if (two) {
        effects.skipped.push(victim);
        this.markPressure(state, seat, victim, 0);
      }
      state.lastAction += two ? "，两人局中反转视为跳过" : "，方向反转";
    } else if (card.v === "d2" || card.v === "w4") {
      const victim = this.nextSeat(state, seat, 1);
      const got = this.drawCards(state, victim, card.v === "w4" ? 4 : 2);
      effects.draws.push({ seat: victim, cards: got });
      effects.skipped.push(victim);
      this.perfOf(state, victim).forcedCards += got.length;
      this.markPressure(state, seat, victim, got.length);
      state.turn = this.nextSeat(state, seat, 2);
      state.lastAction += `，${this.seatName(state, victim)} 摸 ${got.length} 张并跳过`;
    } else {
      state.turn = this.nextSeat(state, seat, 1);
    }
    return effects;
  }

  // ===== 摸牌 =====
  async handleDraw(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (seat === 0) return this.err(ws, "观战者不能摸牌");
    if (state.turn !== seat) return this.err(ws, "还没轮到你");
    if (state.hasDrawn === seat) return this.err(ws, "这一轮已经摸过了");

    const card = this.drawCards(state, seat, 1)[0];
    this.perfOf(state, seat).draws += 1;   // 主动摸牌；被罚摸不算失误
    const top = state.discard[state.discard.length - 1];
    const playable = card && isPlayable(card, top, state.currentColor)
      && !(card.v === "w4" && (state.hands[String(seat)] || []).some((c) => c.c === state.currentColor));

    state.hasDrawn = playable ? seat : 0;
    state.lastAction = `${a.name} 摸了一张牌`;

    if (!playable) {
      // 摸到不能出的牌，自动过牌
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction += "，无法出牌，轮到下家";
    }

    this.recordEvent(state, {
      t: "draw", seat, card: card ? { ...card } : null,
      turn: state.turn, hasDrawn: state.hasDrawn === seat
    });
    this.broadcast({ type: "drew", seat, playable: !!playable });
    await this.setState(state);
    await this.broadcastState(state);
    this.kickBot();
  }

  // ===== 摸牌后主动过牌 =====
  async handlePass(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (seat === 0) return this.err(ws, "观战者不能操作");
    if (state.turn !== seat) return this.err(ws, "还没轮到你");
    if (state.hasDrawn !== seat) return this.err(ws, "需要先摸一张牌才能过牌");

    state.hasDrawn = 0;
    state.turn = this.nextSeat(state, seat, 1);
    state.lastAction = `${a.name} 选择过牌`;
    this.recordEvent(state, { t: "pass", seat, turn: state.turn });
    this.broadcast({ type: "passed", seat });
    await this.setState(state);
    await this.broadcastState(state);
    this.kickBot();
  }

  // ===== 喊 UNO / 抓 UNO =====
  async handleUno(ws, a, state) {
    const seat = a.player;
    if (seat === 0 || !state.unoPending || state.unoPending.seat !== seat) return;
    state.unoPending.called = true;
    this.perfOf(state, seat).unoCalls += 1;
    state.lastAction = `${a.name} 喊了 UNO！`;
    this.recordEvent(state, { t: "uno", seat });
    this.broadcast({ type: "unoCalled", seat });
    await this.setState(state);
    await this.broadcastState(state);
    this.kickBot();
  }

  async handleCatch(ws, a, state) {
    const seat = a.player;
    if (seat === 0) return this.err(ws, "观战者不能抓牌");
    if (!state.unoPending || state.unoPending.seat === seat) return this.err(ws, "现在没有可以抓的人");
    if (state.unoPending.called) return this.err(ws, "对方已经喊过 UNO 了");

    const victim = state.unoPending.seat;
    const got = this.drawCards(state, victim, 2);
    this.perfOf(state, victim).forcedCards += got.length;
    this.perfOf(state, victim).caught += 1;
    this.markPressure(state, seat, victim, got.length);
    state.unoPending = null;
    state.lastAction = `${a.name} 抓到 ${this.seatName(state, victim)} 没喊 UNO，罚摸 2 张`;
    this.recordEvent(state, { t: "catch", actor: seat, victim, cards: got });
    this.broadcast({ type: "caught", actor: seat, victim });
    await this.setState(state);
    await this.broadcastState(state);
  }

  // ===== 座位 / 房主 / 观战看牌 =====
  async handleSit(ws, a, state, data) {
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中，不能换座位");
    const want = Number(data && data.seat);
    const current = this.seatedSeats(state).find((n) => state.seats[String(n)].pid === a.pid);
    let target = SEATS.includes(want) ? want : 0;
    if (target && state.seats[String(target)] && state.seats[String(target)].pid !== a.pid) {
      return this.err(ws, "这个座位已经有人了");
    }
    if (!target) {
      target = SEATS.find((n) => !state.seats[String(n)] || state.seats[String(n)].pid === a.pid) || 0;
    }
    if (!target) return this.err(ws, "座位已满，只能观战");

    if (current && current !== target) {
      state.seats[String(current)] = null;
      if (state.hands) delete state.hands[String(current)];
    }
    const seat = state.seats[String(target)];
    if (!seat || seat.pid !== a.pid) {
      state.seats[String(target)] = {
        pid: a.pid, uid: a.uid || "", name: a.name,
        connected: true, disconnectedAt: 0, joinedAt: Date.now()
      };
    } else {
      seat.connected = true;
      seat.disconnectedAt = 0;
    }
    await this.setState(state);
    ws.serializeAttachment({ ...a, player: target });
    ws.send(JSON.stringify({ type: "seat", player: target }));
    await this.broadcastState(state);
    this.broadcast({ type: "seatChanged", player: target, name: a.name });
    this.broadcast({ type: "system", text: `${a.name} 入座 ${target} 号位` });
  }

  async handleStand(ws, a, state) {
    if (a.player === 0) return this.err(ws, "你已经在观战席");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中，不能退出座位");
    if (state.seats[String(a.player)] && state.seats[String(a.player)].pid === a.pid) {
      state.seats[String(a.player)] = null;
      if (state.hands) delete state.hands[String(a.player)];
    }
    await this.setState(state);
    ws.serializeAttachment({ ...a, player: 0 });
    ws.send(JSON.stringify({ type: "seat", player: 0 }));
    await this.broadcastState(state);
    this.broadcast({ type: "seatChanged", player: 0, name: a.name });
    this.broadcast({ type: "system", text: `${a.name} 转入观战` });
  }

  async handleLeave(ws, a, state, data) {
    if (this._dissolving) return;
    const players = this.playerEntries(state);
    if (state.hostPid === a.pid) {
      const requested = players.find((p) => p.pid !== a.pid && p.uid && p.uid === (data && data.nextHostUid));
      const next = requested || pickEarliest(players, a.pid);
      if (!next) {
        await dissolveRoom(this, state, "房主已离开，房间已解散");
        return;
      }
      setHost(state, next);
      await this.setState(state);
      await saveHost(this.env, state.roomId, state);
      this.broadcast({ type: "hostChanged", ...hostInfo(state) });
      this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    }

    if (a.player !== 0 && state.phase === PHASE.PLAYING) {
      this.abortGame(state, `${a.name} 离开了，本局作废`);
    }
    this.releaseSeat(state, a);
    await this.setState(state);
    await this.broadcastState(state);
    try { ws.send(JSON.stringify({ type: "left" })); } catch (e) { /* 已断 */ }
    try { ws.close(1000, "leave"); } catch (e) { /* 已关 */ }
  }

  // 观战者可以看某个玩家的手牌，但牌堆与下一张牌始终不可见
  async handlePeek(ws, a, state, data) {
    if (a.player !== 0) return this.err(ws, "只有观战者可以查看手牌");
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局开始后才能查看手牌");
    const seat = Number(data && data.seat);
    const s = state.seats[String(seat)];
    if (!s || !s.pid) return this.err(ws, "这个座位没有玩家");
    const now = Date.now();
    if (now - (a.lastPeekAt || 0) < 400) return;
    ws.serializeAttachment({ ...a, lastPeekAt: now });
    ws.send(JSON.stringify({
      type: "peek",
      seat,
      name: s.name,
      hand: state.hands[String(seat)] || []
    }));
  }

  async hostVacancy(state) {
    if (this._dissolving || !state.hostPid) return false;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.pid === state.hostPid && !a.kicked) return false;
    }
    const next = pickEarliest(this.playerEntries(state), state.hostPid);
    if (!next) {
      await dissolveRoom(this, state, "房主已离开，房间已解散");
      return true;
    }
    setHost(state, next);
    await this.setState(state);
    await saveHost(this.env, state.roomId, state);
    this.broadcast({ type: "hostChanged", ...hostInfo(state) });
    this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    return false;
  }

  playerEntries(state) {
    return this.seatedSeats(state)
      .filter((n) => !isBot(state, n))
      .map((n) => ({ seat: n, ...state.seats[String(n)] }));
  }

  releaseSeat(state, a) {
    const seat = state.seats[String(a.player)];
    if (a.player !== 0 && seat && seat.pid === a.pid) {
      state.seats[String(a.player)] = null;
      if (state.hands) delete state.hands[String(a.player)];
    }
  }

  abortGame(state, text) {
    state.phase = PHASE.WAITING;
    state.hands = {};
    state.deck = [];
    state.discard = [];
    state.currentColor = "r";
    state.direction = 1;
    state.turn = 1;
    state.hasDrawn = 0;
    state.unoPending = null;
    state.winner = 0;
    state.perf = {};
    state.scoreboard = [];
    state.replay = null;
    state.lastAction = text;
  }

  // ===== 局内快捷发言 =====
  async handleSay(ws, a, data) {
    const state = await this.getState();
    const resolved = resolveSay(data);
    if (!resolved) return this.err(ws, "这条消息不可用");
    const now = Date.now();
    if (now - (a.lastSayAt || 0) < SAY_MIN_INTERVAL_MS) return this.err(ws, "说太快了，缓一缓");

    let windowStart = a.sayWindowStart || 0;
    let count = a.sayCount || 0;
    if (!windowStart || now - windowStart > 60000) { windowStart = now; count = 0; }
    if (count >= SAY_MAX_PER_MIN) return this.err(ws, "发言太频繁，休息一下");

    ws.serializeAttachment({ ...a, lastSayAt: now, sayWindowStart: windowStart, sayCount: count + 1 });
    this.broadcast({
      type: "say", player: a.player, name: a.name, uid: a.uid || "",
      kind: resolved.kind, text: resolved.text || "", emoji: resolved.emoji || "", tone: resolved.tone || ""
    });
    scheduleBotReply(this, state, a.player, resolved);
  }

  // ===== 结束与结算 =====
  async finishGame(state, winnerSeat) {
    // 幂等保护：结算要读 D1 算分，期间会有别的消息进来。
    // 用实例内的同步标志挡住并发重复结算（否则同一局会被写入多条战绩）。
    if (this._settling) return;
    this._settling = true;

    state.phase = PHASE.FINISHED;
    state.winner = winnerSeat;
    state.unoPending = null;
    state.finishedAt = Date.now();
    // 先落盘：DO 若在结算过程中被回收重启，也不会把已结束的局当成进行中
    await this.setState(state);

    try {
      // 综合评分（名次分 + 表现分），随结束广播一起下发
      const scoreboard = await this.buildScoreboard(state, winnerSeat);
      state.scoreboard = scoreboard;
      await this.setState(state);

      this.broadcast({
        type: "finished",
        winner: winnerSeat,
        winnerName: this.seatName(state, winnerSeat),
        scoreboard
      });
      this.broadcast({ type: "system", text: `${this.seatName(state, winnerSeat)} 出完手牌，本局结束` });

      botFinishLine(this, state, winnerSeat);
      await this.recordResult(state, winnerSeat);
      await this.broadcastState(state);
    } catch (e) {
      // 结算异常时允许下一次消息重试，避免房间永久卡在 finished
      this._settling = false;
      throw e;
    }
  }

  // 汇总当局表现 → 名次 → 积分变动，产出可展示的结算表
  async buildScoreboard(state, winnerSeat) {
    const seats = this.seatedSeats(state);
    if (seats.length < 2) return [];

    const players = seats.map((n) => {
      const s = state.seats[String(n)] || {};
      const hand = state.hands[String(n)] || [];
      const p = (state.perf && state.perf[String(n)]) || this.emptyPerf();
      return {
        seat: n,
        pid: s.pid || "",
        name: s.name || "玩家",
        uid: s.uid || "",
        isWinner: n === winnerSeat,
        cardsLeft: hand.length,
        handValue: hand.reduce((sum, c) => sum + unoCardPoints(c), 0), // 经典 UNO 手牌分
        plays: p.plays || 0,
        voluntaryDraws: p.draws || 0,
        forcedCards: p.forcedCards || 0,
        pressuredSeats: (p.pressured || []).length,
        pressureCards: p.pressureCards || 0,
        unoCalls: p.unoCalls || 0,
        caught: p.caught || 0
      };
    });
    const standings = unoStandings(players);

    // 含电脑的牌局不计积分：电脑不进场，真人之间也无法保证零和（尤其电脑赢时）。
    const hasBot = players.some((p) => isBotPid(p.pid));
    const humanPlayers = hasBot ? [] : players.filter((p) => p.pid && !isBotPid(p.pid));
    const humanStandings = humanPlayers.length >= 2 ? unoStandings(humanPlayers) : [];

    // 读真人座位的当前积分与已赛局数（新手期分变动更大）
    const ratingMap = new Map();
    const gamesMap = new Map();
    const db = this.env.DB;
    if (db && humanPlayers.length) {
      try {
        const ids = humanPlayers.map((p) => p.pid);
        const ph = ids.map(() => "?").join(",");
        const { results } = await db.prepare(
          `SELECT user_id, rating, wins, losses, draws FROM game_stats
            WHERE game = 'uno' AND user_id IN (${ph})`
        ).bind(...ids).all();
        for (const r of results || []) {
          ratingMap.set(r.user_id, r.rating ?? BASE_RATING);
          gamesMap.set(r.user_id, gamesPlayed(r));
        }
      } catch (e) { /* 按初始分算 */ }
    }

    const deltaBySeat = new Map();
    const beforeBySeat = new Map();
    if (humanStandings.length >= 2) {
      const ratings = humanStandings.map((p) => ratingMap.get(p.pid) ?? BASE_RATING);
      const gameCounts = humanStandings.map((p) => gamesMap.get(p.pid) ?? 0);
      const deltas = unoDeltas({ ratings, games: gameCounts, standings: humanStandings });
      humanStandings.forEach((p, i) => {
        deltaBySeat.set(p.seat, deltas[i] || 0);
        beforeBySeat.set(p.seat, ratings[i]);
      });
    }
    const rated = humanStandings.length >= 2;

    // 按名次排序后下发；uid 用于前端在最近对局里找到自己
    return standings
      .map((s) => {
        const has = deltaBySeat.has(s.seat);
        const before = beforeBySeat.get(s.seat);
        const delta = has ? deltaBySeat.get(s.seat) : 0;
        return {
          seat: s.seat,
          name: s.name,
          uid: s.uid,
          rank: s.rank,
          outlasted: s.outlasted,
          cardsLeft: s.cardsLeft,
          handValue: s.handValue,
          plays: s.plays,
          draws: s.voluntaryDraws,
          forcedCards: s.forcedCards,
          pressured: s.pressuredSeats,
          pressureCards: s.pressureCards,
          unoCalls: s.unoCalls,
          caught: s.caught,
          pressure: s.pressure,
          efficiency: s.efficiency,
          discipline: s.discipline,
          merit: s.merit,
          isBot: isBotPid(s.pid),
          rated: has && rated,
          ratingBefore: has ? before : null,
          delta,
          ratingAfter: has ? Math.max(RATING_FLOOR, before + delta) : null
        };
      })
      .sort((a, b) => a.rank - b.rank);
  }

  async recordResult(state, winnerSeat) {
    const db = this.env.DB;
    if (!db) return;
    const seats = this.seatedSeats(state);
    if (seats.length === 0) return;

    await this.clearLive(state);
    const now = Date.now();
    const scoreboard = Array.isArray(state.scoreboard) ? state.scoreboard : [];
    const deltaBySeat = new Map(scoreboard.map((r) => [r.seat, r.delta || 0]));

    const statements = [];
    for (const n of seats) {
      const seat = state.seats[String(n)];
      if (!seat || !seat.pid || isBotPid(seat.pid)) continue;
      const d = deltaBySeat.get(n) || 0;
      const win = n === winnerSeat ? 1 : 0;
      const loss = n === winnerSeat ? 0 : 1;
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, updated_at)
           VALUES (?, 'uno', ?, ?, ?, 0, ?, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             rating = MAX(100, rating + ?),
             updated_at = excluded.updated_at`
        ).bind(seat.pid, seat.name, win, loss, clampRating(BASE_RATING + d), now, d)
      );
    }

    // 对局记录（UNO 存出牌序列 + 结算明细，供复盘与统计）
    const participants = seats.map((n) => state.seats[String(n)].pid)
      .filter((pid) => pid && !isBotPid(pid));
    statements.push(
      db.prepare(
        `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                            black_name, white_name, winner, reason,
                            move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
         VALUES (?, ?, 'uno', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        `${state.roomId}-${now}`,
        state.roomId,
        state.seats["1"]?.pid && !isBotPid(state.seats["1"].pid) ? state.seats["1"].pid : null,
        state.seats["2"]?.pid && !isBotPid(state.seats["2"].pid) ? state.seats["2"].pid : null,
        state.seats["1"]?.name || "",
        state.seats["2"]?.name || "",
        winnerSeat,
        "empty",
        (state.history || []).length,
        Math.max(0, now - (state.startedAt || now)),
        JSON.stringify(state.history || []),
        JSON.stringify(participants),
        JSON.stringify(scoreboard),
        state.replay ? JSON.stringify(state.replay) : "",
        now
      )
    );

    try {
      await db.batch(statements);
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
      return;
    }
    this.broadcast({ type: "leaderboardUpdated" });
  }

  // ===== 正在对局标记（排行榜观战入口）=====
  async markLive(state) {
    const players = this.seatedSeats(state)
      .map((n) => state.seats[String(n)])
      .filter((s) => s && s.pid && !isBotPid(s.pid));
    await markLiveDb(this.env, "uno", state.roomId, players);
  }

  async clearLive(state) {
    const ids = this.seatedSeats(state)
      .map((n) => state.seats[String(n)]?.pid)
      .filter(Boolean);
    await clearLiveDb(this.env, "uno", ids);
  }

  // ===== 房间回收 =====
  async scheduleReclaim() {
    await this.ctx.storage.setAlarm(Date.now() + GRACE_MS + 5000);
  }

  async alarm() {
    const state = await this.getState();
    const before = JSON.stringify(state.seats);
    this.expireSeats(state);
    if (JSON.stringify(state.seats) !== before) {
      await this.setState(state);
      await this.broadcastState(state);
    }
    if (await this.hostVacancy(state)) return;
    if (this.ctx.getWebSockets().length > 0) return;

    const roomId = state.roomId || "";
    await this.clearLive(state);
    await this.ctx.storage.deleteAll();
    if (roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("DELETE FROM rooms WHERE room_id = ?").bind(roomId).run();
      } catch (e) { /* 忽略 */ }
    }
  }

  // ===== 工具方法 =====
  err(ws, text) { ws.send(JSON.stringify({ type: "error", text })); }

  // 回放事件：只记录"发生了什么"，前端按顺序重放即可还原任意一步
  recordEvent(state, event) {
    if (state.replay && Array.isArray(state.replay.events)) state.replay.events.push(event);
  }

  // 当局表现采集（服务端权威，前端无法伪造）
  emptyPerf() {
    return {
      plays: 0,          // 成功出牌张数
      draws: 0,          // 主动摸牌次数
      forcedCards: 0,    // 被功能牌 / 抓 UNO 罚摸的张数
      pressureCards: 0,  // 让对手多摸的张数
      pressured: [],     // 被自己压制过的不同座位
      unoCalls: 0,       // 成功喊 UNO
      caught: 0          // 被抓 UNO 次数
    };
  }

  perfOf(state, seat) {
    if (!state.perf) state.perf = {};
    const key = String(seat);
    if (!state.perf[key]) state.perf[key] = this.emptyPerf();
    return state.perf[key];
  }

  markPressure(state, from, to, cards) {
    if (!to || to === from) return;
    const p = this.perfOf(state, from);
    if (!p.pressured.includes(to)) p.pressured.push(to);
    p.pressureCards += cards || 0;
  }

  async getState() {
    return (await this.ctx.storage.get("state")) || this.defaultState();
  }

  async setState(state) {
    await this.ctx.storage.put("state", state);
  }

  defaultState() {
    return {
      phase: PHASE.WAITING,
      roomId: "",
      seats: Object.fromEntries(SEATS.map((n) => [String(n), null])),
      hands: {},
      deck: [],
      discard: [],
      currentColor: "r",
      direction: 1,
      turn: 1,
      hasDrawn: 0,
      unoPending: null,
      winner: 0,
      history: [],
      lastAction: "",
      startedAt: 0,
      finishedAt: 0,
      perf: {},
      scoreboard: [],
      replay: null,
      hostPid: "",
      hostUid: "",
      hostName: ""
    };
  }

  seatedSeats(state) {
    return SEATS.filter((n) => !!state.seats[String(n)]);
  }

  seatedCount(state) {
    return this.seatedSeats(state).length;
  }

  seatName(state, seat) {
    const s = state.seats[String(seat)];
    return s ? s.name : "玩家";
  }

  isSeatOwner(state, seat, pid) {
    const s = state.seats[String(seat)];
    return !!s && s.pid === pid;
  }

  // 下一个座位（按方向，跳过空位）
  nextSeat(state, from, steps = 1) {
    const seated = this.seatedSeats(state);
    if (!seated.length) return 0;
    let idx = seated.indexOf(from);
    if (idx < 0) idx = 0;
    const len = seated.length;
    let next = idx + steps * state.direction;
    next = ((next % len) + len) % len;
    return seated[next];
  }

  // 摸牌：牌堆空了就把弃牌堆洗回来
  drawCards(state, seat, count) {
    const drawn = [];
    for (let i = 0; i < count; i++) {
      if (!state.deck || state.deck.length === 0) this.reshuffle(state);
      if (!state.deck.length) break;
      const card = state.deck.shift();
      state.hands[String(seat)] = state.hands[String(seat)] || [];
      state.hands[String(seat)].push(card);
      drawn.push(card);
    }
    return drawn;
  }

  reshuffle(state) {
    const top = state.discard[state.discard.length - 1];
    const rest = state.discard.slice(0, -1);
    if (!rest.length) { state.deck = []; return; }
    // 万能牌回到牌堆时按原样（不保留已选颜色）
    state.deck = rest;
    shuffle(state.deck);
    state.discard = top ? [top] : [];
    state.lastAction = "牌堆用完，弃牌堆洗回牌堆";
    this.recordEvent(state, { t: "shuffle", deck: state.deck.map((c) => ({ ...c })) });
    this.broadcast({ type: "shuffled" });
  }

  // 座位分配：优先认领旧座位 > 空位 > 观战；spectate=true 时不入座
  assignSeat(state, pid, name, uid, spectate = false) {
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (s && s.pid === pid) {
        s.connected = true;
        s.disconnectedAt = 0;
        s.name = name;
        if (uid) s.uid = uid;
        return n;
      }
    }
    if (spectate) return 0;
    for (const n of SEATS) {
      if (!state.seats[String(n)]) {
        state.seats[String(n)] = {
          pid, uid: uid || "", name, connected: true, disconnectedAt: 0, joinedAt: Date.now()
        };
        return n;
      }
    }
    return 0;
  }

  // 掉线超过宽限期：清座位；对局中有人永久离席则本局作废
  expireSeats(state) {
    const now = Date.now();
    let removed = false;
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (s && !s.isBot && !s.connected && s.disconnectedAt && now - s.disconnectedAt > GRACE_MS) {
        state.seats[String(n)] = null;
        if (state.hands) delete state.hands[String(n)];
        removed = true;
      }
    }
    if (removed && state.phase === PHASE.PLAYING) {
      this.abortGame(state, "有人离开，本局作废");
    }
    return removed;
  }

  getPlayerList(state) {
    const list = [];
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (!s) continue;
      const hand = state.hands?.[String(n)];
      list.push({
        player: n,
        name: s.name,
        uid: s.uid || "",
        connected: s.connected,
        cards: Array.isArray(hand) ? hand.length : 0,
        isBot: !!s.isBot, botLevel: botLevelAt(state, n),
        isHost: s.pid === state.hostPid,
        joinedAt: s.joinedAt || 0
      });
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== 0) continue;
      const key = a.pid || a.name;
      const prev = spectators.get(key);
      if (!prev) spectators.set(key, {
        name: a.name, uid: a.uid || "", silent: !!a.silent,
        isHost: a.pid === state.hostPid, joinedAt: a.joinedAt || 0
      });
      else prev.silent = prev.silent || !!a.silent;
    }
    for (const info of spectators.values()) {
      if (info.silent) continue;
      list.push({
        player: 0, name: info.name, uid: info.uid, connected: true, cards: 0,
        isHost: info.isHost, joinedAt: info.joinedAt
      });
    }
    return list;
  }

  // 每个人的手牌不同：分别下发
  // ===== 人机：bot 用与真人相同的规则效果，只是跳过 ws 身份校验 =====
  kickBot() {
    this.bot.schedule(async () => {
      const state = await this.getState();
      if (state.phase !== PHASE.PLAYING || !isBot(state, state.turn)) return;
      await this.botTurn(state);
      // 摸到可出的牌时 bot 仍是当前回合，下一拍继续决策；轮到真人就停
      const after = await this.getState();
      if (after.phase === PHASE.PLAYING && isBot(after, after.turn)) this.kickBot();
    }, 420);
  }

  // 只用公开信息给 bot 记牌：弃牌堆 + 历史出牌 + 摸牌次数
  seenCounts(state) {
    const seen = { __count: (state.discard || []).length };
    for (const c of state.discard || []) if (seen[c.c] !== undefined) seen[c.c]++;
    for (const ev of state.history || []) {
      if (ev.t === "draw") seen.__count++;
      if (ev.t === "play" && ev.card) {
        seen.__count++;
        if (seen[ev.card.c] !== undefined) seen[ev.card.c]++;
      }
    }
    return seen;
  }

  async botTurn(state) {
    const seat = state.turn;
    const bot = state.bots[String(seat)];
    if (!bot) return;
    const hand = state.hands[String(seat)] || [];
    const counts = Object.fromEntries(
      this.seatedSeats(state).map((n) => [n, (state.hands?.[String(n)] || []).length])
    );
    const next = this.nextSeat(state, seat, 1);
    const view = {
      you: seat,
      hand,
      discard: (state.discard || []).map((c) => ({ c: c.c, v: c.v })),
      deckCount: (state.deck || []).length,
      top: state.discard[state.discard.length - 1] || null,
      currentColor: state.currentColor,
      handCounts: counts,
      nextCount: counts[next] || 0,
      canW4: !hand.some((c) => c.c === state.currentColor),
      canPass: state.hasDrawn === seat,
      seen: this.seenCounts(state)
    };
    const decision = ai().unoMove(view, bot.level, { seed: Date.now() + seat });
    if (decision.type === "play") {
      const card = hand.find((c) => c.i === decision.cardId);
      if (card) await this.botPlay(state, seat, card, decision.color, bot.name);
    } else if (decision.type === "pass") {
      state.hasDrawn = 0;
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction = `${bot.name} 选择过牌`;
      this.recordEvent(state, { t: "pass", seat, turn: state.turn });
      this.broadcast({ type: "passed", seat });
    } else {
      await this.botDraw(state, seat, bot.name);
    }
    await this.setState(state);
    await this.broadcastState(state);
  }

  async botDraw(state, seat, botName) {
    const card = this.drawCards(state, seat, 1)[0];
    this.perfOf(state, seat).draws += 1;
    const top = state.discard[state.discard.length - 1];
    const playable = card && isPlayable(card, top, state.currentColor)
      && !(card.v === "w4" && (state.hands[String(seat)] || []).some((c) => c.c === state.currentColor));
    state.hasDrawn = playable ? seat : 0;
    state.lastAction = `${botName} 摸了一张牌`;
    if (!playable) {
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction += "，无法出牌，轮到下家";
    }
    this.recordEvent(state, {
      t: "draw", seat, card: card ? { ...card } : null,
      turn: state.turn, hasDrawn: state.hasDrawn === seat
    });
    this.broadcast({ type: "drew", seat, playable: !!playable });
  }

  async botPlay(state, seat, card, color, botName) {
    const hand = state.hands[String(seat)] || [];
    const idx = hand.findIndex((c) => c.i === card.i);
    if (idx < 0) return;
    state.currentColor = card.c === "w" && COLORS.includes(color) ? color : card.c;
    hand.splice(idx, 1);
    this.perfOf(state, seat).plays += 1;
    state.discard.push(card);
    state.history.push({ seat, card: { c: card.c, v: card.v }, color: state.currentColor });
    state.hasDrawn = 0;
    state.lastAction = `${botName} 打出 ${cardName(card)}`;
    if (state.unoPending && state.unoPending.seat !== seat) state.unoPending = null;

    if (hand.length === 0) {
      this.recordEvent(state, {
        t: "play", seat, card: { ...card }, color: state.currentColor,
        turn: 0, dir: state.direction, draws: [], skipped: [], win: true
      });
      this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v },
        color: state.currentColor, effect: card.v, win: true });
      this.bot.clear();
      await this.finishGame(state, seat);
      return;
    }
    state.unoPending = hand.length === 1 ? { seat, at: Date.now(), called: true } : null;
    if (hand.length === 1) {
      this.perfOf(state, seat).unoCalls += 1;
      this.recordEvent(state, { t: "uno", seat });
      this.broadcast({ type: "unoCalled", seat });
    }
    const effects = this.applyEffect(state, card, seat);
    this.recordEvent(state, {
      t: "play", seat, card: { ...card }, color: state.currentColor,
      turn: state.turn, dir: state.direction,
      draws: effects.draws, skipped: effects.skipped
    });
    this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v },
      color: state.currentColor, effect: card.v });
  }

  snapshotFor(state, seat) {
    const hand = seat ? (state.hands?.[String(seat)] || []) : [];
    return {
      type: "state",
      you: seat,              // 告诉每个连接自己坐在几号位
      phase: state.phase,
      players: this.getPlayerList(state),
      rematchBy: state.rematchBy || 0,
      turn: state.turn,
      direction: state.direction,
      currentColor: state.currentColor,
      top: state.discard[state.discard.length - 1] || null,
      deckCount: (state.deck || []).length,
      hand,
      handCounts: Object.fromEntries(
        SEATS
          .filter((n) => state.seats[String(n)])
          .map((n) => [n, (state.hands?.[String(n)] || []).length])
      ),
      unoPending: state.unoPending ? { seat: state.unoPending.seat, called: !!state.unoPending.called } : null,
      hasDrawn: state.hasDrawn === seat && seat !== 0,
      winner: state.winner,
      lastAction: state.lastAction || "",
      seatedCount: this.seatedSeats(state).length,
      canStart: state.phase !== PHASE.PLAYING && this.seatedSeats(state).length >= 2,
      maxSeats: MAX_SEATS,
      scoreboard: state.scoreboard || [],
      ...hostInfo(state),
      roomId: state.roomId
    };
  }

  sendStateTo(ws, state) {
    const a = ws.deserializeAttachment();
    const seat = a ? a.player : 0;
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat))); } catch (e) { /* 已断 */ }
  }

  // 把人数与阶段同步到 D1，供首页房间列表展示（15 秒节流）
  async syncRoomRow(state) {
    await syncRoomRowDb(this.env, state.roomId, this.seatedCount(state), state.phase, MAX_SEATS, this);
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    for (const ws of this.ctx.getWebSockets()) {
      this.sendStateTo(ws, state);
    }
    await this.syncRoomRow(state);
  }

  broadcast(msg, exclude = null) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(data); } catch (e) { /* 已断 */ }
    }
  }
}

// ===== 牌堆与规则 =====
function buildDeck() {
  const cards = [];
  let n = 0;
  const push = (c, v, times) => {
    for (let i = 0; i < times; i++) cards.push({ i: "c" + n++, c, v });
  };
  for (const c of COLORS) {
    push(c, "0", 1);
    for (let d = 1; d <= 9; d++) push(c, String(d), 2);
    push(c, "skip", 2);
    push(c, "rev", 2);
    push(c, "d2", 2);
  }
  push("w", "wild", 4);
  push("w", "w4", 4);
  return cards; // 108 张
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function isPlayable(card, top, currentColor) {
  if (!card) return false;
  if (card.c === "w") return true;
  if (card.c === currentColor) return true;
  if (top && card.v === top.v) return true;
  return false;
}

function cardName(card) {
  if (!card) return "未知牌";
  if (card.c === "w") return card.v === "w4" ? "+4 万能" : "万能";
  const val = VALUE_NAME[card.v] || card.v;
  return `${COLOR_NAME[card.c]} ${val}`;
}
