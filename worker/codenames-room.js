// MiniArcade 第十款：行动代号（Codenames · 2–12 人词盘推理派对）
// 服务端权威：词库与阵营色表仅留在服务端；非队长与观战者绝拿不到未翻开卡牌的真实颜色。
import { RoomCore } from "./room-core.js";
import {
  gamesPlayed, BASE_RATING, dayKey, pairDelta,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { isBotPid, botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import * as CN from "./codenames-rules.js";

const MAX_SEATS = 12;
const SEATS = Array.from({ length: MAX_SEATS }, (_, i) => i + 1);
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class CodenamesRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "codenames", seats: SEATS, maxPlayers: MAX_SEATS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      roles: {},        // seatStr -> { team: "red"|"blue", role: "spymaster"|"operative" }
      game: null,
      startedAt: 0,
      finishedAt: 0,
      winner: "",
      reason: "",
      settledAt: 0,
      rematchBy: 0
    };
  }

  clearCache() {
    this.stopAiTimer();
    super.clearCache();
  }

  stopAiTimer() {
    if (this._aiTimer) {
      clearTimeout(this._aiTimer);
      this._aiTimer = null;
    }
  }

  onSeatVacated(state, seat) {
    if (state.roles) delete state.roles[String(seat)];
  }

  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    this.stopAiTimer();
    state.phase = PHASE.FINISHED;
    state.reason = "abort";
    state.winner = "";
    if (state.game) {
      state.game.step = "finished";
      state.game.reason = "abort";
      state.game.winner = "";
    }
    this.broadcast({ type: "system", text: "有成员离席，本局作废" });
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    this.stopAiTimer();
    await this.cancelTimer("ai");
    state.phase = PHASE.FINISHED;
    state.reason = "abort";
    state.winner = "";
    if (state.game) {
      state.game.step = "finished";
      state.game.reason = "abort";
      state.game.winner = "";
    }
    await this.setState(state);
    await this.broadcastState(state);
    await this.clearLive(state);
    this.broadcast({ type: "system", text: `${a.name} 离开了房间，本局作废` });
    return true;
  }

  ensureRole(state, seat) {
    if (!state.roles) state.roles = {};
    const k = String(seat);
    if (state.roles[k]) return state.roles[k];
    // 自动交替分配红蓝队，并优先把空队长位补给首位入座成员
    let redCnt = 0, blueCnt = 0, hasRedSpy = false, hasBlueSpy = false;
    for (const n of this.seatedSeats(state)) {
      const r = state.roles[String(n)];
      if (!r) continue;
      if (r.team === "red") { redCnt++; if (r.role === "spymaster") hasRedSpy = true; }
      else { blueCnt++; if (r.role === "spymaster") hasBlueSpy = true; }
    }
    const team = redCnt <= blueCnt ? "red" : "blue";
    const needSpy = team === "red" ? !hasRedSpy : !hasBlueSpy;
    state.roles[k] = { team, role: needSpy ? "spymaster" : "operative" };
    return state.roles[k];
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
    if (player > 0) this.ensureRole(state, player);
    await this.setState(state);
    this.sendStateTo(server, state, player);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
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
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "setTeam": await this.handleSetTeam(ws, a, state, data); break;
      case "start": await this.handleStart(ws, a, state); break;
      case "clue": await this.handleClue(ws, a, state, data); break;
      case "guess": await this.handleGuess(ws, a, state, data); break;
      case "endTurn": await this.handleEndTurn(ws, a, state); break;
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

  async onTimer(t) {
    if (t.kind === "ai") {
      await this.runExclusive(async () => {
        const state = await this.getState();
        if (state.phase === PHASE.PLAYING) await this.maybeRunAiTurn(state);
      });
    }
  }

  isSpymasterSeat(state, seat) {
    if (!seat || seat <= 0) return false;
    const r = state.roles && state.roles[String(seat)];
    return !!(r && r.role === "spymaster");
  }

  getPlayerList(state) {
    const list = [];
    for (const num of this.seatNumbers()) {
      const s = state.seats[String(num)];
      if (!s) continue;
      const role = this.ensureRole(state, num);
      list.push({
        player: num,
        name: s.name,
        uid: s.uid || "",
        connected: s.connected,
        isBot: this.isBotSeat(state, num),
        botLevel: botLevelAt(state, num),
        isHost: s.pid === state.hostPid,
        team: role.team,
        role: role.role
      });
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked || a.player !== 0) continue;
      const key = a.pid || a.name;
      if (!spectators.has(key)) {
        spectators.set(key, {
          player: 0, name: a.name, uid: a.uid || "", connected: true,
          silent: !!a.silent, isHost: a.pid === state.hostPid, joinedAt: a.joinedAt || 0
        });
      } else if (a.silent) {
        spectators.get(key).silent = true;
      }
    }
    for (const sp of spectators.values()) {
      if (!sp.silent) {
        list.push({
          player: 0, name: sp.name, uid: sp.uid, connected: true,
          isHost: sp.isHost, joinedAt: sp.joinedAt
        });
      }
    }
    return list;
  }

  snapshotFor(state, seat) {
    const isSpy = this.isSpymasterSeat(state, seat);
    const role = seat > 0 && state.roles ? (state.roles[String(seat)] || null) : null;
    return {
      type: "state",
      game: "codenames",
      phase: state.phase,
      roomId: state.roomId,
      mySeat: seat,
      myRole: role,
      players: this.getPlayerList(state),
      board: CN.publicGameSnapshot(state.game, isSpy),
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state, seat) {
    const snap = this.snapshotFor(state, seat);
    try { ws.send(JSON.stringify({ ...snap, type: "welcome", player: seat })); } catch (e) { /* 忽略 */ }
  }

  async broadcastState(state) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a) continue;
      const snap = this.snapshotFor(state, a.player || 0);
      try { ws.send(JSON.stringify(snap)); } catch (e) { /* 忽略 */ }
    }
    await this.syncRoomRow(state);
  }

  async handleSetTeam(ws, a, state, data) {
    if (a.player <= 0) return this.err(ws, "请先入座再选择阵营");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中不能切换阵营");
    const team = data.team === "blue" ? "blue" : "red";
    const role = data.role === "spymaster" ? "spymaster" : "operative";
    // 每队最多 1 名队长：若该队已有其他队长则降其为队员
    if (role === "spymaster") {
      for (const n of this.seatedSeats(state)) {
        if (n === a.player) continue;
        const r = state.roles[String(n)];
        if (r && r.team === team && r.role === "spymaster") r.role = "operative";
      }
    }
    state.roles[String(a.player)] = { team, role };
    await this.setState(state);
    await this.broadcastState(state);
  }

  async handleBot(ws, a, state, data, adding) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以增减电脑");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局中不能增减电脑");
    const seat = Number(data && data.seat);
    if (adding) {
      const targetSeat = (Number.isInteger(seat) && seat >= 1 && seat <= MAX_SEATS && !state.seats[String(seat)])
        ? seat
        : SEATS.find((n) => !state.seats[String(n)]);
      if (!targetSeat) return this.err(ws, "房间已满员");
      const level = (data && data.level) || "normal";
      const res = addBot(state, targetSeat, level, MAX_SEATS);
      if (res && res.error) return this.err(ws, res.error);
      this.ensureRole(state, targetSeat);
    } else {
      if (!this.isBotSeat(state, seat)) return this.err(ws, "该座位不是电脑");
      removeBot(state, seat);
      delete state.roles[String(seat)];
    }
    await this.setState(state);
    await this.broadcastState(state);
  }

  async handleStart(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始对局");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "至少需要 2 名玩家（可先补电脑）才能开局");

    for (const n of seated) this.ensureRole(state, n);
    // 确保红蓝两队至少各有 1 人
    const reds = seated.filter((n) => state.roles[String(n)].team === "red");
    const blues = seated.filter((n) => state.roles[String(n)].team === "blue");
    if (!reds.length) state.roles[String(seated[0])] = { team: "red", role: "spymaster" };
    if (!blues.length) state.roles[String(seated[seated.length - 1])] = { team: "blue", role: "spymaster" };

    state.phase = PHASE.PLAYING;
    state.game = CN.createBoardState();
    state.startedAt = Date.now();
    state.finishedAt = 0;
    state.winner = "";
    state.reason = "";
    state.settledAt = 0;
    state.rematchBy = 0;
    this.beginEventStream(state);

    await this.setState(state);
    await this.broadcastState(state);
    await this.markLive(state);
    this.scheduleAiIfNeeded(state);
  }

  teamHasHumanInRole(state, team, role) {
    return this.seatedSeats(state).some((n) => {
      const r = state.roles[String(n)];
      return r && r.team === team && r.role === role && !this.isBotSeat(state, n);
    });
  }

  scheduleAiIfNeeded(state) {
    this.stopAiTimer();
    if (state.phase !== PHASE.PLAYING || !state.game) return;
    const g = state.game;
    const needRole = g.step === "clue" ? "spymaster" : "operative";
    // 若当前回合对应角色没有真人（全电脑或该队仅 1 名队员充当猜手时由 AI 队长代发线索），自动托管
    if (!this.teamHasHumanInRole(state, g.turn, needRole)) {
      // 同步挂持久化 DO alarm 兜底，防止休眠丢 setTimeout 死锁
      this.ctx.waitUntil(this.queueTimer("ai", Date.now() + 1800).catch(() => {}));
      this._aiTimer = setTimeout(() => {
        this._aiTimer = null;
        this.runExclusive(async () => {
          const st = await this.getState();
          await this.maybeRunAiTurn(st);
        }).catch(() => {});
      }, 900);
    }
  }

  async maybeRunAiTurn(state) {
    if (state.phase !== PHASE.PLAYING || !state.game) return;
    const g = state.game;
    const team = g.turn;
    if (g.step === "clue" && !this.teamHasHumanInRole(state, team, "spymaster")) {
      const clue = CN.aiPickClue(g, team);
      CN.applyClue(g, team, clue.word, clue.count, "AI 队长");
      await this.setState(state);
      await this.broadcastState(state);
      this.scheduleAiIfNeeded(state);
      return;
    }
    if (g.step === "guess" && !this.teamHasHumanInRole(state, team, "operative")) {
      // 防止借 count=0（无限猜）让 AI 队员一回合扫盘：最多按线索数（0 视作 1）猜完即主动结束回合
      const limit = Math.max(1, Number(g.clue && g.clue.count) || 1);
      if ((Number(g.guessesMade) || 0) >= limit) {
        CN.applyEndTurn(g, team, "AI 队员");
        await this.setState(state);
        await this.broadcastState(state);
        this.scheduleAiIfNeeded(state);
        return;
      }
      const idx = CN.aiPickGuess(g, team);
      if (idx >= 0) {
        CN.applyGuess(g, team, idx, "AI 队员");
        if (g.step === "finished") {
          await this.finishGame(state);
        } else {
          await this.setState(state);
          await this.broadcastState(state);
          this.scheduleAiIfNeeded(state);
        }
      }
    }
  }

  async handleClue(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING || !state.game) return this.err(ws, "当前未在对局中");
    const role = state.roles && state.roles[String(a.player)];
    if (!role || role.role !== "spymaster") return this.err(ws, "只有本队队长可以发送线索");
    const res = CN.applyClue(state.game, role.team, data.word, data.count, a.name);
    if (res.error) return this.err(ws, res.error);
    await this.setState(state);
    await this.broadcastState(state);
    this.scheduleAiIfNeeded(state);
  }

  async handleGuess(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING || !state.game) return this.err(ws, "当前未在对局中");
    const role = state.roles && state.roles[String(a.player)];
    if (!role || role.team !== state.game.turn) return this.err(ws, "现在轮到对方队伍行动");
    // 2 人房中队长若没有同队队员，也允许队长跳过限制？不，队长看得到全盘底色，绝不能亲自猜牌！
    if (role.role === "spymaster") return this.err(ws, "队长已看到全部底色，请等待队友猜词");
    const res = CN.applyGuess(state.game, role.team, data.index, a.name);
    if (res.error) return this.err(ws, res.error);
    if (state.game.step === "finished") {
      await this.finishGame(state);
    } else {
      await this.setState(state);
      await this.broadcastState(state);
      this.scheduleAiIfNeeded(state);
    }
  }

  async handleEndTurn(ws, a, state) {
    if (state.phase !== PHASE.PLAYING || !state.game) return this.err(ws, "当前未在对局中");
    const role = state.roles && state.roles[String(a.player)];
    if (!role || role.team !== state.game.turn || role.role === "spymaster") {
      return this.err(ws, "只有当前回合的猜词队员可以结束本轮");
    }
    const res = CN.applyEndTurn(state.game, role.team, a.name);
    if (res.error) return this.err(ws, res.error);
    await this.setState(state);
    await this.broadcastState(state);
    this.scheduleAiIfNeeded(state);
  }

  async finishGame(state) {
    this.stopAiTimer();
    await this.cancelTimer("ai");
    state.phase = PHASE.FINISHED;
    state.finishedAt = Date.now();
    state.winner = state.game.winner;
    state.reason = state.game.reason;
    await this.setState(state);
    await this.broadcastState(state);
    await this.settleResult(state);
  }

  async settleResult(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    await this.clearLive(state);

    const seated = this.seatedSeats(state);
    const winTeam = state.winner;
    const db = this.env.DB;
    if (db && winTeam) {
      const humans = seated.filter((n) => !this.isBotSeat(state, n));
      if (humans.length) {
        const now = Date.now();
        const today = dayKey(now);
        const pids = humans.map((n) => state.seats[String(n)].pid).filter(Boolean);
        const statsMap = await loadGameStatsMap(db, "codenames", pids);
        const hasBot = seated.some((n) => this.isBotSeat(state, n));
        const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "codenames", pids, now) : new Map();

        const side = seated.map((n) => {
          const s = state.seats[String(n)];
          const bot = this.isBotSeat(state, n);
          const row = (!bot && s && s.pid) ? statsMap.get(s.pid) : null;
          const team = state.roles[String(n)]?.team || "red";
          return {
            seat: n, s, bot, team,
            rating: bot ? botVirtualRating(botLevelAt(state, n)) : (row?.rating ?? BASE_RATING),
            games: bot ? BOT_VIRTUAL_GAMES : gamesPlayed(row),
            botDay: row?.bot_day || "",
            botGain: row?.bot_gain || 0
          };
        });
        const reds = side.filter((p) => p.team === "red");
        const blues = side.filter((p) => p.team === "blue");
        const avg = (arr, fn, def) => (arr.length ? arr.reduce((a, x) => a + fn(x), 0) / arr.length : def);
        const redRating = avg(reds, (x) => x.rating, BASE_RATING);
        const blueRating = avg(blues, (x) => x.rating, BASE_RATING);
        const redGames = avg(reds, (x) => x.games, 0);
        const blueGames = avg(blues, (x) => x.games, 0);
        const rawRed = Math.round(pairDelta(redRating, blueRating, winTeam === "red" ? 1 : 0, redGames, blueGames));
        const redDelta = winTeam === "red" ? Math.max(1, rawRed) : Math.min(-1, rawRed);
        const rawDeltas = side.map((p) => (p.team === "red" ? redDelta : -redDelta));
        const applied = settleWithBots(rawDeltas, side.map((p) => p.bot), humans.length, side.length).applied;

        const stmts = [];
        const scoreRows = [];
        for (let i = 0; i < side.length; i++) {
          const p = side[i];
          if (p.bot || !p.s || !p.s.pid) continue;
          const won = p.team === winTeam;
          let delta = applied[i] || 0;
          let botDay = p.botDay;
          let botGain = p.botGain;
          if (hasBot) {
            const c = capBotGain(delta, today, botDay, botGain, weeklyGain.get(p.s.pid) || 0);
            delta = c.delta;
            botDay = c.day;
            botGain = c.gain;
          }
          scoreRows.push({ seat: p.seat, uid: p.s.uid || "", name: p.s.name, team: p.team, isWinner: won, delta });
          stmts.push(upsertGameStatsStmt(db, {
            userId: p.s.pid, game: "codenames", name: p.s.name,
            win: won ? 1 : 0, loss: won ? 0 : 1, draw: 0, delta,
            botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
          }));
          if (hasBot && delta > 0) {
            stmts.push(upsertBotGainStmt(db, { userId: p.s.pid, game: "codenames", delta, now }));
          }
        }
        const gameId = state.eventGameId || `${state.roomId}-${now}`;
        const movesCount = (state.game && Array.isArray(state.game.history)) ? state.game.history.length : 0;
        stmts.push(db.prepare(
          `INSERT OR IGNORE INTO games
            (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
             winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
           VALUES (?, ?, 'codenames', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'null', ?)`
        ).bind(
          gameId, state.roomId || "",
          pids[0] || null, pids[1] || null,
          state.seats[String(humans[0])]?.name || "红队",
          state.seats[String(humans[1])]?.name || "蓝队",
          winTeam === "red" ? 1 : 2, state.reason || "all_found",
          movesCount, Math.max(0, now - (state.startedAt || now)),
          JSON.stringify(pids), JSON.stringify(scoreRows), now
        ));
        if (stmts.length) {
          try {
            await runBatch(db, stmts);
            this.broadcast({ type: "leaderboardUpdated" });
          } catch (e) {
            this.broadcast({ type: "leaderboardStale" });
          }
        }
      }
    }

    // T1 成就：在 db.batch 落库之后执行，避免查 games / game_stats 竞态漏算本局
    if (winTeam) {
      this.judgeSettle(state, seated.map((n) => ({
        seat: n,
        won: !!(state.roles[String(n)] && state.roles[String(n)].team === winTeam)
      })));
    }
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前对局尚未结束");
    this.stopAiTimer();
    await this.cancelTimer("ai");
    state.phase = PHASE.WAITING;
    state.game = null;
    state.winner = "";
    state.reason = "";
    state.settledAt = 0;
    await this.setState(state);
    await this.broadcastState(state);
  }
}
