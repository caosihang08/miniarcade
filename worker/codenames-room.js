// MiniArcade 第十款：行动代号（Codenames · 2–12 人词盘推理派对）
// 服务端权威：词库与阵营色表仅留在服务端；非队长与观战者绝拿不到未翻开卡牌的真实颜色。
import { RoomCore } from "./room-core.js";
import { gamesPlayed, clampRating, BASE_RATING, dayKey } from "./rating.js";
import { hostInfo } from "./room-host.js";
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
    this.broadcast({ type: "system", text: "有成员离席，本局作废" });
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    this.stopAiTimer();
    state.phase = PHASE.FINISHED;
    state.reason = "abort";
    state.winner = "";
    await this.broadcastState(state);
    await this.setState(state);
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

  async webSocketClose(ws) {
    await this.runExclusive(() => this.handleClose(ws));
  }

  async webSocketError(ws) {
    await this.runExclusive(() => this.handleClose(ws));
  }

  async alarm() {
    await this.runExclusive(async () => {
      const state = await this.getState();
      const expired = await this.settleExpiredSeats(state);
      if (expired.removed) {
        if (await this.hostVacancy(state)) return;
        await this.broadcastState(state);
      }
      if (state.phase === PHASE.PLAYING) {
        await this.maybeRunAiTurn(state);
      }
    });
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
      if (!a || a.player !== 0) continue;
      const key = a.pid || a.name;
      if (!spectators.has(key)) {
        spectators.set(key, { player: 0, name: a.name, uid: a.uid || "", connected: true, silent: !!a.silent });
      } else if (a.silent) {
        spectators.get(key).silent = true;
      }
    }
    for (const sp of spectators.values()) {
      if (!sp.silent) list.push({ player: 0, name: sp.name, uid: sp.uid, connected: true });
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
    await this.broadcastState(state);
    await this.setState(state);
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
    await this.broadcastState(state);
    await this.setState(state);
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

    await this.broadcastState(state);
    await this.setState(state);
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
      await this.broadcastState(state);
      await this.setState(state);
      this.scheduleAiIfNeeded(state);
      return;
    }
    if (g.step === "guess" && !this.teamHasHumanInRole(state, team, "operative")) {
      const idx = CN.aiPickGuess(g, team);
      if (idx >= 0) {
        CN.applyGuess(g, team, idx, "AI 队员");
        if (g.step === "finished") {
          await this.finishGame(state);
        } else {
          await this.broadcastState(state);
          await this.setState(state);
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
    await this.broadcastState(state);
    await this.setState(state);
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
      await this.broadcastState(state);
      await this.setState(state);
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
    await this.broadcastState(state);
    await this.setState(state);
    this.scheduleAiIfNeeded(state);
  }

  async finishGame(state) {
    this.stopAiTimer();
    state.phase = PHASE.FINISHED;
    state.finishedAt = Date.now();
    state.winner = state.game.winner;
    state.reason = state.game.reason;
    await this.broadcastState(state);
    await this.setState(state);
    await this.settleResult(state);
  }

  async settleResult(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    await this.clearLive(state);

    const seated = this.seatedSeats(state);
    const winTeam = state.winner;
    this.judgeSettle(state, seated.map((n) => ({
      seat: n,
      won: !!(state.roles[String(n)] && state.roles[String(n)].team === winTeam)
    })));

    const db = this.env.DB;
    if (!db || !winTeam) return;
    const humans = seated.filter((n) => !this.isBotSeat(state, n));
    if (!humans.length) return;
    const hasBot = seated.some((n) => this.isBotSeat(state, n));
    const now = Date.now();
    const today = dayKey(now);
    const pids = humans.map((n) => state.seats[String(n)].pid);
    const ph = pids.map(() => "?").join(",");
    const existingRows = (await db.prepare(
      `SELECT user_id, rating FROM game_stats WHERE game = 'codenames' AND user_id IN (${ph})`
    ).bind(...pids).all().catch(() => ({ results: [] }))).results || [];
    const ratingMap = new Map(existingRows.map((r) => [r.user_id, Number(r.rating) || BASE_RATING]));

    const stmts = [];
    const scoreRows = [];
    for (const n of humans) {
      const s = state.seats[String(n)];
      const team = state.roles[String(n)]?.team || "red";
      const won = team === winTeam;
      const oldRating = ratingMap.get(s.pid) || BASE_RATING;
      let delta = won ? 16 : -14;
      if (hasBot && delta > 0) delta = Math.max(1, Math.round(delta * 0.5));
      const nextRating = clampRating(oldRating + delta);
      scoreRows.push({ seat: n, uid: s.uid || "", name: s.name, team, isWinner: won, delta });
      stmts.push(db.prepare(
        `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
         VALUES (?, 'codenames', ?, ?, ?, 0, ?, ?, 0, ?)
         ON CONFLICT(user_id, game) DO UPDATE SET
           name = excluded.name,
           wins = game_stats.wins + excluded.wins,
           losses = game_stats.losses + excluded.losses,
           rating = excluded.rating,
           updated_at = excluded.updated_at`
      ).bind(s.pid, s.name, won ? 1 : 0, won ? 0 : 1, nextRating, today, now));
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
      pids[0] || "", pids[1] || "",
      state.seats[String(humans[0])]?.name || "红队",
      state.seats[String(humans[1])]?.name || "蓝队",
      winTeam === "red" ? 1 : 2, state.reason || "all_found",
      movesCount, Math.max(0, now - (state.startedAt || now)),
      JSON.stringify(pids), JSON.stringify(scoreRows), now
    ));
    if (stmts.length) await db.batch(stmts).catch(() => {});
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前对局尚未结束");
    this.stopAiTimer();
    state.phase = PHASE.WAITING;
    state.game = null;
    state.winner = "";
    state.reason = "";
    state.settledAt = 0;
    await this.broadcastState(state);
    await this.setState(state);
  }
}
