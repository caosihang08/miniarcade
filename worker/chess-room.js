// Durable Object：一个实例 = 一个「中国象棋」房间
// 规则来自 worker/chess-rules.js（纯函数模块），服务端权威：
// 走子合法性、将军 / 应将 / 将死 / 困毙 / 长将判定全部在这里做，前端只负责展示与输入。
//
// 阶段 D（本文件当前状态）：底座 + 走子 + 终局 + 结算 + 事件 / 胜率 / 成就 / 周赛 + 人机 + 重开 / 认输。
// 前端页面（web/chess.html 等）在阶段 E 接入。
import { RoomCore } from "./room-core.js";
import { hostInfo } from "./room-host.js";
import {
  chessDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain, dayKey, weekStartKey
} from "./rating.js";
import {
  ai, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";
import {
  INIT_FEN, RED, BLACK, ROWS, COLS,
  other, fenToBoard, boardToFen, positionEntry,
  legalMoves, findLegalMove, inCheck, outcome, applyMove, notation, repetitionVerdict
} from "./chess-rules.js";

const GRACE_MS = 60 * 1000; // 断线后座位保留 60 秒，期间可凭同一 pid 重连认领
const SEATS = [1, 2];

// 房间阶段
const PHASE = {
  WAITING: "waiting",   // 等人
  PLAYING: "playing",   // 对局中
  FINISHED: "finished"  // 已结束
};

// 座位号 ↔ 执子方：1 号位执红（先手）、2 号位执黑
const seatSide = (seat) => (Number(seat) === 1 ? RED : BLACK);
const sideSeat = (side) => (side === RED ? 1 : 2);
const SIDE_NAME = { [RED]: "红方", [BLACK]: "黑方" };

function validCoord(p) {
  return !!p && Number.isInteger(p.r) && Number.isInteger(p.c)
    && p.r >= 0 && p.r < ROWS && p.c >= 0 && p.c < COLS;
}

export class ChessRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // RoomCore 需要的静态配置
  cfg() {
    return { game: "chess", seats: SEATS, maxPlayers: 2, graceMs: GRACE_MS };
  }

  // T2 周赛：象棋没有规则变体（不新增任何开关）
  seasonVariant() {
    return "";
  }

  // T0：本局事件的 seq 用走子手数
  eventSeq(state) {
    return (state.moves || []).length;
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
        ...this.snapshotFor(state),
        players: this.getPlayerList(state),
        ...hostInfo(state)
      }));
    } catch (e) { /* 已断 */ }

    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    if (justStarted) this.broadcast({ type: "started" });
    await this.broadcastState();
  }

  // ===== 两人到齐自动开局（进房、换座、补电脑都走这一处）=====
  maybeStart(state) {
    if (state.phase !== PHASE.WAITING || this.seatedCount(state) !== 2) return false;
    state.phase = PHASE.PLAYING;
    this.beginEventStream(state);
    this.startClock(state);
    state.positions = [positionEntry(state.board, state.turn)];
    this.emitGameEvent(state, "start", 0, { fen: state.fen, turn: state.turn });
    this.noteOdds(state, 0, this.oddsSnapshot(state));   // T6：开局局面（ply=0），不改判定
    botGreeting(this, state);
    return true;
  }

  // T6：本步局面快照（只读拷贝，不改任何判定）
  oddsSnapshot(state) {
    return {
      board: (state.board || []).map((row) => row.slice()),
      turn: state.turn,
      seats: [1, 2]
    };
  }

  // 轮到电脑时触发它走子
  kickBotIfTurn(state) {
    if (state.phase === PHASE.PLAYING && isBot(state, sideSeat(state.turn))) return this.scheduleBotMove();
    return Promise.resolve();
  }

  onSeatVacated(state) {
    if (state.phase === PHASE.FINISHED && this.seatedCount(state) < 2) {
      this.resetBoard(state);
    }
  }

  // 有人永久离席：棋盘一并清空，避免残局留给下一个人
  onSeatsExpired(state) {
    const wasActive = state.phase === PHASE.PLAYING || state.phase === PHASE.FINISHED;
    if (wasActive) this.resetBoard(state);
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
      case "chess_move":
      case "move":
        await this.handleMove(ws, data, a, state);
        break;
      case "resign":
        await this.handleResign(ws, a, state);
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

  // ===== 走子：服务端 legalMoves 校验 → applyMove → 终局判定 → 结算 =====
  async handleMove(ws, data, a, state) {
    const { player, pid } = a;
    if (player === 0) return this.err(ws, "观战模式下不能走子");
    if (!this.ensurePlaying(ws, state)) return;
    if (!this.isSeatOwner(state, player, pid)) return this.err(ws, "你的座位已失效，请重新加入");
    const side = seatSide(player);
    if (state.turn !== side) return this.err(ws, "还没轮到你");
    // 客户端带 seq 时用来丢弃过期走子（局面已经被别人推进了）
    if (Number.isInteger(data && data.seq) && Number(data.seq) !== (state.moves || []).length) {
      return this.err(ws, "局面已更新，请重新走子");
    }
    const from = data && data.from;
    const to = data && data.to;
    if (!validCoord(from) || !validCoord(to)) return this.err(ws, "走法坐标无效");
    const move = findLegalMove(state.board, side, from, to);
    if (!move) return this.err(ws, "这一步不合规则（不能送将，也不能走被蹩住的路）");
    await this.applyChessMove(state, player, side, move);
  }

  // 真人 / 电脑共用的落盘路径（电脑只是跳过身份校验，判定完全一致）
  async applyChessMove(state, seat, side, move) {
    this.accrue(state, seat);
    const before = state.board;
    const note = notation(before, move);
    const captured = move.captured || null;
    const nextBoard = applyMove(before, move);
    const nextTurn = other(side);
    const check = inCheck(nextBoard, nextTurn);

    state.board = nextBoard;
    state.turn = nextTurn;
    state.fen = boardToFen(nextBoard, nextTurn);
    state.lastMove = { from: move.from, to: move.to };
    state.inCheck = check ? nextTurn : "";
    state.moves.push({
      from: move.from,
      to: move.to,
      piece: move.piece,
      captured,
      notation: note,
      check
    });
    state.positions.push(positionEntry(nextBoard, nextTurn));
    const ply = state.moves.length;

    // T0 埋点：只记录服务端已判定的走子事实，不改任何判定
    this.emitGameEvent(state, "move", seat, {
      from: move.from, to: move.to, side, notation: note, moveCount: ply
    });
    if (captured) {
      this.emitGameEvent(state, "capture", seat, {
        from: move.from, to: move.to, side,
        capturedType: captured.type, capturedSide: captured.side, moveCount: ply
      });
      this.noteChessCapture(state, seat, captured);   // T1：只做统计，不改判定
    }
    if (check) this.emitGameEvent(state, "check", seat, { by: seat, side, moveCount: ply });
    // T6：走子后的局面交给胜率模块（异步，不阻塞广播）
    this.noteOdds(state, ply, this.oddsSnapshot(state));

    const payload = {
      type: "chess_move",
      from: move.from,
      to: move.to,
      player: seat,
      side,
      notation: note,
      captured: captured ? { type: captured.type, side: captured.side } : null,
      check,
      board: state.board,
      fen: state.fen,
      turn: state.turn,
      currentPlayer: sideSeat(state.turn),
      moveCount: ply,
      inCheck: state.inCheck,
      elapsed: state.elapsed,
      turnStartedAt: state.turnStartedAt,
      serverNow: Date.now()
    };

    // 终局判定：将死 / 困毙 → 三次重复局面 → 长将判负
    let over = null;
    const oc = outcome(nextBoard, nextTurn);
    if (oc.over) {
      over = { winner: sideSeat(oc.winner), reason: oc.reason, isDraw: 0 };
    } else {
      const rv = repetitionVerdict(state.positions);
      if (rv.repeated) {
        if (rv.verdict === "loss") {
          over = { winner: sideSeat(other(rv.loser)), reason: "perpetual_check", isDraw: 0, loser: sideSeat(rv.loser) };
        } else {
          over = { winner: 3, reason: "repetition", isDraw: 1 };
        }
      }
    }

    if (over) {
      state.winner = over.winner;
      state.resultReason = over.reason;
      state.phase = PHASE.FINISHED;
      state.restartRequestedBy = null;
      state.turnStartedAt = 0;
      await this.setState(state);
      this.broadcast(payload);
      this.broadcast({
        type: "result",
        winner: over.winner,
        reason: over.reason,
        loser: over.winner === 1 ? 2 : (over.winner === 2 ? 1 : 0),
        gameId: state.eventGameId || ""      // 前端「看复盘」入口用（复盘与回放都按 game_id 查）
      });
      this.broadcast({ type: "system", text: this.resultText(state, over) });
      await this.recordResult(state, over.isDraw ? 0 : over.winner, over.isDraw, over.reason);
      return;
    }

    this.broadcast(payload);
    await this.setState(state);
    this.kickBotIfTurn(state);
  }

  resultText(state, over) {
    if (over.reason === "repetition") return "同一局面第三次出现，本局和棋";
    const win = over.winner === 1 ? "红方" : "黑方";
    if (over.reason === "checkmate") return `将死！${win}获胜`;
    if (over.reason === "stalemate") return `困毙（无子可动），${win}获胜`;
    if (over.reason === "perpetual_check") return `长将判负，${win}获胜`;
    if (over.reason === "resign") return `${over.loser === 1 ? "红方" : "黑方"}认输，${win}获胜`;
    return `${win}获胜`;
  }

  // ===== 人机：与真人走同一套落盘 / 广播，只是跳过 ws 身份校验 =====
  scheduleBotMove() {
    return this.bot.schedule(420);
  }

  // alarm 到点：重新读状态确认轮到电脑再走子（DO 休眠后到点仍会触发）
  async runBotMove() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return;
    const side = state.turn;
    const seat = sideSeat(side);
    if (!isBot(state, seat)) return;
    const level = botLevelAt(state, seat) || "normal";
    // Workers 同步执行期间 Date.now() 冻结，通过既有 maxNodes / maxDepth 给出确定性预算防 CPU 超限
    const nodeCap = level === "easy" ? 15000 : level === "hard" ? 120000 : 50000;
    const depthCap = level === "easy" ? 2 : level === "hard" ? 4 : 3;
    const positions = state.positions || [];
    let pick = null;
    try {
      pick = ai().chessMove(state.board, side, level, {
        seed: Date.now(),
        maxNodes: nodeCap,
        maxDepth: depthCap,
        historyKeys: positions.map((p) => p.key)
      });
    } catch (e) {
      console.error("[chess] 人机决策失败", (e && e.message) || e);
    }
    let move = pick ? findLegalMove(state.board, side, pick.from, pick.to) : null;
    if (!move) {
      // 兜底：AI 没给出合法着（不应发生）时走第一个合法着，绝不把对局卡死
      const legal = legalMoves(state.board, side);
      if (!legal.length) return;   // 无子可动：由下一次消息 / 定时器收尾
      move = legal[0];
    }
    // 兜底：AI 给的着法如果会让某个局面第 3 次出现（服务端判三次重复和棋 / 长将判负），
    // 而存在不会重复的合法着，就换一手不重复的——电脑不该因为随手把赢局走成和棋。
    if (positions.length) {
      const keyCount = new Map();
      for (const p of positions) {
        const k = String((p && p.key) || "");
        keyCount.set(k, (keyCount.get(k) || 0) + 1);
      }
      const repeats = (m) => {
        const k = String(positionEntry(applyMove(state.board, m), other(side)).key || "");
        return (keyCount.get(k) || 0) >= 2;
      };
      if (repeats(move)) {
        const safe = legalMoves(state.board, side).filter((m) => !repeats(m));
        if (safe.length) move = safe[0];
      }
    }
    await this.applyChessMove(state, seat, side, move);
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

    if (othersAllBots(state, player)) {
      this.broadcast({
        type: "restartRequested", by: player, byName: name, bot: true,
        text: `${name} 邀请再来一局`
      });
      await this.queueTimer("rematch", Date.now() + 750, { player, pid });
      return;
    }

    this.broadcast({
      type: "restartRequested", by: player, byName: name,
      text: `${name} 请求再来一局，等待对方同意`
    });
  }

  // 真正把棋盘重置并开一局（人类同意 / 电脑自动同意 都走这里）
  // 幂等：电脑的自动同意（alarm）与真人的「同意」可能同时到达，只认第一次；返回是否真的重开了。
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

    if (!(await this.applyRestart(state))) return;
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
    const oppSeat = state.seats[String(opponent)];
    if (!oppSeat || !oppSeat.pid) {
      return this.err(ws, "对手已不在座位上，本局已无法继续");
    }

    this.accrue(state, player);
    state.winner = opponent;
    state.resultReason = "resign";
    state.phase = PHASE.FINISHED;
    state.restartRequestedBy = null;
    state.turnStartedAt = 0;
    await this.setState(state);

    this.broadcast({ type: "result", winner: opponent, reason: "resign", loser: player, gameId: state.eventGameId || "" });
    this.broadcast({
      type: "system",
      text: `${name} 认输，${SIDE_NAME[seatSide(opponent)]}获胜`
    });
    await this.recordResult(state, opponent, 0, "resign");
  }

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
    if (isDraw) {
      this.emitGameEvent(state, "draw", 0, { winner: 0, reason, moveCount: state.moves.length });
    } else {
      const loser = winner === 1 ? 2 : 1;
      if (reason === "checkmate") {
        this.emitGameEvent(state, "mate", winner, { winner, loser, reason, moveCount: state.moves.length });
      } else if (reason === "resign") {
        this.emitGameEvent(state, "resign", loser, { winner, loser, reason });
      } else if (reason === "perpetual_check") {
        this.emitGameEvent(state, "resign", loser, { winner, loser, reason: "perpetual_check" });
      }
      this.emitGameEvent(state, "win", winner, { winner, reason, moveCount: state.moves.length });
    }
    const db = this.env.DB;
    if (!db) return;
    const seats = state.seats;
    const red = seats["1"];
    const black = seats["2"];
    const now = Date.now();

    const seated = [1, 2].map((n) => seats[String(n)])
      .filter((s) => s && s.pid && !isBotPid(s.pid));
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

    try {
      const ids = seated.map((s) => s.pid);
      const ph = ids.map(() => "?").join(",");
      const { results } = await db.prepare(
        `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
          WHERE game = 'chess' AND user_id IN (${ph})`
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

    // 积分：胜 1 / 平 0.5 / 负 0，K 值随对局数衰减（与五子棋 / 围棋同一套）
    const seatReady = side.every((p) => p.s && p.s.pid);
    let applied = [0, 0];
    if (seatReady) {
      const score1 = winner === 1 ? 1 : winner === 2 ? 0 : 0.5;
      const [d1, d2] = chessDeltas({
        rating1: side[0].rating, rating2: side[1].rating,
        score1, games1: side[0].games, games2: side[1].games
      });
      applied = settleWithBots([d1, d2], [side[0].bot, side[1].bot], seated.length, 2).applied;
    }

    // 含人机的对局再套一层每日 / 每周加分上限（只限正分）
    const hasBot = side.some((p) => p.bot);
    const weeklyGain = new Map();
    if (hasBot && seated.length) {
      try {
        const ids = seated.map((s) => s.pid);
        const ph = ids.map(() => "?").join(",");
        const { results } = await db.prepare(
          `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
            WHERE game = 'chess' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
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
           VALUES (?, 'chess', ?, ?, ?, ?, ?, ?, ?, ?)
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
             VALUES (?, 'chess', ?, ?, ?)
             ON CONFLICT(user_id, game, day) DO UPDATE SET
               gain = gain + excluded.gain,
               updated_at = excluded.updated_at`
          ).bind(s.pid, dayKey(now), d, now)
        );
      }
    }

    // 棋谱入库：完整走子序列，供复盘
    if (reason && state.roomId) {
      const moves = (state.moves || []).map((m) => [m.from.r, m.from.c, m.to.r, m.to.c]);
      const replay = {
        v: 1,
        initFen: INIT_FEN,
        moves: (state.moves || []).map((m) => ({
          from: m.from, to: m.to,
          piece: m.piece ? { type: m.piece.type, side: m.piece.side } : null,
          captured: m.captured ? { type: m.captured.type, side: m.captured.side } : null,
          notation: m.notation,
          check: !!m.check
        })),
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
           VALUES (?, ?, 'chess', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          state.eventGameId || `${state.roomId}-${now}`,
          state.roomId,
          red && !isBotPid(red.pid) ? red.pid : null,
          black && !isBotPid(black.pid) ? black.pid : null,
          red?.name || "",
          black?.name || "",
          winner,
          reason,
          moves.length,
          Math.max(0, now - (state.gameStartedAt || now)),
          JSON.stringify(moves),
          JSON.stringify(participants),
          "",
          JSON.stringify(replay),
          now
        )
      );
    }

    // batch 在同一事务内执行：避免一边写成功、另一边失败导致单边计分
    try {
      await db.batch(statements);
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
      return;
    }
    this.broadcast({ type: "leaderboardUpdated" });
    // T2 周赛 / T1 成就：在 db.batch 落库之后执行，避免查询竞态漏算本局
    if (winner === 1 || winner === 2) this.noteSeasonScore(state, "wins", winner);
    const deficit = this.achStat(state).deficit;
    this.judgeSettle(state, [1, 2].map((n) => ({
      seat: n,
      won: winner === n,
      quickMs: state.lastStepSeat === n ? state.lastStepMs : -1,
      deficit: deficit[String(n)] || 0
    })));
  }

  // ===== 玩家列表：对局双方 + 观战者（带 UID，前端可点开主页）=====
  getPlayerList(state) {
    const list = [];
    for (const num of this.seatNumbers()) {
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

  // 把当前这一手消耗的时间记到走子方账上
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

  // T1：本局吃子落后幅度（只增字段，供「逆转胜」判定；不改任何判定）
  noteChessCapture(state, seat, captured) {
    const ach = this.achStat(state);
    const caps = ach.caps || (ach.caps = {});
    const weight = captured.type === "R" ? 3 : (captured.type === "N" || captured.type === "C") ? 2 : 1;
    caps[String(seat)] = (caps[String(seat)] || 0) + weight;
    const otherSeat = seat === 1 ? 2 : 1;
    this.noteDeficit(state, otherSeat, (caps[String(seat)] || 0) - (caps[String(otherSeat)] || 0));
  }

  // 对局状态快照（welcome 与 state 广播共用）
  snapshotFor(state) {
    return {
      game: this.cfg().game,
      roomId: state.roomId,
      phase: state.phase,
      board: state.board,
      fen: state.fen,
      turn: state.turn,                 // "r" 红 / "b" 黑（红先）
      currentPlayer: state.turn === RED ? 1 : 2,
      moves: state.moves,               // [{ from, to, piece, captured, notation, check }]
      moveCount: state.moves.length,
      lastMove: state.lastMove || null,
      inCheck: state.inCheck || "",
      winner: state.winner,             // 0 无 / 1 红 / 2 黑 / 3 和
      resultReason: state.resultReason || "",
      restartRequestedBy: state.restartRequestedBy || null,
      gameId: state.eventGameId || "",   // 本局 game_id：终局后前端直接给出「看复盘」入口
      elapsed: state.elapsed || { "1": 0, "2": 0 },
      turnStartedAt: state.turnStartedAt || 0,
      serverNow: Date.now(),
      sessionBoard: this.sessionBoardList(state)
    };
  }

  // 广播完整状态快照（重连、重开、掉线后统一用）
  async broadcastState() {
    const state = await this.getState();
    this.broadcast({
      type: "state",
      ...this.snapshotFor(state),
      players: this.getPlayerList(state),
      ...hostInfo(state)
    });
    await this.syncRoomRow(state);
  }

  // 新开一局 / 重置棋盘
  resetBoard(state) {
    state.board = fenToBoard(INIT_FEN);
    state.fen = INIT_FEN;
    state.turn = RED;
    state.moves = [];
    state.lastMove = null;
    state.inCheck = "";
    state.winner = 0;
    state.resultReason = "";
    state.positions = [];
    state.restartRequestedBy = null;
    state.lastStepMs = 0;
    state.lastStepSeat = 0;
    state.turnStartedAt = 0;
    state.gameStartedAt = 0;
    state.elapsed = { "1": 0, "2": 0 };
    state.phase = this.seatedCount(state) === 2 ? PHASE.PLAYING : PHASE.WAITING;
    if (state.phase === PHASE.PLAYING) {
      this.beginEventStream(state);
      this.startClock(state);
      state.positions = [positionEntry(state.board, state.turn)];
      this.emitGameEvent(state, "start", 0, { fen: state.fen, turn: state.turn });
      this.noteOdds(state, 0, this.oddsSnapshot(state));   // T6：新一局的开局局面（ply=0）
    } else {
      state.eventGameId = "";
    }
  }

  defaultState() {
    const state = {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      board: fenToBoard(INIT_FEN),
      fen: INIT_FEN,          // 当前局面的 FEN（boardToFen 的结果，重连 / 复盘可直接用）
      turn: RED,              // 轮走方："r" 红（先手）/ "b" 黑
      moves: [],              // 走子历史：[{ from, to, piece, captured, notation, check }]
      lastMove: null,         // 最后一手，前端用来高亮
      inCheck: "",            // 正被将军的一方（"" / "r" / "b"）
      winner: 0,              // 0 无 / 1 红 / 2 黑 / 3 和
      resultReason: "",       // checkmate | stalemate | repetition | perpetual_check | resign
      positions: [],          // 局面记录 [{ key, turn, inCheck }]，三次重复与长将判定用
      restartRequestedBy: null,
      elapsed: { "1": 0, "2": 0 },
      turnStartedAt: 0,
      gameStartedAt: 0
    };
    return state;
  }
}
