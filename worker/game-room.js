// Durable Object：一个实例 = 一个棋牌房间
// 负责：显式阶段状态机、座位（绑稳定 playerId）、断线重连、
//       落子校验、胜负/平局判定、战绩写入、消息广播
import { RoomCore } from "./room-core.js";
import {
  gomokuDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain, dayKey, weekStartKey
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { gomokuThreat } from "./game-events.js";
import {
  ai, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";

const SIZE = 15;
// T5 挑战书只读复用这份棋盘尺寸与胜负判定（不另写一套规则）；导出本身不改变任何判定
export const GOMOKU_SIZE = SIZE;
const GRACE_MS = 60 * 1000; // 断线后座位保留 60 秒，期间可凭同一 pid 重连认领
const SEATS = [1, 2];

// 房间阶段
const PHASE = {
  WAITING: "waiting",   // 等人
  PLAYING: "playing",   // 对局中
  FINISHED: "finished"  // 已结束（胜/平）
};

export class GameRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // RoomCore 需要的静态配置
  cfg() {
    return { game: "gomoku", seats: SEATS, maxPlayers: 2, graceMs: GRACE_MS };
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

  // 欢迎消息：带完整快照，重连后能立刻恢复画面
  async afterConnect({ server, state, player, name, justStarted }) {
    try {
      server.send(JSON.stringify({
        type: "welcome",
        player,
        roomId: state.roomId,
        phase: state.phase,
        board: state.board,
        moveCount: state.moveCount || 0,
        currentPlayer: state.currentPlayer,
        winner: state.winner,
        winLine: state.winLine,
        lastMove: state.lastMove || null,
        restartRequestedBy: state.restartRequestedBy,
        undoRequestedBy: state.undoRequestedBy || null,
        resultReason: state.resultReason || "",
        elapsed: state.elapsed || { "1": 0, "2": 0 },
        turnStartedAt: state.turnStartedAt || 0,
        serverNow: Date.now(),
        sessionBoard: this.sessionBoardList(state),
        players: this.getPlayerList(state),
        ...hostInfo(state)
      }));
    } catch (e) { /* 已断 */ }

    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    if (justStarted) this.broadcast({ type: "started" });
    await this.broadcastState();
  }

  // 两人到齐就开局（进房、换座、补电脑都走这一处）
  maybeStart(state) {
    if (state.phase !== PHASE.WAITING || this.seatedCount(state) !== 2) return false;
    state.phase = PHASE.PLAYING;
    this.beginEventStream(state);
    this.startClock(state);
    this.noteOdds(state, 0, this.oddsSnapshot(state));   // T6：开局局面（ply=0），不改判定
    botGreeting(this, state);
    return true;
  }

  // T6：本步局面快照（只读深拷贝，不改任何判定）
  oddsSnapshot(state) {
    return {
      size: SIZE,
      board: (state.board || []).map((row) => row.slice()),
      seats: [1, 2]
    };
  }

  // T0：本局事件的 seq 用落子手数
  eventSeq(state) {
    return Number(state.moveCount) || 0;
  }

  // 轮到电脑时触发它落子
  kickBotIfTurn(state) {
    if (state.phase === PHASE.PLAYING && isBot(state, state.currentPlayer)) return this.scheduleBotMove();
    return Promise.resolve();
  }

  // 终局后有玩家离席/转观战导致不满 2 人时回到 waiting，避免房间永久卡死在 finished
  onSeatVacated(state) {
    if (state.phase === PHASE.FINISHED && this.seatedCount(state) < 2) {
      this.resetBoard(state);
    }
  }

  // 有人永久离席：棋盘一并清空，避免残局留给下一个人
  onSeatsExpired(state) {
    const wasActive = state.phase === PHASE.PLAYING || state.phase === PHASE.FINISHED;
    if (wasActive) this.resetBoard(state); // resetBoard 会按在场人数设置 phase
    return wasActive;
  }

  // 对局中主动离开按认输处理（已自行落盘）
  async leaveDuringPlay(ws, a, state) {
    if (!this.isSeatOwner(state, a.player, a.pid)) return false;
    await this.handleResign(ws, a, state);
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
    // 每次操作都从存储重新取状态，防止休眠恢复后用到旧内存
    const state = await this.getState();

    // 惰性清理过期座位：即使没有新连接，掉线超时后房间也会回到等待阶段
    const expired = await this.settleExpiredSeats(state);
    if (expired.aborted) {
      this.broadcast({ type: "system", text: "对手已离开，本局作废，棋盘已清空" });
    }
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "move":
        await this.handleMove(ws, data, a, state);
        break;
      case "resign":
        await this.handleResign(ws, a, state);
        break;
      case "undoRequest":
        await this.handleUndoRequest(ws, a, state);
        break;
      case "undoAccept":
        await this.handleUndoAccept(ws, a, state);
        break;
      case "undoDecline":
        await this.handleUndoDecline(ws, a, state);
        break;
      case "sit":
      case "takeSeat":
        await this.handleSit(ws, a, state, data);
        break;
      case "addBot":
        await this.handleBot(ws, a, state, data, true);
        break;
      case "removeBot":
        await this.handleBot(ws, a, state, data, false);
        break;
      case "stand":
        await this.handleStand(ws, a, state);
        break;
      case "leave":
        await this.handleLeave(ws, a, state, data);
        break;
      case "say":
        await this.handleSay(ws, a, data);
        break;
      case "cheer":
        await this.handleCheer(ws, a, data);
        break;
      case "restartRequest":
        await this.handleRestartRequest(ws, a, state);
        break;
      case "restartAccept":
        await this.handleRestartAccept(ws, a, state);
        break;
      case "restartDecline":
        await this.handleRestartDecline(ws, a, state);
        break;
    }
  }

  // ===== 阶段校验：所有对局操作的第一道门 =====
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

  // ===== 落子 =====
  async handleMove(ws, data, a, state) {
    const { player, pid } = a;
    if (player === 0) return this.err(ws, "观战模式下不能落子");
    if (!this.ensurePlaying(ws, state)) return;
    // 座位与连接解耦：必须仍是当前座位的持有者
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效，请重新加入");
    if (state.currentPlayer !== player) return this.err(ws, "还没轮到你");

    const { row, col } = data;
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= SIZE || col < 0 || col >= SIZE) {
      return this.err(ws, "落子位置无效");
    }
    if (state.board[row][col] !== 0) return this.err(ws, "这里已经有棋子了");

    this.accrue(state, player); // 落子即结算本步用时
    state.board[row][col] = player;
    state.moveCount = (state.moveCount || 0) + 1;
    state.history = state.history || [];
    state.history.push({ row, col, player });
    state.lastMove = { row, col };
    state.undoRequestedBy = null; // 有人落子，之前的悔棋请求作废
    const line = checkWinner(state.board, row, col, player);

    // T0 埋点：只记录服务端已判定的落子事实与连子威胁，不影响任何判定
    this.emitGameEvent(state, "move", player, { row, col, player, moveCount: state.moveCount });
    const threat = gomokuThreat(state.board, row, col, player, SIZE);
    if (threat === "four" || threat === "open_four") {
      this.emitGameEvent(state, threat, player, { row, col, player, moveCount: state.moveCount });
    }
    this.noteThreat(state, player, threat);   // T1：只做统计，不改判定
    this.noteOdds(state, state.moveCount, this.oddsSnapshot(state));   // T6：落子后的局面，异步算胜率

    if (line) {
      state.winner = player;
      state.winLine = line;
      state.resultReason = "five";
      state.phase = PHASE.FINISHED;
      state.restartRequestedBy = null;
      state.turnStartedAt = 0;
      await this.setState(state);
      this.broadcast({ type: "move", row, col, player, board: state.board, currentPlayer: player, elapsed: state.elapsed, turnStartedAt: state.turnStartedAt, serverNow: Date.now() });
      this.broadcast({ type: "result", winner: player, winLine: line, reason: "five" });
      this.broadcast({ type: "system", text: `${player === 1 ? "黑棋" : "白棋"}获胜！` });
      await this.recordResult(state, player, 0, "five");
    } else if (state.moveCount >= SIZE * SIZE) {
      // 棋盘下满无人五连 → 平局
      state.winner = 3;
      state.winLine = [];
      state.resultReason = "draw";
      state.phase = PHASE.FINISHED;
      state.restartRequestedBy = null;
      state.turnStartedAt = 0;
      await this.setState(state);
      this.broadcast({ type: "move", row, col, player, board: state.board, currentPlayer: player, elapsed: state.elapsed, turnStartedAt: state.turnStartedAt, serverNow: Date.now() });
      this.broadcast({ type: "result", winner: 3, winLine: [], reason: "draw" });
      this.broadcast({ type: "system", text: "棋盘已满，本局平局" });
      await this.recordResult(state, 0, 1, "draw");
    } else {
      state.currentPlayer = player === 1 ? 2 : 1;
      this.broadcast({
        type: "move", row, col, player,
        board: state.board, currentPlayer: state.currentPlayer,
        elapsed: state.elapsed, turnStartedAt: state.turnStartedAt, serverNow: Date.now()
      });
      await this.setState(state);
      if (isBot(state, state.currentPlayer)) this.scheduleBotMove();
    }
  }

  // ===== 人机落子：与真人走同一套落盘/广播，但跳过 ws 身份校验 =====
  scheduleBotMove() {
    return this.bot.schedule(360);
  }

  // alarm 到点：重新读状态确认轮到电脑再落子（DO 休眠后到点仍会触发）
  async runBotMove() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !isBot(state, state.currentPlayer)) return;
    const seat = state.currentPlayer;
    const step = ai().gomokuMove(state.board, seat, state.bots[String(seat)].level);
    const other = seat === 1 ? 2 : 1;
    // 棋盘已满（AI 返回 null）或落点非法：按平局收场，避免覆盖已有棋子把对局卡死
    const illegal = !step
      || !Number.isInteger(step.row) || !Number.isInteger(step.col)
      || step.row < 0 || step.row >= SIZE || step.col < 0 || step.col >= SIZE
      || state.board[step.row][step.col] !== 0;
    if (illegal || state.moveCount >= SIZE * SIZE) {
      state.winner = 3; state.winLine = []; state.resultReason = "draw";
      state.phase = PHASE.FINISHED; state.turnStartedAt = 0;
      state.restartRequestedBy = null; state.undoRequestedBy = null;
      await this.setState(state);
      this.broadcast({ type: "result", winner: 3, winLine: [], reason: "draw" });
      this.broadcast({ type: "system", text: "棋盘已满，本局平局" });
      await this.recordResult(state, 0, 1, "draw");
      return;
    }
    this.accrue(state, seat);
    state.board[step.row][step.col] = seat;
    state.moveCount = (state.moveCount || 0) + 1;
    state.history = state.history || [];
    state.history.push({ row: step.row, col: step.col, player: seat });
    state.lastMove = { row: step.row, col: step.col };
    const line = checkWinner(state.board, step.row, step.col, seat);

    // T0 埋点：电脑落子与真人走同一套记录
    this.emitGameEvent(state, "move", seat, { row: step.row, col: step.col, player: seat, moveCount: state.moveCount });
    const botThreat = gomokuThreat(state.board, step.row, step.col, seat, SIZE);
    if (botThreat === "four" || botThreat === "open_four") {
      this.emitGameEvent(state, botThreat, seat, { row: step.row, col: step.col, player: seat, moveCount: state.moveCount });
    }
    this.noteThreat(state, seat, botThreat);   // T1：只做统计，不改判定
    this.noteOdds(state, state.moveCount, this.oddsSnapshot(state));   // T6：电脑落子后的局面，异步算胜率
    if (line) {
      state.winner = seat; state.winLine = line; state.resultReason = "five";
      state.phase = PHASE.FINISHED; state.turnStartedAt = 0;
      state.restartRequestedBy = null; state.undoRequestedBy = null;
      await this.setState(state);
      this.broadcast({ type: "move", row: step.row, col: step.col, player: seat,
        board: state.board, currentPlayer: seat, elapsed: state.elapsed,
        turnStartedAt: 0, serverNow: Date.now() });
      this.broadcast({ type: "result", winner: seat, winLine: line, reason: "five" });
      this.broadcast({ type: "system", text: `电脑：${state.bots[String(seat)].name} 获胜！` });
      await this.recordResult(state, seat, 0, "five");
      return;
    }
    if (state.moveCount >= SIZE * SIZE) {
      state.winner = 3; state.winLine = []; state.resultReason = "draw";
      state.phase = PHASE.FINISHED; state.turnStartedAt = 0;
      state.restartRequestedBy = null; state.undoRequestedBy = null;
      await this.setState(state);
      this.broadcast({ type: "move", row: step.row, col: step.col, player: seat,
        board: state.board, currentPlayer: seat, elapsed: state.elapsed,
        turnStartedAt: 0, serverNow: Date.now() });
      this.broadcast({ type: "result", winner: 3, winLine: [], reason: "draw" });
      this.broadcast({ type: "system", text: "棋盘已满，本局平局" });
      await this.recordResult(state, 0, 1, "draw");
      return;
    }
    state.currentPlayer = other;
    this.broadcast({ type: "move", row: step.row, col: step.col, player: seat,
      board: state.board, currentPlayer: other, elapsed: state.elapsed,
      turnStartedAt: state.turnStartedAt, serverNow: Date.now() });
    await this.setState(state);
    // 机机对战支持：若另一方也是电脑，自动调度下一步（防首步后永久卡死）
    await this.kickBotIfTurn(state);
  }

  async onTimer(t) {
    await this.runExclusive(() => {
      if (t.kind === "bot") return this.runBotMove();
      if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
    });
  }

  // 电脑替对手同意重开：到点重新确认邀请还在、发起者仍在座且对手仍全是电脑
  async autoAgreeRematch(p) {
    if (!p) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.restartRequestedBy !== p.player) return;
    if (p.pid && !this.isSeatOwner(st, p.player, p.pid)) return;
    if (!othersAllBots(st, p.player)) return;
    if (!(await this.applyRestart(st))) return;
    // 上一局的电脑已经销毁：让新补上的这台全新电脑说一声
    const botSeat = firstBotSeat(st, p.player);
    if (botSeat && st.phase === PHASE.PLAYING) botRematchLine(this, st, botSeat);
  }

  // ===== 重开：需双方同意 =====
  async handleRestartRequest(ws, a, state) {
    const { player, pid, name } = a;
    if (player === 0) return this.err(ws, "观战者不能请求重开");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "对局尚未结束，不能重开");
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "座位已失效");

    state.restartRequestedBy = player;
    await this.setState(state);

    // 对手全是电脑：不用等，直接替它同意
    if (othersAllBots(state, player)) {
      const botSeat = firstBotSeat(state, player);
      this.broadcast({
        type: "restartRequested",
        by: player,
        byName: name,
        bot: true,
        text: `${name} 邀请再来一局`
      });
      await this.queueTimer("rematch", Date.now() + 750, { player, pid, botSeat });
      return;
    }

    this.broadcast({
      type: "restartRequested",
      by: player,
      byName: name,
      text: `${name} 请求再来一局，等待对方同意`
    });
  }

  // 真正把棋盘重置并开一局（人类同意 / 电脑自动同意 都走这里）
  async applyRestart(state) {
    if (state.phase !== PHASE.FINISHED) return false;
    const by = state.restartRequestedBy;
    const prevGameId = state.eventGameId || "";
    this.reseatBotsForNewGame(state);   // 上一局的电脑已销毁：这里补一台全新的临时人机
    this.resetBoard(state);
    // T0 埋点：重开属于新一局的事件，seq 从 0 起
    this.emitGameEvent(state, "rematch", by, { by, prevGameId });
    await this.setState(state);
    if (state.phase === PHASE.PLAYING) await this.markLive(state);
    await this.broadcastState();
    if (state.phase === PHASE.PLAYING) {
      this.broadcast({ type: "started" });
      this.broadcast({ type: "system", text: "新的一局开始了" });
      botGreeting(this, state);
      await this.kickBotIfTurn(state);
    }
    return true;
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

  // ===== 认输：直接判负，需对方在位 =====
  async handleResign(ws, a, state) {
    const { player, pid, name } = a;
    if (player === 0) return this.err(ws, "观战者不能认输");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效，请重新加入");

    const opponent = player === 1 ? 2 : 1;
    // 对方不在座位上（理论上 PLAYING 阶段不会出现），本局按作废处理
    const oppSeat = state.seats[String(opponent)];
    if (!oppSeat || !oppSeat.pid) {
      return this.err(ws, "对手已不在座位上，本局已无法继续");
    }

    this.accrue(state, player);   // 认输也计入本步用时
    state.winner = opponent;
    state.winLine = [];
    state.resultReason = "resign";
    state.phase = PHASE.FINISHED;
    state.restartRequestedBy = null;
    state.undoRequestedBy = null;
    state.turnStartedAt = 0;
    await this.setState(state);

    this.broadcast({
      type: "result",
      winner: opponent,
      winLine: [],
      reason: "resign",
      loser: player
    });
    this.broadcast({
      type: "system",
      text: `${name} 认输，${opponent === 1 ? "黑棋" : "白棋"}获胜`
    });
    await this.recordResult(state, opponent, 0, "resign");
  }

  // ===== 悔棋：请求 + 对方同意 =====
  async handleUndoRequest(ws, a, state) {
    const { player, pid, name } = a;
    if (player === 0) return this.err(ws, "观战者不能悔棋");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效");

    const hist = state.history || [];
    const last = hist[hist.length - 1];
    if (!last) return this.err(ws, "还没有落子，无法悔棋");
    const other = player === 1 ? 2 : 1;
    const vsBot = isBot(state, other);
    // 对手是电脑且电脑刚应了一手：撤回两步（电脑应手 + 自己上一手），否则只能悔自己刚下的那一步
    const popTwo = vsBot && last.player === other && hist.length >= 2 && hist[hist.length - 2].player === player;
    if (last.player !== player && !popTwo) return this.err(ws, "只能悔自己刚下的那一步");
    if (state.undoRequestedBy) return this.err(ws, "已有悔棋请求在处理中");

    // 对手是 bot：无需等它同意，直接撤回
    if (vsBot) {
      await this.cancelTimer("bot");
      const undone = hist[hist.length - 1] || null;
      this.applyUndo(state);
      if (popTwo) this.applyUndo(state);
      state.currentPlayer = player;
      this.pruneOdds(state, state.moveCount || 0);
      this.emitGameEvent(state, "undo", player, { by: player, undone, steps: popTwo ? 2 : 1 });
      await this.setState(state);
      await this.broadcastState();
      this.broadcast({ type: "undoDone" });
      this.broadcast({ type: "system", text: popTwo ? "已撤回一回合（电脑同意）" : "已撤回一步（电脑同意）" });
      return;
    }
    state.undoRequestedBy = player;
    await this.setState(state);
    await this.broadcastState();
    this.broadcast({ type: "undoRequested", by: player, byName: name, text: `${name} 请求悔棋` });
  }

  async handleUndoAccept(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return;
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效");
    if (!state.undoRequestedBy) return this.err(ws, "当前没有悔棋请求");
    if (state.undoRequestedBy === player) return this.err(ws, "需要等对方同意");

    // 请求方在提议之后可能又落了子，必须确认最后一步仍是他的
    const last = (state.history || [])[state.history.length - 1];
    if (!last || last.player !== state.undoRequestedBy) {
      state.undoRequestedBy = null;
      await this.setState(state);
      await this.broadcastState();
      return this.err(ws, "棋局已变化，悔棋请求已失效");
    }

    const undone = (state.history || [])[state.history.length - 1] || null;
    const by = state.undoRequestedBy;
    this.applyUndo(state);
    this.pruneOdds(state, state.moveCount || 0);
    this.emitGameEvent(state, "undo", by, { by, undone });
    await this.setState(state);

    await this.broadcastState();
    this.broadcast({ type: "undoDone" });
    this.broadcast({ type: "system", text: "双方同意，撤回一步" });
  }

  applyUndo(state) {
    const last = state.history[state.history.length - 1];
    if (!last) return;
    state.board[last.row][last.col] = 0;
    state.history.pop();
    state.moveCount = Math.max(0, (state.moveCount || 1) - 1);
    state.currentPlayer = state.undoRequestedBy || last.player;
    const prev = state.history[state.history.length - 1] || null;
    state.lastMove = prev ? { row: prev.row, col: prev.col } : null;
    state.undoRequestedBy = null;
    // 计时从现在重新起算：否则对手刚才的思考时间会被记到悔棋方头上
    state.turnStartedAt = Date.now();
  }

  async handleUndoDecline(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return;
    if (!state.undoRequestedBy || state.undoRequestedBy === player) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效");
    state.undoRequestedBy = null;
    await this.setState(state);
    await this.broadcastState();
    this.broadcast({ type: "undoDeclined", text: "对方拒绝了悔棋请求" });
  }

  // ===== 座位 / 房主 / 解散 / 断线 / 回收：全部由 RoomCore 提供 =====

  // ===== 战绩 + 积分 + 棋谱（一次事务写入）=====
  // 铁律：结算完成后立刻销毁本局临时人机 —— 电脑只活在这一局，自己的数据从不落库
  async recordResult(state, winner, isDraw, reason) {
    try {
      await this.settleResult(state, winner, isDraw, reason);
    } finally {
      await this.destroyBotsAfterSettle(state);
    }
  }

  async settleResult(state, winner, isDraw, reason) {
    botFinishLine(this, state, winner);
    // T0 埋点：终局事件只在这里发（服务端权威结算点），不改任何判定
    if (reason === "draw") {
      this.emitGameEvent(state, "draw", 0, { winner: 0, reason, moveCount: state.moveCount || 0 });
    } else {
      if (reason === "five") {
        this.emitGameEvent(state, "five", winner, { winner, reason, moveCount: state.moveCount || 0 });
        // T1：五连是服务端已判定的事实，胜者解锁「五子连珠」
        this.unlockForSeat(state, winner, ["first_five"]);
      } else if (reason === "resign") {
        this.emitGameEvent(state, "resign", winner === 1 ? 2 : 1, { winner, loser: winner === 1 ? 2 : 1, reason });
      }
      this.emitGameEvent(state, "win", winner, { winner, reason, moveCount: state.moveCount || 0 });
    }
    const db = this.env.DB;
    if (!db) return;
    const seats = state.seats;
    const black = seats["1"];
    const white = seats["2"];
    const now = Date.now();

    const seated = [1, 2].map(n => seats[String(n)])
      .filter(s => s && s.pid && !isBotPid(s.pid));
    // 全是人机的对局：不计积分、不写战绩、不留棋谱（防止无限刷人机）
    if (seated.length === 0) return;
    await this.clearLive(state);

    // 两侧都参与计算：真人取库里积分，人机取固定虚拟分（按难度），但只有真人会落库
    const side = [1, 2].map((n) => {
      const s = seats[String(n)];
      const bot = !!(s && s.pid && isBotPid(s.pid));
      return {
        num: n,
        s,
        bot,
        rating: bot ? botVirtualRating(botLevelAt(state, n)) : BASE_RATING,
        games: bot ? BOT_VIRTUAL_GAMES : 0,
        botDay: "",
        botGain: 0
      };
    });

    // 读真人座位的当前积分与已赛局数（没有记录按 1000 起算）
    try {
      const ids = seated.map(s => s.pid);
      const ph = ids.map(() => "?").join(",");
      const { results } = await db.prepare(
        `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
          WHERE game = 'gomoku' AND user_id IN (${ph})`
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
    } catch (e) { /* 读失败就按初始分算，不影响战绩写入 */ }

    // 积分：胜 1 / 平 0.5 / 负 0，K 值随对局数衰减，赢负至少 ±1
    // 注意 winner === 0 表示平局（handleMove 传 0），必须走 0.5 分支
    const seatReady = side.every(p => p.s && p.s.pid);
    let applied = [0, 0];
    if (seatReady) {
      const score1 = winner === 1 ? 1 : winner === 2 ? 0 : 0.5;
      const [d1, d2] = gomokuDeltas({
        rating1: side[0].rating, rating2: side[1].rating,
        score1, games1: side[0].games, games2: side[1].games
      });
      applied = settleWithBots([d1, d2], [side[0].bot, side[1].bot], seated.length, 2).applied;
    }

    // 含人机的对局再套一层每日 / 每周加分上限（只限正分）
    const hasBot = side.some(p => p.bot);
    const weeklyGain = new Map();
    if (hasBot && seated.length) {
      try {
        const ids = seated.map(s => s.pid);
        const ph = ids.map(() => "?").join(",");
        const { results } = await db.prepare(
          `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
            WHERE game = 'gomoku' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
        ).bind(weekStartKey(now), ...ids).all();
        for (const r of results || []) weeklyGain.set(r.user_id, Number(r.gain) || 0);
      } catch (e) { /* 读失败按本周 0 分算，不影响结算 */ }
    }
    if (hasBot) {
      const today = dayKey(now);
      for (const p of side) {
        if (p.bot || !p.s || !p.s.pid) continue;
        const c = capBotGain(applied[p.num - 1], today, p.botDay, p.botGain,
          weeklyGain.get(p.s.pid) || 0);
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
      const draw = isDraw ? 1 : 0;
      const d = applied[num - 1];
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
           VALUES (?, 'gomoku', ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             draws = draws + excluded.draws,
             rating = MAX(100, rating + ?),
             bot_day = CASE WHEN excluded.bot_day != '' THEN excluded.bot_day ELSE game_stats.bot_day END,
             bot_gain = CASE WHEN excluded.bot_day != '' THEN excluded.bot_gain ELSE game_stats.bot_gain END,
             updated_at = excluded.updated_at`
        ).bind(s.pid, s.name, win, loss, draw, clampRating(BASE_RATING + d),
          p.botDay || "", p.botGain || 0, now, d)
      );
      // 人机局正分流水：用于本周累计与递减收益（输棋不写行）
      if (hasBot && d > 0) {
        statements.push(
          db.prepare(
            `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
             VALUES (?, 'gomoku', ?, ?, ?)
             ON CONFLICT(user_id, game, day) DO UPDATE SET
               gain = gain + excluded.gain,
               updated_at = excluded.updated_at`
          ).bind(s.pid, dayKey(now), d, now)
        );
      }
    }

    // 棋谱入库：完整走子序列，供复盘
    if (reason && state.roomId) {
      const moves = (state.history || []).map(h => [h.row, h.col, h.player]);
      statements.push(
        db.prepare(
          `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                              black_name, white_name, winner, reason,
                              move_count, duration_ms, moves, played_at)
           VALUES (?, ?, 'gomoku', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          state.eventGameId || `${state.roomId}-${now}`,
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
          now
        )
      );
    }

    // batch 在同一事务内执行：避免一边写成功、另一边失败导致单边计分
    try {
      await db.batch(statements);
    } catch (e) {
      // 写失败时通知客户端重新拉取，避免界面显示已更新但其实没写
      this.broadcast({ type: "leaderboardStale" });
      return;
    }
    this.broadcast({ type: "leaderboardUpdated" });
    // T2 周赛 / T1 成就：在 db.batch 落库之后执行
    if (winner === 1 || winner === 2) this.noteSeasonScore(state, "wins", winner);
    const deficit = this.achStat(state).deficit;
    this.judgeSettle(state, [1, 2].map((n) => ({
      seat: n,
      won: winner === n,
      quickMs: state.lastStepSeat === n ? state.lastStepMs : -1,
      deficit: deficit[String(n)] || 0
    })));
  }

  // ===== 正在对局标记、快捷发言、状态存取、座位工具：全部由 RoomCore 提供 =====

  // 玩家列表：对局双方 + 观战者（带 UID，前端可点开主页）
  // 观战者若开启"静默行动"则不列出；对局双方始终可见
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
    // 同一账号可能有新旧两条连接（顶号瞬间），按账号聚合：任一连接静默即整体隐藏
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
      if (info.silent) continue; // 静默行动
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

  // 把当前这一手消耗的时间记到落子方账上
  accrue(state, player) {
    if (!state.turnStartedAt) return;
    const now = Date.now();
    state.elapsed = state.elapsed || { "1": 0, "2": 0 };
    const key = String(player);
    const stepMs = Math.max(0, now - state.turnStartedAt);
    state.elapsed[key] = (state.elapsed[key] || 0) + stepMs;
    state.turnStartedAt = now;
    // T1：记下"刚刚这一步用时"，供「读秒反杀」判定；只增字段，不改变任何计时结论
    state.lastStepMs = stepMs;
    state.lastStepSeat = player;
  }

  // T1：本局连子威胁计数（只增字段，供「逆转胜」判定；不改任何判定）
  noteThreat(state, seat, threat) {
    if (threat !== "four" && threat !== "open_four") return;
    const ach = this.achStat(state);
    const threats = ach.threats || (ach.threats = {});
    threats[String(seat)] = (threats[String(seat)] || 0) + 1;
    const other = seat === 1 ? 2 : 1;
    this.noteDeficit(state, other, (threats[String(seat)] || 0) - (threats[String(other)] || 0));
  }

  resetBoard(state) {
    state.board = Array.from({ length: SIZE }, () => new Array(SIZE).fill(0));
    state.currentPlayer = 1;
    state.winner = 0;
    state.winLine = [];
    state.moveCount = 0;
    state.history = [];
    state.lastMove = null;
    state.restartRequestedBy = null;
    state.undoRequestedBy = null;
    state.resultReason = "";
    state.lastStepMs = 0;
    state.lastStepSeat = 0;
    state.phase = this.seatedCount(state) === 2 ? PHASE.PLAYING : PHASE.WAITING;
    if (state.phase === PHASE.PLAYING) {
      this.beginEventStream(state);
      this.startClock(state);
      this.noteOdds(state, 0, this.oddsSnapshot(state));   // T6：新一局的开局局面（ply=0）
    } else {
      state.eventGameId = "";
      state.turnStartedAt = 0;
      state.gameStartedAt = 0;
      state.elapsed = { "1": 0, "2": 0 };
    }
  }

  // 广播完整状态快照（重连、重开、掉线后统一用）
  async broadcastState() {
    const state = await this.getState();
    this.broadcast({
      type: "state",
      roomId: state.roomId,
      phase: state.phase,
      board: state.board,
      moveCount: state.moveCount || 0,
      currentPlayer: state.currentPlayer,
      winner: state.winner,
      winLine: state.winLine,
      lastMove: state.lastMove || null,
      restartRequestedBy: state.restartRequestedBy,
      undoRequestedBy: state.undoRequestedBy || null,
      resultReason: state.resultReason || "",
      elapsed: state.elapsed || { "1": 0, "2": 0 },
      turnStartedAt: state.turnStartedAt || 0,
      serverNow: Date.now(),
      sessionBoard: this.sessionBoardList(state),
      players: this.getPlayerList(state),
      ...hostInfo(state)
    });
    await this.syncRoomRow(state);
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      board: Array.from({ length: SIZE }, () => new Array(SIZE).fill(0)),
      currentPlayer: 1,
      winner: 0,           // 0 无 1黑 2白 3平局
      winLine: [],
      moveCount: 0,
      history: [],         // 落子历史（悔棋要回退到上一步）
      lastMove: null,      // 最后一手，前端用来高亮
      restartRequestedBy: null,
      undoRequestedBy: null,
      resultReason: ""     // five | draw | resign，重连后仍能显示正确的结束语
    };
  }
}

// 检查是否五连，返回胜利线坐标数组，没赢返回 null
// T5 挑战书只读调用这一个实现（export 不改变函数体，也不改变任何判定）
export function checkWinner(board, row, col, player) {
  const directions = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (const [dr, dc] of directions) {
    const line = [[row, col]];
    for (let step = 1; step < SIZE; step++) {
      const r = row + dr * step, c = col + dc * step;
      if (r < 0 || r >= SIZE || c < 0 || c >= SIZE || board[r][c] !== player) break;
      line.push([r, c]);
    }
    for (let step = 1; step < SIZE; step++) {
      const r = row - dr * step, c = col - dc * step;
      if (r < 0 || r >= SIZE || c < 0 || c >= SIZE || board[r][c] !== player) break;
      line.unshift([r, c]);
    }
    if (line.length >= 5) return line.slice(0, 5);
  }
  return null;
}
