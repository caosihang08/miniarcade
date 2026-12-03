// Durable Object：一个实例 = 一个棋牌房间
// 负责：显式阶段状态机、座位（绑稳定 playerId）、断线重连、
//       落子校验、胜负/平局判定、战绩写入、消息广播
import { DurableObject } from "cloudflare:workers";
import { resolveSay, SAY_MIN_INTERVAL_MS, SAY_MAX_PER_MIN } from "./chat.js";
import { gomokuDeltas, gamesPlayed, clampRating } from "./rating.js";
import { markLive as markLiveDb, clearLive as clearLiveDb, syncRoomRow as syncRoomRowDb } from "./room-db.js";
import {
  initHost, pickEarliest, setHost, saveHost, hostInfo, dissolveRoom
} from "./room-host.js";
import {
  ai, levelFromHeaders, ensureBot, addBot, removeBot, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, scheduleBotReply, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";

const SIZE = 15;
const GRACE_MS = 60 * 1000; // 断线后座位保留 60 秒，期间可凭同一 pid 重连认领

// 房间阶段
const PHASE = {
  WAITING: "waiting",   // 等人
  PLAYING: "playing",   // 对局中
  FINISHED: "finished"  // 已结束（胜/平）
};

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // ===== 连接入口 =====
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    // 身份由 Worker 从会话 Cookie 解析后注入，绝不信任前端参数
    const pid = request.headers.get("X-User-Id") || "";
    let name = "玩家";
    try {
      name = decodeURIComponent(request.headers.get("X-Display-Name") || "") || "玩家";
    } catch (e) { /* 编码异常时用默认值 */ }
    name = name.trim().slice(0, 12) || "玩家";
    if (!pid) return new Response("请先登录", { status: 401 });
    const uid = request.headers.get("X-User-Uid") || "";
    // 静默行动：开着的玩家观战时不出现在别人的观战列表里
    const silent = request.headers.get("X-Silent") === "1";

    const roomId = request.headers.get("X-Room-Id") || "";
    const mode = new URL(request.url).searchParams.get("mode") || "auto";
    let hostName = "";
    try { hostName = decodeURIComponent(request.headers.get("X-Host-Name") || ""); } catch (e) { /* 忽略 */ }
    const state = await this.getState();
    state.roomId = roomId;
    initHost(state, request.headers.get("X-Host-Id") || "", "", hostName);
    if (state.hostPid === pid) { state.hostUid = uid; state.hostName = name; }
    // 人机房：第一次进房放一个白方 bot，随后按正常两人局自动开局
    if (levelFromHeaders(request)) ensureBot(state, 2, levelFromHeaders(request));
    this.expireSeats(state); // 清掉超过宽限期的断线座位（bot 座位不会被清）

    // 有人进房 → 取消待触发的回收，并刷新活跃时间
    await this.ctx.storage.deleteAlarm();
    if (roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("UPDATE rooms SET last_active_at = ? WHERE room_id = ?")
          .bind(Date.now(), roomId).run();
      } catch (e) { /* 数据库暂不可用不影响进房 */ }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // 同一账号在新窗口进入：先踢掉旧连接（后开的顶掉前一个）
    // 打 kicked 标记，避免旧连接的关闭逻辑把新窗口座位误标为掉线
    for (const old of this.ctx.getWebSockets()) {
      const oa = old.deserializeAttachment();
      if (oa && oa.pid === pid) {
        old.serializeAttachment({ ...oa, kicked: true, silent });
        try {
          old.send(JSON.stringify({
            type: "kicked",
            text: "该账号已在其他窗口进入房间，本窗口已下线"
          }));
        } catch (e) { /* 连接可能已断 */ }
        try { old.close(1000, "kicked"); } catch (e) { /* 已关闭 */ }
      }
    }

    this.ctx.acceptWebSocket(server); // 关键：用这个才能休眠省钱

    // 分配座位：优先认领自己的旧座位，其次空位，都没有则观战
    const player = this.assignSeat(state, pid, name, uid, mode === "spectate");
    server.serializeAttachment({ pid, name, uid, silent, player, joinedAt: Date.now() });

    // 两人到齐且处于等待阶段 → 开局
    const justStarted = this.maybeStart(state);
    // 兜底：老房间没有房主记录时，把第一个入座的玩家设为房主
    if (!state.hostPid && player > 0) {
      setHost(state, { pid, uid, name });
      await saveHost(this.env, state.roomId, state);
    }
    await this.setState(state);
    if (state.phase === PHASE.PLAYING) await this.markLive(state);
    if (state.phase === PHASE.PLAYING && isBot(state, state.currentPlayer)) this.scheduleBotMove();
    // 房主已离开且没有其他玩家：直接解散（包括只剩观战者的情况）
    if (await this.hostVacancy(state)) {
      return new Response("房间已解散", { status: 409 });
    }

    // 欢迎消息：带完整快照，重连后能立刻恢复画面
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
      players: this.getPlayerList(state),
      ...hostInfo(state)
    }));

    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    if (justStarted) this.broadcast({ type: "started" });
    await this.broadcastState();

    return new Response(null, { status: 101, webSocket: client });
  }

  // ===== 消息入口 =====
  async webSocketMessage(ws, message) {
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a) return;
    // 每次操作都从存储重新取状态，防止休眠恢复后用到旧内存
    const state = await this.getState();

    // 惰性清理过期座位：即使没有新连接，掉线超时后房间也会回到等待阶段
    const seatsBefore = JSON.stringify(state.seats);
    const expired = this.expireSeats(state);
    if (JSON.stringify(state.seats) !== seatsBefore) {
      await this.setState(state);
      if (expired.aborted) await this.clearLive(state);
      await this.broadcastState();
      if (expired.aborted) {
        this.broadcast({ type: "system", text: "对手已离开，本局作废，棋盘已清空" });
      }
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
        await this.handleSay(ws, a, state, data);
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
      await this.setState(state);
      this.broadcast({
        type: "move", row, col, player,
        board: state.board, currentPlayer: state.currentPlayer,
        elapsed: state.elapsed, turnStartedAt: state.turnStartedAt, serverNow: Date.now()
      });
      if (isBot(state, state.currentPlayer)) this.scheduleBotMove();
    }
  }

  // ===== 人机落子：与真人走同一套落盘/广播，但跳过 ws 身份校验 =====
  scheduleBotMove() {
    this.bot.schedule(async () => {
      const state = await this.getState();
      if (state.phase !== PHASE.PLAYING || !isBot(state, state.currentPlayer)) return;
      const seat = state.currentPlayer;
      const step = ai().gomokuMove(state.board, seat, state.bots[String(seat)].level);
      if (!step) return;
      const other = seat === 1 ? 2 : 1;
      this.accrue(state, seat);
      state.board[step.row][step.col] = seat;
      state.moveCount = (state.moveCount || 0) + 1;
      state.history.push({ row: step.row, col: step.col, player: seat });
      state.lastMove = { row: step.row, col: step.col };
      const line = checkWinner(state.board, step.row, step.col, seat);
      if (line) {
        state.winner = seat; state.winLine = line; state.resultReason = "five";
        state.phase = PHASE.FINISHED; state.turnStartedAt = 0;
        await this.setState(state);
        this.broadcast({ type: "move", row: step.row, col: step.col, player: seat,
          board: state.board, currentPlayer: seat, elapsed: state.elapsed,
          turnStartedAt: 0, serverNow: Date.now() });
        this.broadcast({ type: "result", winner: seat, winLine: line, reason: "five" });
        this.broadcast({ type: "system", text: `电脑：${state.bots[String(seat)].name} 获胜！` });
        await this.recordResult(state, seat, 0, "five");
        return;
      }
      state.currentPlayer = other;
      await this.setState(state);
      this.broadcast({ type: "move", row: step.row, col: step.col, player: seat,
        board: state.board, currentPlayer: other, elapsed: state.elapsed,
        turnStartedAt: state.turnStartedAt, serverNow: Date.now() });
    }, 360);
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
      setTimeout(async () => {
        const st = await this.getState();
        if (st.phase !== PHASE.FINISHED || st.restartRequestedBy !== player) return;
        await this.applyRestart(st);
        if (botSeat) botRematchLine(this, st, botSeat);
      }, 750);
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
    this.resetBoard(state);
    await this.setState(state);
    if (state.phase === PHASE.PLAYING) await this.markLive(state);
    await this.broadcastState();
    this.broadcast({ type: "started" });
    this.broadcast({ type: "system", text: "新的一局开始了" });
    botGreeting(this, state);
    if (state.phase === PHASE.PLAYING && isBot(state, state.currentPlayer)) this.scheduleBotMove();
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

    const last = (state.history || [])[state.history.length - 1];
    if (!last) return this.err(ws, "还没有落子，无法悔棋");
    if (last.player !== player) return this.err(ws, "只能悔自己刚下的那一步");
    if (state.undoRequestedBy) return this.err(ws, "已有悔棋请求在处理中");

    // 对手是 bot：无需等它同意，直接撤回一步
    const other = player === 1 ? 2 : 1;
    if (isBot(state, other)) {
      this.applyUndo(state);
      await this.setState(state);
      await this.broadcastState();
      this.broadcast({ type: "undoDone" });
      this.broadcast({ type: "system", text: "已撤回一步（电脑同意）" });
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

    this.applyUndo(state);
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

  // ===== 电脑座位：房主可给任意空位补人机，支持多个电脑 =====
  async handleBot(ws, a, state, data, adding) {
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以安排电脑");
    const seat = Number(data && data.seat);
    const result = adding
      ? addBot(state, seat, data && data.level, 2)
      : removeBot(state, seat);
    if (!result.ok) return this.err(ws, result.error);

    const justStarted = adding ? this.maybeStart(state) : false;
    await this.setState(state);
    if (justStarted) await this.markLive(state);
    await this.broadcastState();
    this.broadcast({
      type: "system",
      text: adding ? `${result.name} 坐上了 ${seat} 号位` : `电脑离开了 ${seat} 号位`
    });
    if (justStarted) this.broadcast({ type: "started" });
    if (state.phase === PHASE.PLAYING && isBot(state, state.currentPlayer)) this.scheduleBotMove();
  }

  // ===== 座位：观战者入座、玩家换座 / 转观战 =====
  async handleSit(ws, a, state, data) {
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中，不能换座位");
    const want = Number(data && data.seat);
    const current = [1, 2].find((n) => state.seats[String(n)] && state.seats[String(n)].pid === a.pid);
    let target = (want === 1 || want === 2) ? want : 0;
    if (target && state.seats[String(target)] && state.seats[String(target)].pid !== a.pid) {
      return this.err(ws, "这个座位已经有人了");
    }
    if (!target) {
      target = [1, 2].find((n) => !state.seats[String(n)] || state.seats[String(n)].pid === a.pid) || 0;
    }
    if (!target) return this.err(ws, "座位已满，只能观战");

    if (current && current !== target) state.seats[String(current)] = null;
    const seat = state.seats[String(target)];
    if (!seat || seat.pid !== a.pid) {
      state.seats[String(target)] = {
        pid: a.pid, uid: a.uid || "", name: a.name,
        connected: true, disconnectedAt: 0, joinedAt: Date.now()
      };
    } else {
      seat.connected = true;
      seat.disconnectedAt = 0;
    }

    const justStarted = this.maybeStart(state);
    await this.setState(state);
    if (state.phase === PHASE.PLAYING) await this.markLive(state);
    if (state.phase === PHASE.PLAYING && isBot(state, state.currentPlayer)) this.scheduleBotMove();

    ws.serializeAttachment({ ...a, player: target });
    ws.send(JSON.stringify({ type: "seat", player: target }));
    await this.broadcastState();
    this.broadcast({ type: "seatChanged", player: target, name: a.name });
    this.broadcast({ type: "system", text: `${a.name} 入座 ${target} 号位${justStarted ? "，对局开始" : ""}` });
    if (justStarted) this.broadcast({ type: "started" });
  }

  async handleStand(ws, a, state) {
    if (a.player === 0) return this.err(ws, "你已经在观战席");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中，不能退出座位");
    const seat = state.seats[String(a.player)];
    if (!seat || seat.pid !== a.pid) return this.err(ws, "座位已失效");
    state.seats[String(a.player)] = null;
    await this.setState(state);
    ws.serializeAttachment({ ...a, player: 0 });
    ws.send(JSON.stringify({ type: "seat", player: 0 }));
    await this.broadcastState();
    this.broadcast({ type: "seatChanged", player: 0, name: a.name });
    this.broadcast({ type: "system", text: `${a.name} 转入观战` });
  }

  // 房主退出：可指定继任；没有其他玩家则解散
  async handleLeave(ws, a, state, data) {
    if (this._dissolving) return;
    const players = this.playerEntries(state);
    if (state.hostPid === a.pid) {
      const requested = players.find((p) => p.pid !== a.pid && p.uid && p.uid === (data && data.nextHostUid));
      const next = requested || pickEarliest(players, a.pid);
      if (!next) {
        await dissolveRoom(this, state, "房主已离开，房间已解散");
        return;
      }
      setHost(state, next);
      await this.setState(state);
      await saveHost(this.env, state.roomId, state);
      this.broadcast({ type: "hostChanged", ...hostInfo(state) });
      this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    }

    // 对局中主动离开视为认输，避免把残局留给对手
    if (a.player !== 0 && state.phase === PHASE.PLAYING) {
      await this.handleResign(ws, a, state);
    }
    this.releaseSeat(state, a);
    await this.setState(state);
    await this.broadcastState();
    try { ws.send(JSON.stringify({ type: "left" })); } catch (e) { /* 已断 */ }
    try { ws.close(1000, "leave"); } catch (e) { /* 已关 */ }
  }

  // ===== 房主离开检测：没有连接且没有可继任的座位玩家 → 解散 =====
  async hostVacancy(state) {
    if (this._dissolving || !state.hostPid) return false;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.pid === state.hostPid && !a.kicked) return false;
    }
    const next = pickEarliest(this.playerEntries(state), state.hostPid);
    if (!next) {
      await dissolveRoom(this, state, "房主已离开，房间已解散");
      return true;
    }
    setHost(state, next);
    await this.setState(state);
    await saveHost(this.env, state.roomId, state);
    this.broadcast({ type: "hostChanged", ...hostInfo(state) });
    this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    return false;
  }

  playerEntries(state) {
    return [1, 2]
      .filter((n) => {
        const s = state.seats[String(n)];
        return s && s.pid && !s.isBot && !isBotPid(s.pid);
      })
      .map((n) => ({ seat: n, ...state.seats[String(n)] }));
  }

  releaseSeat(state, a) {
    const seat = state.seats[String(a.player)];
    if (a.player !== 0 && seat && seat.pid === a.pid) state.seats[String(a.player)] = null;
  }

  // ===== 断线处理：座位不立即释放，保留宽限期 =====
  async webSocketClose(ws) {
    if (this._dissolving) return;
    const a = ws.deserializeAttachment();
    try { ws.close(); } catch (e) { /* 已关闭 */ }
    // 被新窗口顶掉的旧连接：不动座位，新窗口已认领
    if (a && a.kicked) return;
    if (!a || a.player === 0) {
      this.broadcast({ type: "presence", action: "leave", player: 0, name: a ? a.name : "" }, ws);
      const st = await this.getState();
      // 观战者没有宽限期：房主若以观战身份离开，立即转交或解散
      if (await this.hostVacancy(st)) return;
      await this.broadcastState(st);
      if (this.seatedCount(st) === 0) await this.scheduleReclaimIfEmpty();
      return;
    }
    const state = await this.getState();
    const seat = state.seats[String(a.player)];
    // 幂等：同一连接多次触发关闭事件时，只处理第一次（避免重复提示、重复写库）
    const alreadyMarked = seat && seat.pid === a.pid && seat.connected === false;
    if (seat && seat.pid === a.pid && !alreadyMarked) {
      seat.connected = false;
      seat.disconnectedAt = Date.now();
      await this.setState(state);
      this.broadcast({ type: "presence", action: "leave", player: a.player, name: a.name }, ws);
      this.broadcast({ type: "opponentLeft", text: `${a.name} 掉线了，60 秒内可重连回到原座位` });
    }
    if (alreadyMarked) return;
    await this.broadcastState();
    await this.scheduleReclaimIfEmpty();
  }

  async webSocketError() {
    // 出错后 Cloudflare 还会触发 webSocketClose，交给它统一处理，避免重复执行
  }

  // ===== 房间号延迟回收 =====
  // 有人断开时无条件安排一次回收检查；进房时会 deleteAlarm 取消
  // 不依赖 close 事件里的连接数判断（该时点连接可能仍在列表中）
  async scheduleReclaimIfEmpty() {
    await this.ctx.storage.setAlarm(Date.now() + GRACE_MS + 5000);
  }

  async alarm() {
    const state = await this.getState();

    // 关键：alarm 除了回收房间，还必须清理过期座位
    // 否则"对手掉线、自己留在房间"的人会永远卡在等待
    const before = JSON.stringify(state.seats) + "|" + state.phase + "|" + JSON.stringify(state.board);
    const { aborted } = this.expireSeats(state);
    const after = JSON.stringify(state.seats) + "|" + state.phase + "|" + JSON.stringify(state.board);

    if (before !== after) {
      await this.setState(state);
      if (aborted) await this.clearLive(state);
      await this.broadcastState();
      if (aborted) {
        this.broadcast({
          type: "system",
          text: "对手已离开，本局作废，棋盘已清空，等待新玩家加入"
        });
      }
    }

    // 房主座位已被清理且没有其他玩家 → 解散
    if (await this.hostVacancy(state)) return;

    // 还有人连着 → 不回收房间号
    if (this.ctx.getWebSockets().length > 0) return;

    const roomId = state.roomId || "";
    // 清掉在局标记，防止排行榜继续给出已回收房间的观战入口
    await this.clearLive(state);
    // 清空房间状态，避免号码被重新分配时残留旧棋局
    await this.ctx.storage.deleteAll();

    // 从 rooms 表删除号码，之后可重新分配
    if (roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("DELETE FROM rooms WHERE room_id = ?").bind(roomId).run();
      } catch (e) { /* 数据库暂不可用不影响状态清理 */ }
    }
  }

  // ===== 战绩 + 积分 + 棋谱（一次事务写入）=====
  async recordResult(state, winner, isDraw, reason) {
    botFinishLine(this, state, winner);
    const db = this.env.DB;
    if (!db) return;
    const seats = state.seats;
    const black = seats["1"];
    const white = seats["2"];
    const now = Date.now();

    const seated = [1, 2].map(n => seats[String(n)])
      .filter(s => s && s.pid && !isBotPid(s.pid));
    const bothSides = [1, 2].every(n => seats[String(n)] && seats[String(n)].pid);
    if (seated.length === 0) return;
    await this.clearLive(state);

    // 读当前积分（没有记录按 1000 起算）
    const ratings = { 1: 1000, 2: 1000 };
    const gamesCount = { 1: 0, 2: 0 };
    try {
      const ids = seated.map(s => s.pid);
      const ph = ids.map(() => "?").join(",");
      const { results } = await db.prepare(
        `SELECT user_id, rating, wins, losses, draws FROM game_stats
          WHERE game = 'gomoku' AND user_id IN (${ph})`
      ).bind(...ids).all();
      for (const r of results || []) {
        const games = gamesPlayed(r);
        if (black && r.user_id === black.pid) { ratings[1] = r.rating ?? 1000; gamesCount[1] = games; }
        if (white && r.user_id === white.pid) { ratings[2] = r.rating ?? 1000; gamesCount[2] = games; }
      }
    } catch (e) { /* 读失败就按初始分算，不影响战绩写入 */ }

    // 积分：胜 1 / 平 0.5 / 负 0，K 值随对局数衰减，赢负至少 ±1
    let delta = 0;
    if (bothSides && winner !== 0) {
      const score1 = winner === 1 ? 1 : winner === 2 ? 0 : 0.5;
      const [d1] = gomokuDeltas({
        rating1: ratings[1], rating2: ratings[2],
        score1, games1: gamesCount[1], games2: gamesCount[2]
      });
      delta = d1;
    }

    const statements = [];
    for (const num of [1, 2]) {
      const s = seats[String(num)];
      if (!s || !s.pid || isBotPid(s.pid)) continue;
      const win = winner === num ? 1 : 0;
      const loss = winner !== 0 && winner !== num ? 1 : 0;
      const draw = isDraw ? 1 : 0;
      // 黑方的增减量记为 delta，白方取反
      const d = (bothSides && winner !== 0) ? (num === 1 ? delta : -delta) : 0;
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, updated_at)
           VALUES (?, 'gomoku', ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             draws = draws + excluded.draws,
             rating = MAX(100, rating + ?),
             updated_at = excluded.updated_at`
        ).bind(s.pid, s.name, win, loss, draw, clampRating(1000 + d), now, d)
      );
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
  }

  // ===== 正在对局标记：排行榜据此显示"观战"按钮 =====
  async markLive(state) {
    const players = [1, 2].map((n) => state.seats[String(n)]).filter((s) => s && s.pid);
    await markLiveDb(this.env, "gomoku", state.roomId, players);
  }

  async clearLive(state) {
    const ids = [1, 2].map((n) => state.seats[String(n)]?.pid).filter(Boolean);
    await clearLiveDb(this.env, "gomoku", ids);
  }

  // ===== 局内快捷发言：只允许白名单内容，带防刷屏 =====
  async handleSay(ws, a, state, data) {
    const resolved = resolveSay(data);
    if (!resolved) return this.err(ws, "这条消息不可用");

    const now = Date.now();
    const lastAt = a.lastSayAt || 0;
    if (now - lastAt < SAY_MIN_INTERVAL_MS) return this.err(ws, "说太快了，缓一缓");

    // 每分钟上限（按连接计，休眠后由 attachment 恢复）
    let windowStart = a.sayWindowStart || 0;
    let count = a.sayCount || 0;
    if (!windowStart || now - windowStart > 60000) {
      windowStart = now;
      count = 0;
    }
    if (count >= SAY_MAX_PER_MIN) return this.err(ws, "发言太频繁，休息一下");

    ws.serializeAttachment({
      ...a,
      lastSayAt: now,
      sayWindowStart: windowStart,
      sayCount: count + 1
    });

    this.broadcast({
      type: "say",
      player: a.player,
      name: a.name,
      uid: a.uid || "",
      kind: resolved.kind,
      text: resolved.text || "",
      emoji: resolved.emoji || "",
      tone: resolved.tone || ""
    });
    // 有电脑在场时，按回复表接一句（只回白名单内容，房间级节流）
    scheduleBotReply(this, state, a.player, resolved);
  }

  // ===== 工具方法 =====
  err(ws, text) { ws.send(JSON.stringify({ type: "error", text })); }

  // 清理超过宽限期的断线座位
  // 返回 { removed, aborted }：removed 有人被清离，aborted 表示因此作废了一局未结束的对局
  expireSeats(state) {
    const now = Date.now();
    let removed = false;
    for (const num of [1, 2]) {
      const s = state.seats[String(num)];
      if (s && !s.isBot && !s.connected && s.disconnectedAt && now - s.disconnectedAt > GRACE_MS) {
        state.seats[String(num)] = null;
        removed = true;
      }
    }
    if (!removed) return { removed: false, aborted: false };

    // 有人永久离席：对局无法继续，棋盘一并清空，避免残局留给下一个人
    const wasActive = state.phase === PHASE.PLAYING || state.phase === PHASE.FINISHED;
    if (wasActive) {
      this.resetBoard(state); // resetBoard 会按在场人数设置 phase
    }
    return { removed: true, aborted: wasActive };
  }

  // 分配座位：认领旧座位 > 空位 > 观众；spectate=true 时不入座
  assignSeat(state, pid, name, uid, spectate = false) {
    for (const num of [1, 2]) {
      const s = state.seats[String(num)];
      if (s && s.pid === pid) {
        s.connected = true;
        s.disconnectedAt = 0;
        s.name = name;
        if (uid) s.uid = uid;
        return num;
      }
    }
    if (spectate) return 0;
    for (const num of [1, 2]) {
      if (!state.seats[String(num)]) {
        state.seats[String(num)] = {
          pid, uid: uid || "", name, connected: true, disconnectedAt: 0, joinedAt: Date.now()
        };
        return num;
      }
    }
    return 0; // 观众
  }

  isSeatOwner(state, player, pid) {
    const s = state.seats[String(player)];
    return !!s && s.pid === pid;
  }

  seatedCount(state) {
    return [1, 2].filter(n => !!state.seats[String(n)]).length;
  }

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
  // 两人到齐就开局。进房、换座、补电脑都走这一处，避免三份副本状态不一致。
  maybeStart(state) {
    if (state.phase !== PHASE.WAITING || this.seatedCount(state) !== 2) return false;
    state.phase = PHASE.PLAYING;
    this.startClock(state);
    botGreeting(this, state);
    return true;
  }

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
    state.elapsed[key] = (state.elapsed[key] || 0) + Math.max(0, now - state.turnStartedAt);
    state.turnStartedAt = now;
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
    state.phase = this.seatedCount(state) === 2 ? PHASE.PLAYING : PHASE.WAITING;
    if (state.phase === PHASE.PLAYING) {
      this.startClock(state);
    } else {
      state.turnStartedAt = 0;
      state.gameStartedAt = 0;
      state.elapsed = { "1": 0, "2": 0 };
    }
  }

  // 把人数与阶段同步到 D1，供首页房间列表展示
  // 只在"人数或阶段变化"时立即写，其余情况 15 秒节流，避免每步落子都写库
  async syncRoomRow(state) {
    await syncRoomRowDb(this.env, state.roomId, this.seatedCount(state), state.phase, 2, this);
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
      players: this.getPlayerList(state),
      ...hostInfo(state)
    });
    await this.syncRoomRow(state);
  }

  async getState() {
    return await this.ctx.storage.get("state") || this.defaultState();
  }

  async setState(state) {
    await this.ctx.storage.put("state", state);
  }

  defaultState() {
    return {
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
      resultReason: "",     // five | draw | resign，重连后仍能显示正确的结束语
      hostPid: "",
      hostUid: "",
      hostName: "",
      seats: { "1": null, "2": null }
    };
  }

  broadcast(msg, exclude = null) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(data); } catch (e) { /* 连接已断 */ }
    }
  }
}

// 检查是否五连，返回胜利线坐标数组，没赢返回 null
function checkWinner(board, row, col, player) {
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
