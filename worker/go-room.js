// Durable Object：一个实例 = 一个「围棋」房间
// 规则来自 web/go-core.js（与单机版、浏览器人机同一份实现），服务端权威：
// 落子、提子、劫、禁入点、虚手、终局数子、战绩与积分全部在这里判定。
import { RoomCore } from "./room-core.js";
import "../web/go-core.js";
import {
  goDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain, dayKey
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import {
  botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";

const GRACE_MS = 60 * 1000; // 断线后座位保留 60 秒
const SEATS = [1, 2];
const SIZES = [9, 13, 19];
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };
const Go = globalThis.MiniArcadeGo;

export class GoRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "go", seats: SEATS, maxPlayers: 2, graceMs: GRACE_MS };
  }

  // ===== 连接入口 =====
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const ctx = await this.acceptConnection(request);
    if (!ctx) return new Response("请先登录", { status: 401 });
    if (ctx.dissolved) return new Response("房间已解散", { status: 409 });
    await this.afterConnect(ctx);
    return new Response(null, { status: 101, webSocket: ctx.client });
  }

  async afterConnect({ server, state, player, name, justStarted }) {
    server.send(JSON.stringify({
      type: "welcome",
      player,
      roomId: state.roomId,
      ...this.snapshotFor(state, player),
      players: this.getPlayerList(state),
      ...hostInfo(state)
    }));
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    if (justStarted) this.broadcast({ type: "started" });
    await this.broadcastState();
  }

  // 两人到齐就开局（进房、换座、补电脑都走这一处）
  maybeStart(state) {
    if (state.phase !== PHASE.WAITING || this.seatedCount(state) !== 2) return false;
    state.phase = PHASE.PLAYING;
    state.go = Go.newState(state.go.size, state.go.handicap);
    this.startClock(state);
    botGreeting(this, state);
    return true;
  }

  kickBotIfTurn(state) {
    if (state.phase === PHASE.PLAYING && isBot(state, state.go.current)) this.scheduleBotMove();
  }

  onSeatsExpired(state) {
    const wasActive = state.phase === PHASE.PLAYING || state.phase === PHASE.FINISHED;
    if (wasActive) this.resetBoard(state);
    return wasActive;
  }

  // 对局中主动离开按认输处理
  async leaveDuringPlay(ws, a, state) {
    if (!this.isSeatOwner(state, a.player, a.pid)) return false;
    await this.handleResign(ws, a, state);
    return true;
  }

  // ===== 消息入口 =====
  async webSocketMessage(ws, message) {
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a) return;
    const state = await this.getState();

    const expired = await this.settleExpiredSeats(state);
    if (expired.aborted) {
      this.broadcast({ type: "system", text: "对手已离开，本局作废，棋盘已清空" });
    }
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "move": await this.handleMove(ws, data, a, state); break;
      case "pass": await this.handlePass(ws, a, state); break;
      case "config": await this.handleConfig(ws, data, a, state); break;
      case "resign": await this.handleResign(ws, a, state); break;
      case "undoRequest": await this.handleUndoRequest(ws, a, state); break;
      case "undoAccept": await this.handleUndoAccept(ws, a, state); break;
      case "undoDecline": await this.handleUndoDecline(ws, a, state); break;
      case "restartRequest": await this.handleRestartRequest(ws, a, state); break;
      case "restartAccept": await this.handleRestartAccept(ws, a, state); break;
      case "restartDecline": await this.handleRestartDecline(ws, a, state); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
      case "say": await this.handleSay(ws, a, data); break;
    }
  }

  ensurePlaying(ws, state) {
    if (state.phase !== PHASE.PLAYING) {
      ws.send(JSON.stringify({
        type: "error",
        text: state.phase === PHASE.WAITING ? "等待对手加入后才能开始" : "本局已结束，请双方同意重开"
      }));
      return false;
    }
    return true;
  }

  // ===== 对局设置：路数与让子（只有房主、只在等待阶段可改）=====
  async handleConfig(ws, data, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能修改设置");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "对局开始后不能修改路数与让子");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以修改对局设置");
    const size = SIZES.includes(Number(data && data.size)) ? Number(data.size) : state.go.size;
    const handicap = Math.max(0, Math.min(9, Number(data && data.handicap) | 0));
    state.go = Go.newState(size, handicap);
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({
      type: "config",
      size,
      handicap,
      text: `对局设置：${size} 路${handicap ? `，让 ${handicap} 子（白贴 0.5 目）` : "，分先（黑贴 7.5 目）"}`
    });
  }

  // ===== 落子 =====
  async handleMove(ws, data, a, state) {
    const { player, pid } = a;
    if (player === 0) return this.err(ws, "观战模式下不能落子");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效，请重新加入");
    if (state.go.current !== player) return this.err(ws, "还没轮到你");

    const row = Number(data && data.row);
    const col = Number(data && data.col);
    const reason = Go.moveError(state.go, row, col);
    if (reason) return this.err(ws, reason);

    this.accrue(state, player);
    const res = Go.play(state.go, row, col);
    if (!res.ok) return this.err(ws, res.reason);
    state.undoRequestedBy = null;
    await this.afterAction(state, player, {
      kind: "move", row, col, captured: res.captured, ko: res.ko
    });
  }

  // ===== 虚手：双方连续两次即终局并自动数子 =====
  async handlePass(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return this.err(ws, "观战模式下不能虚手");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效，请重新加入");
    if (state.go.current !== player) return this.err(ws, "还没轮到你");

    this.accrue(state, player);
    const res = Go.pass(state.go);
    if (!res.ok) return this.err(ws, res.reason);
    state.undoRequestedBy = null;
    await this.afterAction(state, player, { kind: "pass" });
  }

  // 落子 / 虚手之后的统一收尾：广播、终局判定、轮到电脑就调度
  async afterAction(state, player, info) {
    const go = state.go;
    const payload = {
      type: info.kind,
      player,
      go: Go.snapshot(go),
      elapsed: state.elapsed,
      turnStartedAt: state.turnStartedAt,
      serverNow: Date.now()
    };
    if (info.kind === "move") {
      payload.row = info.row;
      payload.col = info.col;
      payload.captured = info.captured || [];
      payload.ko = info.ko === undefined ? -1 : info.ko;
    }
    if (info.kind === "pass") payload.passes = go.passes;

    if (go.over) {
      state.phase = PHASE.FINISHED;
      state.restartRequestedBy = null;
      state.undoRequestedBy = null;
      state.turnStartedAt = 0;
      await this.setState(state);
      this.broadcast(payload);
      this.broadcast({
        type: "result",
        winner: go.winner,
        reason: go.resultReason,
        score: go.score || null
      });
      this.broadcast({ type: "system", text: this.resultText(go) });
      await this.recordResult(state, go.winner, go.resultReason);
      return;
    }

    await this.setState(state);
    this.broadcast(payload);
    if (isBot(state, go.current)) this.scheduleBotMove();
  }

  resultText(go) {
    if (go.resultReason === "resign") return `${go.winner === 1 ? "黑棋" : "白棋"}获胜（对方认输）`;
    if (!go.score) return "对局结束";
    if (go.winner === 0) return "终局数子：双方目数相同，本局和棋";
    return `终局数子：${go.winner === 1 ? "黑" : "白"}胜 ${Math.abs(go.score.diff).toFixed(1)} 目`;
  }

  // ===== 人机：与真人走同一套落盘 / 广播，只是跳过身份校验 =====
  scheduleBotMove() {
    this.bot.schedule(420);
  }

  // alarm 到点：重新读状态确认轮到电脑再落子（DO 休眠后到点仍会触发）
  async runBotMove() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !isBot(state, state.go.current)) return;
    const seat = state.go.current;
    const level = state.bots[String(seat)].level;
    const mv = Go.aiMove(state.go, level, { seed: Date.now() });
    this.accrue(state, seat);
    if (mv && !mv.pass && Number.isInteger(mv.row) && Number.isInteger(mv.col)) {
      const res = Go.play(state.go, mv.row, mv.col);
      if (res.ok) {
        await this.afterAction(state, seat, {
          kind: "move", row: mv.row, col: mv.col, captured: res.captured, ko: res.ko
        });
        return;
      }
    }
    // 电脑选择虚手（或给出非法着法的兜底）：按虚手处理，绝不卡死对局
    Go.pass(state.go);
    await this.afterAction(state, seat, { kind: "pass" });
  }

  async onTimer(t) {
    if (t.kind === "bot") return this.runBotMove();
    if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
  }

  // 电脑替对手同意重开：到点重新确认邀请还在
  async autoAgreeRematch(p) {
    if (!p) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.restartRequestedBy !== p.player) return;
    await this.applyRestart(st);
    // 上一局的电脑已经销毁：让新补上的这台全新电脑说一声
    const botSeat = firstBotSeat(st, p.player);
    if (botSeat) botRematchLine(this, st, botSeat);
  }

  // ===== 重开：需双方同意 =====
  async handleRestartRequest(ws, a, state) {
    const { player, pid, name } = a;
    if (player === 0) return this.err(ws, "观战者不能请求重开");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "对局尚未结束，不能重开");
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");

    state.restartRequestedBy = player;
    await this.setState(state);

    if (othersAllBots(state, player)) {
      const botSeat = firstBotSeat(state, player);
      this.broadcast({
        type: "restartRequested", by: player, byName: name, bot: true,
        text: `${name} 邀请再来一局`
      });
      await this.queueTimer("rematch", Date.now() + 750, { player, pid, botSeat });
      return;
    }

    this.broadcast({
      type: "restartRequested", by: player, byName: name,
      text: `${name} 请求再来一局，等待对方同意`
    });
  }

  async applyRestart(state) {
    this.reseatBotsForNewGame(state);   // 上一局的电脑已销毁：这里补一台全新的临时人机
    this.resetBoard(state);
    await this.setState(state);
    if (state.phase === PHASE.PLAYING) await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcast({ type: "system", text: "新的一局开始了" });
    botGreeting(this, state);
    if (state.phase === PHASE.PLAYING && isBot(state, state.go.current)) this.scheduleBotMove();
  }

  async handleRestartAccept(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return;
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "对局尚未结束");
    if (!state.restartRequestedBy) return this.err(ws, "当前没有重开请求");
    if (state.restartRequestedBy === player) return this.err(ws, "需要等对方同意");
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");

    await this.applyRestart(state);
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRestartDecline(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return;
    if (!state.restartRequestedBy || state.restartRequestedBy === player) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");
    state.restartRequestedBy = null;
    await this.setState(state);
    this.broadcast({ type: "restartDeclined", text: "对方拒绝了重开请求" });
  }

  // ===== 认输 =====
  async handleResign(ws, a, state) {
    const { player, pid, name } = a;
    if (player === 0) return this.err(ws, "观战者不能认输");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效，请重新加入");

    const opponent = player === 1 ? 2 : 1;
    const oppSeat = state.seats[String(opponent)];
    if (!oppSeat || !oppSeat.pid) {
      return this.err(ws, "对手已不在座位上，本局已无法继续");
    }

    this.accrue(state, player);
    Go.resign(state.go, player);
    state.phase = PHASE.FINISHED;
    state.restartRequestedBy = null;
    state.undoRequestedBy = null;
    state.turnStartedAt = 0;
    await this.setState(state);

    this.broadcast({
      type: "result",
      winner: opponent,
      reason: "resign",
      loser: player,
      score: null,
      go: Go.snapshot(state.go)
    });
    this.broadcast({ type: "system", text: `${name} 认输，${opponent === 1 ? "黑棋" : "白棋"}获胜` });
    await this.recordResult(state, opponent, "resign");
  }

  // ===== 悔棋：请求 + 对方同意（只能悔自己刚下的那一手）=====
  async handleUndoRequest(ws, a, state) {
    const { player, pid, name } = a;
    if (player === 0) return this.err(ws, "观战者不能悔棋");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");

    const last = state.go.moves[state.go.moves.length - 1];
    if (!last) return this.err(ws, "还没有落子，无法悔棋");
    if (last[last.length - 1] !== player) return this.err(ws, "只能悔自己刚下的那一步");
    if (state.undoRequestedBy) return this.err(ws, "已有悔棋请求在处理中");

    const other = player === 1 ? 2 : 1;
    if (isBot(state, other)) {
      this.applyUndo(state, player);
      await this.setState(state);
      await this.broadcastState(state);
      this.broadcast({ type: "undoDone" });
      this.broadcast({ type: "system", text: "已撤回一步（电脑同意）" });
      return;
    }
    state.undoRequestedBy = player;
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({ type: "undoRequested", by: player, byName: name, text: `${name} 请求悔棋` });
  }

  async handleUndoAccept(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return;
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");
    if (!state.undoRequestedBy) return this.err(ws, "当前没有悔棋请求");
    if (state.undoRequestedBy === player) return this.err(ws, "需要等对方同意");

    const last = state.go.moves[state.go.moves.length - 1];
    if (!last || last[last.length - 1] !== state.undoRequestedBy) {
      state.undoRequestedBy = null;
      await this.setState(state);
      await this.broadcastState(state);
      return this.err(ws, "棋局已变化，悔棋请求已失效");
    }

    this.applyUndo(state, state.undoRequestedBy);
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({ type: "undoDone" });
    this.broadcast({ type: "system", text: "双方同意，撤回一步" });
  }

  applyUndo(state, by) {
    Go.undo(state.go);
    state.undoRequestedBy = null;
    // 计时从现在重新起算：否则对手刚才的思考时间会被记到悔棋方头上
    state.turnStartedAt = Date.now();
    if (by && state.go.current !== by) state.go.current = by;
  }

  async handleUndoDecline(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return;
    if (!state.undoRequestedBy || state.undoRequestedBy === player) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");
    state.undoRequestedBy = null;
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({ type: "undoDeclined", text: "对方拒绝了悔棋请求" });
  }

  // ===== 战绩 + 积分 + 棋谱（一次事务写入）=====
  // 铁律：结算完成后立刻销毁本局临时人机 —— 电脑只活在这一局，自己的数据从不落库
  async recordResult(state, winner, reason) {
    try {
      await this.settleResult(state, winner, reason);
    } finally {
      await this.destroyBotsAfterSettle(state);
    }
  }

  async settleResult(state, winner, reason) {
    botFinishLine(this, state, winner);
    const db = this.env.DB;
    if (!db) return;
    const seats = state.seats;
    const black = seats["1"];
    const white = seats["2"];
    const now = Date.now();
    const go = state.go;

    const seated = [1, 2].map((n) => seats[String(n)])
      .filter((s) => s && s.pid && !isBotPid(s.pid));
    // 全是人机的对局：不计积分、不写战绩、不留棋谱
    if (seated.length === 0) return;
    await this.clearLive(state);

    const side = [1, 2].map((n) => {
      const s = seats[String(n)];
      const bot = !!(s && s.pid && isBotPid(s.pid));
      return {
        num: n, s, bot,
        rating: bot ? botVirtualRating(botLevelAt(state, n)) : BASE_RATING,
        games: bot ? BOT_VIRTUAL_GAMES : 0,
        botDay: "", botGain: 0
      };
    });

    try {
      const ids = seated.map((s) => s.pid);
      const ph = ids.map(() => "?").join(",");
      const { results } = await db.prepare(
        `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
          WHERE game = 'go' AND user_id IN (${ph})`
      ).bind(...ids).all();
      for (const r of results || []) {
        const games = gamesPlayed(r);
        for (const p of side) {
          if (!p.bot && p.s && p.s.pid === r.user_id) {
            p.rating = r.rating ?? BASE_RATING;
            p.games = games;
            p.botDay = r.bot_day || "";
            p.botGain = r.bot_gain || 0;
          }
        }
      }
    } catch (e) { /* 读失败按初始分算，不影响战绩写入 */ }

    const seatReady = side.every((p) => p.s && p.s.pid);
    let applied = [0, 0];
    if (seatReady) {
      const score1 = winner === 1 ? 1 : winner === 2 ? 0 : 0.5;
      const [d1, d2] = goDeltas({
        rating1: side[0].rating, rating2: side[1].rating,
        score1, games1: side[0].games, games2: side[1].games
      });
      applied = settleWithBots([d1, d2], [side[0].bot, side[1].bot], seated.length, 2).applied;
    }

    const hasBot = side.some((p) => p.bot);
    if (hasBot) {
      const today = dayKey(now);
      for (const p of side) {
        if (p.bot || !p.s || !p.s.pid) continue;
        const c = capBotGain(applied[p.num - 1], today, p.botDay, p.botGain);
        applied[p.num - 1] = c.delta;
        p.botDay = c.day;
        p.botGain = c.gain;
      }
    }

    const statements = [];
    for (const p of side) {
      const s = p.s;
      if (!s || !s.pid || p.bot) continue;
      const num = p.num;
      const win = winner === num ? 1 : 0;
      const loss = winner !== 0 && winner !== num ? 1 : 0;
      const draw = winner === 0 ? 1 : 0;
      const d = applied[num - 1];
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
           VALUES (?, 'go', ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             draws = draws + excluded.draws,
             rating = MAX(100, rating + ?),
             bot_day = excluded.bot_day,
             bot_gain = excluded.bot_gain,
             updated_at = excluded.updated_at`
        ).bind(s.pid, s.name, win, loss, draw, clampRating(BASE_RATING + d),
          p.botDay || "", p.botGain || 0, now, d)
      );
    }

    if (reason && state.roomId) {
      const moves = go.moves || [];
      const replay = {
        v: 1,
        size: go.size,
        handicap: go.handicap,
        komi: go.komi,
        moves,
        score: go.score || null,
        winner,
        reason
      };
      const participants = [1, 2].map((n) => seats[String(n)]?.pid)
        .filter((pid) => pid && !isBotPid(pid));
      statements.push(
        db.prepare(
          `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                              black_name, white_name, winner, reason,
                              move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
           VALUES (?, ?, 'go', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          `${state.roomId}-${now}`,
          state.roomId,
          black && !isBotPid(black.pid) ? black.pid : null,
          white && !isBotPid(white.pid) ? white.pid : null,
          black?.name || "",
          white?.name || "",
          winner,
          reason,
          moves.length,
          Math.max(0, now - (state.gameStartedAt || now)),
          JSON.stringify(moves),
          JSON.stringify(participants),
          go.score ? JSON.stringify(go.score) : "",
          JSON.stringify(replay),
          now
        )
      );
    }

    try {
      await db.batch(statements);
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
      return;
    }
    this.broadcast({ type: "leaderboardUpdated" });
  }

  // ===== 玩家列表：对局双方 + 观战者（带 UID，可点开主页）=====
  getPlayerList(state) {
    const list = [];
    for (const num of [1, 2]) {
      const s = state.seats[String(num)];
      if (s) {
        list.push({
          player: num, name: s.name, uid: s.uid || "", connected: s.connected,
          isBot: !!s.isBot, botLevel: botLevelAt(state, num),
          isHost: s.pid === state.hostPid, joinedAt: s.joinedAt || 0
        });
      }
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== 0) continue;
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
    for (const info of spectators.values()) {
      if (info.silent) continue;
      list.push({
        player: 0, name: info.name, uid: info.uid, connected: true,
        isHost: info.isHost, joinedAt: info.joinedAt
      });
    }
    return list;
  }

  // ===== 计时：每方累计用时 + 本步开始时间 =====
  startClock(state) {
    const now = Date.now();
    state.turnStartedAt = now;
    state.gameStartedAt = now;
    state.elapsed = { "1": 0, "2": 0 };
  }

  accrue(state, player) {
    if (!state.turnStartedAt) return;
    const now = Date.now();
    state.elapsed = state.elapsed || { "1": 0, "2": 0 };
    const key = String(player);
    state.elapsed[key] = (state.elapsed[key] || 0) + Math.max(0, now - state.turnStartedAt);
    state.turnStartedAt = now;
  }

  resetBoard(state) {
    state.go = Go.newState(state.go.size, state.go.handicap);
    state.restartRequestedBy = null;
    state.undoRequestedBy = null;
    state.phase = this.seatedCount(state) === 2 ? PHASE.PLAYING : PHASE.WAITING;
    if (state.phase === PHASE.PLAYING) {
      this.startClock(state);
    } else {
      state.turnStartedAt = 0;
      state.gameStartedAt = 0;
      state.elapsed = { "1": 0, "2": 0 };
    }
  }

  snapshotFor(state, seat) {
    const go = state.go;
    return {
      you: seat,
      roomId: state.roomId,
      phase: state.phase,
      size: go.size,
      handicap: go.handicap,
      komi: go.komi,
      go: Go.snapshot(go),
      restartRequestedBy: state.restartRequestedBy || 0,
      undoRequestedBy: state.undoRequestedBy || 0,
      resultReason: go.resultReason || "",
      elapsed: state.elapsed || { "1": 0, "2": 0 },
      turnStartedAt: state.turnStartedAt || 0,
      serverNow: Date.now(),
      seatedCount: this.seatedCount(state),
      maxSeats: 2,
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state) {
    const a = ws.deserializeAttachment();
    try {
      ws.send(JSON.stringify({
        type: "state",
        ...this.snapshotFor(state, a ? a.player : 0),
        players: this.getPlayerList(state)
      }));
    } catch (e) { /* 已断 */ }
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    for (const ws of this.ctx.getWebSockets()) this.sendStateTo(ws, state);
    await this.syncRoomRow(state);
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      go: Go.newState(19, 0),
      restartRequestedBy: null,
      undoRequestedBy: null,
      elapsed: { "1": 0, "2": 0 },
      turnStartedAt: 0,
      gameStartedAt: 0
    };
  }
}
