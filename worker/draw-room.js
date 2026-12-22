// Durable Object：一个实例 = 一个「你画我猜」房间
// 规则来自 worker/draw-rules.js（纯函数模块），服务端权威：
// 出题、答案判定、计分、回合推进（超时由 alarm 驱动）全部在这里做，前端只负责展示与输入。
//
// 阶段 C（本文件已含）：受限输入通道 —— 独立的 guess（猜词）与 stroke（笔画）消息，
//   不走 handleSay 的快捷语白名单；答案只在服务端判定，任何路径都不会把用户自由文本广播出去。
// 阶段 D（本文件已含）：联机 —— 回合状态机驱动、alarm 超时推进、笔画事件同步与断线补发、
//   回合 / 对局结算、T0 事件埋点、座位与权限边界（观战席 / 禁用电脑 / 画者唯一）。
// 前端页面（web/draw.html 等）在阶段 E 接入。
import { RoomCore } from "./room-core.js";
import { hostInfo } from "./room-host.js";
import { isBotPid } from "./ai-bot.js";
import { dayStartMs } from "./achievements.js";
import { BASE_RATING, dayKey } from "./rating.js";
import {
  PHASES, VERDICT, ROUND_DURATION_MS, RESULT_DURATION_MS, MAX_GUESS_LEN,
  validateGuess, screenGuess, pickWord, roundState, nextDrawerSeat, remainingMs, isExpired,
  canGuess, canDraw, scoreFor,
  GUESS_MIN_INTERVAL_MS, GUESS_MAX_PER_MIN, STROKE_MIN_INTERVAL_MS, STROKE_MAX_PER_SEC,
  MAX_STROKE_EVENTS, MAX_TOTAL_POINTS, validateStroke, validStrokeSeq
} from "./draw-rules.js";

const GRACE_MS = 60 * 1000; // 断线后座位保留 60 秒，期间可凭同一 pid 重连认领
const MIN_PLAYERS = 2;      // 至少 2 人才能开局（1 画 1 猜）
const SEATS = [1, 2, 3, 4, 5, 6];
const MAX_PLAYERS = 6;
const GUESS_KEEP = 30;      // 本回合保留的猜词记录条数（只留座位 / 判定 / 时间 / 字数，不留原文）
const USED_WORDS_KEEP = 80; // 本局已出过的词（避免重复出题）
const ROUND_LOG_KEEP = 20;
const REPLAY_MAX_POINTS = 12000;  // 写入 games.replay_json 的笔画点数上限（超出截断并标记）

// 房间阶段（回合内的 drawing / guessing / judging / result 由 worker/draw-rules.js 的状态机负责）
const PHASE = {
  WAITING: "waiting",   // 等人 / 等房主开局
  PLAYING: "playing",   // 对局中（回合进行中）
  FINISHED: "finished"  // 已结束
};

const STROKE_PREFIX = "st:";   // 当前回合的笔画事件：st:<回合4位>:<序号6位>
const REPLAY_PREFIX = "rp:";   // 已结束回合的笔画事件（写对局回放用，回合结束才归档）

