// MiniArcade 第十四款：海战奇谋 / 庄园舰队（Battleship · 2 人 8×8 隐藏布阵与贝叶斯猎杀）
// 服务端权威：双方舰队坐标严格隔离，对手未沉没舰船绝不出现在快照中，仅沉没时揭晓该舰轮廓、终局后揭晓全图。
import { RoomCore } from "./room-core.js";
import {
  gomokuDeltas, gamesPlayed, BASE_RATING, dayKey,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import { unlockAchievements } from "./achievements.js";
import * as B from "./battleship-rules.js";

const MAX_PLAYERS = 2;
const SEATS = [1, 2];
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", SETUP: "setup", PLAYING: "playing", FINISHED: "finished" };

export class BattleshipRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "battleship", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      rules: { ...B.DEFAULT_RULES },
      fleets: { 1: null, 2: null },
      ready: { 1: false, 2: false },
      shots: { 1: B.createShotGrid(), 2: B.createShotGrid() },
      turn: 1,
      setupDeadline: 0,
      turnDeadline: 0,
      streakBy: { 1: 0, 2: 0 },
      maxStreakBy: { 1: 0, 2: 0 },
      shotCountBy: { 1: 0, 2: 0 },
      lastShot: null,
      history: [],
      startedAt: 0,
      finishedAt: 0,
      winner: 0,
      reason: "",
      settledAt: 0,
      scoreboard: []
    };
  }

  clearCache() {
    this.stopBotTimer();
    super.clearCache();
  }

  stopBotTimer() {
    if (this._botTimer) {
      clearTimeout(this._botTimer);
      this._botTimer = null;
    }
  }

  onSeatsExpired(state) {
    if (state.phase !== PHASE.SETUP && state.phase !== PHASE.PLAYING) return false;
    this.stopBotTimer();
    const alive = SEATS.filter((n) => !!state.seats[String(n)]);
    if (alive.length === 1 && state.phase === PHASE.PLAYING) {
      state.phase = PHASE.FINISHED;
      state.winner = alive[0];
      state.reason = "disconnect";
      state.finishedAt = Date.now();
      this.broadcast({ type: "system", text: "对手掉线超时，本局判负" });
      return true;
    }
    state.phase = PHASE.FINISHED;
    state.winner = 0;
    state.reason = "abort";
    state.finishedAt = Date.now();
    this.broadcast({ type: "system", text: "对局中止，本局作废" });
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("setup");
    await this.cancelTimer("turn");
    const other = a.player === 1 ? 2 : 1;
    const totalShots = (state.shotCountBy?.[1] || 0) + (state.shotCountBy?.[2] || 0);
    state.phase = PHASE.FINISHED;
    state.finishedAt = Date.now();
    if (state.seats[String(other)] && totalShots >= 2) {
      state.winner = other;
      state.reason = "resign";
      await this.setState(state);
      await this.broadcastState(state);
      this.broadcast({ type: "system", text: `${a.name} 离开对局，判对方获胜` });
      await this.settleResult(state);
      await this.destroyBotsAfterSettle(state);
      return true;
    }
    state.winner = 0;
    state.reason = "abort";
    await this.setState(state);
    await this.broadcastState(state);
    await this.clearLive(state);
    this.broadcast({ type: "system", text: `${a.name} 离开对局，本局作废` });
    return true;
  }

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
    this.sendStateTo(server, state, player);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
    if (state.phase === PHASE.PLAYING) this.armBotTurn(state);
  }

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
    if (expired.removed) {
      if (state.phase === PHASE.FINISHED && !state.settledAt) {
        if (state.winner > 0) await this.settleResult(state);
        else await this.clearLive(state);
        await this.destroyBotsAfterSettle(state);
      }
      if (await this.hostVacancy(state)) return;
    }

    switch (data.type) {
      case "setRules": await this.handleSetRules(ws, a, state, data); break;
      case "start": await this.handleStart(ws, a, state); break;
      case "placeFleet": await this.handlePlaceFleet(ws, a, state, data); break;
      case "fire": await this.handleFire(ws, a, state, data); break;
      case "resign": await this.handleResign(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state); break;
      case "say": await this.handleSay(ws, a, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
    }
  }

  async webSocketClose(ws) {
    await super.webSocketClose(ws);
    if (!this.ctx.getWebSockets().length) this.stopBotTimer();
  }

  async onTimer(t) {
    await this.runExclusive(async () => {
      const state = await this.getState();
      const now = Date.now();
      if (t.kind === "setup" && state.phase === PHASE.SETUP && state.setupDeadline && now >= state.setupDeadline) {
        await this.autoCompleteSetup(state);
        return;
      }
      if (state.phase !== PHASE.PLAYING) return;
      if (t.kind === "bot" && this.isBotSeat(state, state.turn)) {
        await this.runBotMove(state);
        return;
      }
      if (t.kind === "turn" && state.turnDeadline && now >= state.turnDeadline) {
        await this.autoFireTimeout(state);
      }
    });
  }

  getPlayerList(state) {
    const list = [];
    for (const num of SEATS) {
      const s = state.seats[String(num)];
      if (!s) continue;
      list.push({
        player: num,
        name: s.name,
        uid: s.uid || "",
        connected: s.connected,
        isBot: this.isBotSeat(state, num),
        botLevel: botLevelAt(state, num),
        isHost: s.pid === state.hostPid
      });
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked || a.player !== 0) continue;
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
    for (const sp of spectators.values()) {
      if (sp.silent) continue;
      list.push({
        player: 0, name: sp.name, uid: sp.uid, connected: true,
        isHost: sp.isHost, joinedAt: sp.joinedAt
      });
    }
    return list;
  }

  snapshotFor(state, viewerSeat) {
    const revealAll = state.phase === PHASE.FINISHED;
    const isPlayer = viewerSeat === 1 || viewerSeat === 2;
    const oppSeat = viewerSeat === 1 ? 2 : 1;

    const myFleet = isPlayer && state.fleets[viewerSeat]
      ? state.fleets[viewerSeat].map((s) => ({ ...s, cells: B.shipCells(s) }))
      : null;

    const incomingShots = isPlayer ? B.cloneShotGrid(state.shots[oppSeat]) : null;
    const targetView = isPlayer
      ? B.publicTargetView(state.fleets[oppSeat], state.shots[viewerSeat], revealAll)
      : null;

    const spectatorViews = !isPlayer
      ? {
          1: B.publicTargetView(state.fleets[2], state.shots[1], revealAll),
          2: B.publicTargetView(state.fleets[1], state.shots[2], revealAll)
        }
      : null;

    return {
      type: "state",
      game: "battleship",
      roomId: state.roomId,
      phase: state.phase,
      rules: B.normalizeRules(state.rules),
      customRules: !!state.customRules,
      players: this.getPlayerList(state),
      mySeat: viewerSeat,
      turn: state.turn,
      ready: { 1: !!state.ready[1], 2: !!state.ready[2] },
      setupDeadline: state.setupDeadline || 0,
      turnDeadline: state.turnDeadline || 0,
      serverNow: Date.now(),
      myFleet,
      incomingShots,
      target: targetView,
      spectatorViews,
      lastShot: state.lastShot,
      shotCountBy: state.shotCountBy || { 1: 0, 2: 0 },
      streakBy: state.streakBy || { 1: 0, 2: 0 },
      startedAt: state.startedAt || 0,
      finishedAt: state.finishedAt || 0,
      winner: state.winner || 0,
      reason: state.reason || "",
      scoreboard: state.scoreboard || [],
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state, viewerSeat) {
    try { ws.send(JSON.stringify(this.snapshotFor(state, viewerSeat))); } catch (e) { /* 忽略 */ }
  }

  async broadcastState(state) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) continue;
      this.sendStateTo(ws, state, a.player || 0);
    }
    await this.syncRoomRow(state);
  }

  async handleSetRules(ws, a, state, data) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以调整房规");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "对局已开始，无法修改房规");
    const next = B.normalizeRules(data && data.rules ? data.rules : data);
    state.rules = next;
    state.customRules = next.bonusShot !== B.DEFAULT_RULES.bonusShot;
    await this.setState(state);
    this.broadcast({ type: "rulesChanged", rules: next, customRules: state.customRules });
    await this.broadcastState(state);
  }

  async handleBot(ws, a, state, data, adding) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以管理电脑对手");
    if (state.phase === PHASE.SETUP || state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中不能增删电脑");
    if (adding) {
      const reqSeat = Number(data && data.seat);
      const targetSeat = (SEATS.includes(reqSeat) && !state.seats[String(reqSeat)])
        ? reqSeat
        : SEATS.find((n) => !state.seats[String(n)]);
      if (!targetSeat) {
        if (SEATS.includes(reqSeat) && this.isBotSeat(state, reqSeat)) {
          removeBot(state, reqSeat);
          addBot(state, reqSeat, (data && data.level) || "normal", MAX_PLAYERS);
        } else {
          return this.err(ws, "座位已满");
        }
      } else {
        const res = addBot(state, targetSeat, (data && data.level) || "normal", MAX_PLAYERS);
        if (res && res.error) return this.err(ws, res.error);
      }
    } else {
      const seat = Number(data && data.seat);
      if (!this.isBotSeat(state, seat)) return this.err(ws, "该座位不是电脑");
      removeBot(state, seat);
    }
    await this.setState(state);
    await this.broadcastState(state);
  }

  async handleStart(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始对局");
    if (state.phase === PHASE.SETUP || state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    if (state.phase === PHASE.FINISHED) this.reseatBotsForNewGame(state);
    if (!state.seats["1"] || !state.seats["2"]) return this.err(ws, "需要 2 位舰长入座才能开战（可补 1 名电脑）");
    await this.beginSetup(state);
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前尚未终局");
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("setup");
    await this.cancelTimer("turn");
    this.reseatBotsForNewGame(state);
    state.phase = PHASE.WAITING;
    state.fleets = { 1: null, 2: null };
    state.ready = { 1: false, 2: false };
    state.shots = { 1: B.createShotGrid(), 2: B.createShotGrid() };
    state.turn = 1;
    state.lastShot = null;
    state.history = [];
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    await this.setState(state);
    await this.broadcastState(state);
  }

  async beginSetup(state) {
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("turn");
    const now = Date.now();
    state.phase = PHASE.SETUP;
    state.fleets = { 1: null, 2: null };
    state.ready = { 1: false, 2: false };
    state.shots = { 1: B.createShotGrid(), 2: B.createShotGrid() };
    state.turn = 1;
    state.setupDeadline = now + B.SETUP_MS;
    state.turnDeadline = 0;
    state.streakBy = { 1: 0, 2: 0 };
    state.maxStreakBy = { 1: 0, 2: 0 };
    state.shotCountBy = { 1: 0, 2: 0 };
    state.lastShot = null;
    state.history = [];
    state.startedAt = now;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    this.beginEventStream(state);

    for (const n of SEATS) {
      if (this.isBotSeat(state, n)) {
        state.fleets[n] = B.randomFleet();
        state.ready[n] = true;
      }
    }

    await this.markLive(state);
    if (state.ready[1] && state.ready[2]) {
      await this.beginBattle(state);
      return;
    }
    await this.queueTimer("setup", state.setupDeadline);
    await this.setState(state);
    this.broadcast({ type: "system", text: "进入布阵阶段！请在 45 秒内部署 5 艘舰船并点击「确认出征」" });
    await this.broadcastState(state);
  }

  async handlePlaceFleet(ws, a, state, data) {
    if (state.phase !== PHASE.SETUP) return this.err(ws, "当前不在布阵阶段");
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "只有参赛舰长可以布阵");
    const rawShips = data && data.random ? B.randomFleet() : (data && data.ships);
    const res = B.validateFleet(rawShips);
    if (!res.ok) return this.err(ws, res.error || "舰队部署不合法");

    state.fleets[a.player] = res.ships;
    state.ready[a.player] = true;
    this.broadcast({ type: "system", text: `${a.name} 已完成舰队隐蔽部署` });

    if (state.ready[1] && state.ready[2]) {
      await this.beginBattle(state);
      return;
    }
    await this.setState(state);
    await this.broadcastState(state);
  }

  async autoCompleteSetup(state) {
    if (state.phase !== PHASE.SETUP) return;
    for (const n of SEATS) {
      if (!state.ready[n] || !state.fleets[n]) {
        state.fleets[n] = B.randomFleet();
        state.ready[n] = true;
      }
    }
    this.broadcast({ type: "system", text: "布阵倒计时结束，未就绪海域已由参谋自动布阵，正式开战！" });
    await this.beginBattle(state);
  }

  async beginBattle(state) {
    await this.cancelTimer("setup");
    const now = Date.now();
    state.phase = PHASE.PLAYING;
    state.setupDeadline = 0;
    state.turn = 1;
    state.turnDeadline = now + B.TURN_MS;
    await this.queueTimer("turn", state.turnDeadline);
    await this.setState(state);
    this.broadcast({ type: "system", text: "双方舰队部署完毕，1 号位先手开火！" });
    await this.broadcastState(state);
    this.armBotTurn(state);
  }

  async handleFire(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "当前尚未进入炮击阶段");
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "观战者不能开火");
    if (state.turn !== a.player) return this.err(ws, "还没轮到你开火");
    const r = Number(data && data.r);
    const c = Number(data && data.c);
    const ok = await this.executeShot(state, a.player, r, c);
    if (!ok.ok) return this.err(ws, ok.error || "炮击无效");
  }

  async executeShot(state, seat, r, c) {
    const opp = seat === 1 ? 2 : 1;
    const res = B.applyShot(state.fleets[opp], state.shots[seat], r, c);
    if (!res.ok) return res;

    this.stopBotTimer();
    await this.cancelTimer("bot");

    const rules = B.normalizeRules(state.rules);
    state.shotCountBy[seat] = (state.shotCountBy[seat] || 0) + 1;
    if (res.hit) {
      state.streakBy[seat] = (state.streakBy[seat] || 0) + 1;
      if (state.streakBy[seat] > (state.maxStreakBy[seat] || 0)) {
        state.maxStreakBy[seat] = state.streakBy[seat];
      }
    } else {
      state.streakBy[seat] = 0;
    }

    state.lastShot = {
      by: seat,
      r,
      c,
      hit: res.hit,
      sunkShip: res.sunkShip ? { id: res.sunkShip.id, name: res.sunkShip.name, len: res.sunkShip.len } : null
    };
    state.history.push({ by: seat, r, c, hit: res.hit ? 1 : 0, sunkId: res.sunkShip ? res.sunkShip.id : "" });

    const actorName = state.seats[String(seat)]?.name || `${seat} 号位`;
    const coord = String.fromCharCode(65 + c) + (r + 1);
    if (res.sunkShip) {
      this.broadcast({ type: "system", text: `${actorName} 炮击 ${coord}，击沉对方【${res.sunkShip.name}】！` });
    } else if (res.hit) {
      this.broadcast({ type: "system", text: `${actorName} 炮击 ${coord} 精准命中！${rules.bonusShot ? "获得连射机会" : ""}` });
    }

    if (res.allSunk) {
      await this.cancelTimer("turn");
      state.phase = PHASE.FINISHED;
      state.winner = seat;
      state.reason = "all_sunk";
      state.finishedAt = Date.now();
      state.turnDeadline = 0;
      await this.setState(state);
      await this.settleResult(state);
      await this.destroyBotsAfterSettle(state);
      await this.broadcastState(state);
      return { ok: true };
    }

    const keepTurn = res.hit && rules.bonusShot;
    state.turn = keepTurn ? seat : opp;
    state.turnDeadline = Date.now() + B.TURN_MS;
    await this.queueTimer("turn", state.turnDeadline);
    await this.setState(state);
    await this.broadcastState(state);
    this.armBotTurn(state);
    return { ok: true };
  }

  async autoFireTimeout(state) {
    if (state.phase !== PHASE.PLAYING) return;
    const seat = state.turn;
    const opp = seat === 1 ? 2 : 1;
    const rem = B.remainingFleetDefs(state.fleets[opp], state.shots[seat]);
    const mv = B.aiChooseShot(state.shots[seat], rem, "easy");
    if (!mv) return;
    const name = state.seats[String(seat)]?.name || `${seat} 号位`;
    this.broadcast({ type: "system", text: `${name} 超时未开火，系统已代为炮击` });
    await this.executeShot(state, seat, mv.r, mv.c);
  }

  armBotTurn(state) {
    this.stopBotTimer();
    if (state.phase !== PHASE.PLAYING) return;
    if (!this.isBotSeat(state, state.turn)) return;
    const lv = botLevelAt(state, state.turn) || "normal";
    const delay = lv === "hard" ? 650 : lv === "easy" ? 950 : 800;
    this.queueTimer("bot", Date.now() + delay + 800).catch(() => {});
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      this.runExclusive(async () => {
        const cur = await this.getState();
        if (cur.phase === PHASE.PLAYING && this.isBotSeat(cur, cur.turn)) {
          await this.runBotMove(cur);
        }
      });
    }, delay);
  }

  async runBotMove(state) {
    if (state.phase !== PHASE.PLAYING) return;
    const seat = state.turn;
    if (!this.isBotSeat(state, seat)) return;
    const opp = seat === 1 ? 2 : 1;
    const lv = botLevelAt(state, seat) || "normal";
    const rem = B.remainingFleetDefs(state.fleets[opp], state.shots[seat]);
    const mv = B.aiChooseShot(state.shots[seat], rem, lv);
    if (!mv) return;
    await this.executeShot(state, seat, mv.r, mv.c);
  }

  async handleResign(ws, a, state) {
    if (state.phase !== PHASE.PLAYING && state.phase !== PHASE.SETUP) return this.err(ws, "当前无法认输");
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "观战者不能认输");
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("setup");
    await this.cancelTimer("turn");
    const other = a.player === 1 ? 2 : 1;
    state.phase = PHASE.FINISHED;
    state.winner = other;
    state.reason = "resign";
    state.finishedAt = Date.now();
    state.turnDeadline = 0;
    this.broadcast({ type: "system", text: `${a.name} 主动认输，对方获胜` });
    await this.setState(state);
    await this.settleResult(state);
    await this.destroyBotsAfterSettle(state);
    await this.broadcastState(state);
  }

  async settleResult(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    await this.clearLive(state);

    const s1 = state.seats["1"];
    const s2 = state.seats["2"];
    const bot1 = this.isBotSeat(state, 1);
    const bot2 = this.isBotSeat(state, 2);
    const winner = Number(state.winner) || 0;
    const db = this.env.DB;
    if (!s1 || !s2 || (winner !== 1 && winner !== 2)) return;

    const now = Date.now();
    const today = dayKey(now);
    const humans = [];
    if (!bot1 && s1.pid) humans.push(s1.pid);
    if (!bot2 && s2.pid) humans.push(s2.pid);

    if (!db || !humans.length) {
      state.scoreboard = [
        { seat: 1, uid: s1.uid || "", name: s1.name, isBot: bot1, shots: state.shotCountBy[1] || 0, isWinner: winner === 1, delta: 0 },
        { seat: 2, uid: s2.uid || "", name: s2.name, isBot: bot2, shots: state.shotCountBy[2] || 0, isWinner: winner === 2, delta: 0 }
      ];
      await this.setState(state);
      return;
    }

    const statsMap = await loadGameStatsMap(db, "battleship", humans);
    const hasBot = bot1 || bot2;
    const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "battleship", humans, now) : new Map();

    const row1 = !bot1 ? statsMap.get(s1.pid) : null;
    const row2 = !bot2 ? statsMap.get(s2.pid) : null;
    const r1 = bot1 ? botVirtualRating(botLevelAt(state, 1)) : (row1?.rating ?? BASE_RATING);
    const r2 = bot2 ? botVirtualRating(botLevelAt(state, 2)) : (row2?.rating ?? BASE_RATING);
    const g1 = bot1 ? BOT_VIRTUAL_GAMES : gamesPlayed(row1);
    const g2 = bot2 ? BOT_VIRTUAL_GAMES : gamesPlayed(row2);

    const raw = gomokuDeltas({ rating1: r1, rating2: r2, score1: winner === 1 ? 1 : 0, games1: g1, games2: g2 });
    const applied = settleWithBots(raw, [bot1, bot2], humans.length, 2).applied;

    const entries = [
      { seat: 1, s: s1, bot: bot1, row: row1, rawDelta: applied[0] || 0 },
      { seat: 2, s: s2, bot: bot2, row: row2, rawDelta: applied[1] || 0 }
    ];

    const stmts = [];
    const scoreRows = [];
    for (const e of entries) {
      const won = winner === e.seat;
      const opp = e.seat === 1 ? 2 : 1;
      let delta = e.bot ? 0 : e.rawDelta;
      let botDay = e.row?.bot_day || "";
      let botGain = e.row?.bot_gain || 0;
      if (!e.bot && hasBot) {
        const c = capBotGain(delta, today, botDay, botGain, weeklyGain.get(e.s.pid) || 0);
        delta = c.delta;
        botDay = c.day;
        botGain = c.gain;
      }
      scoreRows.push({
        seat: e.seat,
        uid: e.s.uid || "",
        name: e.s.name,
        isBot: e.bot,
        shots: state.shotCountBy[e.seat] || 0,
        maxStreak: state.maxStreakBy[e.seat] || 0,
        sunkOpp: B.sunkShipList(state.fleets[opp], state.shots[e.seat]).length,
        isWinner: won,
        delta
      });
      if (!e.bot && e.s.pid) {
        stmts.push(upsertGameStatsStmt(db, {
          userId: e.s.pid, game: "battleship", name: e.s.name,
          win: won ? 1 : 0, loss: won ? 0 : 1, draw: 0,
          delta, botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
        }));
        if (hasBot && delta > 0) {
          stmts.push(upsertBotGainStmt(db, { userId: e.s.pid, game: "battleship", delta, now }));
        }
      }
    }

    state.scoreboard = scoreRows;
    await this.setState(state);

    const gameId = state.eventGameId || `${state.roomId}-${now}`;
    const replayObj = {
      kind: "battleship_v1",
      size: B.SIZE,
      rules: B.normalizeRules(state.rules),
      fleets: { 1: state.fleets[1] || [], 2: state.fleets[2] || [] },
      history: state.history || []
    };

    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO games
        (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
         winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
       VALUES (?, ?, 'battleship', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)`
    ).bind(
      gameId, state.roomId || "",
      bot1 ? null : (s1.pid || null),
      bot2 ? null : (s2.pid || null),
      s1.name || "1 号舰长", s2.name || "2 号舰长",
      winner, state.reason || "all_sunk",
      (state.history || []).length,
      Math.max(0, now - (state.startedAt || now)),
      JSON.stringify(humans),
      JSON.stringify(scoreRows),
      JSON.stringify(replayObj),
      now
    ));

    try {
      await runBatch(db, stmts);
      this.broadcast({ type: "leaderboardUpdated" });
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
    }

    this.judgeSettle(state, [
      { seat: 1, won: winner === 1 },
      { seat: 2, won: winner === 2 }
    ]);

    const unlockJobs = [];
    for (const e of entries) {
      if (e.bot || !e.s.pid) continue;
      const keys = [];
      const opp = e.seat === 1 ? 2 : 1;
      if ((state.maxStreakBy[e.seat] || 0) >= 4) keys.push("battleship_streak_4");
      if (winner === e.seat) {
        keys.push("battleship_win_1");
        const lostShips = B.sunkShipList(state.fleets[e.seat], state.shots[opp]).length;
        if (lostShips <= 1) keys.push("battleship_flawless");
        if ((state.shotCountBy[e.seat] || 99) <= 28 && state.reason === "all_sunk") keys.push("battleship_fast_sink");
      }
      if (keys.length) unlockJobs.push(unlockAchievements(this.env, e.s.pid, keys, gameId));
    }
    if (unlockJobs.length) await Promise.allSettled(unlockJobs);
  }
}
