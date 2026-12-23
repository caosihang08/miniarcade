// MiniArcade 第十三款：庄园排雷 / 联机扫雷竞速（Minesweeper Race · 2–8 人同图逻辑排雷竞速）
// 服务端权威：共享雷图仅留在服务端内存/存储，客户端绝拿不到未翻开的雷位；所有玩家同种子同安全区开局。
import { RoomCore } from "./room-core.js";
import {
  ludoDeltas, gamesPlayed, BASE_RATING, dayKey,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { isBotPid, botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import { unlockAchievements } from "./achievements.js";
import * as M from "./mines-rules.js";

const MAX_PLAYERS = 8;
const SEATS = Array.from({ length: MAX_PLAYERS }, (_, i) => i + 1);
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class MinesRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "mines", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      difficulty: "standard",
      field: null,        // 仅服务端保存：{ difficulty, rows, cols, mineCount, totalSafe, mines, nums, ... }
      progress: {},       // seatStr -> M.createPlayerProgress(field)
      startedAt: 0,
      matchAt: 0,
      finishedAt: 0,
      winner: 0,
      reason: "",
      settledAt: 0,
      scoreboard: [],
      botNextAt: {}       // seatStr -> timestamp
    };
  }

  clearCache() {
    this.stopBotLoop();
    super.clearCache();
  }

  stopBotLoop() {
    if (this._botTimer) {
      clearTimeout(this._botTimer);
      this._botTimer = null;
    }
  }

  onSeatVacated(state, seat) {
    if (state.progress) delete state.progress[String(seat)];
    if (state.botNextAt) delete state.botNextAt[String(seat)];
  }

  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const aliveSeated = this.seatedSeats(state).filter((n) => state.progress[String(n)]?.alive);
    if (aliveSeated.length <= 1) {
      this.stopBotLoop();
      state.phase = PHASE.FINISHED;
      state.reason = aliveSeated.length === 1 ? "last_alive" : "abort";
      state.finishedAt = Date.now();
      return true;
    }
    return false;
  }

  async leaveDuringPlay(ws, a, state) {
    const p = state.progress && state.progress[String(a.player)];
    if (p) {
      p.alive = false;
      p.stunUntil = 0;
    }
    this.broadcast({ type: "system", text: `${a.name} 退出了本局排雷竞速` });
    const ended = await this.checkRaceEnd(state, Date.now());
    if (!ended) {
      await this.setState(state);
      this.broadcastRacers(state);
    }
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
    if (state.phase === PHASE.PLAYING) this.armBotLoop(state);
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
        await this.finishRace(state, state.reason || "last_alive", Date.now());
      }
      if (await this.hostVacancy(state)) return;
    }

    switch (data.type) {
      case "setRules": await this.handleSetRules(ws, a, state, data); break;
      case "start": await this.handleStart(ws, a, state); break;
      case "reveal": await this.handleCellOp(ws, a, state, data, "reveal"); break;
      case "flag": await this.handleCellOp(ws, a, state, data, "flag"); break;
      case "chord": await this.handleCellOp(ws, a, state, data, "chord"); break;
      case "watch": await this.handleWatch(ws, a, state, data); break;
      case "resign": await this.handleGiveUp(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
      case "say": await this.handleSay(ws, a, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
    }
  }

  async webSocketClose(ws) {
    await super.webSocketClose(ws);
    if (!this.ctx.getWebSockets().length) this.stopBotLoop();
  }

  async onTimer(t) {
    if (t.kind === "match" || t.kind === "bot") {
      await this.runExclusive(async () => {
        const state = await this.getState();
        if (state.phase !== PHASE.PLAYING || !state.field) return;
        const now = Date.now();
        if (state.matchAt && now >= state.matchAt) {
          await this.finishRace(state, "timeout", now);
          return;
        }
        if (t.kind === "bot") {
          await this.stepBots(state, now);
        }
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

  buildRacers(state, now = Date.now()) {
    const list = [];
    for (const num of this.seatedSeats(state)) {
      const s = state.seats[String(num)];
      const p = state.progress && state.progress[String(num)];
      list.push({
        seat: num,
        name: s ? s.name : `座位 ${num}`,
        uid: (s && s.uid) || "",
        isBot: this.isBotSeat(state, num),
        botLevel: botLevelAt(state, num),
        pct: p ? M.progressPct(p) : 0,
        safeRevealed: p ? p.safeRevealed : 0,
        totalSafe: p ? p.totalSafe : (state.field ? state.field.totalSafe : 0),
        shields: p ? p.shields : M.MAX_SHIELDS,
        alive: p ? p.alive : true,
        finished: p ? p.finished : false,
        finishMs: p ? p.finishMs : 0,
        stunned: !!(p && p.stunUntil && now < p.stunUntil),
        lastProgressAt: p ? p.lastProgressAt : 0
      });
    }
    return M.rankRacers(list);
  }

  snapshotFor(state, seat, watchSeat = 0) {
    const now = Date.now();
    const cfg = M.difficultyConfig(state.difficulty);
    const seated = this.seatedSeats(state);
    const viewSeat = seat > 0 ? seat : (seated.includes(watchSeat) ? watchSeat : (seated[0] || 0));
    const prog = (state.field && viewSeat > 0 && state.progress) ? state.progress[String(viewSeat)] : null;

    // 严格防作弊：仅下发该视角已翻开/插旗/踩爆的可见格，绝不下发未翻开的雷图；终局后再揭晓雷位供复盘
    let boardView = null;
    if (state.field && prog) {
      boardView = {
        rows: state.field.rows,
        cols: state.field.cols,
        mineCount: state.field.mineCount,
        totalSafe: state.field.totalSafe,
        difficulty: state.field.difficulty,
        viewSeat,
        cells: prog.cells.slice(),
        safeRevealed: prog.safeRevealed,
        flagsCount: prog.flagsCount,
        detonatedCount: prog.detonatedCount,
        shields: prog.shields,
        stunUntil: prog.stunUntil,
        alive: prog.alive,
        finished: prog.finished,
        finishMs: prog.finishMs,
        revealMines: state.phase === PHASE.FINISHED ? state.field.mines.slice() : null
      };
    }

    return {
      type: "state",
      game: "mines",
      phase: state.phase,
      roomId: state.roomId,
      mySeat: seat,
      serverNow: now,
      startedAt: state.startedAt || 0,
      matchAt: state.matchAt || 0,
      rules: { difficulty: cfg.key, label: cfg.label, rows: cfg.rows, cols: cfg.cols, mines: cfg.mines },
      customRules: cfg.key !== "standard",
      players: this.getPlayerList(state),
      racers: this.buildRacers(state, now),
      board: boardView,
      winner: state.winner,
      reason: state.reason,
      scoreboard: state.scoreboard || [],
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state, seat, watchSeat = 0) {
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat, watchSeat))); } catch (e) { /* 忽略 */ }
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
    const now = Date.now();
    this.broadcast({ type: "racers", racers: this.buildRacers(state, now), serverNow: now });
  }

  sendCellDelta(state, seat, res, prog) {
    const msg = JSON.stringify({
      type: "cellDelta",
      seat,
      changed: res.changed || [],
      safeRevealed: prog.safeRevealed,
      totalSafe: prog.totalSafe,
      flagsCount: prog.flagsCount,
      detonatedCount: prog.detonatedCount,
      shields: prog.shields,
      stunUntil: prog.stunUntil,
      alive: prog.alive,
      finished: prog.finished,
      finishMs: prog.finishMs,
      hitMine: !!res.hitMine,
      eliminated: !!res.eliminated,
      serverNow: Date.now()
    });
    const seated = this.seatedSeats(state);
    const defaultWatch = seated[0] || 0;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) continue;
      const viewing = a.player > 0 ? a.player : (seated.includes(a.watchSeat) ? a.watchSeat : defaultWatch);
      if (viewing === seat) {
        try { ws.send(msg); } catch (e) { /* 忽略 */ }
      }
    }
  }

  async handleSetRules(ws, a, state, data) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以修改难度");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "只能在开局前修改难度");
    state.difficulty = M.normalizeDifficulty(data && data.difficulty);
    const cfg = M.difficultyConfig(state.difficulty);
    await this.setState(state);
    this.broadcast({ type: "rulesChanged", rules: cfg, customRules: cfg.key !== "standard" });
    await this.broadcastState(state);
  }

  async handleWatch(ws, a, state, data) {
    if (a.player !== 0) return;
    const seat = Number(data && data.seat);
    if (!SEATS.includes(seat) || !state.seats[String(seat)]) return;
    a.watchSeat = seat;
    ws.serializeAttachment(a);
    this.sendStateTo(ws, state, 0, seat);
  }

  async handleBot(ws, a, state, data, adding) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以增减电脑");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局中不能增减电脑");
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
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已在进行中");
    if (state.phase === PHASE.FINISHED) {
      this.reseatBotsForNewGame(state);
    }
    if (this.seatedCount(state) < 2) return this.err(ws, "至少需要 2 名玩家（可补电脑）才能开赛");

    const now = Date.now();
    const seedArr = new Uint32Array(1);
    crypto.getRandomValues(seedArr);
    const field = M.generateMinefield(state.difficulty, seedArr[0] || now);

    state.phase = PHASE.PLAYING;
    state.field = field;
    state.progress = {};
    state.botNextAt = {};
    for (const num of this.seatedSeats(state)) {
      state.progress[String(num)] = M.createPlayerProgress(field);
      if (this.isBotSeat(state, num)) {
        const lv = botLevelAt(state, num) || "normal";
        const base = lv === "hard" ? 550 : lv === "easy" ? 1350 : 900;
        state.botNextAt[String(num)] = now + base + Math.floor(Math.random() * 250);
      }
    }
    state.startedAt = now;
    state.matchAt = now + M.MATCH_MS;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    this.beginEventStream(state);

    await this.setState(state);
    await this.broadcastState(state);
    await this.markLive(state);
    await this.queueTimer("match", state.matchAt);
    const cfg = M.difficultyConfig(state.difficulty);
    this.broadcast({ type: "system", text: `庄园排雷开赛（${cfg.label} · ${cfg.mines} 雷）！所有玩家共享同一安全起手区` });
    this.armBotLoop(state);
  }

  async handleCellOp(ws, a, state, data, op) {
    if (state.phase !== PHASE.PLAYING || !state.field) return this.err(ws, "当前不在对局中");
    if (a.player <= 0) return this.err(ws, "观战者不能操作雷盘");
    const prog = state.progress && state.progress[String(a.player)];
    if (!prog) return this.err(ws, "未找到你的雷盘");

    const r = Number(data && data.r);
    const c = Number(data && data.c);
    const now = Date.now();
    const res = op === "flag"
      ? M.applyToggleFlag(state.field, prog, r, c, now)
      : op === "chord"
        ? M.applyChord(state.field, prog, r, c, now, state.startedAt)
        : M.applyReveal(state.field, prog, r, c, now, state.startedAt);
    if (!res.ok) return this.err(ws, res.error || "操作无效");

    this.sendCellDelta(state, a.player, res, prog);

    if (res.hitMine) {
      if (res.eliminated) {
        this.broadcast({ type: "system", text: `${a.name} 护盾耗尽，遗憾出局！` });
      } else {
        this.broadcast({ type: "system", text: `${a.name} 误触地雷，剩余 ${prog.shields} 枚护盾` });
      }
    }

    const ended = await this.checkRaceEnd(state, now);
    if (!ended) {
      await this.setState(state);
      this.broadcastRacers(state);
    }
  }

  async handleGiveUp(ws, a, state) {
    if (state.phase !== PHASE.PLAYING || a.player <= 0) return this.err(ws, "当前无法认输");
    const prog = state.progress && state.progress[String(a.player)];
    if (!prog || !prog.alive) return;
    prog.alive = false;
    prog.shields = 0;
    prog.stunUntil = 0;
    this.broadcast({ type: "system", text: `${a.name} 放弃了本局排雷` });
    const ended = await this.checkRaceEnd(state, Date.now());
    if (!ended) {
      await this.setState(state);
      this.broadcastRacers(state);
    }
  }

  armBotLoop(state) {
    this.stopBotLoop();
    const bots = this.seatedSeats(state).filter((n) => this.isBotSeat(state, n) && state.progress[String(n)]?.alive);
    if (!bots.length || state.phase !== PHASE.PLAYING) return;
    const now = Date.now();
    let soonest = now + 900;
    for (const n of bots) {
      const t = Number(state.botNextAt[String(n)]) || (now + 700);
      if (t < soonest) soonest = t;
    }
    const waitMs = Math.max(120, Math.min(1800, soonest - now));
    this.queueTimer("bot", now + Math.max(waitMs + 400, 1500)).catch(() => {});
    this._botTimer = setTimeout(() => {
      this._botTimer = null;
      this.runExclusive(async () => {
        const cur = await this.getState();
        if (cur.phase === PHASE.PLAYING && cur.field) {
          await this.stepBots(cur, Date.now());
        }
      });
    }, waitMs);
  }

  async stepBots(state, now) {
    let anyMoved = false;
    for (const n of this.seatedSeats(state)) {
      if (!this.isBotSeat(state, n)) continue;
      const prog = state.progress[String(n)];
      if (!prog || !prog.alive || prog.finished) continue;
      if (prog.stunUntil && now < prog.stunUntil) continue;
      const due = Number(state.botNextAt[String(n)]) || 0;
      if (now < due) continue;

      const lv = botLevelAt(state, n) || "normal";
      const act = M.aiStep(state.field.rows, state.field.cols, prog, lv);
      const base = lv === "hard" ? 480 : lv === "easy" ? 1350 : 850;
      state.botNextAt[String(n)] = now + base + Math.floor(Math.random() * 260);
      if (!act) continue;

      const res = act.op === "flag"
        ? M.applyToggleFlag(state.field, prog, act.r, act.c, now)
        : act.op === "chord"
          ? M.applyChord(state.field, prog, act.r, act.c, now, state.startedAt)
          : M.applyReveal(state.field, prog, act.r, act.c, now, state.startedAt);
      if (res.ok) {
        anyMoved = true;
        this.sendCellDelta(state, n, res, prog);
        if (res.eliminated) {
          const name = state.seats[String(n)]?.name || `电脑 ${n}`;
          this.broadcast({ type: "system", text: `${name} 护盾耗尽出局` });
        }
        if (res.finished) break;
      }
    }

    const ended = await this.checkRaceEnd(state, now);
    if (!ended) {
      if (anyMoved) {
        await this.setState(state);
        this.broadcastRacers(state);
      }
      this.armBotLoop(state);
    }
  }

  async checkRaceEnd(state, now) {
    if (state.phase !== PHASE.PLAYING || !state.field) return true;
    const seated = this.seatedSeats(state);
    let someoneFinished = false;
    let aliveCount = 0;
    for (const n of seated) {
      const p = state.progress[String(n)];
      if (!p) continue;
      if (p.finished) someoneFinished = true;
      if (p.alive) aliveCount++;
    }
    if (someoneFinished) {
      await this.finishRace(state, "cleared", now);
      return true;
    }
    if (aliveCount === 0) {
      await this.finishRace(state, "all_eliminated", now);
      return true;
    }
    if (state.matchAt && now >= state.matchAt) {
      await this.finishRace(state, "timeout", now);
      return true;
    }
    return false;
  }

  async finishRace(state, reason, now = Date.now()) {
    this.stopBotLoop();
    await this.cancelTimer("bot");
    await this.cancelTimer("match");
    state.phase = PHASE.FINISHED;
    state.reason = reason;
    state.finishedAt = now;

    const ranked = this.buildRacers(state, now);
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
        rank: i + 1, pct: r.pct, shields: r.shields, finishMs: r.finishMs,
        isWinner: i === 0, delta: 0
      }));
      await this.setState(state);
      return;
    }

    const pids = humans.map((r) => state.seats[String(r.seat)].pid);
    const statsMap = await loadGameStatsMap(db, "mines", pids);
    const hasBot = ranked.some((r) => r.isBot);
    const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "mines", pids, now) : new Map();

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
        rank: i + 1, pct: r.pct, shields: r.shields, finishMs: r.finishMs,
        isWinner: won, delta
      });
      if (!r.isBot && s && s.pid) {
        stmts.push(upsertGameStatsStmt(db, {
          userId: s.pid, game: "mines", name: s.name,
          win: won ? 1 : 0, loss: won ? 0 : 1, draw: 0,
          delta, botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
        }));
        if (hasBot && delta > 0) {
          stmts.push(upsertBotGainStmt(db, { userId: s.pid, game: "mines", delta, now }));
        }
      }
    }

    state.scoreboard = scoreRows;
    await this.setState(state);

    const gameId = state.eventGameId || `${state.roomId}-${now}`;
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO games
        (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
         winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
       VALUES (?, ?, 'mines', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'null', ?)`
    ).bind(
      gameId, state.roomId || "",
      pids[0] || null, pids[1] || null,
      scoreRows[0]?.name || "第 1 名",
      scoreRows[1]?.name || "第 2 名",
      winnerSeat, state.reason || "cleared",
      state.field ? state.field.mineCount : 0,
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
    const top = ranked[0];
    if (top && !top.isBot) {
      const topSeat = state.seats[String(top.seat)];
      if (topSeat && topSeat.pid) {
        const keys = ["mines_win_1"];
        if (top.finished && top.shields === M.MAX_SHIELDS) keys.push("mines_flawless");
        if (top.finished && top.finishMs > 0 && top.finishMs <= 60000) keys.push("mines_speed_60");
        if (top.finished && state.difficulty === "master") keys.push("mines_master_win");
        await unlockAchievements(this.env, topSeat.pid, keys, gameId);
      }
    }
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前对局尚未结束");
    this.stopBotLoop();
    await this.cancelTimer("bot");
    await this.cancelTimer("match");
    this.reseatBotsForNewGame(state);
    state.phase = PHASE.WAITING;
    state.field = null;
    state.progress = {};
    state.botNextAt = {};
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    await this.setState(state);
    await this.broadcastState(state);
  }
}