export class DrawRoom extends RoomCore {
  // RoomCore 需要的静态配置
  cfg() {
    return { game: "drawguess", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  // T2 周赛：画猜不参与周赛（不新增主题，见 newgames-log.md 的显式决策）
  seasonVariant() {
    return "";
  }

  // T0：本局事件的 seq 用回合序号（同一回合的多条同类事件靠 payload 里的 n 与 payload_hash 区分）
  eventSeq(state) {
    return Number(state.round) || 0;
  }

  nextEventN(state) {
    state.eventN = (Number(state.eventN) || 0) + 1;
    return state.eventN;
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
  async afterConnect({ server, state, player, name }) {
    server.send(JSON.stringify({
      type: "welcome",
      player,
      ...this.snapshotFor(state),
      players: this.getPlayerList(state),
      ...hostInfo(state)
    }));

    // 断线重连：补发当前回合的完整笔画序列（服务端存的是事件，不是画面）
    await this.sendBoardSnapshot(server, state);
    // 画者重连：单独把答案补发给他本人（其它座位永远收不到）
    this.sendWordTo(server, state, player);

    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState();
  }

  // 画猜由房主点「开始」开局：不做"到齐自动开"（开局逻辑在 handleStart）
  maybeStart() {
    return false;
  }

  // 画猜没有电脑：保持空实现
  kickBotIfTurn() { /* 子类按需覆盖：画猜无电脑 */ }

  // 禁用电脑：画猜的电脑既不会画也不会猜（提示词 3.D+）
  async handleBot(ws) {
    return this.err(ws, "你画我猜不支持电脑");
  }

  // ===== 消息入口 =====
  // 所有消息串行执行：猜词 / 笔画 / 离席 / 开局都要「读状态 → 改状态 → 落盘」，
  // 交错执行会出现重复计分或丢更新（画猜的计分只在服务端做，必须保证只算一次）。
  async webSocketMessage(ws, message) {
    if (typeof message === "string" && message.length > 65536) return;
    if (this.tryFastPong(ws, message)) return;
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    await this.runExclusive(async () => {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) return;
      await this.dispatch(ws, a, data);
    });
  }

  async dispatch(ws, a, data) {
    // 每次操作都从存储重新取状态，防止休眠恢复后用到旧内存
    const state = await this.getState();

    // 惰性清理过期座位：即使没有新连接，掉线超时后房间也会回到等待阶段
    const expired = await this.settleExpiredSeats(state);
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "start":
        await this.handleStart(ws, a, state);
        break;
      case "guess":
        // 阶段 C：受限猜词通道
        await this.handleGuess(ws, a, data);
        break;
      case "stroke":
        // 阶段 C / D：画者笔画事件
        await this.handleStroke(ws, a, data);
        break;
      case "sit":
      case "takeSeat":
        await this.handleSit(ws, a, state, data);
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
      case "addBot":
      case "removeBot":
        await this.handleBot(ws, a, state, data, data.type === "addBot");
        break;
    }
  }

  // 复用 RoomCore.runExclusive，所有入口共享同一条房间串行链

  // ===== 房主开局：2–6 人到齐才允许，轮流当画者 =====
  async handleStart(ws, a, state) {
    const { player, pid } = a;
    if (player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "游戏已经开始了");
    if (state.hostPid && pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");
    const seated = this.seatedSeats(state);
    if (seated.length < MIN_PLAYERS) return this.err(ws, `至少 ${MIN_PLAYERS} 人到齐才能开始`);
    if (seated.length > MAX_PLAYERS) return this.err(ws, `最多 ${MAX_PLAYERS} 人`);

    this.resetGame(state);                      // 清掉上一局残留
    state.phase = PHASE.PLAYING;
    state.drawerOrder = seated.slice().sort((x, y) => x - y);
    state.totalRounds = state.drawerOrder.length;  // 每人当一次画者
    state.scores = Object.fromEntries(state.drawerOrder.map((n) => [String(n), 0]));
    state.gameStartedAt = Date.now();
    this.beginEventStream(state);                 // 固定本局 game_id
    if (!this.beginRound(state, { roundIndex: 0, drawerSeat: state.drawerOrder[0], now: Date.now() })) {
      this.resetGame(state);
      return this.err(ws, "开局失败，请重试");
    }

    await this.setState(state);
    await this.markLive(state);
    await this.clearRoundStorage();
    await this.cancelTimer("next");
    await this.cancelTimer("settle");
    await this.queueTimer("round", state.startedAt + state.roundDuration);
    this.broadcast({ type: "started" });
    this.broadcast({ type: "system", text: `游戏开始，${this.seatName(state, state.drawerSeat)} 先来画` });
    await this.broadcastState();
    this.broadcastRoundStart(state);
    this.sendWordToDrawer(state);
  }

  // ===== 阶段 C：受限猜词通道 =====
  // 校验顺序：登录身份 → 限频 → 对局阶段 → 观战席 → 座位有效性 → 回合号 → 猜者身份
  //          → 长度 / 字符合法 → 敏感词 → 服务端判定
  async handleGuess(ws, a0, data) {
    const a = ws.deserializeAttachment() || a0;
    if (!a || !a.pid) return this.err(ws, "请先登录");
    const now = Date.now();
    // 限频放在内容校验之前：每一次尝试都计数，防止用非法输入刷接口
    const quota = this.takeGuessQuota(a, now);
    ws.serializeAttachment({ ...a, ...quota.patch });
    if (!quota.ok) return this.err(ws, quota.text);

    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "游戏还没开始");
    if (a.player === 0) return this.err(ws, "观战者不能猜词");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "你的座位已失效，请重新加入");
    if (state.answerLocked) return this.err(ws, "本回合已经有人猜对了");
    const round = Number(data && data.round);
    if (!Number.isInteger(round) || round !== (Number(state.round) || 0)) {
      return this.err(ws, "回合已更新，请重新猜");
    }
    const can = canGuess(this.roundView(state), a.player);
    if (!can.ok) {
      if (can.reason === "drawer") return this.err(ws, "你是本回合的画者，不能猜词");
      if (can.reason === "already") return this.err(ws, "你已经猜对了");
      return this.err(ws, "现在不能猜词");
    }
    const raw = data && data.text;
    if (typeof raw !== "string") return this.err(ws, "猜词格式不对");
    const v = validateGuess(raw);
    if (!v.ok) {
      if (v.reason === "too_long") return this.err(ws, `猜词最多 ${MAX_GUESS_LEN} 个字`);
      if (v.reason === "bad_chars") return this.err(ws, "只能输入中文、英文或数字");
      return this.err(ws, "请输入要猜的词");
    }
    const screened = screenGuess(v.text);
    if (!screened.ok) return this.err(ws, "猜词里有不合适的内容，换一个吧");

    const res = roundState(this.roundView(state), "guess", { seat: a.player, text: v.text, now });
    if (!res.ok) return this.err(ws, "现在不能猜词");
    this.applyRound(state, res.round);
    // 状态里不留猜词原文（只留座位 / 判定 / 时间 / 字数），从根上避免自由文本外泄
    state.guesses = (state.guesses || []).slice(-GUESS_KEEP).map((g) => ({
      seat: g.seat, verdict: g.verdict, at: g.at, len: [...String(g.text || "")].length
    }));

    if (!(res.verdict === VERDICT.CORRECT && res.correct)) {
      // 接近 / 错误：只回本人，且不回显原文（前端自己知道刚提交了什么）
      await this.setState(state);
      this.sendTo(ws, {
        type: "guessResult", round, verdict: res.verdict === VERDICT.CLOSE ? "close" : "wrong",
        hint: res.verdict === VERDICT.CLOSE ? (res.hint || "很接近了") : ""
      });
      return;
    }

    // 猜对：计分 → 锁定答案 → 广播「某某猜对了」（不含答案原文）→ 结束回合
    const order = (state.correctSeats || []).length;
    const dailyUsed = await this.dailyUsedFor(state, a.pid, now);
    const sc = scoreFor("guesser", {
      order,
      elapsedMs: Math.max(0, now - (Number(state.startedAt) || now)),
      roundDuration: Number(state.roundDuration) || ROUND_DURATION_MS,
      roundUsed: Number((state.roundAwarded || {})[String(a.player)]) || 0,
      dailyUsed
    });
    this.addScore(state, a.player, sc.points, a.pid, dailyUsed + sc.points, now);
    state.answerLocked = true;
    await this.setState(state);

    const name = this.seatName(state, a.player);
    this.broadcast({ type: "guessed", round, seat: a.player, name, order, points: sc.points, capped: sc.capped || "" });
    this.broadcast({ type: "system", text: `${name} 猜对了！` });
    this.sendTo(ws, { type: "guessResult", round, verdict: "correct", points: sc.points, capped: sc.capped || "" });
    this.emitGameEvent(state, "guessed", a.player, {
      round, order, points: sc.points, capped: sc.capped || "", n: this.nextEventN(state)
    });
    await this.broadcastState();

    // 进不了 judging 说明回合已经被超时 / 作废推进过：这次猜对不再结算，避免重复结算
    if (!this.judgeRound(state, "guessed", now)) return;
    await this.setState(state);
    await this.settleRound(state);
  }

