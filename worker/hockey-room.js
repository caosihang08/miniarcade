// MiniArcade 第十一款：霓虹桌面冰球（Neon Air Hockey · 2 人 30Hz 权威物理 + 60fps 客户端预测）
// 架构与 SnakeRoom 同源：有连接时内存自校正 setTimeout 驱动 33ms 物理帧、先广播后落盘、零锁 ping/pong。
import { RoomCore } from "./room-core.js";
import {
  gamesPlayed, BASE_RATING, dayKey, gomokuDeltas,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { isBotPid, botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import * as H from "./hockey-rules.js";

const SEATS = [1, 2];
const MAX_PLAYERS = 2;
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class HockeyRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "hockey", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      game: null,
      startedAt: 0,
      matchAt: 0,
      lastTickAt: 0,
      finishedAt: 0,
      winner: 0,
      reason: "",
      settledAt: 0,
      rematchBy: 0
    };
  }

  clearCache() {
    this.stopFastTick();
    super.clearCache();
  }

  stopFastTick() {
    if (this._fastTickTimer) {
      clearTimeout(this._fastTickTimer);
      this._fastTickTimer = null;
    }
  }

  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    this.stopFastTick();
    state.phase = PHASE.FINISHED;
    state.winner = 0;
    state.reason = "abort";
    this.broadcast({ type: "system", text: "有玩家掉线超时，本局作废" });
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    this.stopFastTick();
    await this.cancelTimer("tick");
    await this.cancelTimer("match");
    state.phase = PHASE.FINISHED;
    state.winner = 0;
    state.reason = "abort";
    await this.setState(state);
    await this.broadcastState(state);
    await this.clearLive(state);
    this.broadcast({ type: "system", text: `${a.name} 离开了房间，本局作废` });
    return true;
  }

  armFastTick(state) {
    if (state.phase !== PHASE.PLAYING || !state.game) {
      this.stopFastTick();
      return false;
    }
    if (!this.ctx.getWebSockets().length) {
      this.stopFastTick();
      return false;
    }
    if (this._fastTickTimer) return true;
    const now = Date.now();
    const delay = Math.max(4, (state.lastTickAt || now) + H.TICK_MS - now);
    this._fastTickTimer = setTimeout(() => {
      this._fastTickTimer = null;
      this.runExclusive(() => this.onPhysicsTick()).catch(() => {});
    }, delay);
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
    server.send(JSON.stringify({ ...this.snapshotFor(state, player), type: "welcome", player }));
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
    if (state.phase === PHASE.PLAYING) this.armFastTick(state);
  }

  async webSocketMessage(ws, message) {
    if (typeof message === "string" && message.length > 32768) return;
    if (this.tryFastPong(ws, message)) return;
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }

    // 高频球拍移动（move）直接写入内存态，零存储 I/O、零排队卡顿！
    if (data.type === "move") {
      const fastA = ws.deserializeAttachment();
      if (fastA && !fastA.kicked && fastA.player > 0 && this._stateCache && this._stateCache.phase === PHASE.PLAYING && this._stateCache.game) {
        const m = this._stateCache.game.mallets[fastA.player];
        if (m) {
          const cl = H.clampMallet(fastA.player, data.x, data.y);
          m.tx = cl.x;
          m.ty = cl.y;
        }
        return;
      }
    }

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
      case "move": {
        if (a.player > 0 && state.phase === PHASE.PLAYING && state.game) {
          const cl = H.clampMallet(a.player, data.x, data.y);
          state.game.mallets[a.player].tx = cl.x;
          state.game.mallets[a.player].ty = cl.y;
        }
        break;
      }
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
    if (!this.ctx.getWebSockets().length) this.stopFastTick();
  }

  async onTimer(t) {
    if (t.kind === "tick" || t.kind === "match") {
      await this.runExclusive(async () => {
        const state = await this.getState();
        if (state.phase === PHASE.PLAYING && state.game) {
          await this.onPhysicsTick();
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

  snapshotFor(state, seat) {
    return {
      type: "state",
      game: "hockey",
      phase: state.phase,
      roomId: state.roomId,
      mySeat: seat,
      players: this.getPlayerList(state),
      match: state.game ? H.packFrame(state.game) : null,
      winner: state.winner,
      reason: state.reason,
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  async broadcastState(state) {
    const base = this.snapshotFor(state, 0);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a) continue;
      try { ws.send(JSON.stringify({ ...base, mySeat: a.player || 0 })); } catch (e) { /* 忽略 */ }
    }
    await this.syncRoomRow(state);
  }

  async handleBot(ws, a, state, data, adding) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以增减电脑");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局中不能增减电脑");
    if (adding) {
      const targetSeat = SEATS.find((n) => !state.seats[String(n)]);
      if (!targetSeat) return this.err(ws, "座位已满");
      const res = addBot(state, targetSeat, (data && data.level) || "normal", MAX_PLAYERS);
      if (res && res.error) return this.err(ws, res.error);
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
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已在进行");
    if (this.seatedCount(state) < 2) return this.err(ws, "需要 2 位玩家（可先补电脑）才能开局");

    const now = Date.now();
    state.phase = PHASE.PLAYING;
    state.game = H.createMatch();
    state.startedAt = now;
    state.lastTickAt = now;
    state.matchAt = now + H.MATCH_MS;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    this.beginEventStream(state);

    await this.setState(state);
    await this.broadcastState(state);
    await this.markLive(state);
    await this.queueTimer("match", state.matchAt);
    await this.queueTimer("tick", now + 1500);
    this.armFastTick(state);
  }

  async onPhysicsTick() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !state.game) {
      this.stopFastTick();
      return;
    }
    const now = Date.now();
    state.lastTickAt = now;

    // AI 驱动电脑座位
    for (const seat of SEATS) {
      if (this.isBotSeat(state, seat)) {
        const tgt = H.aiTarget(state.game, seat, botLevelAt(state, seat) || "normal");
        state.game.mallets[seat].tx = tgt.x;
        state.game.mallets[seat].ty = tgt.y;
      }
    }

    const res = H.stepPhysics(state.game);

    // 超时判胜（5 分钟到点按比分定胜负）
    if (!state.game.winner && state.matchAt && now >= state.matchAt) {
      const s1 = state.game.scores[1], s2 = state.game.scores[2];
      state.game.winner = s1 > s2 ? 1 : s2 > s1 ? 2 : 0;
      state.game.reason = "timeout";
    }

    // 先广播再节流落盘（彻底规避 DO Output Gate 缓冲延迟）
    const frame = H.packFrame(state.game);
    if (res.goalBy) frame.goalBy = res.goalBy;
    if (res.hit) frame.hit = 1;
    if (res.wall) frame.wall = 1;
    this.broadcast(frame);

    if (state.game.winner || state.game.reason === "timeout") {
      this.stopFastTick();
      await this.cancelTimer("tick");
      await this.cancelTimer("match");
      state.phase = PHASE.FINISHED;
      state.finishedAt = now;
      state.winner = state.game.winner;
      state.reason = state.game.reason;
      await this.setState(state);
      await this.broadcastState(state);
      await this.settleResult(state);
      return;
    }

    this.persistSoon(state, 500);
    this.armFastTick(state);
  }

  async settleResult(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    await this.clearLive(state);

    const winner = state.winner;
    const db = this.env.DB;
    const humans = SEATS.filter((n) => state.seats[String(n)] && !this.isBotSeat(state, n));
    if (db && humans.length && state.reason !== "abort") {
      const now = Date.now();
      const today = dayKey(now);
      const pids = humans.map((n) => state.seats[String(n)].pid).filter(Boolean);
      const statsMap = await loadGameStatsMap(db, "hockey", pids);
      const hasBot = SEATS.some((n) => this.isBotSeat(state, n));
      const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "hockey", pids, now) : new Map();

      const side = SEATS.map((n) => {
        const s = state.seats[String(n)];
        const bot = this.isBotSeat(state, n);
        const row = (!bot && s && s.pid) ? statsMap.get(s.pid) : null;
        return {
          num: n, s, bot,
          rating: bot ? botVirtualRating(botLevelAt(state, n)) : (row?.rating ?? BASE_RATING),
          games: bot ? BOT_VIRTUAL_GAMES : gamesPlayed(row),
          botDay: row?.bot_day || "",
          botGain: row?.bot_gain || 0
        };
      });
      const score1 = winner === 1 ? 1 : (winner === 2 ? 0 : 0.5);
      const [d1, d2] = gomokuDeltas({
        rating1: side[0].rating, rating2: side[1].rating,
        score1, games1: side[0].games, games2: side[1].games
      });
      const applied = settleWithBots([d1, d2], [side[0].bot, side[1].bot], humans.length, 2).applied;

      const stmts = [];
      const deltaBySeat = {};
      for (let i = 0; i < side.length; i++) {
        const p = side[i];
        if (p.bot || !p.s || !p.s.pid) continue;
        const isDraw = winner === 0;
        const won = winner === p.num;
        let delta = applied[i] || 0;
        let botDay = p.botDay;
        let botGain = p.botGain;
        if (hasBot) {
          const c = capBotGain(delta, today, botDay, botGain, weeklyGain.get(p.s.pid) || 0);
          delta = c.delta;
          botDay = c.day;
          botGain = c.gain;
        }
        deltaBySeat[p.num] = delta;
        stmts.push(upsertGameStatsStmt(db, {
          userId: p.s.pid, game: "hockey", name: p.s.name,
          win: won ? 1 : 0, loss: (!isDraw && !won) ? 1 : 0, draw: isDraw ? 1 : 0,
          delta, botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
        }));
        if (hasBot && delta > 0) {
          stmts.push(upsertBotGainStmt(db, { userId: p.s.pid, game: "hockey", delta, now }));
        }
      }
      const s1 = state.seats["1"], s2 = state.seats["2"];
      const sc = (state.game && state.game.scores) || { 1: 0, 2: 0 };
      const gameId = state.eventGameId || `${state.roomId}-${now}`;
      stmts.push(db.prepare(
        `INSERT OR IGNORE INTO games
          (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
           winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
         VALUES (?, ?, 'hockey', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'null', ?)`
      ).bind(
        gameId, state.roomId || "",
        (s1 && s1.pid && !isBotPid(s1.pid)) ? s1.pid : null,
        (s2 && s2.pid && !isBotPid(s2.pid)) ? s2.pid : null,
        (s1 && s1.name) || "1 号位", (s2 && s2.name) || "2 号位",
        winner || 0, state.reason || "score",
        (sc[1] || 0) + (sc[2] || 0), Math.max(0, now - (state.startedAt || now)),
        JSON.stringify(pids), JSON.stringify([
          { seat: 1, uid: (s1 && !isBotPid(s1.pid) && s1.uid) || "", name: (s1 && s1.name) || "1 号位", score: sc[1] || 0, isWinner: winner === 1, delta: deltaBySeat[1] || 0 },
          { seat: 2, uid: (s2 && !isBotPid(s2.pid) && s2.uid) || "", name: (s2 && s2.name) || "2 号位", score: sc[2] || 0, isWinner: winner === 2, delta: deltaBySeat[2] || 0 }
        ]), now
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

    // T1 成就：在 db.batch 落库之后执行
    if (state.reason !== "abort") {
      this.judgeSettle(state, SEATS.map((n) => ({ seat: n, won: winner === n })));
    }
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前对局尚未结束");
    this.stopFastTick();
    await this.cancelTimer("tick");
    await this.cancelTimer("match");
    state.phase = PHASE.WAITING;
    state.game = null;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    await this.setState(state);
    await this.broadcastState(state);
  }
}
