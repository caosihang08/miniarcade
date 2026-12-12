// Durable Object：一个实例 = 一间「老北京飞行棋」房间
// 规则与传统飞行棋一致，只做形式替换：飞机→大一大二大三四大运小人，
// 远途飞行→大运重卡直达，终点→地道。骰子、走子、吃子、积分全部服务端权威。
import { RoomCore } from "./room-core.js";
import {
  TRACK, STARTS, ENTRIES, LANES, BASES, CENTER, TRUCK_CELLS, FACTIONS,
  stepPiece, coordFor, sameCell, clonePos, progressOf, boardInfo
} from "./ludo-rules.js";
import {
  ludoDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain, dayKey, weekStartKey
} from "./rating.js";
import { rollD6 } from "./rng.js";
import { hostInfo } from "./room-host.js";
import { CAPTURES_IN_GAME } from "./achievements.js";
import {
  ai, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";

const MAX_SEATS = 4;
const SEATS = [1, 2, 3, 4];
const MAX_SIX_STREAK = 3;   // 连掷三个 6，本回合作废（传统飞行棋规则）
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class LudoRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // RoomCore 需要的静态配置
  cfg() {
    return { game: "ludo", seats: SEATS, maxPlayers: MAX_SEATS, graceMs: GRACE_MS };
  }

  // 座位被释放时清掉该座位的棋子（避免棋盘上留下无人认领的大运）
  onSeatVacated(state, seat) {
    if (state.pieces) delete state.pieces[String(seat)];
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

  async afterConnect({ server, state, player, name, roomId }) {
    try {
      server.send(JSON.stringify({
        type: "welcome",
        player,
        roomId,
        phase: state.phase,
        factions: state.factions || {},
        pieces: state.pieces || {},
        players: this.getPlayerList(state),
        ...hostInfo(state)
      }));
    } catch (e) { /* 忽略 */ }
    this.sendStateTo(server, state);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
  }

  // 终局后也锁定座位：否则换座会重排阵营，而棋子还停在终局位置，颜色会错位
  seatLocked(state) {
    return state.phase === PHASE.PLAYING || state.phase === PHASE.FINISHED;
  }

  // 座位变动后重排阵营（只在等待开局时排，开局与终局都锁定）；进房时如果已有阵营就不重排
  afterSeatChange(state, info = {}) {
    if (state.phase !== PHASE.WAITING) return;
    if (info.kind === "connect" && info.player && state.factions[String(info.player)] !== undefined) return;
    this.assignFactions(state);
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
    if (this.tryFastPong(ws, message)) return;
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a) return;
    await this.runExclusive(() => this.dispatchMessage(ws, a, data));
  }

  async dispatchMessage(ws, a, data) {
    const state = await this.getState();
    const expired = await this.settleExpiredSeats(state);
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "start": await this.handleStart(ws, a, state); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "rematchAccept": await this.handleRematchAccept(ws, a, state); break;
      case "rematchDecline": await this.handleRematchDecline(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "roll": await this.handleRoll(ws, a, state); break;
      case "move": await this.handleMove(ws, a, state, data); break;
      case "pass": await this.handlePass(ws, a, state); break;
      case "say": await this.handleSay(ws, a, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
    }
  }

  // ===== 电脑座位 / 断线 / 座位 / 房主 / 解散 / 回收：全部由 RoomCore 提供 =====

  // ===== 开局 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    const seats = this.seatedSeats(state);
    if (seats.length < 2) return this.err(ws, "至少两人到齐才能开始");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");

    await this.beginGame(state, a);
  }

  async beginGame(state, a) {
    const wasFinished = state.phase === PHASE.FINISHED;
    const by = state.rematchBy;
    const prevGameId = state.eventGameId || "";
    this.reseatBotsForNewGame(state);   // 上一局的电脑已销毁：这里补一台全新的临时人机
    const seats = this.seatedSeats(state);
    state.rematchBy = 0;
    state.phase = PHASE.PLAYING;
    this.beginEventStream(state);
    state.turn = seats[0];
    state.dice = 0;
    state.needPass = false;
    state.sixStreak = 0;
    state.winner = 0;
    state.ranks = [];
    state.scoreboard = [];
    state.lastAction = "对局开始，掷出 6 才能派大运出发";
    state.startedAt = Date.now();
    state.finishedAt = 0;
    state.turnSeq = 0;
    // T0 埋点：重开属于新一局的事件，seq 从 0 起
    if (wasFinished) this.emitGameEvent(state, "rematch", by, { by, prevGameId });
    state.homeShow = [];
    state.pieces = {};
    state.factions = {};
    seats.forEach((seat, idx) => {
      state.factions[String(seat)] = idx;
      state.pieces[String(seat)] = [0, 1, 2, 3].map((i) => ({ z: "base", i }));
    });
    state.history = [];
    state.replay = {
      v: 1,
      initial: {
        seats: seats.map((s) => ({ seat: s, name: state.seats[String(s)].name, faction: state.factions[String(s)] })),
        pieces: JSON.parse(JSON.stringify(state.pieces)),
        startedAt: state.startedAt
      },
      events: []
    };
    // T6：开局局面（ply=0）；棋子与阵营已排好，快照只读不改判定
    this.noteOdds(state, 0, this.oddsSnapshot(state));

    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcast({ type: "system", text: "对局开始，掷出 6 派大运出发" });
    botGreeting(this, state);
    this.kickBot();
  }

  // ===== 再来一局：电脑自动同意，真人按邀请/同意走 =====
  async handleRematch(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能邀请重开");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "本局还没结束");
    if (state.seats[String(a.player)]?.pid !== a.pid) return this.err(ws, "座位已失效");
    if (state.rematchBy && state.rematchBy !== a.player) return this.err(ws, "已经有人在邀请了");

    state.rematchBy = a.player;
    await this.setState(state);
    this.broadcast({
      type: "rematchRequested", by: a.player, name: a.name,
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
    if (state.seats[String(a.player)]?.pid !== a.pid) return this.err(ws, "座位已失效");
    await this.beginGame(state, a);
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRematchDecline(ws, a, state) {
    if (a.player === 0) return;
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.rematchBy || state.rematchBy === a.player) return;
    state.rematchBy = 0;
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", text: "对方拒绝了重开邀请" });
  }

  // ===== 掷骰：服务端权威 =====
  // T0：本局事件的 seq 用回合序号（turnSeq）
  eventSeq(state) {
    return Number(state.turnSeq) || 0;
  }

  async handleRoll(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    if (a.player === 0 || a.player !== state.turn) return this.err(ws, "还没轮到你掷骰");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (state.dice) return this.err(ws, "请先走棋或过牌");

    const value = rollD6();
    state.dice = value;
    state.sixStreak = value === 6 ? (state.sixStreak || 0) + 1 : 0;
    state.lastAction = `${this.seatName(state, a.player)} 掷出 ${value}`;
    this.recordEvent(state, { t: "roll", seat: a.player, value });
    // T0 埋点：掷出 6（带连掷序号，同一回合连掷多个 6 也能互相区分）
    if (value === 6) {
      this.emitGameEvent(state, "six", a.player, { seat: a.player, value, streak: state.sixStreak });
      // T1：连掷三个 6 是服务端已判定的事实 → 解锁「骰神附体」（正向措辞，回合作废不影响解锁）
      if (state.sixStreak >= MAX_SIX_STREAK) this.unlockForSeat(state, a.player, ["six_streak_3"]);
    }

    // 连掷三个 6：本次点数作废并交出回合，避免无限连掷
    if (value === 6 && state.sixStreak >= MAX_SIX_STREAK) {
      state.dice = 0;
      state.needPass = false;
      state.sixStreak = 0;
      state.lastAction = `${this.seatName(state, a.player)} 连掷三个 6，回合作废`;
      this.recordEvent(state, { t: "burn", seat: a.player });
      this.advanceTurn(state, a.player);
      this.broadcast({ type: "rolled", seat: a.player, value, needPass: false, burned: true });
      this.broadcast({ type: "system", text: `${this.seatName(state, a.player)} 连掷三个 6，回合作废` });
      await this.broadcastState(state);
      await this.setState(state);
      this.kickBot();
      return;
    }

    const moves = this.legalMoves(state, a.player, value);
    state.needPass = moves.length === 0;

    this.broadcast({ type: "rolled", seat: a.player, value, needPass: state.needPass });
    this.broadcast({ type: "system", text: `${this.seatName(state, a.player)} 掷出 ${value}` });
    await this.broadcastState(state);
    await this.setState(state);
    this.kickBot();
  }

  legalMoves(state, seat, value) {
    const faction = state.factions[String(seat)];
    const list = state.pieces[String(seat)] || [];
    const out = [];
    list.forEach((p, idx) => {
      if (!p || p.z === "home") return;
      if (p.z === "base") { if (value === 6) out.push(idx); return; }
      out.push(idx);
    });
    return out;
  }

  // 记录"刚进地道"的棋子：同一回合可能连进多枚，用数组全部保留，换手后由前端按 seq 收回
  addHomeShow(state, seat, piece) {
    const list = Array.isArray(state.homeShow) ? state.homeShow.slice() : [];
    list.push({ seat, piece, seq: state.turnSeq || 0 });
    state.homeShow = list.slice(-8);
  }

  // ===== 走棋 =====
  async handleMove(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    if (a.player === 0 || a.player !== state.turn) return this.err(ws, "还没轮到你走棋");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.dice) return this.err(ws, "请先掷骰");
    const idx = Number(data && data.piece);
    if (!this.legalMoves(state, a.player, state.dice).includes(idx)) {
      return this.err(ws, "这枚大运现在不能走");
    }

    const seat = a.player;
    const faction = state.factions[String(seat)];
    const pieces = state.pieces[String(seat)];
    const from = clonePos(pieces[idx]);
    const walked = from.z === "base" ? null : stepPiece(from, faction, state.dice);
    // 掷 6 出动：先停在校门口（不在外圈航路上，谁也吃不到），下一次掷骰才上路
    const to = walked ? walked.pos : { z: "gate", i: 0 };
    const effects = walked ? walked.events : [{ t: "takeoff", seat, faction }];

    pieces[idx] = to;
    this.recordEvent(state, {
      t: from.z === "base" ? "takeoff" : "move", seat, piece: idx,
      from, to, steps: state.dice, effects
    });
    // T0 埋点：走棋与大运重卡直达
    this.emitGameEvent(state, "move", seat, {
      seat, piece: idx, from, to, steps: state.dice, takeoff: from.z === "base"
    });
    if ((effects || []).some((e) => e && e.t === "truck")) {
      this.emitGameEvent(state, "truck", seat, { seat, piece: idx, from, to });
    }
    this.broadcast({ type: "moved", seat, piece: idx, from, to, steps: state.dice, effects });

    // 吃子：踩到对方大运，对方回营，己方再来一次
    // 校门口不在外圈上，停在那里的大运天然吃不到
    let captured = false;
    if (to.z === "track") {
      for (const other of this.seatedSeats(state)) {
        if (other === seat) continue;
        (state.pieces[String(other)] || []).forEach((op, oi) => {
          if (!op || op.z !== "track" || op.i !== to.i) return;
          state.pieces[String(other)][oi] = { z: "base", i: oi };
          captured = true;
          this.recordEvent(state, { t: "capture", by: seat, victim: other, piece: oi, at: to.i });
          // T0 埋点：吃子（每个被吃棋子一条，victim/piece/at 保证同回合多条不互相吞掉）
          this.emitGameEvent(state, "capture", seat, { by: seat, victim: other, piece: oi, at: to.i });
          this.noteLudoCapture(state, seat, other);   // T1：只做统计与解锁，不改判定
          this.noteSeasonScore(state, "captures", seat, 1);   // T2：吃子数只在服务端判定点记分
          this.broadcast({ type: "captured", by: seat, victim: other, piece: oi });
        });
      }
    }

    // 只有真正停在 home 才算抵达；点位超出会回弹到归家道，不能播报"进地道"
    const homeCount = pieces.filter((p) => p && p.z === "home").length;
    if (to.z === "home") {
      this.addHomeShow(state, seat, idx);
      // T0 埋点：进地道
      this.emitGameEvent(state, "home", seat, { seat, piece: idx, home: homeCount, total: pieces.length });
      // T1：进地道是服务端已判定的事实 → 解锁「初进地道」
      this.unlockForSeat(state, seat, ["first_home"]);
      this.broadcast({ type: "arrived", seat, piece: idx, home: homeCount, total: pieces.length });
    }
    this.noteLudoProgress(state);   // T1：只统计进度落后幅度，不改判定

    const done = pieces.every((p) => p && p.z === "home");
    state.dice = 0;
    state.needPass = false;
    // 一回合里连续掷 6 可能接连进两三枚，战报要能说明"这步进了几号、到第几枚"
    const bits = [];
    if (to.z === "home") bits.push(`大运进地道（${homeCount}/${pieces.length}）`);
    if (captured) bits.push("逮住对手");
    if (state.sixStreak > 0) bits.push("掷出 6");
    state.lastAction = bits.length
      ? `${this.seatName(state, seat)} ${bits.join("，")}${captured || state.sixStreak > 0 ? "，再来一次" : ""}`
      : `${this.seatName(state, seat)} 前进一步`;

    if (done) { await this.finishGame(state, seat); return; }

    // 掷 6 / 吃子 → 再来一次
    if (state.sixStreak > 0 || captured) {
      await this.broadcastState(state);
      await this.setState(state);
      this.kickBot();
      return;
    }
    this.advanceTurn(state, seat);
    await this.broadcastState(state);
    await this.setState(state);
    this.kickBot();
  }

  async handlePass(ws, a, state) {
    if (state.phase !== PHASE.PLAYING || a.player !== state.turn) return this.err(ws, "还没轮到你");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.needPass) return this.err(ws, "现在有棋可走，不能过牌");
    this.recordEvent(state, { t: "pass", seat: a.player, value: state.dice });
    state.dice = 0;
    state.needPass = false;
    state.lastAction = `${this.seatName(state, a.player)} 无棋可走，过牌`;
    this.advanceTurn(state, a.player);
    await this.broadcastState(state);
    await this.setState(state);
    this.kickBot();
  }

  // ===== 局内快捷发言：由 RoomCore 提供（白名单 + 防刷屏）=====

  // 未开局时按座位顺序重排阵营；补电脑/换座后调用，避免颜色与座位对不上
  assignFactions(state) {
    const order = this.seatedSeats(state);
    state.factions = {};
    order.forEach((seat, idx) => { state.factions[String(seat)] = idx; });
  }

  advanceTurn(state, from) {
    const seats = this.seatedSeats(state);
    if (!seats.length) return;
    const at = seats.indexOf(from);
    state.turn = seats[(at + 1) % seats.length];
    state.sixStreak = 0;
    // 每次换手算一个"回合"，地道里的展示棋靠它判断何时收回营地
    state.turnSeq = (state.turnSeq || 0) + 1;
  }

  // ===== 终局与结算 =====
  async finishGame(state, winnerSeat) {
    if (state.phase === PHASE.FINISHED || this._settling) return;      // 幂等：并发消息不重复结算
    this._settling = true;
    try {
    state.phase = PHASE.FINISHED;
    state.winner = winnerSeat;
    state.finishedAt = Date.now();
    await this.setState(state);

    const seats = this.seatedSeats(state);
    const score = (seat) => (state.pieces[String(seat)] || [])
      .reduce((sum, p) => sum + progressOf(p, state.factions[String(seat)]), 0);
    const rest = seats.filter((s) => s !== winnerSeat).sort((x, y) => score(y) - score(x));
    const order = [winnerSeat, ...rest];
    state.ranks = order;

    // 人机没有账号、不进榜，但必须一起参与名次计算：
    // 人机用固定虚拟分（按难度），只有真人才会落库；全人机对局不算分。
    const botFlags = order.map((seat) => isBotPid(state.seats[String(seat)]?.pid || ""));
    const humans = order.filter((_, i) => !botFlags[i]);
    const ratings = [];
    const games = [];
    const botDays = [];
    const botGains = [];
    for (let i = 0; i < order.length; i++) {
      if (botFlags[i]) {
        ratings.push(botVirtualRating(botLevelAt(state, order[i])));
        games.push(BOT_VIRTUAL_GAMES);
        botDays.push("");
        botGains.push(0);
        continue;
      }
      const pid = state.seats[String(order[i])]?.pid || "";
      try {
        const row = await this.env.DB.prepare(
          "SELECT rating, wins, losses, draws, bot_day, bot_gain FROM game_stats WHERE game = 'ludo' AND user_id = ?"
        ).bind(pid).first();
        ratings.push(row?.rating ?? BASE_RATING);
        games.push(gamesPlayed(row));
        botDays.push(row?.bot_day || "");
        botGains.push(row?.bot_gain || 0);
      } catch (e) {
        ratings.push(BASE_RATING);
        games.push(0);
        botDays.push("");
        botGains.push(0);
      }
    }
    const ranks = order.map((_, i) => i + 1);
    const rated = humans.length >= 1 && order.length >= 2;
    const applied = [];
    const display = [];
    const capped = [];
    if (rated) {
      const deltas = ludoDeltas({ ratings, games, ranks });
      const settled = settleWithBots(deltas, botFlags, humans.length, order.length);
      applied.push(...settled.applied);
      display.push(...settled.display);
    } else {
      applied.push(...new Array(order.length).fill(0));
      display.push(...new Array(order.length).fill(0));
    }
    // 含人机的牌局再套每日 / 每周加分上限（只限正分）
    const hasBot = botFlags.some(Boolean);
    const botWeekGains = new Map();
    if (hasBot && humans.length) {
      try {
        const ids = order
          .filter((_, i) => !botFlags[i])
          .map((n) => state.seats[String(n)]?.pid || "")
          .filter(Boolean);
        const ph = ids.map(() => "?").join(",");
        const { results } = await this.env.DB.prepare(
          `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
            WHERE game = 'ludo' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
        ).bind(weekStartKey(), ...ids).all();
        for (const r of results || []) botWeekGains.set(r.user_id, Number(r.gain) || 0);
      } catch (e) { /* 读失败按本周 0 分算，不影响结算 */ }
    }
    const today = dayKey();
    for (let i = 0; i < order.length; i++) {
      if (botFlags[i] || !hasBot) { capped.push(false); continue; }
      const pid = state.seats[String(order[i])]?.pid || "";
      const c = capBotGain(applied[i] || 0, today, botDays[i], botGains[i],
        botWeekGains.get(pid) || 0);
      applied[i] = c.delta;
      display[i] = c.delta;
      botDays[i] = c.day;
      botGains[i] = c.gain;
      capped.push(c.capped);
    }

    state.scoreboard = order.map((seat, i) => ({
      seat,
      name: state.seats[String(seat)]?.name || "玩家",
      uid: botFlags[i] ? "" : (state.seats[String(seat)]?.uid || ""),
      rank: i + 1,
      isBot: botFlags[i],
      rated: rated && !botFlags[i],
      delta: display[i] || 0,
      capped: !!capped[i],
      botDay: botDays[i] || "",
      botGain: botGains[i] || 0,
      done: i === 0
    }));

    const fresh = await this.getState();
    const target = fresh.phase === PHASE.FINISHED ? fresh : state;
    target.ranks = order;
    target.scoreboard = state.scoreboard;
    this.recordEvent(target, { t: "win", seat: winnerSeat });
    botFinishLine(this, target, winnerSeat);
    await this.setState(target);
    this.broadcast({ type: "finished", winner: winnerSeat, scoreboard: target.scoreboard });
    this.broadcast({ type: "system", text: `${this.seatName(target, winnerSeat)} 全员进地道，本局结束` });
    await this.recordResult(target, winnerSeat);
    await this.broadcastState(target);
    } finally {
      this._settling = false;
    }
  }

  async recordResult(state, winnerSeat) {
    try {
      await this.settleResult(state, winnerSeat);
    } finally {
      await this.destroyBotsAfterSettle(state);
    }
  }

  async settleResult(state, winnerSeat) {
    // T0 埋点：终局事件只在这里发（服务端权威结算点），不改任何判定
    this.emitGameEvent(state, "win", winnerSeat, { winner: winnerSeat, ranks: state.ranks || [] });
    const db = this.env.DB;
    if (!db) return;
    const seats = this.seatedSeats(state);
    if (!seats.length) return;
    await this.clearLive(state);
    // 全是人机的对局：不计积分、不写战绩、不留对局记录
    const humanSeats = seats.filter((n) => {
      const s = state.seats[String(n)];
      return s && s.pid && !isBotPid(s.pid);
    });
    if (!humanSeats.length) return;
    const now = Date.now();
    const scoreboard = state.scoreboard || [];
    const rowBySeat = new Map(scoreboard.map((r) => [r.seat, r]));
    // 入库前去掉仅结算内部使用的字段
    const publicScore = scoreboard.map(({ botDay, botGain, capped, ...r }) => r);
    const hasBot = scoreboard.some((r) => r.isBot)
      || seats.some((n) => isBotPid(state.seats[String(n)]?.pid || ""));
    const statements = [];
    for (const seat of seats) {
      const s = state.seats[String(seat)];
      if (!s || !s.pid || isBotPid(s.pid)) continue;
      const row = rowBySeat.get(seat) || {};
      const d = row.delta || 0;
      const win = seat === winnerSeat ? 1 : 0;
      statements.push(db.prepare(
        `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
         VALUES (?, 'ludo', ?, ?, ?, 0, ?, ?, ?, ?)
         ON CONFLICT(user_id, game) DO UPDATE SET
           name = excluded.name,
           wins = wins + excluded.wins,
           losses = losses + excluded.losses,
           rating = MAX(100, rating + ?),
           bot_day = excluded.bot_day,
           bot_gain = excluded.bot_gain,
           updated_at = excluded.updated_at`
      ).bind(s.pid, s.name, win, win ? 0 : 1, clampRating(BASE_RATING + d),
        row.botDay || "", row.botGain || 0, now, d));
      // 人机局正分流水：用于本周累计与递减收益（输棋不写行）
      if (hasBot && d > 0) {
        statements.push(db.prepare(
          `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
           VALUES (?, 'ludo', ?, ?, ?)
           ON CONFLICT(user_id, game, day) DO UPDATE SET
             gain = gain + excluded.gain,
             updated_at = excluded.updated_at`
        ).bind(s.pid, dayKey(now), d, now));
      }
    }
    const participants = seats.map((n) => state.seats[String(n)].pid)
      .filter((pid) => pid && !isBotPid(pid));
    statements.push(db.prepare(
      `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                          black_name, white_name, winner, reason,
                          move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
       VALUES (?, ?, 'ludo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      state.eventGameId || `${state.roomId}-${now}`, state.roomId,
      state.seats["1"]?.pid && !isBotPid(state.seats["1"].pid) ? state.seats["1"].pid : null,
      state.seats["2"]?.pid && !isBotPid(state.seats["2"].pid) ? state.seats["2"].pid : null,
      state.seats["1"]?.name || "", state.seats["2"]?.name || "",
      winnerSeat, "didao",
      (state.history || []).length,
      Math.max(0, now - (state.startedAt || now)),
      JSON.stringify(state.history || []),
      JSON.stringify(participants),
      JSON.stringify(publicScore),
      state.replay ? JSON.stringify(state.replay) : "",
      now
    ));
    try { await db.batch(statements); }
    catch (e) { this.broadcast({ type: "leaderboardStale" }); return; }
    this.broadcast({ type: "leaderboardUpdated" });
    // T1 成就：在 db.batch 落库之后执行
    const ach = this.achStat(state);
    const victims = ach.victims || {};
    this.judgeSettle(state, this.seatedSeats(state).map((n) => ({
      seat: n,
      won: n === winnerSeat,
      quickMs: -1,
      deficit: ach.deficit[String(n)] || 0,
      extra: n === winnerSeat && !victims[String(n)] ? ["ludo_untouchable"] : []
    })));
  }

  // ===== 座位 / 房主 / 解散 / 回收：全部由 RoomCore 提供 =====

  abortGame(state, text) {
    state.phase = PHASE.WAITING;
    state.pieces = {};
    state.dice = 0;
    state.needPass = false;
    state.turnSeq = 0;
    state.homeShow = [];
    state.winner = 0;
    state.scoreboard = [];
    state.replay = null;
    state.lastAction = text;
  }

  // ===== 工具 =====
  recordEvent(state, event) {
    state.history = state.history || [];
    state.history.push(event);
    if (state.replay && Array.isArray(state.replay.events)) state.replay.events.push(event);
    // T6：每个回放事件对应一个胜率时序点；ply = 回放事件序号，与回放页的步号一一对应
    this.noteOdds(state, state.history.length, this.oddsSnapshot(state));
  }

  // T6：本步局面快照（只读拷贝，不改任何判定）
  oddsSnapshot(state) {
    const seats = this.seatedSeats(state);
    return {
      seats: seats.slice(),
      sides: seats.map((n) => ({
        seat: n,
        faction: Number(state.factions && state.factions[String(n)]) || 0,
        pieces: ((state.pieces && state.pieces[String(n)]) || [])
          .map((p) => (p ? { z: p.z, i: p.i === undefined ? 0 : p.i } : null))
      }))
    };
  }

  // ===== T1 成就统计（只增字段，不参与任何判定） =====
  // 吃子：解锁「初次逮住」，本局吃满 3 次解锁「三连逮」，并记下被吃的一方（供「全程无伤」判定）
  noteLudoCapture(state, by, victim) {
    const ach = this.achStat(state);
    const captures = ach.captures || (ach.captures = {});
    const key = String(by);
    captures[key] = (captures[key] || 0) + 1;
    const victims = ach.victims || (ach.victims = {});
    victims[String(victim)] = true;
    this.unlockForSeat(state, by, captures[key] >= CAPTURES_IN_GAME
      ? ["first_capture", "capture_3_in_game"]
      : ["first_capture"]);
  }

  // 进度落后幅度：各座位大运进度之和，与当前领先者相差多少（供「逆转胜」判定）
  noteLudoProgress(state) {
    const seats = this.seatedSeats(state);
    if (seats.length < 2) return;
    const sums = seats.map((n) => (state.pieces?.[String(n)] || [])
      .reduce((sum, p) => sum + progressOf(p, state.factions?.[String(n)]), 0));
    const best = Math.max(...sums);
    seats.forEach((n, i) => this.noteDeficit(state, n, best - sums[i]));
  }

  // ===== 人机：骰子仍由服务端生成，bot 只选棋子 =====
  kickBot() {
    this.bot.schedule(380);
  }

  // alarm 到点：重新读状态确认轮到电脑再行动（DO 休眠后到点仍会触发）
  async runBotTurn() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !isBot(state, state.turn)) return;
    await this.botTurn(state);
    const after = await this.getState();
    // 掷 6 / 吃子会保留回合，继续让 bot 走；轮到真人就停
    if (after.phase === PHASE.PLAYING && isBot(after, after.turn)) this.kickBot();
  }

  async onTimer(t) {
    await this.runExclusive(() => {
      if (t.kind === "bot") return this.runBotTurn();
      if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
    });
  }

  // 电脑替对手同意重开：到点重新确认邀请还在、发起者还在座位上
  async autoAgreeRematch(p) {
    if (!p || !p.a) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.rematchBy !== p.a.player) return;
    // 发起者可能已经离席：人数不足就不能开局（否则会出现 0/1 人局）
    if (!this.isSeatOwner(st, p.a.player, p.a.pid)) return;
    this.reseatBotsForNewGame(st);   // 上一局的电脑已销毁：先补全新的临时人机再判人数
    if (this.seatedSeats(st).length < 2) return;
    await this.beginGame(st, p.a);
    // 让新补上的这台全新电脑说一声
    const botSeat = firstBotSeat(st, p.a.player);
    if (botSeat) botRematchLine(this, st, botSeat);
  }

  moveSummary(state, seat, idx) {
    const faction = state.factions[String(seat)];
    const pieces = state.pieces[String(seat)] || [];
    const from = clonePos(pieces[idx]);
    const walked = from.z === "base" ? null : stepPiece(from, faction, state.dice);
    const to = walked ? walked.pos : { z: "gate", i: 0 };
    const events = walked ? walked.events : [{ t: "takeoff" }];
    // 吃子价值按被吃棋子的进度算；风险按"对手掷出确切点数的概率"算（每个点数 1/6）
    let capture = 0, captureValue = 0, risk = 0, threatValue = 0;
    if (to.z === "track") {
      for (const other of this.seatedSeats(state)) {
        if (other === seat) continue;
        const of = state.factions[String(other)];
        for (const op of state.pieces[String(other)] || []) {
          if (!op) continue;
          if (op.z === "track") {
            if (op.i === to.i) {
              capture++;
              captureValue += progressOf(op, of);
            }
            const dist = (to.i - op.i + 52) % 52;
            if (dist >= 1 && dist <= 6) risk += 1 / 6;
            const ahead = (op.i - to.i + 52) % 52;
            if (ahead >= 1 && ahead <= 6) threatValue += progressOf(op, of) / 6;
          } else if (op.z === "gate") {
            // 对手停在校门口：任意点数都能上路，落点覆盖它的起飞点起 6 格
            const dist = (to.i - STARTS[of] + 52) % 52;
            if (dist >= 0 && dist <= 5) risk += 1 / 6;
          }
        }
      }
      if (risk > 1) risk = 1;
    }
    return {
      idx, to, from, events,
      takeoff: from.z === "base",
      home: to.z === "home",
      lane: to.z === "lane",
      bounce: events.some((e) => e.t === "bounce"),
      entersLane: to.z === "lane" && from.z !== "lane",
      jump: events.some((e) => e.t === "jump"),
      truck: events.some((e) => e.t === "truck"),
      capture, captureValue, risk, threatValue,
      loss: progressOf(to, faction),
      progress: progressOf(to, faction) - progressOf(from, faction)
    };
  }

  async botTurn(state) {
    const seat = state.turn;
    const bot = state.bots[String(seat)];
    if (!bot) return;
    if (!state.dice) {
      const value = rollD6();
      state.dice = value;
      state.sixStreak = value === 6 ? (state.sixStreak || 0) + 1 : 0;
      state.lastAction = `${bot.name} 掷出 ${value}`;
      this.recordEvent(state, { t: "roll", seat, value });
      // T0 埋点：电脑掷出 6
      if (value === 6) {
        this.emitGameEvent(state, "six", seat, { seat, value, streak: state.sixStreak });
        if (state.sixStreak >= MAX_SIX_STREAK) this.unlockForSeat(state, seat, ["six_streak_3"]);
      }
      if (value === 6 && state.sixStreak >= MAX_SIX_STREAK) {
        state.dice = 0;
        state.needPass = false;
        state.sixStreak = 0;
        state.lastAction = `${bot.name} 连掷三个 6，回合作废`;
        this.recordEvent(state, { t: "burn", seat });
        this.advanceTurn(state, seat);
        await this.setState(state);
        this.broadcast({ type: "rolled", seat, value, needPass: false, burned: true });
        this.broadcast({ type: "system", text: `${bot.name} 连掷三个 6，回合作废` });
        await this.broadcastState(state);
        return;
      }
      const moves = this.legalMoves(state, seat, value);
      state.needPass = moves.length === 0;
      await this.setState(state);
      this.broadcast({ type: "rolled", seat, value, needPass: state.needPass });
      this.broadcast({ type: "system", text: `${bot.name} 掷出 ${value}` });
      await this.broadcastState(state);
      return;
    }
    if (state.needPass) {
      this.recordEvent(state, { t: "pass", seat, value: state.dice });
      state.dice = 0; state.needPass = false;
      state.lastAction = `${bot.name} 无棋可走，过牌`;
      this.advanceTurn(state, seat);
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    const choices = this.legalMoves(state, seat, state.dice)
      .map((idx) => this.moveSummary(state, seat, idx));
    const opponents = this.seatedSeats(state).filter((n) => n !== seat).map((n) => {
      const list = state.pieces[String(n)] || [];
      return {
        seat: n,
        progress: list.reduce((sum, p) => sum + progressOf(p, state.factions[String(n)]), 0),
        home: list.filter((p) => p && p.z === "home").length
      };
    });
    const idx = ai().ludoMove({ moves: choices, opponents }, bot.level, { seed: Date.now() + seat });
    const pick = choices.find((m) => m.idx === idx) || choices[0];
    if (!pick) return;
    await this.botMove(state, seat, pick, bot.name);
  }

  async botMove(state, seat, pick, botName) {
    const faction = state.factions[String(seat)];
    const pieces = state.pieces[String(seat)];
    const idx = pick.idx;
    pieces[idx] = pick.to;
    this.recordEvent(state, {
      t: pick.takeoff ? "takeoff" : "move", seat, piece: idx,
      from: pick.from, to: pick.to, steps: state.dice, effects: pick.events
    });
    // T0 埋点：电脑走棋与大运重卡直达
    this.emitGameEvent(state, "move", seat, {
      seat, piece: idx, from: pick.from, to: pick.to, steps: state.dice, takeoff: !!pick.takeoff
    });
    if ((pick.events || []).some((e) => e && e.t === "truck")) {
      this.emitGameEvent(state, "truck", seat, { seat, piece: idx, from: pick.from, to: pick.to });
    }
    this.broadcast({ type: "moved", seat, piece: idx, from: pick.from,
      to: pick.to, steps: state.dice, effects: pick.events });

    let captured = false;
    if (pick.to.z === "track") {
      for (const other of this.seatedSeats(state)) {
        if (other === seat) continue;
        (state.pieces[String(other)] || []).forEach((op, oi) => {
          if (op && op.z === "track" && op.i === pick.to.i) {
            state.pieces[String(other)][oi] = { z: "base", i: oi };
            captured = true;
            this.recordEvent(state, { t: "capture", by: seat, victim: other, piece: oi, at: pick.to.i });
            // T0 埋点：吃子
            this.emitGameEvent(state, "capture", seat, { by: seat, victim: other, piece: oi, at: pick.to.i });
            this.noteLudoCapture(state, seat, other);   // T1：只做统计与解锁，不改判定
            this.noteSeasonScore(state, "captures", seat, 1);   // T2：吃子数只在服务端判定点记分
            this.broadcast({ type: "captured", by: seat, victim: other, piece: oi });
          }
        });
      }
    }
    const homeCount = pieces.filter((p) => p && p.z === "home").length;
    if (pick.to.z === "home") {
      this.addHomeShow(state, seat, idx);
      // T0 埋点：进地道
      this.emitGameEvent(state, "home", seat, { seat, piece: idx, home: homeCount, total: pieces.length });
      this.unlockForSeat(state, seat, ["first_home"]);   // T1：只解锁，不改判定
      this.broadcast({ type: "arrived", seat, piece: idx, home: homeCount, total: pieces.length });
    }
    this.noteLudoProgress(state);   // T1：只统计进度落后幅度，不改判定

    const done = pieces.every((p) => p && p.z === "home");
    state.dice = 0;
    state.needPass = false;
    const bits = [];
    if (pick.to.z === "home") bits.push(`大运进地道（${homeCount}/${pieces.length}）`);
    if (captured) bits.push("逮住对手");
    if (state.sixStreak > 0) bits.push("掷出 6");
    state.lastAction = bits.length
      ? `${botName} ${bits.join("，")}${captured || state.sixStreak > 0 ? "，再来一次" : ""}`
      : `${botName} 的大运前进一步`;
    if (done) { await this.finishGame(state, seat); return; }
    if (state.sixStreak > 0 || captured) {
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    this.advanceTurn(state, seat);
    await this.setState(state);
    await this.broadcastState(state);
  }

  getPlayerList(state) {
    const list = [];
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (!s) continue;
      list.push({
        player: n, name: s.name, uid: s.uid || "", connected: s.connected,
        faction: state.factions[String(n)] ?? 0,
        isBot: !!s.isBot, botLevel: botLevelAt(state, n),
        isHost: s.pid === state.hostPid, joinedAt: s.joinedAt || 0
      });
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== 0 || a.silent) continue;
      const key = a.pid || a.name;
      if (!spectators.has(key)) spectators.set(key, {
        player: 0, name: a.name, uid: a.uid || "", connected: true,
        isHost: a.pid === state.hostPid, joinedAt: a.joinedAt || 0
      });
    }
    return list.concat([...spectators.values()]);
  }

  snapshotFor(state, seat) {
    return {
      type: "state",
      you: seat,
      phase: state.phase,
      players: this.getPlayerList(state),
      factions: state.factions || {},
      pieces: state.pieces || {},
      turn: state.turn,
      rematchBy: state.rematchBy || 0,
      turnSeq: state.turnSeq || 0,
      homeShow: Array.isArray(state.homeShow)
        ? state.homeShow
        : (state.homeShow ? [state.homeShow] : []),
      dice: state.dice || 0,
      needPass: !!state.needPass,
      winner: state.winner || 0,
      ranks: state.ranks || [],
      scoreboard: state.scoreboard || [],
      lastAction: state.lastAction || "",
      seatedCount: this.seatedCount(state),
      canStart: state.phase !== PHASE.PLAYING && this.seatedCount(state) >= 2,
      maxSeats: MAX_SEATS,
      ...hostInfo(state),
      roomId: state.roomId
    };
  }

  sendStateTo(ws, state) {
    const a = ws.deserializeAttachment();
    try { ws.send(JSON.stringify(this.snapshotFor(state, a ? a.player : 0))); } catch (e) { /* 已断 */ }
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    const base = this.snapshotFor(state, 0);
    let spectatorJson = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const seat = a ? a.player : 0;
      try {
        if (!seat) {
          if (spectatorJson === null) spectatorJson = JSON.stringify(base);
          ws.send(spectatorJson);
        } else {
          ws.send(JSON.stringify({ ...base, you: seat }));
        }
      } catch (e) { /* 已断 */ }
    }
    await this.syncRoomRow(state);
  }

  // broadcast / err / 状态存取 / 座位工具 / 在局标记 / 房间行同步 / 快捷发言：全部由 RoomCore 提供

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      factions: {}, pieces: {}, turn: 1, dice: 0, needPass: false, sixStreak: 0,
      turnSeq: 0, homeShow: [], rematchBy: 0,
      winner: 0, ranks: [], scoreboard: [], history: [], replay: null,
      lastAction: "", startedAt: 0, finishedAt: 0
    };
  }

  // 过期座位清理：由 RoomCore.expireSeats() 提供（子类通过 onSeatsExpired 决定是否作废）
}

// 供路由/前端展示的棋盘数据（同一份几何）
export { boardInfo, TRACK, STARTS, ENTRIES, LANES, BASES, CENTER, TRUCK_CELLS, FACTIONS };