  // 每连接限频：最小间隔 + 每分钟上限（计数存在 attachment 里，休眠后也能恢复）
  takeGuessQuota(a, now) {
    const last = Number(a.lastGuessAt) || 0;
    if (last && now - last < GUESS_MIN_INTERVAL_MS) {
      return { ok: false, text: "猜得太快了，缓一缓", patch: {} };
    }
    let start = Number(a.guessWindowStart) || 0;
    let count = Number(a.guessCount) || 0;
    if (!start || now - start > 60000) { start = now; count = 0; }
    if (count >= GUESS_MAX_PER_MIN) {
      return { ok: false, text: "猜词太频繁，休息一下", patch: {} };
    }
    return {
      ok: true,
      text: "",
      patch: { lastGuessAt: now, guessWindowStart: start, guessCount: count + 1 }
    };
  }

  // ===== 阶段 C / D：画者笔画通道（只转发事件，不转发画面）=====
  async handleStroke(ws, a0, data) {
    const a = ws.deserializeAttachment() || a0;
    if (!a || !a.pid) return this.err(ws, "请先登录");
    const now = Date.now();
    const quota = this.takeStrokeQuota(a, now);
    ws.serializeAttachment({ ...a, ...quota.patch });
    if (!quota.ok) return;   // 超速的笔画静默丢弃（不回错误，避免刷屏）

    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "游戏还没开始");
    if (a.player === 0) return this.err(ws, "观战者不能作画");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "你的座位已失效，请重新加入");
    if (state.answerLocked) return this.err(ws, "本回合已经结束");
    const round = Number(data && data.round);
    if (!Number.isInteger(round) || round !== (Number(state.round) || 0)) {
      return this.err(ws, "回合已更新");
    }
    const can = canDraw(this.roundView(state), a.player);
    if (!can.ok) {
      return this.err(ws, can.reason === "not_drawer" ? "只有本回合的画者可以作画" : "现在不能作画");
    }
    const seq = validStrokeSeq(data && data.seq);
    if (!seq) return this.err(ws, "笔画序号无效");
    if (seq <= (Number(state.strokeSeq) || 0)) return;   // 重复 / 旧帧：静默丢弃
    const v = validateStroke(data);
    if (!v.ok) return this.err(ws, this.strokeErrorText(v.reason));
    const ev = v.event;

    if (ev.op === "clear") {
      state.strokeEvents = 0;
      state.strokePoints = 0;
      state.strokeSeq = seq;
      // 先广播再落盘：猜词者 0ms 等待存储延迟
      this.broadcast({
        type: "stroke", round: state.round, seq, op: ev.op, points: ev.points,
        color: ev.color, width: ev.width, seat: a.player
      }, ws);
      await this.clearStrokes(state.round);
      await this.setState(state);
      return;
    }
    const events = (Number(state.strokeEvents) || 0) + 1;
    const points = (Number(state.strokePoints) || 0) + ev.points.length;
    if (events > MAX_STROKE_EVENTS || points > MAX_TOTAL_POINTS) {
      return this.err(ws, "画板已经画满啦，清空一下再画");
    }
    state.strokeEvents = events;
    state.strokePoints = points;
    state.strokeSeq = seq;
    // 先把笔画推给猜词者与观战者，再写存储（高频作画免受双次 storage.put 阻塞）
    this.broadcast({
      type: "stroke", round: state.round, seq, op: ev.op, points: ev.points,
      color: ev.color, width: ev.width, seat: a.player
    }, ws);
    await this.ctx.storage.put(this.strokeKey(state.round, seq), {
      seq, op: ev.op, points: ev.points, color: ev.color, width: ev.width
    });
    await this.persistSoon(state);
  }

  takeStrokeQuota(a, now) {
    const last = Number(a.lastStrokeAt) || 0;
    if (last && now - last < STROKE_MIN_INTERVAL_MS) return { ok: false, patch: {} };
    let start = Number(a.strokeWindowStart) || 0;
    let count = Number(a.strokeCount) || 0;
    if (!start || now - start > 1000) { start = now; count = 0; }
    if (count >= STROKE_MAX_PER_SEC) return { ok: false, patch: {} };
    return {
      ok: true,
      patch: { lastStrokeAt: now, strokeWindowStart: start, strokeCount: count + 1 }
    };
  }

  strokeErrorText(reason) {
    if (reason === "bad_op") return "笔画类型无效";
    if (reason === "too_many_points") return "一笔太长了，分开画";
    if (reason === "bad_color") return "颜色格式不对";
    if (reason === "bad_width") return "画笔粗细不对";
    return "笔画坐标无效（必须是 0–1 的归一化坐标）";
  }

  sendTo(ws, msg) {
    try { ws.send(JSON.stringify(msg)); } catch (e) { /* 连接已断 */ }
  }

  // ===== 回合状态机驱动（规则在 draw-rules.js，这里只做状态读写与副作用）=====

  roundView(state) {
    return {
      phase: state.roundPhase || PHASES.WAITING,
      roundIndex: Number(state.round) || 0,
      drawerSeat: Number(state.drawerSeat) || 0,
      drawerOrder: state.drawerOrder || [],
      word: state.word || "",
      category: state.category || "",
      categoryLabel: state.categoryLabel || "",
      wordLen: Number(state.wordLen) || 0,
      startedAt: Number(state.startedAt) || 0,
      roundDuration: Number(state.roundDuration) || 0,
      endedAt: Number(state.endedAt) || 0,
      reason: state.roundReason || "",
      correctSeats: state.correctSeats || [],
      guesses: state.guesses || [],
      scores: state.scores || {}
    };
  }

  applyRound(state, round) {
    state.roundPhase = round.phase;
    state.round = Number(round.roundIndex) || 0;
    state.drawerSeat = Number(round.drawerSeat) || 0;
    state.drawerOrder = round.drawerOrder || [];
    state.word = round.word || "";
    state.category = round.category || "";
    state.categoryLabel = round.categoryLabel || "";
    state.wordLen = Number(round.wordLen) || 0;
    state.startedAt = Number(round.startedAt) || 0;
    state.roundDuration = Number(round.roundDuration) || 0;
    state.endedAt = Number(round.endedAt) || 0;
    state.roundReason = round.reason || "";
    state.correctSeats = round.correctSeats || [];
    state.guesses = round.guesses || [];
    state.scores = round.scores || {};
  }

  // 开一个回合：waiting --start--> drawing --open--> guessing；result --next--> drawing --open--> guessing
  beginRound(state, { roundIndex, drawerSeat, now }) {
    const order = this.activeDrawerOrder(state);
    const seed = `${state.eventGameId || state.roomId || "room"}:${roundIndex}`;
    const action = (state.roundPhase === PHASES.RESULT) ? "next" : "start";
    const started = roundState(this.roundView(state), action, {
      now, roundIndex, drawerSeat, drawerOrder: order, seed,
      category: "", exclude: state.usedWords || [], roundDuration: ROUND_DURATION_MS
    });
    if (!started.ok) return false;
    const opened = roundState(started.round, "open", { now });
    this.applyRound(state, opened.ok ? opened.round : started.round);
    state.revealWord = "";
    state.answerLocked = false;
    state.strokeSeq = 0;
    state.strokeEvents = 0;
    state.strokePoints = 0;
    state.roundAwarded = {};
    state.guesses = [];
    state.usedWords = (state.usedWords || []).concat([state.word]).slice(-USED_WORDS_KEEP);
    return true;
  }

  // 回合进入结算（judging）：不再接受猜词与笔画
  judgeRound(state, reason, now) {
    const act = reason === "timeout" ? "timeout" : (reason === "abort" ? "abort" : "judge");
    const res = roundState(this.roundView(state), act, { now, reason });
    if (!res.ok) return false;
    this.applyRound(state, res.round);
    state.roundReason = res.round.reason || reason;
    state.answerLocked = true;
    return true;
  }

  // 结算本回合：画者得分 → result → 揭晓答案 → 归档笔画 → 排下一轮定时器
  // 幂等：只有 judging 阶段能结算。结算完 phase 变 result，重复调用直接返回。
  async settleRound(state) {
    if (state.roundPhase !== PHASES.JUDGING) return;
    const now = Date.now();
    const drawer = Number(state.drawerSeat) || 0;
    const correct = (state.correctSeats || []).length;
    const guessers = Math.max(0, this.seatedSeats(state).length - (drawer ? 1 : 0));
    let drawerPoints = 0;
    let drawerCapped = "";
    if (drawer && correct > 0) {
      const seatInfo = state.seats[String(drawer)];
      const pid = seatInfo && seatInfo.pid ? seatInfo.pid : "";
      const dailyUsed = await this.dailyUsedFor(state, pid, now);
      const sc = scoreFor("drawer", {
        correct, guessers,
        roundUsed: Number((state.roundAwarded || {})[String(drawer)]) || 0,
        dailyUsed
      });
      drawerPoints = sc.points;
      drawerCapped = sc.capped || "";
      this.addScore(state, drawer, sc.points, pid, dailyUsed + sc.points, now);
    }

    const settled = roundState(this.roundView(state), "settle", { now, scores: state.scores });
    if (settled.ok) this.applyRound(state, settled.round);
    state.revealWord = state.word || "";   // 回合结束才揭晓答案
    state.roundsPlayed = (Number(state.roundsPlayed) || 0) + 1;
    state.roundLog = (state.roundLog || []).concat([{
      round: Number(state.round) || 0,
      drawerSeat: drawer,
      word: state.revealWord,
      reason: state.roundReason || "",
      correctSeats: (state.correctSeats || []).slice(),
      drawerPoints
    }]).slice(-ROUND_LOG_KEEP);

    await this.setState(state);
    try {
      await this.archiveStrokes(state.round);
    } catch (e) {
      console.error("[draw-room] 归档回合笔画失败", state.round, (e && e.message) || e);
    }
    await this.cancelTimer("round");
    await this.queueTimer("next", now + RESULT_DURATION_MS);

    this.emitGameEvent(state, "round_end", drawer, {
      round: Number(state.round) || 0,
      reason: state.roundReason || "",
      word: state.revealWord,
      correctSeats: (state.correctSeats || []).slice(),
      drawerPoints,
      capped: drawerCapped,
      n: this.nextEventN(state)
    });
    this.broadcast({
      type: "roundEnd",
      round: Number(state.round) || 0,
      word: state.revealWord,
      reason: state.roundReason || "",
      drawerSeat: drawer,
      drawerName: this.seatName(state, drawer),
      correctSeats: (state.correctSeats || []).slice(),
      scores: state.scores || {},
      drawerPoints,
      at: now
    });
    this.broadcast({ type: "system", text: this.roundEndText(state) });
    await this.broadcastState();
  }

  roundEndText(state) {
    const word = state.revealWord || "";
    const reason = state.roundReason || "";
    if (reason === "abort") return `本回合作废${word ? `，答案是「${word}」` : ""}`;
    if (reason === "timeout") return `时间到，答案是「${word}」`;
    return `答案是「${word}」，${this.seatName(state, (state.correctSeats || [])[0] || 0)} 猜对了`;
  }

  // result → 下一回合 / 全部轮完则结束本局
  async advanceRound(state) {
    if (state.phase !== PHASE.PLAYING || state.roundPhase !== PHASES.RESULT) return;
    const played = Number(state.roundsPlayed) || 0;
    if (played >= (Number(state.totalRounds) || 0)) return this.finishGame(state);
    const order = this.activeDrawerOrder(state);
    if (order.length < MIN_PLAYERS) return this.abortGame(state, "人数不足，本局作废");
    // 轮转：按开局顺序找下一位「还在座」的玩家当画者（画者掉线 / 离席时自动跳过）
    const full = (state.drawerOrder || []).map(Number).filter((n) => n > 0);
    let seat = nextDrawerSeat(full.length ? full : order, Number(state.drawerSeat) || 0);
    for (let i = 0; i < full.length && !state.seats[String(seat)]; i++) {
      seat = nextDrawerSeat(full, seat);
    }
    if (!state.seats[String(seat)]) seat = order[0];
    this.beginRound(state, { roundIndex: (Number(state.round) || 0) + 1, drawerSeat: seat, now: Date.now() });
    await this.setState(state);
    await this.clearStrokes(state.round);
    await this.queueTimer("round", state.startedAt + state.roundDuration);
    await this.broadcastState();
    this.broadcastRoundStart(state);
    this.sendWordToDrawer(state);
  }

  broadcastRoundStart(state) {
    const drawer = Number(state.drawerSeat) || 0;
    this.broadcast({
      type: "roundStart",
      round: Number(state.round) || 0,
      totalRounds: Number(state.totalRounds) || 0,
      drawerSeat: drawer,
      drawerName: this.seatName(state, drawer),
      category: state.category || "",
      categoryLabel: state.categoryLabel || "",
      wordLen: Number(state.wordLen) || 0,
      startedAt: Number(state.startedAt) || 0,
      roundDuration: Number(state.roundDuration) || 0,
      serverNow: Date.now()
    });
    this.emitGameEvent(state, "round_start", drawer, {
      round: Number(state.round) || 0,
      totalRounds: Number(state.totalRounds) || 0,
      category: state.category || "",
      wordLen: Number(state.wordLen) || 0,
      n: this.nextEventN(state)
    });
  }

  // ===== alarm 驱动的定时器 =====
  // 与 WS 消息走同一条串行链：超时推进与「刚好猜对」可能同时到达，
  // 不串行会出现同一回合结算两次（画者分翻倍、roundsPlayed 多计、roundEnd 广播两遍）。
  async onTimer(t) {
    if (!t || !t.kind) return;
    await this.runExclusive(() => {
      if (t.kind === "round") return this.onRoundTimeout();
      if (t.kind === "settle") return this.onSettleDue();
      if (t.kind === "next") return this.onNextDue();
    });
  }

  // 回合超时：到点重新读状态确认再推进（不依赖任何客户端请求）
  async onRoundTimeout() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return;
    const view = this.roundView(state);
    if (view.phase !== PHASES.DRAWING && view.phase !== PHASES.GUESSING) return;
    if (!isExpired(view, Date.now())) {
      await this.queueTimer("round", view.startedAt + view.roundDuration);
      return;
    }
    if (!this.judgeRound(state, "timeout", Date.now())) return;
    await this.setState(state);
    await this.settleRound(state);
  }

  async onSettleDue() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || state.roundPhase !== PHASES.JUDGING) return;
    await this.settleRound(state);
  }

  async onNextDue() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || state.roundPhase !== PHASES.RESULT) return;
    await this.advanceRound(state);
  }

  // ===== 计分与每日上限 =====
  addScore(state, seat, points, pid, dailyUsedAfter, now) {
    const key = String(seat);
    const pts = Math.max(0, Math.trunc(Number(points) || 0));
    state.scores = state.scores || {};
    state.scores[key] = (Number(state.scores[key]) || 0) + pts;
    state.roundAwarded = state.roundAwarded || {};
    state.roundAwarded[key] = (Number(state.roundAwarded[key]) || 0) + pts;
    if (pid) {
      state.dailyUsed = state.dailyUsed || {};
      state.dailyUsed[pid] = { day: dayKey(now), used: Math.max(0, Math.trunc(Number(dailyUsedAfter) || 0)) };
    }
  }

  // 今天已经拿了多少分：房间内累计与 T0 事件表（跨房间）取较大者，防换房间刷分
  async dailyUsedFor(state, pid, now) {
    const day = dayKey(now);
    const local = (state.dailyUsed || {})[pid];
    let used = local && local.day === day ? (Number(local.used) || 0) : 0;
    const db = this.env && this.env.DB;
    if (!db || !pid) return used;
    try {
      const row = await db.prepare(
        `SELECT COALESCE(SUM(
            CASE WHEN event_type = 'guessed'
                 THEN COALESCE(json_extract(payload_json, '$.points'), 0)
                 WHEN event_type = 'round_end'
                 THEN COALESCE(json_extract(payload_json, '$.drawerPoints'), 0)
                 ELSE 0 END), 0) AS n
           FROM game_events
          WHERE game = 'drawguess' AND actor_user_id = ?
            AND event_type IN ('guessed', 'round_end')
            AND created_at >= ?`
      ).bind(pid, dayStartMs(now)).first();
      used = Math.max(used, Number(row && row.n) || 0);
    } catch (e) { /* 读失败就按房间内累计算，不影响对局 */ }
    return used;
  }

  // ===== 笔画存储（DO storage，回合结束清理）=====
  strokeKey(round, seq) {
    return `${STROKE_PREFIX}${String(Number(round) || 0).padStart(4, "0")}:${String(seq).padStart(6, "0")}`;
  }

  async readStrokes(round) {
    const prefix = `${STROKE_PREFIX}${String(Number(round) || 0).padStart(4, "0")}:`;
    const list = await this.ctx.storage.list({ prefix });
    return [...(list ? list.values() : [])].sort((x, y) => (Number(x.seq) || 0) - (Number(y.seq) || 0));
  }

  async clearStrokes(round) {
    const prefix = `${STROKE_PREFIX}${String(Number(round) || 0).padStart(4, "0")}:`;
    const list = await this.ctx.storage.list({ prefix });
    if (list && list.size) await this.ctx.storage.delete([...list.keys()]);
  }

  // 回合结束：把笔画事件按 <=48 KiB 分片归档到 rp:（严防触发 DO 单值 128 KiB 上限死锁），再清掉 st:
  async archiveStrokes(round) {
    const events = await this.readStrokes(round);
    if (events.length) {
      const baseKey = `${REPLAY_PREFIX}${String(Number(round) || 0).padStart(4, "0")}`;
      const MAX_CHUNK_BYTES = 48 * 1024;
      let chunk = [];
      let chunkBytes = 2;
      let chunkIdx = 0;
      let totalPoints = 0;
      const flushChunk = async () => {
        if (!chunk.length) return;
        const k = `${baseKey}:${String(chunkIdx++).padStart(3, "0")}`;
        try { await this.ctx.storage.put(k, chunk); } catch (e) { /* 回放归档异常不可阻塞回合推进 */ }
        chunk = [];
        chunkBytes = 2;
      };
      for (const ev of events) {
        const pts = Array.isArray(ev.points) ? ev.points.length : 0;
        if (totalPoints + pts > REPLAY_MAX_POINTS) break;
        const sz = JSON.stringify(ev).length + 2;
        if (chunk.length && chunkBytes + sz > MAX_CHUNK_BYTES) await flushChunk();
        if (sz <= MAX_CHUNK_BYTES) {
          chunk.push(ev);
          chunkBytes += sz;
          totalPoints += pts;
        }
      }
      await flushChunk();
    }
    await this.clearStrokes(round);
  }

  async clearRoundStorage() {
    for (const prefix of [STROKE_PREFIX, REPLAY_PREFIX]) {
      const list = await this.ctx.storage.list({ prefix });
      if (list && list.size) await this.ctx.storage.delete([...list.keys()]);
    }
  }

  // 断线重连 / 新连接：补发当前回合的完整笔画序列
  async sendBoardSnapshot(server, state) {
    if (state.phase !== PHASE.PLAYING) return;
    const round = Number(state.round) || 0;
    const events = await this.readStrokes(round);
    this.sendTo(server, {
      type: "strokes", round, seq: Number(state.strokeSeq) || 0, events
    });
  }

  // 答案只发给当前画者本人（按座位 + pid 双重校验）
  sendWordTo(ws, state, player) {
    const seat = Number(state.drawerSeat) || 0;
    if (!seat || Number(player) !== seat) return;
    if (state.phase !== PHASE.PLAYING) return;
    if (state.roundPhase !== PHASES.DRAWING && state.roundPhase !== PHASES.GUESSING) return;
    const a = ws.deserializeAttachment();
    const owner = state.seats[String(seat)];
    if (!a || !owner || a.pid !== owner.pid) return;
    this.sendTo(ws, {
      type: "word",
      round: Number(state.round) || 0,
      word: state.word || "",
      category: state.category || "",
      categoryLabel: state.categoryLabel || "",
      wordLen: Number(state.wordLen) || 0
    });
  }

  sendWordToDrawer(state) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== Number(state.drawerSeat)) continue;
      this.sendWordTo(ws, state, a.player);
    }
  }

  // ===== 对局结束 / 作废 =====
  async finishGame(state) {
    const now = Date.now();
    const fin = roundState(this.roundView(state), "finish", { now });
    if (fin.ok) this.applyRound(state, fin.round);
    state.phase = PHASE.FINISHED;
    state.revealWord = state.word || "";
    state.word = "";
    state.answerLocked = true;
    state.drawerSeat = 0;
    state.startedAt = 0;
    await this.setState(state);
    await this.cancelTimer("round");
    await this.cancelTimer("next");
    await this.cancelTimer("settle");
    this.broadcast({ type: "system", text: "本局结束" });
    await this.settleGame(state, now);
    await this.broadcastState();
  }

  // 结算：T0 win 事件 + T1 judgeSettle + games / game_stats 落库（不写 rating：画猜不计 Elo）
  async settleGame(state, now) {
    const scores = state.scores || {};
    const seated = this.seatedSeats(state);
    const top = seated.reduce((m, n) => Math.max(m, Number(scores[String(n)]) || 0), 0);
    const winners = seated.filter((n) => (Number(scores[String(n)]) || 0) === top && top > 0);
    const winnerSeat = winners.length ? winners[0] : 0;
    const rounds = Number(state.roundsPlayed) || 0;

    this.emitGameEvent(state, "win", winnerSeat, {
      winner: winnerSeat, top, rounds, n: this.nextEventN(state)
    });
    this.broadcast({
      type: "result",
      winner: winnerSeat,
      winners,
      top,
      scores,
      rounds,
      gameId: state.eventGameId || ""
    });
    await this.clearLive(state);

    const db = this.env && this.env.DB;
    const humans = seated.filter((n) => {
      const s = state.seats[String(n)];
      return s && s.pid && !isBotPid(s.pid);
    });
    if (!db || !humans.length) return;

    // score_json 的行带 uid：3–6 号座位不在 games.black/white 两列里（那两列只存座位 1 / 2），
    // 个人主页要靠 uid 认出「这一行是我」，否则 3–6 号座位的战绩会恒显示成负。
    const scoreboard = seated.map((n) => {
      const s = state.seats[String(n)] || {};
      const bot = !!(s.pid && isBotPid(s.pid));
      return {
        seat: n,
        name: this.seatName(state, n),
        uid: bot ? "" : (s.uid || ""),
        isBot: bot,
        score: Number(scores[String(n)]) || 0,
        isWinner: winners.includes(n)
      };
    });
    const replay = await this.buildReplay(state);
    const participants = humans.map((n) => state.seats[String(n)].pid);
    const statements = [];
    for (const n of humans) {
      const s = state.seats[String(n)];
      const win = winners.includes(n) ? 1 : 0;
      const draw = winners.length === 0 ? 1 : 0;
      const loss = (!win && !draw) ? 1 : 0;
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
           VALUES (?, 'drawguess', ?, ?, ?, ?, ?, '', 0, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             draws = draws + excluded.draws,
             updated_at = excluded.updated_at`
        ).bind(s.pid, s.name, win, loss, draw, BASE_RATING, now)
      );
    }
    statements.push(
      db.prepare(
        `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                            black_name, white_name, winner, reason,
                            move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
         VALUES (?, ?, 'drawguess', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        state.eventGameId || `${state.roomId}-${now}`,
        state.roomId,
        state.seats["1"]?.pid && !isBotPid(state.seats["1"].pid) ? state.seats["1"].pid : null,
        state.seats["2"]?.pid && !isBotPid(state.seats["2"].pid) ? state.seats["2"].pid : null,
        state.seats["1"]?.name || "",
        state.seats["2"]?.name || "",
        winnerSeat,
        "rounds",
        (state.roundLog || []).length,
        Math.max(0, now - (state.gameStartedAt || now)),
        JSON.stringify(state.roundLog || []),
        JSON.stringify(participants),
        JSON.stringify(scoreboard),
        JSON.stringify(replay),
        now
      )
    );
    try {
      await db.batch(statements);
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
      return;
    }
    this.broadcast({ type: "leaderboardUpdated" });
    this.judgeSettle(state, seated.map((n) => ({
      seat: n, won: winners.includes(n), quickMs: -1, deficit: 0, extra: []
    })));
  }

  // 回合回放：按回合归档的笔画事件（点数超上限则截断并标记，不做 AI 评价）
  async buildReplay(state) {
    const rounds = [];
    let total = 0;
    let truncated = false;
    const log = state.roundLog || [];
    for (const r of log) {
      const key = `${REPLAY_PREFIX}${String(Number(r.round) || 0).padStart(4, "0")}`;
      let events = [];
      try {
        const list = await this.ctx.storage.list({ prefix: key });
        // archiveStrokes 把整回合的事件数组存在一个键里，list 取出来是「一个值 = 一个数组」，这里摊平成事件列表
        events = [...(list ? list.values() : [])]
          .flatMap((v) => (Array.isArray(v) ? v : [v]))
          .filter((v) => v && typeof v === "object")
          .sort((x, y) => (Number(x.seq) || 0) - (Number(y.seq) || 0));
      } catch (e) { events = []; }
      const kept = [];
      for (const ev of events) {
        const pts = Array.isArray(ev.points) ? ev.points.length : 0;
        if (total + pts > REPLAY_MAX_POINTS) { truncated = true; break; }
        total += pts;
        kept.push(ev);
      }
      rounds.push({
        round: r.round,
        drawerSeat: r.drawerSeat,
        word: r.word,
        reason: r.reason,
        correctSeats: r.correctSeats,
        strokes: kept
      });
      if (truncated) break;
    }
    return { v: 1, kind: "draw_round_replay", truncated, rounds };
  }

  // 作废整局（人数不足 / 房主解散等）：不结算、不写战绩
  async abortGame(state, text) {
    this.resetGame(state);
    await this.setState(state);
    await this.clearRoundStorage();
    await this.cancelTimer("round");
    await this.cancelTimer("next");
    await this.cancelTimer("settle");
    await this.clearLive(state);
    this.broadcast({ type: "system", text });
    await this.broadcastState();
  }

  // 同步版（过期座位清理路径不能 await）：改状态后在串行锁内确认未开新局再清存储/定时器
  abortGameSync(state, text) {
    this.resetGame(state);
    this.ctx.waitUntil(this.runExclusive(async () => {
      const cur = await this.getState();
      if (cur.phase !== PHASE.WAITING || cur.eventGameId) return;
      await this.clearRoundStorage();
      await this.cancelTimer("round");
      await this.cancelTimer("next");
      await this.cancelTimer("settle");
    }).catch(() => {}));
    this.broadcast({ type: "system", text });
  }

  resetGame(state) {
    state.phase = PHASE.WAITING;
    state.roundPhase = PHASES.WAITING;
    state.round = 0;
    state.totalRounds = 0;
    state.roundsPlayed = 0;
    state.drawerSeat = 0;
    state.drawerOrder = [];
    state.scores = {};
    state.correctSeats = [];
    state.roundAwarded = {};
    state.guesses = [];
    state.roundLog = [];
    state.usedWords = [];
    state.word = "";
    state.revealWord = "";
    state.category = "";
    state.categoryLabel = "";
    state.wordLen = 0;
    state.roundDuration = 0;
    state.startedAt = 0;
    state.endedAt = 0;
    state.roundReason = "";
    state.answerLocked = false;
    state.strokeSeq = 0;
    state.strokeEvents = 0;
    state.strokePoints = 0;
    state.eventN = 0;
    state.eventGameId = "";
    state.gameStartedAt = 0;
  }

  // ===== 座位与权限边界（3.D+）=====

  // 开局顺序里还在座的人（drawerOrder 保留开局顺序，掉线 / 离席由这里过滤）
  activeDrawerOrder(state) {
    return (state.drawerOrder || []).map(Number).filter((n) => n > 0 && !!state.seats[String(n)]);
  }

  // 座位被释放：清掉这个座位的对局数据（drawerOrder 保留，用于轮转时跳过）
  onSeatVacated(state, seat) {
    const key = String(seat);
    if (state.scores && Object.prototype.hasOwnProperty.call(state.scores, key)) delete state.scores[key];
    if (Array.isArray(state.correctSeats)) state.correctSeats = state.correctSeats.filter((n) => n !== seat);
  }

  // 掉线超过宽限期被清掉座位：人数不足整局作废；画者被清掉或无人可猜则本回合作废
  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const seated = this.seatedSeats(state);
    if (seated.length < MIN_PLAYERS) {
      this.abortGameSync(state, "有人离开，本局作废");
      return true;
    }
    const drawer = Number(state.drawerSeat) || 0;
    const inRound = state.roundPhase === PHASES.DRAWING || state.roundPhase === PHASES.GUESSING;
    if (inRound && (!seated.includes(drawer) || seated.length - 1 < 1)) {
      if (this.judgeRound(state, "abort", Date.now())) {
        this.ctx.waitUntil(this.queueTimer("settle", Date.now() + 60));
      }
    }
    return false;
  }

  // 对局中主动离开：画者离开 → 本回合作废（不给任何人加分），随后按轮转换人；
  // 猜者离开 → 回合继续；人数不足 2 人 → 整局作废。
  async leaveDuringPlay(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const seat = Number(a.player) || 0;
    if (!seat) return false;
    const remaining = this.seatedSeats(state).filter((n) => n !== seat);
    if (remaining.length < MIN_PLAYERS) {
      await this.abortGame(state, `${a.name} 离开了，本局作废`);
      return true;
    }
    const drawer = Number(state.drawerSeat) || 0;
    const inRound = state.roundPhase === PHASES.DRAWING || state.roundPhase === PHASES.GUESSING;
    if (!inRound) return false;
    const guessersLeft = remaining.filter((n) => n !== drawer).length;
    if (seat === drawer || guessersLeft < 1) {
      if (!this.judgeRound(state, "abort", Date.now())) return false;
      await this.setState(state);
      await this.settleRound(state);   // 作废回合：揭晓答案、不加分，5 秒后进下一轮（换下一位画者）
      return true;
    }
    return false;   // 猜者离开：回合继续，由基类落盘并清座位
  }

  // ===== 玩家列表：对局座位 + 观战者（带 UID，前端可点开主页）=====
  getPlayerList(state) {
    const list = [];
    for (const num of this.seatNumbers()) {
      const s = state.seats[String(num)];
      if (s) {
        list.push({
          player: num, name: s.name, uid: s.uid || "", connected: s.connected,
          isHost: s.pid === state.hostPid, joinedAt: s.joinedAt || 0,
          isDrawer: num === (Number(state.drawerSeat) || 0),
          score: Number((state.scores || {})[String(num)]) || 0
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
        isHost: info.isHost, joinedAt: info.joinedAt, isDrawer: false, score: 0
      });
    }
    return list;
  }

  // 对局状态快照（welcome 与 state 广播共用）
  // 铁律：这里**永远不含答案**——答案只存在 DO 存储里，通过 {type:"word"} 单独发给画者，
  // 回合结束后才通过 roundEnd / revealWord 揭晓。
  snapshotFor(state) {
    const seated = this.seatedSeats(state);
    const view = this.roundView(state);
    return {
      game: this.cfg().game,
      roomId: state.roomId,
      phase: state.phase,
      roundPhase: state.roundPhase || PHASES.WAITING,
      round: Number(state.round) || 0,
      totalRounds: Number(state.totalRounds) || 0,
      roundsPlayed: Number(state.roundsPlayed) || 0,
      drawerSeat: Number(state.drawerSeat) || 0,
      drawerOrder: state.drawerOrder || [],
      scores: state.scores || {},
      correctSeats: state.correctSeats || [],
      roundDuration: Number(state.roundDuration) || 0,   // 服务端下发：客户端据此算剩余时间
      startedAt: Number(state.startedAt) || 0,          // 服务端下发：本回合开始时间戳
      remainingMs: remainingMs(view, Date.now()),       // 服务端算好的剩余时间（客户端按 serverNow 对齐）
      wordLen: Number(state.wordLen) || 0,              // 给猜者的提示：答案字数（不含答案本身）
      category: state.category || "",                   // 给猜者的提示：分类（不含答案本身）
      categoryLabel: state.categoryLabel || "",
      revealWord: state.revealWord || "",               // 只在回合结束 / 本局结束后有值
      roundReason: state.roundReason || "",
      endedAt: Number(state.endedAt) || 0,
      strokeSeq: Number(state.strokeSeq) || 0,
      seatedCount: seated.length,
      minSeats: MIN_PLAYERS,
      maxSeats: MAX_PLAYERS,
      canStart: state.phase !== PHASE.PLAYING && seated.length >= MIN_PLAYERS,
      gameId: state.eventGameId || "",
      sessionBoard: this.sessionBoardList(state),
      serverNow: Date.now()
    };
  }

  // 广播完整状态快照（重连、开局、掉线后统一用）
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

  defaultState() {
    const state = {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      roundPhase: PHASES.WAITING,  // 回合内阶段（draw-rules 的状态机）
      round: 0,              // 当前回合序号（从 0 起）
      totalRounds: 0,        // 本局总回合数 = 开局时在座人数（每人当一次画者）
      roundsPlayed: 0,
      drawerSeat: 0,         // 当前画者座位号（服务端维护，同一回合只有一个画者）
      drawerOrder: [],       // 轮流当画者的座位顺序（开局时按座位号排）
      scores: {},            // 各座位累计得分 { "1": 0, ... }
      correctSeats: [],      // 本回合已猜对的座位
      roundAwarded: {},      // 本回合各座位已得的分（单回合上限用）
      guesses: [],           // 本回合猜词记录（只留座位 / 判定 / 时间 / 字数，不留原文）
      roundLog: [],          // 本局回合摘要（结算写 games.moves）
      usedWords: [],         // 本局已出过的词
      dailyUsed: {},         // 各 pid 当日已得分（每日上限用）
      roundDuration: 0,      // 本回合时长（毫秒），服务端下发
      startedAt: 0,          // 本回合开始时间戳，服务端下发
      endedAt: 0,
      roundReason: "",
      wordLen: 0,            // 给猜者的字数提示
      category: "",          // 给猜者的分类提示
      categoryLabel: "",
      revealWord: "",        // 回合结束才揭晓的答案
      answerLocked: false,   // 有人猜对 / 回合进入结算后锁定，不再接受猜词与笔画
      strokeSeq: 0,          // 本回合已接受的笔画序号（去重 / 丢旧帧）
      strokeEvents: 0,
      strokePoints: 0,
      eventN: 0,             // 本局事件自增序号（写进 payload，防止同回合同类事件被唯一键吞掉）
      gameStartedAt: 0
      // word / aliases 只存在 DO 存储里，绝不进 snapshotFor
    };
    return state;
  }
}
