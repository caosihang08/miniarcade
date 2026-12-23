// MiniArcade 第十六款：秘石连消 / 宝石对决（Match-3 Cascade Battle · 2–4 人同种子实时三消与封印攻防）
// 服务端权威：全员同种子公平开局与补珠流，每次交换、连锁消除、特殊秘石与石化封印均由服务端确定性校验。
import { RoomCore } from "./room-core.js";
import {
  ludoDeltas, gamesPlayed, BASE_RATING, dayKey,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import { unlockAchievements } from "./achievements.js";
import { randomInt } from "./rng.js";
import * as M3 from "./match3-rules.js";

const MAX_PLAYERS = 4;
const SEATS = [1, 2, 3, 4];
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class Match3Room extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "match3", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      rules: { ...M3.DEFAULT_RULES },
      seed: 0,
      boards: {},
      startedAt: 0,
      matchEndAt: 0,
      finishedAt: 0,
      winner: 0,
      reason: "",
      settledAt: 0,
      scoreboard: [],
      botNextAt: {}
    };
  }

  clearCache() {
    this.stopLoops();
    super.clearCache();
  }

  stopLoops() {
    if (this._botTimer) { clearTimeout(this._botTimer); this._botTimer = null; }
    if (this._endTimer) { clearTimeout(this._endTimer); this._endTimer = null; }
  }

  onSeatVacated(state, seat) {
    if (state.boards) delete state.boards[String(seat)];
    if (state.botNextAt) delete state.botNextAt[String(seat)];
  }

  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const active = this.seatedSeats(state).filter((n) => !!state.boards[String(n)]);
    if (active.length <= 1) {
      this.stopLoops();
      state.phase = PHASE.FINISHED;
      state.reason = active.length === 1 ? "last_alive" : "abort";
      state.finishedAt = Date.now();
      return true;
    }
    return false;
  }

  async leaveDuringPlay(ws, a, state) {
    if (state.boards && state.boards[String(a.player)]) {
      state.boards[String(a.player)].left = true;
    }
    this.broadcast({ type: "system", text: `${a.name} 退出了本局秘石对决` });
    const remaining = this.seatedSeats(state).filter((n) => state.boards[String(n)] && !state.boards[String(n)].left);
    if (remaining.length <= 1) {
      await this.finishMatch(state, remaining.length === 1 ? "last_alive" : "abort");
      return true;
    }
    await this.setState(state);
    this.broadcastRacers(state);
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
    this.sendStateTo(server, state, player, 0);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
    if (state.phase === PHASE.PLAYING) this.armLoops(state);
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
        await this.finishMatch(state, state.reason || "last_alive");
      }
      if (await this.hostVacancy(state)) return;
    }

    switch (data.type) {
      case "setRules": await this.handleSetRules(ws, a, state, data); break;
      case "start": await this.handleStart(ws, a, state); break;
      case "swap": await this.handleSwap(ws, a, state, data); break;
      case "watch": await this.handleWatch(ws, a, state, data); break;
      case "resign": await this.handleGiveUp(ws, a, state); break;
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
    if (!this.ctx.getWebSockets().length) this.stopLoops();
  }

  async onTimer(t) {
    if (t.kind === "match" || t.kind === "bot") {
      await this.runExclusive(async () => {
        const state = await this.getState();
        if (state.phase !== PHASE.PLAYING) return;
        const now = Date.now();
        if (state.matchEndAt && now >= state.matchEndAt) {
          await this.finishMatch(state, "time_up");
          return;
        }
        if (t.kind === "bot") await this.stepBots(state, now);
      });
    }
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

  buildRacers(state) {
    const seats = this.seatedSeats(state);
    const list = [];
    for (const n of seats) {
      const s = state.seats[String(n)];
      const b = state.boards && state.boards[String(n)];
      if (!s) continue;
      list.push({
        seat: n,
        uid: s.uid || "",
        name: s.name || `${n} 号位`,
        isBot: this.isBotSeat(state, n),
        botLevel: botLevelAt(state, n),
        score: b ? (b.score || 0) : 0,
        cleared: b ? (b.cleared || 0) : 0,
        maxChain: b ? (b.maxChain || 0) : 0,
        seals: b && b.grid ? M3.countSeals(b.grid) : 0,
        left: !!(b && b.left)
      });
    }
    list.sort((a, b) => (Number(a.left) - Number(b.left)) || (b.score - a.score) || (b.maxChain - a.maxChain) || (a.seat - b.seat));
    return list;
  }

  pickViewSeat(state, viewerSeat, watchSeat) {
    if (viewerSeat > 0 && state.boards && state.boards[String(viewerSeat)]) return viewerSeat;
    if (watchSeat > 0 && state.boards && state.boards[String(watchSeat)]) return watchSeat;
    const racers = this.buildRacers(state);
    return racers.length ? racers[0].seat : 0;
  }

  snapshotFor(state, viewerSeat, watchSeat = 0) {
    const viewSeat = this.pickViewSeat(state, viewerSeat, watchSeat);
    const b = viewSeat ? state.boards?.[String(viewSeat)] : null;
    return {
      type: "state",
      game: "match3",
      roomId: state.roomId,
      phase: state.phase,
      rules: M3.normalizeRules(state.rules),
      customRules: !!state.customRules,
      players: this.getPlayerList(state),
      mySeat: viewerSeat,
      viewSeat,
      board: b ? {
        grid: b.grid,
        score: b.score || 0,
        cleared: b.cleared || 0,
        swaps: b.swaps || 0,
        maxChain: b.maxChain || 0,
        seals: b.grid ? M3.countSeals(b.grid) : 0
      } : null,
      racers: this.buildRacers(state),
      startedAt: state.startedAt || 0,
      matchEndAt: state.matchEndAt || 0,
      serverNow: Date.now(),
      finishedAt: state.finishedAt || 0,
      winner: state.winner || 0,
      reason: state.reason || "",
      scoreboard: state.scoreboard || [],
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state, viewerSeat, watchSeat = 0) {
    try { ws.send(JSON.stringify(this.snapshotFor(state, viewerSeat, watchSeat))); } catch (e) { /* 忽略 */ }
  }

  async broadcastState(state) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) continue;
      this.sendStateTo(ws, state, a.player || 0, a.watchSeat || 0);
    }
    await this.syncRoomRow(state);
  }

  broadcastRacers(state) {
    this.broadcast({
      type: "racers",
      racers: this.buildRacers(state),
      serverNow: Date.now(),
      matchEndAt: state.matchEndAt || 0
    });
  }

  sendToWatchersOf(state, seat, payloadObj) {
    const raw = JSON.stringify(payloadObj);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) continue;
      const vs = this.pickViewSeat(state, a.player || 0, a.watchSeat || 0);
      if (vs === seat) {
        try { ws.send(raw); } catch (e) { /* 忽略 */ }
      }
    }
  }

  async handleWatch(ws, a, state, data) {
    if (a.player > 0) return;
    const seat = Number(data && data.seat);
    if (!SEATS.includes(seat) || !state.boards?.[String(seat)]) return;
    a.watchSeat = seat;
    ws.serializeAttachment(a);
    this.sendStateTo(ws, state, 0, seat);
  }

  async handleSetRules(ws, a, state, data) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以修改对战时长");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "对局已开始，无法修改房规");
    const next = M3.normalizeRules(data && data.rules ? data.rules : data);
    state.rules = next;
    state.customRules = next.durationSec !== M3.DEFAULT_RULES.durationSec;
    await this.setState(state);
    this.broadcast({ type: "rulesChanged", rules: next, customRules: state.customRules });
    await this.broadcastState(state);
  }

  async handleBot(ws, a, state, data, adding) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以管理电脑对手");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中不能增删电脑");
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
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开局");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    if (state.phase === PHASE.FINISHED) this.reseatBotsForNewGame(state);
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "至少需要 2 位玩家入座（可补电脑）");
    await this.startMatch(state, seated);
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前尚未终局");
    this.stopLoops();
    await this.cancelTimer("bot");
    await this.cancelTimer("match");
    this.reseatBotsForNewGame(state);
    state.phase = PHASE.WAITING;
    state.boards = {};
    state.botNextAt = {};
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    await this.setState(state);
    await this.broadcastState(state);
  }

  async startMatch(state, seated) {
    this.stopLoops();
    await this.cancelTimer("bot");
    await this.cancelTimer("match");
    const rules = M3.normalizeRules(state.rules);
    const now = Date.now();
    const seed = (randomInt(0x7fffffff) + 1) >>> 0;

    state.phase = PHASE.PLAYING;
    state.seed = seed;
    state.boards = {};
    state.botNextAt = {};
    for (const n of seated) {
      const init = M3.createBoard(seed);
      state.boards[String(n)] = {
        grid: init.grid,
        rngState: init.rngState,
        score: 0,
        cleared: 0,
        swaps: 0,
        maxChain: 0,
        prisms: 0,
        sealsBroken: 0,
        lastSwapAt: 0,
        left: false
      };
      if (this.isBotSeat(state, n)) {
        state.botNextAt[String(n)] = now + 900 + randomInt(400);
      }
    }
    state.startedAt = now;
    state.matchEndAt = now + rules.durationSec * 1000;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    this.beginEventStream(state);

    await this.markLive(state);
    await this.queueTimer("match", state.matchEndAt);
    await this.setState(state);
    this.broadcast({ type: "system", text: `秘石连消开战！限时 ${rules.durationSec} 秒，2× 以上连锁将向对手施加石化封印！` });
    await this.broadcastState(state);
    this.armLoops(state);
  }

  async handleSwap(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "当前未在对局中");
    if (a.player <= 0) return this.err(ws, "观战者不能操作秘石盘");
    const now = Date.now();
    if (state.matchEndAt && now >= state.matchEndAt) {
      await this.finishMatch(state, "time_up");
      return;
    }
    const b = state.boards?.[String(a.player)];
    if (!b || b.left) return this.err(ws, "你已退出本局");
    if (now - (b.lastSwapAt || 0) < 120) return;

    const r1 = Number(data && data.r1);
    const c1 = Number(data && data.c1);
    const r2 = Number(data && data.r2);
    const c2 = Number(data && data.c2);
    const res = this.executeSwapFor(state, a.player, r1, c1, r2, c2, now);
    if (!res.ok) return this.err(ws, res.error || "无效交换");

    await this.persistSoon(state, 250);
    this.broadcastRacers(state);
  }

  executeSwapFor(state, seat, r1, c1, r2, c2, now) {
    const b = state.boards?.[String(seat)];
    if (!b || b.left) return { ok: false, error: "无有效棋盘" };
    const res = M3.applySwap(b.grid, r1, c1, r2, c2, b.rngState);
    if (!res.ok) return res;

    b.grid = res.grid;
    b.score += res.totalScore;
    b.cleared += res.cleared;
    b.swaps += 1;
    if (res.maxChain > b.maxChain) b.maxChain = res.maxChain;
    b.prisms += res.prismsTriggered;
    b.sealsBroken += res.sealsBroken;
    b.lastSwapAt = now;

    this.sendToWatchersOf(state, seat, {
      type: "swapResult",
      seat,
      r1, c1, r2, c2,
      steps: res.steps,
      totalScore: res.totalScore,
      maxChain: res.maxChain,
      shuffled: res.shuffled,
      attackSeals: res.attackSeals,
      grid: b.grid,
      score: b.score,
      cleared: b.cleared,
      seals: M3.countSeals(b.grid)
    });

    if (res.attackSeals > 0) {
      const attackerName = state.seats[String(seat)]?.name || `${seat} 号位`;
      for (const opp of this.seatedSeats(state)) {
        if (opp === seat) continue;
        const ob = state.boards?.[String(opp)];
        if (!ob || ob.left) continue;
        const added = M3.applyIncomingSeals(ob.grid, res.attackSeals, ob.rngState);
        if (added.length) {
          this.sendToWatchersOf(state, opp, {
            type: "sealed",
            seat: opp,
            fromName: attackerName,
            cells: added,
            grid: ob.grid,
            seals: M3.countSeals(ob.grid)
          });
        }
      }
      if (res.maxChain >= 3) {
        this.broadcast({ type: "system", text: `${attackerName} 打出 ${res.maxChain}× 连锁，向全场施加 ${res.attackSeals} 枚石化封印！` });
      }
    }
    return { ok: true, res };
  }

  async handleGiveUp(ws, a, state) {
    if (state.phase !== PHASE.PLAYING || a.player <= 0) return this.err(ws, "当前无法认输");
    const b = state.boards?.[String(a.player)];
    if (!b || b.left) return;
    b.left = true;
    this.broadcast({ type: "system", text: `${a.name} 主动退出了本局秘石对决` });
    const remaining = this.seatedSeats(state).filter((n) => state.boards[String(n)] && !state.boards[String(n)].left);
    if (remaining.length <= 1) {
      await this.finishMatch(state, remaining.length === 1 ? "last_alive" : "abort");
      return;
    }
    await this.setState(state);
    this.broadcastRacers(state);
  }

  armLoops(state) {
    this.stopLoops();
    if (state.phase !== PHASE.PLAYING) return;
    const now = Date.now();

    if (state.matchEndAt) {
      const remain = Math.max(100, state.matchEndAt - now);
      this._endTimer = setTimeout(() => {
        this._endTimer = null;
        this.runExclusive(async () => {
          const cur = await this.getState();
          if (cur.phase === PHASE.PLAYING && cur.matchEndAt && Date.now() >= cur.matchEndAt) {
            await this.finishMatch(cur, "time_up");
          }
        });
      }, Math.min(remain, 125000));
    }

    const bots = this.seatedSeats(state).filter((n) => this.isBotSeat(state, n) && state.boards?.[String(n)] && !state.boards[String(n)].left);
    if (!bots.length) return;
    let soonest = now + 1200;
    for (const n of bots) {
      const t = Number(state.botNextAt[String(n)]) || (now + 900);
      if (t < soonest) soonest = t;
    }
    const waitMs = Math.max(200, Math.min(2000, soonest - now));
    this.queueTimer("bot", now + Math.max(waitMs + 500, 1800)).catch(() => {});
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      this.runExclusive(async () => {
        const cur = await this.getState();
        if (cur.phase === PHASE.PLAYING) {
          await this.stepBots(cur, Date.now());
        }
      });
    }, waitMs);
  }

  async stepBots(state, now) {
    if (state.matchEndAt && now >= state.matchEndAt) {
      await this.finishMatch(state, "time_up");
      return;
    }
    let moved = false;
    for (const n of this.seatedSeats(state)) {
      if (!this.isBotSeat(state, n)) continue;
      const b = state.boards?.[String(n)];
      if (!b || b.left) continue;
      const due = Number(state.botNextAt[String(n)]) || 0;
      if (now < due) continue;

      const lv = botLevelAt(state, n) || "normal";
      const sw = M3.aiChooseSwap(b.grid, lv);
      const base = lv === "hard" ? 950 : lv === "easy" ? 2300 : 1500;
      state.botNextAt[String(n)] = now + base + randomInt(320);
      if (!sw) continue;

      const r = this.executeSwapFor(state, n, sw.r1, sw.c1, sw.r2, sw.c2, now);
      if (r.ok) moved = true;
    }
    if (moved) {
      await this.persistSoon(state, 300);
      this.broadcastRacers(state);
    }
    this.armLoops(state);
  }

  async finishMatch(state, reason) {
    this.stopLoops();
    await this.cancelTimer("bot");
    await this.cancelTimer("match");
    state.phase = PHASE.FINISHED;
    state.reason = reason;
    state.finishedAt = Date.now();

    const ranked = this.buildRacers(state);
    state.winner = ranked.length ? ranked[0].seat : 0;

    await this.setState(state);
    await this.settleResult(state, ranked);
    await this.destroyBotsAfterSettle(state);
    await this.broadcastState(state);
  }

  async settleResult(state, ranked) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    await this.clearLive(state);

    if (!ranked || ranked.length < 2) return;
    const winnerSeat = ranked[0].seat;

    const db = this.env.DB;
    const now = Date.now();
    const today = dayKey(now);
    const humans = ranked.filter((r) => !r.isBot && state.seats[String(r.seat)]?.pid);
    if (!db || !humans.length) {
      state.scoreboard = ranked.map((r, i) => ({
        seat: r.seat, uid: r.uid, name: r.name, isBot: r.isBot,
        rank: i + 1, score: r.score, cleared: r.cleared, maxChain: r.maxChain,
        isWinner: i === 0, delta: 0
      }));
      await this.setState(state);
      return;
    }

    const pids = humans.map((r) => state.seats[String(r.seat)].pid);
    const statsMap = await loadGameStatsMap(db, "match3", pids);
    const hasBot = ranked.some((r) => r.isBot);
    const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "match3", pids, now) : new Map();

    const ratings = [];
    const games = [];
    const ranks = [];
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const s = state.seats[String(r.seat)];
      const row = (!r.isBot && s && s.pid) ? statsMap.get(s.pid) : null;
      ratings.push(r.isBot ? botVirtualRating(r.botLevel) : (row?.rating ?? BASE_RATING));
      games.push(r.isBot ? BOT_VIRTUAL_GAMES : gamesPlayed(row));
      ranks.push(i + 1);
    }

    const rawArr = ludoDeltas({ ratings, games, ranks });
    const applied = settleWithBots(rawArr, ranked.map((r) => r.isBot), humans.length, ranked.length).applied;

    const stmts = [];
    const scoreRows = [];
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const s = state.seats[String(r.seat)];
      const won = i === 0;
      let delta = r.isBot ? 0 : (applied[i] || 0);
      const row = (!r.isBot && s && s.pid) ? statsMap.get(s.pid) : null;
      let botDay = row?.bot_day || "";
      let botGain = row?.bot_gain || 0;
      if (!r.isBot && hasBot && s && s.pid) {
        const c = capBotGain(delta, today, botDay, botGain, weeklyGain.get(s.pid) || 0);
        delta = c.delta;
        botDay = c.day;
        botGain = c.gain;
      }
      scoreRows.push({
        seat: r.seat, uid: r.uid, name: r.name, isBot: r.isBot,
        rank: i + 1, score: r.score, cleared: r.cleared, maxChain: r.maxChain,
        isWinner: won, delta
      });
      if (!r.isBot && s && s.pid) {
        stmts.push(upsertGameStatsStmt(db, {
          userId: s.pid, game: "match3", name: s.name,
          win: won ? 1 : 0, loss: won ? 0 : 1, draw: 0,
          delta, botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
        }));
        if (hasBot && delta > 0) {
          stmts.push(upsertBotGainStmt(db, { userId: s.pid, game: "match3", delta, now }));
        }
      }
    }

    state.scoreboard = scoreRows;
    await this.setState(state);

    const gameId = state.eventGameId || `${state.roomId}-${now}`;
    const totalSwaps = Object.values(state.boards || {}).reduce((s, b) => s + (b?.swaps || 0), 0);

    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO games
        (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
         winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
       VALUES (?, ?, 'match3', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'null', ?)`
    ).bind(
      gameId, state.roomId || "",
      pids[0] || null, pids[1] || null,
      scoreRows[0]?.name || "第 1 名",
      scoreRows[1]?.name || "第 2 名",
      winnerSeat, state.reason || "time_up",
      totalSwaps,
      Math.max(0, now - (state.startedAt || now)),
      JSON.stringify(pids),
      JSON.stringify(scoreRows),
      now
    ));

    try {
      await runBatch(db, stmts);
      this.broadcast({ type: "leaderboardUpdated" });
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
    }

    this.judgeSettle(state, ranked.map((r, i) => ({ seat: r.seat, won: i === 0 })));

    const unlockJobs = [];
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const s = state.seats[String(r.seat)];
      const b = state.boards?.[String(r.seat)];
      if (r.isBot || !s || !s.pid || !b) continue;
      const keys = [];
      if (i === 0) keys.push("match3_win_1");
      if ((b.maxChain || 0) >= 4) keys.push("match3_chain_4");
      if ((b.prisms || 0) >= 1) keys.push("match3_prism");
      if ((b.score || 0) >= 3000) keys.push("match3_score_3000");
      if (keys.length) unlockJobs.push(unlockAchievements(this.env, s.pid, keys, gameId));
    }
    if (unlockJobs.length) await Promise.allSettled(unlockJobs);
  }
}
