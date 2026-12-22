// Durable Object：一个实例 = 一个 UNO 房间
// 规则按最常见的 UNO 玩法：108 张牌、每人 7 张、同色或同数字/功能牌可出、
// 万能牌指定颜色、跳过/反转/+2/+4、剩 1 张要喊 UNO（可被抓）、先出完者胜
import { RoomCore } from "./room-core.js";
import {
  unoDeltas, unoStandings, unoCardPoints, gamesPlayed, clampRating,
  BASE_RATING, RATING_FLOOR, botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots,
  capBotGain, dayKey, weekStartKey
} from "./rating.js";
import { randomInt, shuffle } from "./rng.js";
import { hostInfo } from "./room-host.js";
import { UNO_KEY_VALUES } from "./odds.js";
import {
  ai, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, botGreeting, botFinishLine, botRematchLine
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

export class UnoRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // RoomCore 需要的静态配置
  cfg() {
    return { game: "uno", seats: SEATS, maxPlayers: MAX_SEATS, graceMs: GRACE_MS };
  }

  defaultRules() {
    return { initialCards: HAND_SIZE, stackDraw: false };
  }

  validateRules(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    const ic = Number(r.initialCards);
    const initialCards = (ic === 5 || ic === 7 || ic === 9) ? ic : HAND_SIZE;
    const stackDraw = !!r.stackDraw;
    return {
      rules: { initialCards, stackDraw },
      customRules: initialCards !== HAND_SIZE || stackDraw !== false
    };
  }

  // 座位被释放时清掉该座位的手牌（避免残留给下一位）
  onSeatVacated(state, seat) {
    if (state.hands) delete state.hands[String(seat)];
  }

  // ===== 连接入口 =====
  async fetch(request) {
    // T5：挑战书在线通知（Worker 内部请求；只转发一条通知，不承载任何对局状态）
    const internal = await this.handleInternalNotify(request);
    if (internal) return internal;
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    // 身份解析、顶号、分配座位、房主兜底、过期清理都在 RoomCore.acceptConnection()
    const ctx = await this.acceptConnection(request);
    if (!ctx) return new Response("请先登录", { status: 401 });
    if (ctx.dissolved) return new Response("房间已解散", { status: 409 });
    await this.afterConnect(ctx);
    return new Response(null, { status: 101, webSocket: ctx.client });
  }

  async afterConnect({ server, state, player, name }) {
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
  }

  // 轮到电脑时触发它行动
  kickBotIfTurn(state) {
    if (state.phase === PHASE.PLAYING && isBot(state, state.turn)) this.kickBot();
  }

  // 有人永久离席：对局中本局作废
  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    this.abortGame(state, "有人离开，本局作废");
    return true;
  }

  // 对局中主动离开：本局作废并清掉排行榜的在局标记（已自行落盘）
  async leaveDuringPlay(ws, a, state) {
    this.abortGame(state, `${a.name} 离开了，本局作废`);
    await this.setState(state);
    await this.clearLive(state);
    return true;
  }

  // ===== 消息入口 =====
  async webSocketMessage(ws, message) {
    if (typeof message === "string" && message.length > 32768) return;
    if (this.tryFastPong(ws, message)) return;
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    await this.runExclusive(async () => {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) return;
      await this.dispatchMessage(ws, a, data);
    });
  }

  async dispatchMessage(ws, a, data) {
    const state = await this.getState();
    const expired = await this.settleExpiredSeats(state);
    if (expired.removed && await this.hostVacancy(state)) return;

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
      case "setRules": await this.handleSetRules(ws, a, state, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
    }
  }

  // ===== 座位 / 电脑 / 房主 / 解散 / 断线 / 回收：全部由 RoomCore 提供 =====

  // ===== 开始游戏 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");
    if (state.phase === PHASE.FINISHED) this.reseatBotsForNewGame(state);
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "至少两人到齐才能开始");

    await this.beginGame(state);
    const dealCount = (state.rules && Number(state.rules.initialCards)) || HAND_SIZE;
    this.broadcast({ type: "system", text: `游戏开始，每人 ${dealCount} 张牌` });
  }

  // 开一局（首次开始与再来一局共用）
  async beginGame(state) {
    const wasFinished = state.phase === PHASE.FINISHED;
    const by = state.rematchBy;
    const prevGameId = state.eventGameId || "";
    this.reseatBotsForNewGame(state);   // 上一局的电脑已销毁：这里补一台全新的临时人机
    this.beginEventStream(state);
    state.rematchBy = 0;
    this.startGame(state);
    // T6：开局局面（ply=0）；手牌已发完，快照只读不改判定
    this.noteOdds(state, 0, this.oddsSnapshot(state));
    // T0 埋点：重开属于新一局的事件，seq 从 0 起
    if (wasFinished) this.emitGameEvent(state, "rematch", by, { by, prevGameId });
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
      await this.queueTimer("rematch", Date.now() + 750, { a, botSeat });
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
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.rematchBy || state.rematchBy === a.player) return;
    state.rematchBy = 0;
    await this.cancelTimer("rematch");
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", text: "对方拒绝了重开邀请" });
  }

  startGame(state) {
    this._settling = false;      // 新的一局允许再次结算
    const seated = this.seatedSeats(state);
    const dealCount = (state.rules && Number(state.rules.initialCards)) || HAND_SIZE;
    const decks = seated.length * dealCount > 90 ? 2 : 1;
    const deck = buildDeck(decks);
    shuffle(deck);
    state.hands = {};
    state.perf = {};
    state.scoreboard = [];
    state.settledAt = 0;
    state.pendingDraw = 0;
    state.pendingDrawSource = 0;
    state.emptyDrawStreak = 0;
    for (const seat of seated) {
      state.hands[String(seat)] = deck.splice(0, dealCount);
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
    state.currentColor = top ? top.c : COLORS[randomInt(4)];
    state.direction = 1;
    state.phase = PHASE.PLAYING;
    state.winner = 0;
    state.unoPending = null;
    state.hasDrawn = 0;
    state.history = [];
    state.actSeq = 0;               // T0：本局动作序号，只用于事件 seq，不参与任何判定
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
  // T0：本局事件的 seq 用动作序号（每个动作 +1）
  eventSeq(state) {
    return Number(state.actSeq) || 0;
  }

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

    if (Number(state.pendingDraw) > 0) {
      const canStack = card.v === "w4" || (card.v === "d2" && (!top || top.v !== "w4"));
      if (!canStack) {
        return this.err(ws, `当前累积罚摸 ${state.pendingDraw} 张，只能叠 +2/+4 或点摸牌受罚`);
      }
    } else if (!isPlayable(card, top, state.currentColor)) {
      return this.err(ws, "这张牌和当前颜色、数字都不匹配");
    }
    // +4 的正规限制：手上还有当前颜色的牌时不能出（叠罚模式例外允许响应）
    if (card.v === "w4" && !(Number(state.pendingDraw) > 0) && hand.some((c) => c.c === state.currentColor)) {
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
    state.actSeq = (state.actSeq || 0) + 1;
    state.emptyDrawStreak = 0;
    hand.splice(idx, 1);
    this.perfOf(state, seat).plays += 1;
    state.discard.push(card);
    state.history.push({ seat, card: { c: card.c, v: card.v }, color: state.currentColor });
    state.hasDrawn = 0;
    state.lastAction = `${a.name} 打出 ${cardName(card)}${card.c === "w" ? ` → ${COLOR_NAME[state.currentColor]}` : ""}`;

    // 别人出牌后，上一个"没喊 UNO"的窗口直接作废（不罚牌）：
    // 抓到与否只在下一位出牌之前有效，这是既定设计
    if (state.unoPending && state.unoPending.seat !== seat) {
      state.unoPending = null;
    }

    // 出完了 → 胜利
    if (hand.length === 0) {
      this.recordEvent(state, {
        t: "play", seat, card: { ...card }, color: state.currentColor,
        turn: 0, dir: state.direction, draws: [], skipped: [], win: true
      });
      // T0 埋点：只记录服务端已判定的出牌事实，不改任何判定
      this.emitGameEvent(state, "move", seat, {
        kind: "play", seat, card: { c: card.c, v: card.v }, color: state.currentColor, win: true
      });
      if (card.v === "w4") this.emitGameEvent(state, "four", seat, { seat, victim: 0, color: state.currentColor });
      this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v }, color: state.currentColor, effect: card.v, win: true });
      await this.finishGame(state, seat);
      return;
    }

    // 剩最后一张：进入"可被抓"状态
    state.unoPending = hand.length === 1 ? { seat, at: Date.now(), called: false } : null;

    const effects = this.applyEffect(state, card, seat);
    // T0 埋点：出牌 / +4 / 罚摸
    this.emitGameEvent(state, "move", seat, {
      kind: "play", seat, card: { c: card.c, v: card.v }, color: state.currentColor,
      turn: state.turn, dir: state.direction
    });
    if (card.v === "w4") this.emitGameEvent(state, "four", seat, { seat, victim: effects.draws[0]?.seat || 0, color: state.currentColor });
    for (const d of effects.draws) {
      this.emitGameEvent(state, "penalty", seat, { seat, victim: d.seat, cards: (d.cards || []).length, by: card.v });
    }
    this.recordEvent(state, {
      t: "play", seat, card: { ...card }, color: state.currentColor,
      turn: state.turn, dir: state.direction,
      draws: effects.draws, skipped: effects.skipped
    });
    this.noteUnoHands(state);   // T1：只统计手牌落后幅度，不改判定
    await this.setState(state);
    this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v }, color: state.currentColor, effect: card.v });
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
      const add = card.v === "w4" ? 4 : 2;
      if (state.rules && state.rules.stackDraw) {
        state.pendingDraw = (Number(state.pendingDraw) || 0) + add;
        state.pendingDrawSource = seat;
        state.turn = this.nextSeat(state, seat, 1);
        state.lastAction += `，罚摸累积至 ${state.pendingDraw} 张`;
      } else {
        const victim = this.nextSeat(state, seat, 1);
        const got = this.drawCards(state, victim, add);
        effects.draws.push({ seat: victim, cards: got });
        effects.skipped.push(victim);
        this.perfOf(state, victim).forcedCards += got.length;
        this.markPressure(state, seat, victim, got.length);
        state.turn = this.nextSeat(state, seat, 2);
        state.lastAction += `，${this.seatName(state, victim)} 摸 ${got.length} 张并跳过`;
      }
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
    if (!this.isSeatOwner(state, seat, a.pid)) return this.err(ws, "座位已失效");
    if (state.turn !== seat) return this.err(ws, "还没轮到你");
    if (state.hasDrawn === seat) return this.err(ws, "这一轮已经摸过了");

    if (Number(state.pendingDraw) > 0) {
      const penalty = Number(state.pendingDraw);
      const src = Number(state.pendingDrawSource) || 0;
      const got = this.drawCards(state, seat, penalty);
      state.pendingDraw = 0;
      state.pendingDrawSource = 0;
      state.hasDrawn = 0;
      state.actSeq = (state.actSeq || 0) + 1;
      this.perfOf(state, seat).forcedCards += got.length;
      if (src && src !== seat) this.markPressure(state, src, seat, got.length);
      if (state.unoPending) state.unoPending = null;
      this.syncUnoPending(state);
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction = `${a.name} 认罚摸 ${got.length} 张并跳过`;
      this.recordEvent(state, { t: "draw", seat, card: got[0] ? { ...got[0] } : null, penalty: got.length, turn: state.turn, hasDrawn: false });
      this.emitGameEvent(state, "penalty", src || seat, { seat: src || seat, victim: seat, cards: got.length, by: "stack" });
      this.noteUnoHands(state);
      await this.setState(state);
      this.broadcast({ type: "drew", seat, playable: false, count: got.length });
      await this.broadcastState(state);
      this.kickBot();
      return;
    }

    const card = this.drawCards(state, seat, 1)[0];
    state.actSeq = (state.actSeq || 0) + 1;
    this.perfOf(state, seat).draws += 1;   // 主动摸牌；被罚摸不算失误
    const top = state.discard[state.discard.length - 1];
    const playable = card && isPlayable(card, top, state.currentColor)
      && !(card.v === "w4" && (state.hands[String(seat)] || []).some((c) => c.c === state.currentColor));

    state.hasDrawn = playable ? seat : 0;
    state.emptyDrawStreak = card ? 0 : (Number(state.emptyDrawStreak) || 0) + 1;
    state.lastAction = card ? `${a.name} 摸了一张牌` : `${a.name} 无牌可摸`;
    // 有人摸牌就代表下一位玩家已经开始行动，错过喊 UNO 的窗口随之关闭
    if (state.unoPending) state.unoPending = null;
    this.syncUnoPending(state);

    // 牌堆与弃牌堆全部耗尽且一轮无人可出：按最低手牌分结束，防止死局
    if (!card && state.emptyDrawStreak >= this.seatedSeats(state).length) {
      const winner = this.lowestPointsSeat(state);
      state.lastAction = "牌堆与弃牌堆已耗尽，按手牌分最少结算";
      await this.finishGame(state, winner);
      return;
    }

    if (!playable) {
      // 摸到不能出的牌，自动过牌
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction += "，无法出牌，轮到下家";
    }

    this.recordEvent(state, {
      t: "draw", seat, card: card ? { ...card } : null,
      turn: state.turn, hasDrawn: state.hasDrawn === seat
    });
    // T0 埋点：主动摸牌
    this.emitGameEvent(state, "move", seat, { kind: "draw", seat, playable: !!playable, turn: state.turn });
    this.noteUnoHands(state);   // T1：只统计手牌落后幅度，不改判定
    await this.setState(state);
    this.broadcast({ type: "drew", seat, playable: !!playable });
    await this.broadcastState(state);
    this.kickBot();
  }

  // ===== 摸牌后主动过牌 =====
  async handlePass(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (seat === 0) return this.err(ws, "观战者不能操作");
    if (!this.isSeatOwner(state, seat, a.pid)) return this.err(ws, "座位已失效");
    if (state.turn !== seat) return this.err(ws, "还没轮到你");
    if (state.hasDrawn !== seat) return this.err(ws, "需要先摸一张牌才能过牌");

    state.hasDrawn = 0;
    state.turn = this.nextSeat(state, seat, 1);
    state.lastAction = `${a.name} 选择过牌`;
    // 过牌同样意味着回合已经推进，错过喊 UNO 的窗口关闭
    if (state.unoPending) state.unoPending = null;
    this.syncUnoPending(state);
    state.actSeq = (state.actSeq || 0) + 1;
    this.recordEvent(state, { t: "pass", seat, turn: state.turn });
    // T0 埋点：主动过牌
    this.emitGameEvent(state, "move", seat, { kind: "pass", seat, turn: state.turn });
    await this.setState(state);
    this.broadcast({ type: "passed", seat });
    await this.broadcastState(state);
    this.kickBot();
  }

  // ===== 喊 UNO / 抓 UNO =====
  async handleUno(ws, a, state) {
    const seat = a.player;
    if (state.phase !== PHASE.PLAYING) return;
    if (seat === 0 || !this.isSeatOwner(state, seat, a.pid) || !state.unoPending || state.unoPending.seat !== seat) return;
    if (state.unoPending.called) return;
    // 手牌已经不是 1 张（比如被罚摸过）就没必要再喊，顺手清掉状态
    if ((state.hands?.[String(seat)] || []).length !== 1) {
      state.unoPending = null;
      await this.setState(state);
      return;
    }
    state.unoPending.called = true;
    this.perfOf(state, seat).unoCalls += 1;
    state.lastAction = `${a.name} 喊了 UNO！`;
    state.actSeq = (state.actSeq || 0) + 1;
    this.recordEvent(state, { t: "uno", seat });
    // T0 埋点：喊 UNO
    this.emitGameEvent(state, "uno_call", seat, { seat });
    // T1：喊 UNO 是服务端已判定的事实 → 解锁「UNO 喊出口」
    this.unlockForSeat(state, seat, ["first_uno_call"]);
    await this.setState(state);
    this.broadcast({ type: "unoCalled", seat });
    await this.broadcastState(state);
    this.kickBot();
  }

  async handleCatch(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (seat === 0) return this.err(ws, "观战者不能抓牌");
    if (!this.isSeatOwner(state, seat, a.pid)) return this.err(ws, "座位已失效");
    if (!state.unoPending || state.unoPending.seat === seat) return this.err(ws, "现在没有可以抓的人");
    if (state.unoPending.called) return this.err(ws, "对方已经喊过 UNO 了");

    const victim = state.unoPending.seat;
    // 兜底：受害者手牌已经不是 1 张就不算没喊 UNO
    if ((state.hands?.[String(victim)] || []).length !== 1) {
      state.unoPending = null;
      return this.err(ws, "现在没有可以抓的人");
    }
    const got = this.drawCards(state, victim, 2);
    this.perfOf(state, victim).forcedCards += got.length;
    this.perfOf(state, victim).caught += 1;
    this.markPressure(state, seat, victim, got.length);
    state.unoPending = null;
    state.lastAction = `${a.name} 抓到 ${this.seatName(state, victim)} 没喊 UNO，罚摸 2 张`;
    state.actSeq = (state.actSeq || 0) + 1;
    this.recordEvent(state, { t: "catch", actor: seat, victim, cards: got });
    // T0 埋点：抓 UNO + 罚摸
    this.emitGameEvent(state, "uno_catch", seat, { actor: seat, victim, cards: got.length });
    this.emitGameEvent(state, "penalty", seat, { seat, victim, cards: got.length, by: "catch" });
    this.noteUnoHands(state);   // T1：只统计手牌落后幅度，不改判定
    this.broadcast({ type: "caught", actor: seat, victim });
    await this.setState(state);
    await this.broadcastState(state);
  }

  // ===== 座位 / 房主 / 观战看牌 =====
  // handleSit / handleStand / handleLeave / handleBot / hostVacancy / 断线 / 回收：全部由 RoomCore 提供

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

  lowestPointsSeat(state) {
    const seated = this.seatedSeats(state);
    let best = seated[0] || 1;
    let bestPts = Infinity;
    for (const n of seated) {
      const pts = (state.hands?.[String(n)] || []).reduce((s, c) => s + unoCardPoints(c), 0);
      if (pts < bestPts) { bestPts = pts; best = n; }
    }
    return best;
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
    state.pendingDraw = 0;
    state.pendingDrawSource = 0;
    state.emptyDrawStreak = 0;
    state.unoPending = null;
    state.winner = 0;
    state.rematchBy = 0;
    state.eventGameId = "";
    state.perf = {};
    state.scoreboard = [];
    state.settledAt = 0;
    state.replay = null;
    state.lastAction = text;
    this.ctx.waitUntil(Promise.all([this.cancelTimer("bot"), this.cancelTimer("rematch")]).catch(() => {}));
  }

  // ===== 结束与结算 =====
  async finishGame(state, winnerSeat) {
    // 幂等保护：结算要读 D1 算分，期间会有别的消息进来。
    // 用实例内的同步标志挡住并发重复结算（否则同一局会被写入多条战绩）。
    if (this._settling) return;
    this._settling = true;

    const alreadyHasBoard = state.phase === PHASE.FINISHED && Array.isArray(state.scoreboard) && state.scoreboard.length > 0;
    state.phase = PHASE.FINISHED;
    state.winner = winnerSeat;
    state.unoPending = null;
    state.pendingDraw = 0;
    if (!state.finishedAt) state.finishedAt = Date.now();
    // 先落盘：DO 若在结算过程中被回收重启，也不会把已结束的局当成进行中
    await this.setState(state);

    try {
      let cur = await this.getState();
      if (!alreadyHasBoard) {
        // 综合评分（名次分 + 表现分），随结束广播一起下发。
        const scoreboard = await this.buildScoreboard(state, winnerSeat);
        cur = await this.getState();
        if (cur.phase !== PHASE.FINISHED || cur.finishedAt !== state.finishedAt) {
          this._settling = false;
          return;
        }
        cur.scoreboard = scoreboard;
        await this.setState(cur);

        this.broadcast({
          type: "finished",
          winner: winnerSeat,
          winnerName: this.seatName(cur, winnerSeat),
          scoreboard
        });
        this.broadcast({ type: "system", text: `${this.seatName(cur, winnerSeat)} 出完手牌，本局结束` });
        botFinishLine(this, cur, winnerSeat);
      }

      await this.recordResult(cur, winnerSeat);
      const after = await this.getState();
      if (after.phase === PHASE.FINISHED && after.finishedAt === state.finishedAt) {
        after.settledAt = Date.now();
        await this.setState(after);
      }
      await this.broadcastState(await this.getState());
    } catch (e) {
      // 结算异常时排一次 alarm 重试：alarm 会检查"已结束但结算表还没落盘"并补做，
      // 避免房间永久卡在 finished（DO 休眠后 setTimeout 不可靠，所以用 alarm）
      this._settling = false;
      try { await this.queueTimer("settle", Date.now() + 3000); } catch (e2) { /* 排不上就等下一条消息 */ }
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

    // 人机没有账号、不进榜，但必须一起参与名次与表现分计算，
    // 否则只剩真人时会出现"所有人都加分"或"所有人都减分"。
    const humans = players.filter((p) => p.pid && !isBotPid(p.pid));

    // 读真人座位的当前积分与已赛局数（新手期分变动更大）
    const ratingMap = new Map();
    const gamesMap = new Map();
    const botDayMap = new Map();
    const botGainMap = new Map();
    const botWeekMap = new Map();
    const db = this.env.DB;
    const hasBot = players.some((p) => isBotPid(p.pid));
    if (db && humans.length) {
      try {
        const ids = humans.map((p) => p.pid);
        const ph = ids.map(() => "?").join(",");
        const { results } = await db.prepare(
          `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
            WHERE game = 'uno' AND user_id IN (${ph})`
        ).bind(...ids).all();
        for (const r of results || []) {
          ratingMap.set(r.user_id, r.rating ?? BASE_RATING);
          gamesMap.set(r.user_id, gamesPlayed(r));
          botDayMap.set(r.user_id, r.bot_day || "");
          botGainMap.set(r.user_id, r.bot_gain || 0);
        }
      } catch (e) { /* 按初始分算 */ }
    }
    // 本周已入账的人机正分：用于周上限与递减收益
    if (db && hasBot && humans.length) {
      try {
        const ids = humans.map((p) => p.pid);
        const ph = ids.map(() => "?").join(",");
        const { results } = await db.prepare(
          `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
            WHERE game = 'uno' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
        ).bind(weekStartKey(), ...ids).all();
        for (const r of results || []) botWeekMap.set(r.user_id, Number(r.gain) || 0);
      } catch (e) { /* 读失败按本周 0 分算 */ }
    }

    const deltaBySeat = new Map();
    const displayBySeat = new Map();
    const beforeBySeat = new Map();
    const capBySeat = new Map();
    // 至少要有一个真人且非自定义房规；全人机或自定义房规不算排位分
    const rated = !this.isCustomRules(state) && humans.length >= 1 && standings.length >= 2;
    if (rated) {
      const botFlags = standings.map((s) => isBotPid(s.pid));
      const ratings = standings.map((s, i) => botFlags[i]
        ? botVirtualRating(botLevelAt(state, s.seat))
        : (ratingMap.get(s.pid) ?? BASE_RATING));
      const gameCounts = standings.map((s, i) => botFlags[i]
        ? BOT_VIRTUAL_GAMES
        : (gamesMap.get(s.pid) ?? 0));
      const deltas = unoDeltas({ ratings, games: gameCounts, standings });
      const settled = settleWithBots(deltas, botFlags, humans.length, standings.length);
      const applied = settled.applied;
      // 含人机的牌局再套每日加分上限（只限正分），真人之间不受影响
      if (botFlags.some(Boolean)) {
        const today = dayKey();
        standings.forEach((s, i) => {
          if (botFlags[i]) return;
          const c = capBotGain(applied[i] || 0, today, botDayMap.get(s.pid),
            botGainMap.get(s.pid), botWeekMap.get(s.pid) || 0);
          applied[i] = c.delta;
          settled.display[i] = c.delta;
          capBySeat.set(s.seat, c);
        });
      }
      standings.forEach((s, i) => {
        deltaBySeat.set(s.seat, applied[i] || 0);
        displayBySeat.set(s.seat, settled.display[i] || 0);
        if (!botFlags[i]) beforeBySeat.set(s.seat, ratings[i]);
      });
    }

    // 按名次排序后下发；uid 用于前端在最近对局里找到自己
    return standings
      .map((s) => {
        const bot = isBotPid(s.pid);
        const has = deltaBySeat.has(s.seat);
        const before = beforeBySeat.get(s.seat);
        const delta = bot ? (displayBySeat.get(s.seat) || 0) : (has ? deltaBySeat.get(s.seat) : 0);
        const cap = capBySeat.get(s.seat);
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
          isBot: bot,
          rated: !bot && has && rated,
          ratingBefore: before === undefined ? null : before,
          delta,
          capped: !!(cap && cap.capped),
          botDay: cap ? cap.day : "",
          botGain: cap ? cap.gain : 0,
          ratingAfter: before === undefined ? null : Math.max(RATING_FLOOR, before + delta)
        };
      })
      .sort((a, b) => a.rank - b.rank);
  }

  async recordResult(state, winnerSeat) {
    await this.settleResult(state, winnerSeat);
    await this.destroyBotsAfterSettle(state);
  }

  async settleResult(state, winnerSeat) {
    // T0 埋点：终局事件只在这里发（服务端权威结算点），不改任何判定
    this.emitGameEvent(state, "win", winnerSeat, {
      winner: winnerSeat,
      cardsLeft: Object.fromEntries(
        this.seatedSeats(state).map((n) => [n, (state.hands?.[String(n)] || []).length])
      )
    });
    const db = this.env.DB;
    if (!db) return;
    const seats = this.seatedSeats(state);
    if (seats.length === 0) return;

    await this.clearLive(state);
    // 趣味自定义房规：不计排位 Elo 与战绩（房内连胜榜仍照常更新）
    if (this.isCustomRules(state)) {
      this.recordSessionBoard(state, seats.map((n) => ({ seat: n, userId: state.seats[String(n)]?.pid || "", won: n === winnerSeat })));
      this.broadcast({ type: "system", text: "自定义房规对局：本局不计入排位积分" });
      return;
    }
    // 全是人机的对局：不计积分、不写战绩、不留对局记录
    const humanSeats = seats.filter((n) => {
      const s = state.seats[String(n)];
      return s && s.pid && !isBotPid(s.pid);
    });
    if (!humanSeats.length) return;
    const now = Date.now();
    const scoreboard = Array.isArray(state.scoreboard) ? state.scoreboard : [];
    const rowBySeat = new Map(scoreboard.map((r) => [r.seat, r]));
    // 入库前去掉仅结算内部使用的字段
    const publicScore = scoreboard.map(({ botDay, botGain, capped, ...r }) => r);
    const hasBot = scoreboard.some((r) => r.isBot)
      || seats.some((n) => isBotPid(state.seats[String(n)]?.pid || ""));

    const statements = [];
    for (const n of seats) {
      const seat = state.seats[String(n)];
      if (!seat || !seat.pid || isBotPid(seat.pid)) continue;
      const row = rowBySeat.get(n) || {};
      const d = row.delta || 0;
      const win = n === winnerSeat ? 1 : 0;
      const loss = n === winnerSeat ? 0 : 1;
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
           VALUES (?, 'uno', ?, ?, ?, 0, ?, ?, ?, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             rating = MAX(100, rating + ?),
             bot_day = CASE WHEN excluded.bot_day != '' THEN excluded.bot_day ELSE game_stats.bot_day END,
             bot_gain = CASE WHEN excluded.bot_day != '' THEN excluded.bot_gain ELSE game_stats.bot_gain END,
             updated_at = excluded.updated_at`
        ).bind(seat.pid, seat.name, win, loss, clampRating(BASE_RATING + d),
          row.botDay || "", row.botGain || 0, now, d)
      );
      // 人机局正分流水：用于本周累计与递减收益（输棋不写行）
      if (hasBot && d > 0) {
        statements.push(
          db.prepare(
            `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
             VALUES (?, 'uno', ?, ?, ?)
             ON CONFLICT(user_id, game, day) DO UPDATE SET
               gain = gain + excluded.gain,
               updated_at = excluded.updated_at`
          ).bind(seat.pid, dayKey(now), d, now)
        );
      }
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
        state.eventGameId || `${state.roomId}-${now}`,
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
        JSON.stringify(publicScore),
        state.replay ? JSON.stringify(state.replay) : "",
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
    // T2 周赛 / T1 成就：在 db.batch 落库之后执行
    this.noteSeasonScore(state, "wins", winnerSeat);
    const deficit = this.achStat(state).deficit;
    this.judgeSettle(state, this.seatedSeats(state).map((n) => ({
      seat: n,
      won: n === winnerSeat,
      quickMs: -1,
      deficit: deficit[String(n)] || 0,
      extra: n === winnerSeat && ((state.perf && state.perf[String(n)] && state.perf[String(n)].caught) || 0) > 0
        ? ["caught_uno_win"]
        : []
    })));
  }

  // ===== 房间回收：由 RoomCore 提供（alarm 会先清过期座位，再决定是否回收房间号）=====

  // 回放事件：只记录"发生了什么"，前端按顺序重放即可还原任意一步
  recordEvent(state, event) {
    if (state.replay && Array.isArray(state.replay.events)) state.replay.events.push(event);
    // T6：每个回放事件对应一个胜率时序点；ply = 回放事件序号，与回放页的步号一一对应
    const ply = state.replay && Array.isArray(state.replay.events) ? state.replay.events.length : 0;
    this.noteOdds(state, ply, this.oddsSnapshot(state));
  }

  // T6：本步局面快照（只读拷贝，不改任何判定）
  oddsSnapshot(state) {
    const seats = this.seatedSeats(state);
    return {
      seats: seats.slice(),
      deckCount: (state.deck || []).length,
      hands: seats.map((n) => {
        const hand = (state.hands && state.hands[String(n)]) || [];
        let key = 0;
        for (const c of hand) if (c && UNO_KEY_VALUES.has(c.v)) key++;
        return { seat: n, count: hand.length, key };
      })
    };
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

  // 剩 1 张才进入"可被抓"状态：摸牌 / 过牌后手牌数变了，必须同步，
  // 否则手牌已经不是 1 张的人仍然会被抓 UNO，白白罚摸 2 张并错记表现分。
  syncUnoPending(state) {
    const p = state.unoPending;
    if (!p) return;
    const hand = state.hands?.[String(p.seat)] || [];
    if (hand.length !== 1) state.unoPending = null;
  }

  markPressure(state, from, to, cards) {
    if (!to || to === from) return;
    const p = this.perfOf(state, from);
    if (!p.pressured.includes(to)) p.pressured.push(to);
    p.pressureCards += cards || 0;
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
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
      replay: null
    };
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

  // 过期座位清理：由 RoomCore.expireSeats() 提供（子类通过 onSeatsExpired 决定是否作废）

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
    this.bot.schedule(420);
  }

  // alarm 到点：重新读状态确认轮到电脑再行动（DO 休眠后到点仍会触发）
  async runBotTurn() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !isBot(state, state.turn)) return;
    await this.botTurn(state);
    // 摸到可出的牌时 bot 仍是当前回合，下一拍继续决策；轮到真人就停
    const after = await this.getState();
    if (after.phase === PHASE.PLAYING && isBot(after, after.turn)) this.kickBot();
  }

  async onTimer(t) {
    await this.runExclusive(() => {
      if (t.kind === "bot") return this.runBotTurn();
      if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
      if (t.kind === "settle") return this.retrySettle();
    });
  }

  // 电脑替对手同意重开：到点重新确认邀请还在、发起者还在座位上且其余仍是全电脑
  async autoAgreeRematch(p) {
    if (!p || !p.a) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.rematchBy !== p.a.player) return;
    // 发起者可能已经离席：人数不足就不能开局（否则会出现 0/1 人局）
    if (!this.isSeatOwner(st, p.a.player, p.a.pid)) return;
    if (!othersAllBots(st, p.a.player)) return;
    this.reseatBotsForNewGame(st);   // 上一局的电脑已销毁：先补全新的临时人机再判人数
    if (this.seatedSeats(st).length < 2) return;
    await this.beginGame(st);
    // 让新补上的这台全新电脑说一声
    const botSeat = firstBotSeat(st, p.a.player);
    if (botSeat) botRematchLine(this, st, botSeat);
  }

  // 结算重试：finishGame 抛异常后房间会停在 finished 且没有结算表，这里补做一次。
  // 只在 settledAt 还没写时重试，说明上一次失败在写结算表之前，recordResult 没执行过，不会重复写战绩。
  async retrySettle() {
    const state = await this.getState();
    if (state.phase !== PHASE.FINISHED || state.settledAt) return;
    const winner = Number(state.winner || 0);
    if (!winner) return;
    await this.finishGame(state, winner);
  }

  // 只用公开信息给 bot 记牌：弃牌堆 + 历史出牌 + 摸牌次数
  seenCounts(state) {
    const seen = { __count: (state.discard || []).length, r: 0, y: 0, g: 0, b: 0 };
    for (const c of state.discard || []) if (seen[c.c] !== undefined) seen[c.c]++;
    const evs = (state.replay && Array.isArray(state.replay.events)) ? state.replay.events : [];
    for (const ev of evs) {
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
    state.actSeq = (state.actSeq || 0) + 1;   // T0：电脑的一次行动也算一个动作序号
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
    if (Number(state.pendingDraw) > 0) {
      const top = state.discard[state.discard.length - 1] || null;
      const stackCard = hand.find((c) => c.v === "w4" || (c.v === "d2" && (!top || top.v !== "w4")));
      if (stackCard) {
        const pickColor = COLORS.reduce((best, c) =>
          hand.filter((x) => x.c === c).length > hand.filter((x) => x.c === best).length ? c : best, COLORS[0]);
        await this.botPlay(state, seat, stackCard, pickColor, bot.name);
        if (state.phase === PHASE.FINISHED) return;
      } else {
        await this.botDraw(state, seat, bot.name);
        if (state.phase === PHASE.FINISHED) return;
      }
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    const decision = ai().unoMove(view, bot.level, { seed: Date.now() + seat });
    if (decision.type === "play") {
      const card = hand.find((c) => c.i === decision.cardId);
      if (card) {
        await this.botPlay(state, seat, card, decision.color, bot.name);
        // 赢牌时 botPlay 已经走完结算并落盘；这里不能再用入口那份旧 state 回写，
        // 否则会把结算期间别人的离席 / 再来一局改动抹掉。
        if (state.phase === PHASE.FINISHED) return;
      } else {
        await this.botDraw(state, seat, bot.name);
        if (state.phase === PHASE.FINISHED) return;
      }
    } else if (decision.type === "pass") {
      state.hasDrawn = 0;
      if (state.unoPending) state.unoPending = null;
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction = `${bot.name} 选择过牌`;
      this.syncUnoPending(state);
      this.recordEvent(state, { t: "pass", seat, turn: state.turn });
      // T0 埋点：电脑过牌
      this.emitGameEvent(state, "move", seat, { kind: "pass", seat, turn: state.turn });
      this.broadcast({ type: "passed", seat });
    } else {
      await this.botDraw(state, seat, bot.name);
      if (state.phase === PHASE.FINISHED) return;
    }
    await this.setState(state);
    await this.broadcastState(state);
  }

  async botDraw(state, seat, botName) {
    if (Number(state.pendingDraw) > 0) {
      const penalty = Number(state.pendingDraw);
      const src = Number(state.pendingDrawSource) || 0;
      const got = this.drawCards(state, seat, penalty);
      state.pendingDraw = 0;
      state.pendingDrawSource = 0;
      state.hasDrawn = 0;
      this.perfOf(state, seat).forcedCards += got.length;
      if (src && src !== seat) this.markPressure(state, src, seat, got.length);
      if (state.unoPending) state.unoPending = null;
      this.syncUnoPending(state);
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction = `${botName} 认罚摸 ${got.length} 张并跳过`;
      this.recordEvent(state, { t: "draw", seat, card: got[0] ? { ...got[0] } : null, penalty: got.length, turn: state.turn, hasDrawn: false });
      this.emitGameEvent(state, "penalty", src || seat, { seat: src || seat, victim: seat, cards: got.length, by: "stack" });
      this.noteUnoHands(state);
      this.broadcast({ type: "drew", seat, playable: false, count: got.length });
      return;
    }
    const card = this.drawCards(state, seat, 1)[0];
    this.perfOf(state, seat).draws += 1;
    const top = state.discard[state.discard.length - 1];
    const playable = card && isPlayable(card, top, state.currentColor)
      && !(card.v === "w4" && (state.hands[String(seat)] || []).some((c) => c.c === state.currentColor));
    state.hasDrawn = playable ? seat : 0;
    state.emptyDrawStreak = card ? 0 : (Number(state.emptyDrawStreak) || 0) + 1;
    if (state.unoPending) state.unoPending = null;
    state.lastAction = card ? `${botName} 摸了一张牌` : `${botName} 无牌可摸`;
    this.syncUnoPending(state);
    if (!card && state.emptyDrawStreak >= this.seatedSeats(state).length) {
      state.lastAction = "牌堆与弃牌堆已耗尽，按手牌分最少结算";
      this.bot.clear();
      await this.finishGame(state, this.lowestPointsSeat(state));
      return;
    }
    if (!playable) {
      state.turn = this.nextSeat(state, seat, 1);
      state.lastAction += "，无法出牌，轮到下家";
    }
    this.recordEvent(state, {
      t: "draw", seat, card: card ? { ...card } : null,
      turn: state.turn, hasDrawn: state.hasDrawn === seat
    });
    // T0 埋点：电脑摸牌
    this.emitGameEvent(state, "move", seat, { kind: "draw", seat, playable: !!playable, turn: state.turn });
    this.noteUnoHands(state);   // T1：只统计手牌落后幅度，不改判定
    this.broadcast({ type: "drew", seat, playable: !!playable });
  }

  async botPlay(state, seat, card, color, botName) {
    const hand = state.hands[String(seat)] || [];
    const idx = hand.findIndex((c) => c.i === card.i);
    if (idx < 0) return;
    state.emptyDrawStreak = 0;
    state.currentColor = card.c === "w" ? (COLORS.includes(color) ? color : COLORS[0]) : card.c;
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
      // T0 埋点：电脑出完最后一张
      this.emitGameEvent(state, "move", seat, {
        kind: "play", seat, card: { c: card.c, v: card.v }, color: state.currentColor, win: true
      });
      if (card.v === "w4") this.emitGameEvent(state, "four", seat, { seat, victim: 0, color: state.currentColor });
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
      // T0 埋点：电脑自动喊 UNO
      this.emitGameEvent(state, "uno_call", seat, { seat, auto: true });
      this.broadcast({ type: "unoCalled", seat });
    }
    const effects = this.applyEffect(state, card, seat);
    // T0 埋点：出牌 / +4 / 罚摸
    this.emitGameEvent(state, "move", seat, {
      kind: "play", seat, card: { c: card.c, v: card.v }, color: state.currentColor,
      turn: state.turn, dir: state.direction
    });
    if (card.v === "w4") this.emitGameEvent(state, "four", seat, { seat, victim: effects.draws[0]?.seat || 0, color: state.currentColor });
    for (const d of effects.draws) {
      this.emitGameEvent(state, "penalty", seat, { seat, victim: d.seat, cards: (d.cards || []).length, by: card.v });
    }
    this.recordEvent(state, {
      t: "play", seat, card: { ...card }, color: state.currentColor,
      turn: state.turn, dir: state.direction,
      draws: effects.draws, skipped: effects.skipped
    });
    this.noteUnoHands(state);   // T1：只统计手牌落后幅度，不改判定
    this.broadcast({ type: "played", seat, card: { c: card.c, v: card.v },
      color: state.currentColor, effect: card.v });
  }

  // T1：本局手牌落后幅度（只增字段，供「逆转胜」判定；不改任何判定）
  noteUnoHands(state) {
    const seats = this.seatedSeats(state);
    if (seats.length < 2) return;
    const counts = seats.map((n) => (state.hands?.[String(n)] || []).length);
    const least = Math.min(...counts);
    seats.forEach((n, i) => this.noteDeficit(state, n, counts[i] - least));
  }

  buildSharedSnapshot(state) {
    const seatedLen = this.seatedSeats(state).length;
    const handCounts = {};
    for (const n of SEATS) {
      if (state.seats[String(n)]) handCounts[n] = (state.hands?.[String(n)] || []).length;
    }
    return {
      type: "state",
      phase: state.phase,
      players: this.getPlayerList(state),
      rematchBy: state.rematchBy || 0,
      turn: state.turn,
      direction: state.direction,
      currentColor: state.currentColor,
      top: state.discard[state.discard.length - 1] || null,
      deckCount: (state.deck || []).length,
      handCounts,
      unoPending: state.unoPending ? { seat: state.unoPending.seat, called: !!state.unoPending.called } : null,
      winner: state.winner,
      lastAction: state.lastAction || "",
      seatedCount: seatedLen,
      canStart: state.phase !== PHASE.PLAYING && (seatedLen >= 2 || (state.phase === PHASE.FINISHED && seatedLen + Object.keys(state.botLevels || {}).length >= 2)),
      maxSeats: MAX_SEATS,
      pendingDraw: Number(state.pendingDraw) || 0,
      rules: state.rules || this.defaultRules(),
      customRules: this.isCustomRules(state),
      sessionBoard: this.sessionBoardList(state),
      scoreboard: state.scoreboard || [],
      ...hostInfo(state),
      roomId: state.roomId
    };
  }

  snapshotFor(state, seat, shared = null) {
    const base = shared || this.buildSharedSnapshot(state);
    const hand = seat ? (state.hands?.[String(seat)] || []) : [];
    return {
      ...base,
      you: seat,              // 告诉每个连接自己坐在几号位
      hand,
      hasDrawn: state.hasDrawn === seat && seat !== 0
    };
  }

  sendStateTo(ws, state) {
    const a = ws.deserializeAttachment();
    const seat = a ? a.player : 0;
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat))); } catch (e) { /* 已断 */ }
  }

  // 把人数与阶段同步到 D1，供首页房间列表展示（15 秒节流）——由 RoomCore 提供

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    const shared = this.buildSharedSnapshot(state);
    let spectatorJson = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const seat = a ? a.player : 0;
      try {
        if (!seat) {
          if (spectatorJson === null) spectatorJson = JSON.stringify(this.snapshotFor(state, 0, shared));
          ws.send(spectatorJson);
        } else {
          ws.send(JSON.stringify(this.snapshotFor(state, seat, shared)));
        }
      } catch (e) { /* 已断 */ }
    }
    await this.syncRoomRow(state);
  }

  // broadcast / err / 状态存取 / 座位工具 / 在局标记 / 快捷发言：全部由 RoomCore 提供
}

// ===== 牌堆与规则 =====
function buildDeck(decks = 1) {
  const cards = [];
  let n = 0;
  const push = (c, v, times) => {
    for (let i = 0; i < times; i++) cards.push({ i: "c" + n++, c, v });
  };
  for (let copy = 0; copy < Math.max(1, decks); copy++) {
    for (const c of COLORS) {
      push(c, "0", 1);
      for (let d = 1; d <= 9; d++) push(c, String(d), 2);
      push(c, "skip", 2);
      push(c, "rev", 2);
      push(c, "d2", 2);
    }
    push("w", "wild", 4);
    push("w", "w4", 4);
  }
  return cards; // 单副 108 张；大房间超过 90 张起手牌时自动双副 216 张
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
