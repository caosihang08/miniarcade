// MiniArcade 第十二款：黑白棋 / 奥赛罗（Reversi / Othello · 2 人 1v1 翻转逆袭轻棋）
// 服务端权威：所有合法落点、夹击翻子、无子自动过手与数子判胜均由 worker/reversi-rules.js 判定。
import { RoomCore } from "./room-core.js";
import {
  gomokuDeltas, gamesPlayed, BASE_RATING, dayKey,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { isBotPid, botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import { unlockAchievements } from "./achievements.js";
import * as R from "./reversi-rules.js";

const MAX_PLAYERS = 2;
const SEATS = [1, 2];
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class ReversiRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "reversi", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      board: R.createBoard(),
      turn: R.BLACK,
      moves: [],         // [[r, c, player], ...]
      replayMoves: [],   // [[r, c, player, flipCount], ...]
      lastMove: null,    // { r, c, player, flips }
      counts: { black: 2, white: 2, empty: 60 },
      maxFlipBy: { 1: 0, 2: 0 },
      startedAt: 0,
      finishedAt: 0,
      winner: 0,         // 1=黑, 2=白, 3=平局, 0=未定/作废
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
    if (state.phase !== PHASE.PLAYING) return false;
    this.stopBotTimer();
    const alive = SEATS.filter((n) => !!state.seats[String(n)]);
    if (alive.length === 1) {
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
    this.broadcast({ type: "system", text: "双方均已离席，本局作废" });
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    this.stopBotTimer();
    await this.cancelTimer("bot");
    const other = a.player === 1 ? 2 : 1;
    state.phase = PHASE.FINISHED;
    state.finishedAt = Date.now();
    if (state.seats[String(other)] && state.moves.length >= 2) {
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
    if (state.phase === PHASE.PLAYING && this.isBotSeat(state, state.turn)) {
      this.scheduleBotTurn(state);
    }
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
      if (state.phase === PHASE.FINISHED && state.winner && !state.settledAt) {
        await this.settleResult(state);
        await this.destroyBotsAfterSettle(state);
      }
      if (await this.hostVacancy(state)) return;
    }

    switch (data.type) {
      case "start": await this.handleStart(ws, a, state); break;
      case "move": await this.handleMove(ws, a, state, data); break;
      case "resign": await this.handleResign(ws, a, state); break;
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
    if (!this.ctx.getWebSockets().length) this.stopBotTimer();
  }

  async onTimer(t) {
    if (t.kind === "bot") {
      await this.runExclusive(async () => {
        const state = await this.getState();
        if (state.phase === PHASE.PLAYING && this.isBotSeat(state, state.turn)) {
          await this.runBotMove(state);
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
    const legal = (state.phase === PHASE.PLAYING && seat === state.turn)
      ? R.legalMoves(state.board, state.turn).map((m) => ({ r: m.r, c: m.c, flips: m.flips }))
      : [];
    return {
      type: "state",
      game: "reversi",
      phase: state.phase,
      roomId: state.roomId,
      mySeat: seat,
      players: this.getPlayerList(state),
      board: R.packBoard(state.board),
      turn: state.turn,
      moveCount: state.moves.length,
      lastMove: state.lastMove,
      counts: state.counts || R.countDiscs(state.board),
      legalMoves: legal,
      winner: state.winner,
      reason: state.reason,
      scoreboard: state.scoreboard || [],
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state, seat) {
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat))); } catch (e) { /* 忽略 */ }
  }

  async broadcastState(state) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) continue;
      this.sendStateTo(ws, state, a.player || 0);
    }
    await this.syncRoomRow(state);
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
    if (this.seatedCount(state) < 2) return this.err(ws, "需要 2 位玩家（可先补电脑）才能开局");

    const now = Date.now();
    state.phase = PHASE.PLAYING;
    state.board = R.createBoard();
    state.turn = R.BLACK;
    state.moves = [];
    state.replayMoves = [];
    state.lastMove = null;
    state.counts = R.countDiscs(state.board);
    state.maxFlipBy = { 1: 0, 2: 0 };
    state.startedAt = now;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    this.beginEventStream(state);

    await this.setState(state);
    await this.broadcastState(state);
    await this.markLive(state);
    this.broadcast({ type: "system", text: "黑白棋开局！黑方先行" });

    if (this.isBotSeat(state, state.turn)) {
      this.scheduleBotTurn(state);
    }
  }

  async handleMove(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "当前不在对局中");
    if (a.player !== state.turn) return this.err(ws, "还没轮到你落子");
    const r = Number(data && data.r);
    const c = Number(data && data.c);
    await this.applyTurnMove(ws, state, a.player, r, c);
  }

  async applyTurnMove(ws, state, seat, r, c) {
    const res = R.applyMove(state.board, r, c, seat);
    if (!res.ok) {
      if (ws) this.err(ws, res.error || "非法落子");
      return false;
    }
    this.stopBotTimer();
    await this.cancelTimer("bot");

    state.board = res.board;
    state.counts = res.counts;
    state.turn = res.nextTurn;
    state.moves.push([r, c, seat]);
    state.replayMoves.push([r, c, seat, res.flips.length]);
    state.lastMove = { r, c, player: seat, flips: res.flips };
    if (!state.maxFlipBy) state.maxFlipBy = { 1: 0, 2: 0 };
    if (res.flips.length > (state.maxFlipBy[seat] || 0)) {
      state.maxFlipBy[seat] = res.flips.length;
    }

    const isCorner = (r === 0 || r === 7) && (c === 0 || c === 7);
    const actorName = state.seats[String(seat)]?.name || (seat === 1 ? "黑方" : "白方");

    if (res.passed) {
      const passName = state.seats[String(res.passed)]?.name || (res.passed === 1 ? "黑方" : "白方");
      this.broadcast({ type: "pass", seat: res.passed, nextTurn: res.nextTurn });
      this.broadcast({ type: "system", text: `${passName} 无合法落点，自动跳过，继续由 ${actorName} 落子` });
    } else if (res.flips.length >= 6) {
      this.broadcast({ type: "system", text: `${actorName} 一手狂翻 ${res.flips.length} 枚棋子！` });
    } else if (isCorner) {
      this.broadcast({ type: "system", text: `${actorName} 抢占关键角位！` });
    }

    if (res.finished) {
      state.phase = PHASE.FINISHED;
      state.winner = res.winner;
      state.reason = res.reason;
      state.finishedAt = Date.now();
      await this.setState(state);
      await this.broadcastState(state);
      await this.settleResult(state);
      await this.destroyBotsAfterSettle(state);
      return true;
    }

    await this.setState(state);
    await this.broadcastState(state);
    if (this.isBotSeat(state, state.turn)) {
      this.scheduleBotTurn(state);
    }
    return true;
  }

  scheduleBotTurn(state) {
    this.stopBotTimer();
    const level = botLevelAt(state, state.turn) || "normal";
    const delay = level === "easy" ? 550 : level === "hard" ? 420 : 480;
    this.queueTimer("bot", Date.now() + 2500).catch(() => {});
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
    const level = botLevelAt(state, state.turn) || "normal";
    const move = R.aiMove(state.board, state.turn, level);
    if (!move) {
      // 极端保护：若当前无合法步，交由引擎终局检查
      const opp = R.opponentOf(state.turn);
      const oppMoves = R.legalMoves(state.board, opp);
      if (oppMoves.length) {
        state.turn = opp;
        await this.setState(state);
        await this.broadcastState(state);
        if (this.isBotSeat(state, state.turn)) this.scheduleBotTurn(state);
      } else {
        const counts = R.countDiscs(state.board);
        state.counts = counts;
        state.phase = PHASE.FINISHED;
        state.winner = counts.black > counts.white ? R.BLACK : counts.white > counts.black ? R.WHITE : 3;
        state.reason = "no_moves";
        state.finishedAt = Date.now();
        await this.setState(state);
        await this.broadcastState(state);
        await this.settleResult(state);
        await this.destroyBotsAfterSettle(state);
      }
      return;
    }
    await this.applyTurnMove(null, state, state.turn, move.r, move.c);
  }

  async handleResign(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "当前不在对局中");
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "观战者不能认输");
    this.stopBotTimer();
    await this.cancelTimer("bot");
    state.phase = PHASE.FINISHED;
    state.winner = a.player === 1 ? 2 : 1;
    state.reason = "resign";
    state.finishedAt = Date.now();
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({ type: "system", text: `${a.name} 认输` });
    await this.settleResult(state);
    await this.destroyBotsAfterSettle(state);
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
    const counts = state.counts || R.countDiscs(state.board);
    const db = this.env.DB;

    const scoreRows = [];
    if (db && s1 && s2 && (winner === 1 || winner === 2 || winner === 3)) {
      const now = Date.now();
      const today = dayKey(now);
      const humans = [];
      if (!bot1 && s1.pid) humans.push(s1.pid);
      if (!bot2 && s2.pid) humans.push(s2.pid);

      const statsMap = await loadGameStatsMap(db, "reversi", humans);
      const hasBot = bot1 || bot2;
      const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "reversi", humans, now) : new Map();

      const row1 = !bot1 ? statsMap.get(s1.pid) : null;
      const row2 = !bot2 ? statsMap.get(s2.pid) : null;
      const r1 = bot1 ? botVirtualRating(botLevelAt(state, 1)) : (row1?.rating ?? BASE_RATING);
      const r2 = bot2 ? botVirtualRating(botLevelAt(state, 2)) : (row2?.rating ?? BASE_RATING);
      const g1 = bot1 ? BOT_VIRTUAL_GAMES : gamesPlayed(row1);
      const g2 = bot2 ? BOT_VIRTUAL_GAMES : gamesPlayed(row2);

      const score1 = winner === 1 ? 1 : winner === 2 ? 0 : 0.5;
      const raw = gomokuDeltas({ rating1: r1, rating2: r2, score1, games1: g1, games2: g2 });
      const applied = settleWithBots(raw, [bot1, bot2], humans.length, 2).applied;

      const entries = [
        { seat: 1, s: s1, bot: bot1, row: row1, disc: counts.black, rawDelta: applied[0] || 0 },
        { seat: 2, s: s2, bot: bot2, row: row2, disc: counts.white, rawDelta: applied[1] || 0 }
      ];

      const stmts = [];
      for (const e of entries) {
        const won = winner === e.seat;
        const draw = winner === 3;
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
          score: e.disc,
          isWinner: won,
          delta
        });
        if (!e.bot && e.s.pid) {
          stmts.push(upsertGameStatsStmt(db, {
            userId: e.s.pid, game: "reversi", name: e.s.name,
            win: won ? 1 : 0, loss: (!won && !draw) ? 1 : 0, draw: draw ? 1 : 0,
            delta, botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
          }));
          if (hasBot && delta > 0) {
            stmts.push(upsertBotGainStmt(db, { userId: e.s.pid, game: "reversi", delta, now }));
          }
        }
      }

      state.scoreboard = scoreRows;
      await this.setState(state);

      if (humans.length) {
        const gameId = state.eventGameId || `${state.roomId}-${now}`;
        const replayObj = {
          kind: "reversi_v1",
          moves: state.replayMoves || [],
          counts
        };
        stmts.push(db.prepare(
          `INSERT OR IGNORE INTO games
            (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
             winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
           VALUES (?, ?, 'reversi', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          gameId, state.roomId || "",
          bot1 ? null : (s1.pid || null),
          bot2 ? null : (s2.pid || null),
          s1.name || "黑方", s2.name || "白方",
          winner, state.reason || "full",
          state.moves.length, Math.max(0, now - (state.startedAt || now)),
          JSON.stringify(state.moves || []),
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

        // T1 成就 + 黑白棋专属成就（必须在 runBatch 之后）
        this.judgeSettle(state, [
          { seat: 1, won: winner === 1 },
          { seat: 2, won: winner === 2 }
        ]);
        const unlockJobs = [];
        for (const e of entries) {
          if (e.bot || !e.s.pid) continue;
          const keys = [];
          if (winner === e.seat) {
            keys.push("reversi_win_1");
            const diff = e.seat === 1 ? (counts.black - counts.white) : (counts.white - counts.black);
            if (diff >= 30 || state.reason === "wipeout") keys.push("reversi_shutout");
            if (R.cornersOwned(state.board, e.seat) === 4) keys.push("reversi_corner_4");
          }
          if ((state.maxFlipBy && state.maxFlipBy[e.seat] >= 8)) {
            keys.push("reversi_flip_8");
          }
          if (keys.length) unlockJobs.push(unlockAchievements(this.env, e.s.pid, keys, gameId));
        }
        if (unlockJobs.length) await Promise.allSettled(unlockJobs);
      }
      await this.broadcastState(state);
    }
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前对局尚未结束");
    this.stopBotTimer();
    await this.cancelTimer("bot");
    this.reseatBotsForNewGame(state);
    state.phase = PHASE.WAITING;
    state.board = R.createBoard();
    state.turn = R.BLACK;
    state.moves = [];
    state.replayMoves = [];
    state.lastMove = null;
    state.counts = R.countDiscs(state.board);
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    await this.setState(state);
    await this.broadcastState(state);
  }
}
