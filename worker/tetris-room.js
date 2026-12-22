// MiniArcade 第七款：俄罗斯方块对战（tetris，2 座）
//
// 架构要点（任务书 5.2 / 6.2）：
//  - **不用 setTimeout**：DO 用了 hibernation WebSocket，setTimeout 休眠后会被丢弃。
//    重力靠「惰性推进 advanceGravity」+ alarm 兜底（每 500ms 排一次），advanceGravity 幂等、只依赖时间差。
//  - **串行链**：alarm 回调与 WS 消息走同一条 runExclusive 链（否则「刚好顶出」与「刚好锁定」会交错）。
//  - **结算幂等**：settledAt 标记 + 失败时 queueTimer("settle", now+3000) 重试。
//  - 服务端权威：客户端只发意图（move/rotate/softdrop/harddrop/hold），消行/垃圾/顶出全部服务端判。
import { RoomCore } from "./room-core.js";
import {
  tetrisDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain, dayKey, weekStartKey
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import {
  isBotPid, botLevelAt, BotScheduler, firstBotSeat, othersAllBots, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";
import * as T from "./tetris-rules.js";
import { choosePlacement, shouldHold, BOT_DELAY_MS } from "./tetris-ai.js";

const SEATS = [1, 2];
const MAX_PLAYERS = 2;
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };
const OP_MAX_PER_SEC = 30;        // 单个玩家每秒不超过 30 条操作
const FOE_SYNC_MS = 2000;         // 对手摘要至少每 2 秒同步一次
const LOCK_DELAY_MS = 500;        // 触底锁定宽限（500ms，期间移动/旋转可重置，最多 8 次）
const MAX_LOCK_RESETS = 8;

export class TetrisRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "tetris", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultRules() {
    return { matchMinutes: 5, startLevel: 0 };
  }

  validateRules(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    const m = Number(r.matchMinutes);
    const lv = Number(r.startLevel);
    const matchMinutes = (m === 3 || m === 5) ? m : 5;
    const startLevel = (lv === 0 || lv === 2 || lv === 4) ? lv : 0;
    return { rules: { matchMinutes, startLevel }, customRules: matchMinutes !== 5 || startLevel !== 0 };
  }

  // 复用 RoomCore.runExclusive，所有入口共享同一条房间串行链

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      boards: {}, queues: {}, bags: {}, cur: {}, hold: {}, holdUsed: {},
      pending: {}, hole: {}, lines: {}, combo: {}, b2bNext: {},
      lastDropAt: {}, lastRotate: {}, lockAt: {}, lockResets: {}, attacks: {}, ops: {}, perf: {},
      actSeq: { 1: 0, 2: 0 }, ply: 0, locks: [], roster: null,
      startedAt: 0, matchAt: 0, finishedAt: 0,
      winner: 0, reason: "", settledAt: 0, rematchBy: 0,
      lastFoeSyncAt: 0
    };
  }

  emptyPerf() {
    return { quads: 0, pcs: 0, maxCombo: -1, tspins: 0, locks: 0 };
  }

  perfOf(state, seat) {
    if (!state.perf) state.perf = {};
    const k = String(seat);
    if (!state.perf[k]) state.perf[k] = this.emptyPerf();
    return state.perf[k];
  }

  // ===== 连接入口 =====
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
    // 重连：先把休眠期间的时间补算掉，再发快照（任务书 5.2 第 3 点）
    if (state.phase === PHASE.PLAYING) {
      this.advanceAll(state, Date.now());
      await this.setState(state);
    }
    server.send(JSON.stringify({
      ...this.snapshotFor(state, player),
      type: "welcome",
      player,
      roomId: state.roomId,
      players: this.getPlayerList(state),
      ...hostInfo(state)
    }));
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
  }

  // ===== 玩家列表：对局双方 + 观战者（带 UID，前端可点开主页）=====
  getPlayerList(state) {
    const list = [];
    for (const num of this.seatNumbers()) {
      const s = state.seats[String(num)];
      if (!s) continue;
      list.push({
        player: num, name: s.name, uid: s.uid || "", connected: s.connected,
        isBot: this.isBotSeat(state, num), botLevel: botLevelAt(state, num),
        isHost: s.pid === state.hostPid, joinedAt: s.joinedAt || 0
      });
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
      if (info.silent) continue;   // 静默行动
      list.push({
        player: 0, name: info.name, uid: info.uid, connected: true,
        isHost: info.isHost, joinedAt: info.joinedAt
      });
    }
    return list;
  }

  // ===== 消息入口（走串行链）=====
  async webSocketMessage(ws, message) {
    if (typeof message === "string" && message.length > 32768) return;
    if (this.tryFastPong(ws, message)) return;
    await this.runExclusive(() => this.dispatch(ws, message));
  }

  async dispatch(ws, message) {
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a || a.kicked) return;

    const state = await this.getState();
    const expired = await this.settleExpiredSeats(state);
    if (expired.removed && await this.hostVacancy(state)) return;

    switch (data.type) {
      case "start": await this.handleStart(ws, a, state); break;
      case "move":
      case "rotate":
      case "softdrop":
      case "harddrop":
      case "hold": await this.handleOp(ws, a, state, data, data.type); break;
      case "resign": await this.handleResign(ws, a, state); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "rematchAccept": await this.handleRematchAccept(ws, a, state); break;
      case "rematchDecline": await this.handleRematchDecline(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
      case "setRules": await this.handleSetRules(ws, a, state, data); break;
      case "say": await this.handleSay(ws, a, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
    }
  }

  // ===== 定时器（走串行链）=====
  async onTimer(t) {
    if (!t || !t.kind) return;
    await this.runExclusive(() => {
      if (t.kind === "gravity") return this.onGravityTimer();
      if (t.kind === "bot") return this.runBotTurn();
      if (t.kind === "match") return this.onMatchTimeout();
      if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
      if (t.kind === "settle") return this.retrySettle();
    });
  }

  // ===== 开局 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "两人到齐（含电脑）才能开始");
    await this.beginGame(state);
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcast({ type: "system", text: "对局开始：消行把垃圾送给对手，顶出对方即获胜" });
    botGreeting(this, state);
    await this.kickBotIfTurn(state);
  }

  async beginGame(state) {
    this.beginEventStream(state);
    state.phase = PHASE.PLAYING;
    state.startedAt = Date.now();
    const matchMs = (state.rules && Number(state.rules.matchMinutes)) ? Number(state.rules.matchMinutes) * 60 * 1000 : T.MATCH_MS;
    state.matchAt = state.startedAt + matchMs;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.rematchBy = 0;
    state.actSeq = { 1: 0, 2: 0 };
    state.ply = 0;
    state.locks = [];
    state.lastFoeSyncAt = 0;
    // 快照本局参赛名单：局中一方退房/掉线被释放座位后，结算仍能准确记录其负场与扣分
    state.roster = {};
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      state.roster[String(n)] = s ? { pid: s.pid, uid: s.uid || "", name: s.name || "玩家", isBot: this.isBotSeat(state, n), botLevel: botLevelAt(state, n) || "" } : null;
    }
    state.boards = {}; state.queues = {}; state.bags = {}; state.cur = {};
    state.hold = {}; state.holdUsed = {}; state.pending = {}; state.hole = {};
    state.lines = {}; state.combo = {}; state.b2bNext = {};
    state.lastDropAt = {}; state.lastRotate = {}; state.lockAt = {}; state.lockResets = {}; state.attacks = {};
    state.ops = {}; state.perf = {};

    for (const n of SEATS) {
      state.boards[n] = T.createBoard();
      state.queues[n] = [];
      state.bags[n] = [];
      state.hold[n] = null;
      state.holdUsed[n] = false;
      state.pending[n] = 0;
      state.hole[n] = -1;
      state.lines[n] = 0;
      state.combo[n] = -1;
      state.b2bNext[n] = false;
      state.lastDropAt[n] = state.startedAt;
      state.lastRotate[n] = false;
      state.lockAt[n] = 0;
      state.lockResets[n] = 0;
      state.attacks[n] = 0;
      state.ops[n] = [];
      state.perf[n] = this.emptyPerf();
      const filled = T.fillQueue([], []);
      state.queues[n] = filled.queue;
      state.bags[n] = filled.bags;
      const type = this.takeNext(state, n);
      state.cur[n] = T.spawnPiece(state.boards[n], type);
    }
    // **必须 await**：queueTimer 是「读列表 → 写列表」，两个定时器并发会互相覆盖
    await this.queueTimer("gravity", state.startedAt + T.ALARM_FALLBACK_MS);
    await this.queueTimer("match", state.matchAt);
    // T0 开局事件 + T6 开局胜率（ply=0，作为曲线基线）
    this.emitGameEvent(state, "start", 0, { seats: SEATS.slice(), startedAt: state.startedAt });
    this.noteOdds(state, 0, this.oddsSnapshot(state));
  }

  // 从队列取下一块，并把新生成的袋记进 state.bags（回放要靠它复现）
  takeNext(state, seat) {
    const q = Array.isArray(state.queues[seat]) ? state.queues[seat].slice() : [];
    const type = q.shift();
    const filled = T.fillQueue(q, Array.isArray(state.bags[seat]) ? state.bags[seat] : []);
    state.queues[seat] = filled.queue;
    state.bags[seat] = filled.bags;
    return type;
  }

  // ===== 惰性推进：幂等，只依赖「当前状态 + 时间差」=====
  advanceAll(state, now) {
    if (state.phase !== PHASE.PLAYING) return false;
    let changed = false;
    for (const n of this.seatedSeats(state)) {
      if (this.advanceGravity(state, n, now)) changed = true;
      if (state.phase !== PHASE.PLAYING) break;   // 推进中可能已经顶出结束
    }
    return changed;
  }

  advanceGravity(state, seat, now) {
    if (state.phase !== PHASE.PLAYING) return false;
    let cur = state.cur[seat];
    if (!cur) return false;
    if (!state.lockAt) state.lockAt = {};
    if (!state.lockResets) state.lockResets = {};
    const startLevel = Number(state.rules && state.rules.startLevel) || 0;
    const interval = T.gravityInterval((state.lines[seat] || 0) + startLevel * T.GRAVITY_LINES_PER_STEP);
    let changed = false;
    let guard = 0;
    while (now - (state.lastDropAt[seat] || 0) >= interval && guard++ < 200) {
      const tickAt = (state.lastDropAt[seat] || 0) + interval;
      state.lastDropAt[seat] = tickAt;
      const m = T.tryMove(state.boards[seat], cur, 0, 1);
      if (m) {
        cur = m;
        state.cur[seat] = m;
        state.lastRotate[seat] = false;
        state.lockAt[seat] = T.tryMove(state.boards[seat], m, 0, 1) ? 0 : tickAt;
        changed = true;
      } else {
        if (!state.lockAt[seat]) state.lockAt[seat] = tickAt;
        if (now - state.lockAt[seat] >= LOCK_DELAY_MS) {
          this.lockAndNext(state, seat, !!state.lastRotate[seat], "lock");
          changed = true;
          cur = state.cur[seat];
          if (state.phase !== PHASE.PLAYING || !cur) break;
        } else {
          // 处于触底锁定宽限期内：不再空转推进，等下次 alarm 或操作到达时判锁
          state.lastDropAt[seat] = now;
          break;
        }
      }
    }
    if (state.phase === PHASE.PLAYING && cur && state.lockAt[seat] > 0 && now - state.lockAt[seat] >= LOCK_DELAY_MS) {
      if (!T.tryMove(state.boards[seat], cur, 0, 1)) {
        this.lockAndNext(state, seat, !!state.lastRotate[seat], "lock");
        changed = true;
      } else {
        state.lockAt[seat] = 0;
      }
    }
    return changed;
  }

  // 锁定一块并结算：消行 → 攻击 → 抵消/送出垃圾 → 无消行落底 → 出下一块 → 判顶出
  // opKind: "lock"（重力落底）/ "harddrop"（玩家硬降）/ "place"（电脑直接摆位）
  // **每一次锁定都必须记进 ops**：重力落底和电脑摆位同样会改盘面，只记玩家操作的话回放会分叉。
  lockAndNext(state, seat, lastWasRotate, opKind = "lock") {
    const board = state.boards[seat];
    const cur = state.cur[seat];
    if (!cur) return;
    // 缺口列由房间层取并原样记进 ops：rng.js 的 shuffle 不可种子化，不记录就无法复现垃圾行
    const holes = [];
    const pickHole = (exclude) => {
      const c = T.pickHoleColumn(exclude);
      holes.push(c);
      return c;
    };
    const res = T.lockAndResolve(board, cur, {
      combo: state.combo[seat],
      b2b: state.b2bNext[seat],
      pending: state.pending[seat],
      lastWasRotate,
      prevHole: state.hole[seat],
      pickHole
    });
    state.boards[seat] = res.board;
    state.lines[seat] = (state.lines[seat] || 0) + res.cleared;
    state.combo[seat] = res.combo;
    state.b2bNext[seat] = res.b2bNext;
    state.pending[seat] = res.pending;
    state.hole[seat] = res.hole;

    // 复盘 / 回放用的操作流（单侧自包含：自己的操作 + 收到的垃圾）
    const now = Date.now();
    state.ply = (Number(state.ply) || 0) + 1;
    const lockOp = {
      t: now - state.startedAt,
      type: opKind,
      ply: state.ply,
      cur: { type: cur.type, rot: cur.rot, x: cur.x, y: cur.y },
      spin: lastWasRotate ? 1 : 0,
      holes
    };
    if (!Array.isArray(state.ops[seat])) state.ops[seat] = [];
    state.ops[seat].push(lockOp);
    if (!Array.isArray(state.locks)) state.locks = [];
    state.locks.push({
      ply: state.ply, seat, t: lockOp.t, kind: opKind,
      piece: cur.type, rot: cur.rot, x: cur.x, y: cur.y,
      cleared: res.cleared, attack: res.attack, toOpponent: res.toOpponent,
      landed: res.landed, combo: res.combo, b2b: res.b2b, tspin: res.tspin, pc: res.pc
    });

    const foe = seat === 1 ? 2 : 1;
    if (res.toOpponent > 0) {
      state.pending[foe] = (state.pending[foe] || 0) + res.toOpponent;
      state.attacks[seat] = (state.attacks[seat] || 0) + res.toOpponent;
      if (!Array.isArray(state.ops[foe])) state.ops[foe] = [];
      state.ops[foe].push({ t: now - state.startedAt, type: "garbage", n: res.toOpponent });
      this.broadcast({ type: "garbage_in", seat: foe, n: res.toOpponent });
      this.emitGameEvent(state, "tetris_garbage", seat, { to: foe, n: res.toOpponent, ply: state.ply });
    }
    if (res.landed > 0) {
      this.broadcast({ type: "garbage_in", seat, n: res.landed, landed: true });
    }

    // T0 事件（服务端权威判定点）
    this.emitGameEvent(state, "tetris_lock", seat, { lines: res.cleared, attack: res.attack, ply: state.ply });
    if (res.cleared > 0) {
      this.emitGameEvent(state, "tetris_clear", seat, {
        lines: res.cleared, attack: res.attack, combo: res.combo, b2b: res.b2b, tspin: res.tspin, ply: state.ply
      });
      if (res.pc) this.emitGameEvent(state, "tetris_pc", seat, { lines: res.cleared, attack: res.attack, ply: state.ply });
    }

    // T1 事件点成就
    const keys = [];
    if (res.cleared >= 4) keys.push("tetris_quad");
    if (res.tspin && res.cleared > 0) keys.push("tetris_tspin");
    if (res.pc) keys.push("tetris_pc");
    if (res.combo >= 7) keys.push("tetris_combo8");
    if (keys.length) this.unlockForSeat(state, seat, keys);

    const p = this.perfOf(state, seat);
    p.locks += 1;
    if (res.cleared >= 4) p.quads += 1;
    if (res.pc) p.pcs += 1;
    if (res.tspin) p.tspins += 1;
    if (res.combo > p.maxCombo) p.maxCombo = res.combo;

    this.broadcast({
      type: "locked", seat, lines: res.cleared, attack: res.attack,
      combo: res.combo, b2b: res.b2b, tspin: res.tspin, pc: res.pc
    });

    // 出下一块
    const type = this.takeNext(state, seat);
    if (!type) return;
    if (T.isTopOut(state.boards[seat], type)) {
      state.cur[seat] = null;
      this.noteOdds(state, state.ply, this.oddsSnapshot(state));   // T6：终局局面也要留一行
      this.finishSync(state, foe, "ko");
      return;
    }
    state.cur[seat] = T.spawnPiece(state.boards[seat], type);
    state.holdUsed[seat] = false;
    state.lastDropAt[seat] = now;
    state.lastRotate[seat] = false;
    if (!state.lockAt) state.lockAt = {};
    if (!state.lockResets) state.lockResets = {};
    state.lockAt[seat] = 0;
    state.lockResets[seat] = 0;
    // T6：每锁定一块算一步（ply 与 game_odds 的 ply 对齐，复盘按步号取胜率）
    this.noteOdds(state, state.ply, this.oddsSnapshot(state));
  }

  // 同步改状态（终局），落盘与结算交给异步入口
  finishSync(state, winner, reason) {
    if (state.phase !== PHASE.PLAYING) return;
    state.phase = PHASE.FINISHED;
    state.winner = winner;
    state.reason = reason;
    state.finishedAt = Date.now();
    for (const n of SEATS) state.cur[n] = null;
    this.ctx.waitUntil(this.runExclusive(() => this.afterFinish(state)));
  }

  async afterFinish(state) {
    try {
      await this.cancelTimer("gravity");
      await this.cancelTimer("bot");
      await this.cancelTimer("match");
      const st = await this.getState();
      // 期间可能已经被别的路径结算过：以存储为准
      if (st.phase === PHASE.FINISHED && st.finishedAt === state.finishedAt) {
        await this.setState(state);
      }
      await this.settle(st.phase === PHASE.FINISHED ? st : state);
    } catch (e) {
      console.error("[tetris] 终局处理失败", (e && e.message) || e);
    }
  }

  seatActSeq(state, seat) {
    if (!state.actSeq || typeof state.actSeq !== "object") {
      const n = Number(state.actSeq) || 0;
      state.actSeq = { 1: n, 2: n };
    }
    return Number(state.actSeq[seat]) || 0;
  }

  // ===== 操作消息 =====
  async handleOp(ws, a, state, data, kind) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (seat !== 1 && seat !== 2) return this.err(ws, "只有对局双方可以操作");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    if (!this.takeOpQuota(a, ws)) return;              // 限频：超频直接拒（不回包，避免刷屏）
    // 按座位独立维护 actSeq：2 人实时对战时双方互不干扰，不会彼此把对方的操作挤成「已过期」
    const curSeq = this.seatActSeq(state, seat);
    const seq = Number(data && data.seq);
    if (Number.isFinite(seq) && seq !== curSeq) {
      return this.err(ws, "操作已过期，请重新操作");
    }

    const now = Date.now();
    this.advanceGravity(state, seat, now);
    if (state.phase !== PHASE.PLAYING) {
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    let cur = state.cur[seat];
    if (!cur) return;
    const recordOp = (extra = {}) => {
      if (!Array.isArray(state.ops[seat])) state.ops[seat] = [];
      const s = this.seatActSeq(state, seat);
      state.ops[seat].push({
        t: now - state.startedAt, type: kind, seq: s,
        dir: Number(data.dir) || 0, ...extra
      });
      state.actSeq[seat] = s + 1;   // 只有本座玩家操作占 seq；重力落底 / 电脑摆位 / 对手操作均不占
    };

    const refreshLockDelay = () => {
      if (!state.lockAt) state.lockAt = {};
      if (!state.lockResets) state.lockResets = {};
      const piece = state.cur[seat];
      if (!piece) return;
      if (T.tryMove(state.boards[seat], piece, 0, 1)) {
        state.lockAt[seat] = 0;
      } else if (state.lockAt[seat] > 0 && (state.lockResets[seat] || 0) < MAX_LOCK_RESETS) {
        state.lockAt[seat] = now;
        state.lockResets[seat] = (state.lockResets[seat] || 0) + 1;
      }
    };

    if (kind === "move") {
      const m = T.tryMove(state.boards[seat], cur, Number(data.dir) < 0 ? -1 : 1, 0);
      if (m) { state.cur[seat] = m; state.lastRotate[seat] = false; refreshLockDelay(); }
      recordOp();
      await this.afterCursorOp(ws, state);
      return;
    } else if (kind === "rotate") {
      const r = T.tryRotate(state.boards[seat], cur, Number(data.dir) < 0 ? -1 : 1);
      if (r) { state.cur[seat] = r; state.lastRotate[seat] = true; refreshLockDelay(); }
      recordOp();
      await this.afterCursorOp(ws, state);
      return;
    } else if (kind === "softdrop") {
      const m = T.tryMove(state.boards[seat], cur, 0, 1);
      if (m) {
        state.cur[seat] = m;
        state.lastRotate[seat] = false;
        state.lastDropAt[seat] = now;      // 软降一格：重置重力计时（不额外加分）
        if (!state.lockAt) state.lockAt = {};
        state.lockAt[seat] = T.tryMove(state.boards[seat], m, 0, 1) ? 0 : now;
      } else {
        if (!state.lockAt) state.lockAt = {};
        if (!state.lockAt[seat]) state.lockAt[seat] = now;
      }
      recordOp();
      await this.afterCursorOp(ws, state);
      return;
    } else if (kind === "harddrop") {
      const d = T.hardDrop(state.boards[seat], cur);
      state.cur[seat] = d.cur;
      state.actSeq[seat] = this.seatActSeq(state, seat) + 1;  // 占一个 seq；锁定本身由 lockAndNext 记进 ops
      this.lockAndNext(state, seat, !!state.lastRotate[seat] && d.dropped === 0, "harddrop");
      await this.afterOp(state);
      return;
    } else if (kind === "hold") {
      if (state.holdUsed[seat]) return this.err(ws, "这一块已经存过了，落地后才能再存");
      const swap = state.hold[seat];
      const heldType = cur.type;
      state.hold[seat] = heldType;
      state.holdUsed[seat] = true;
      recordOp({ piece: heldType, swap: swap || "" });
      const type = swap || this.takeNext(state, seat);
      if (!type) return;
      if (T.isTopOut(state.boards[seat], type)) {
        state.cur[seat] = null;
        this.finishSync(state, seat === 1 ? 2 : 1, "ko");
        await this.afterOp(state);
        return;
      }
      state.cur[seat] = T.spawnPiece(state.boards[seat], type);
      state.lastRotate[seat] = false;
      state.lastDropAt[seat] = now;
      if (!state.lockAt) state.lockAt = {};
      if (!state.lockResets) state.lockResets = {};
      state.lockAt[seat] = 0;
      state.lockResets[seat] = 0;
      this.emitGameEvent(state, "tetris_hold", seat, { type: heldType, swap: swap || "" });
    }

    await this.afterOp(state);
  }

  // 纯游标操作（左右移 / 旋转 / 软降）：只改当前块位置，不改已锁定盘面；
  // 先单发回本人（绕过 DO Output Gate 零等待落线），再节流落盘
  async afterCursorOp(ws, state) {
    if (state.phase !== PHASE.PLAYING) {
      await this.broadcastState(state);
      await this.setState(state);
      return;
    }
    this.sendStateTo(ws, state);
    await this.persistSoon(state);
  }

  async afterOp(state) {
    if (state.phase === PHASE.PLAYING) {
      await this.broadcastBoards(state);
      await this.setState(state);
      if (!this.hasTimer("bot")) await this.kickBotIfTurn(state);
    } else {
      await this.broadcastState(state);
      await this.setState(state);
    }
  }

  // 限频：每连接每秒最多 OP_MAX_PER_SEC 条，超了直接丢（计数留在 attachment 里，休眠后也能恢复）
  takeOpQuota(a, ws) {
    const now = Date.now();
    let start = a.opWindowStart || 0;
    let count = a.opCount || 0;
    if (!start || now - start > 1000) { start = now; count = 0; }
    if (count >= OP_MAX_PER_SEC) {
      this.opRejected = (this.opRejected || 0) + 1;
      return false;
    }
    ws.serializeAttachment({ ...a, opWindowStart: start, opCount: count + 1 });
    return true;
  }

  // ===== 认输 =====
  async handleResign(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "只有对局双方可以认输");
    this.finishSync(state, a.player === 1 ? 2 : 1, "resign");
    await this.afterOp(state);
  }

  // ===== alarm：重力兜底 / 5 分钟到时 =====
  async onGravityTimer() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return;
    const now = Date.now();
    const changed = this.advanceAll(state, now);
    if (state.phase === PHASE.PLAYING) {
      if (changed) await this.broadcastBoards(state);
      await this.persistSoon(state);
      if (!this.hasTimer("bot")) await this.kickBotIfTurn(state);
      // 自驱循环：仅在对局仍进行时续排下一次（gravity 已由 takeDueTimers 弹出，无需 cancelTimer）
      await this.queueTimer("gravity", Date.now() + T.ALARM_FALLBACK_MS);
    } else {
      await this.broadcastState(state);
      await this.setState(state);
    }
  }

  async onMatchTimeout() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return;
    const l1 = state.lines[1] || 0;
    const l2 = state.lines[2] || 0;
    const winner = l1 > l2 ? 1 : (l2 > l1 ? 2 : 0);   // 0 = 平局
    this.finishSync(state, winner, "time");
    await this.afterOp(state);
  }

  // ===== 电脑 =====
  async kickBotIfTurn(state) {
    if (state.phase !== PHASE.PLAYING) return;
    let minDelay = 0;
    for (const n of SEATS) {
      if (!this.isBotSeat(state, n) || !state.cur[n]) continue;
      const level = botLevelAt(state, n) || "normal";
      const d = BOT_DELAY_MS[level] || BOT_DELAY_MS.normal;
      if (!minDelay || d < minDelay) minDelay = d;
    }
    if (minDelay) await this.bot.schedule(minDelay);
  }

  async runBotTurn() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) return;
    const now = Date.now();
    let any = false;
    for (const n of SEATS) {
      if (state.phase !== PHASE.PLAYING) break;
      if (!this.isBotSeat(state, n)) continue;
      this.advanceGravity(state, n, now);
      if (state.phase !== PHASE.PLAYING) break;
      const cur = state.cur[n];
      if (!cur) continue;
      const level = botLevelAt(state, n) || "normal";
      const board = state.boards[n];

      if (!state.holdUsed[n] && shouldHold(board, cur.type, state.hold[n], level, Math.random, state.queues[n]?.[0] || null)) {
        const swap = state.hold[n];
        const heldType = cur.type;
        state.hold[n] = heldType;
        state.holdUsed[n] = true;
        const type = swap || this.takeNext(state, n);
        if (type) {
          if (!Array.isArray(state.ops[n])) state.ops[n] = [];
          state.ops[n].push({ t: now - state.startedAt, type: "hold", piece: heldType, swap: swap || "" });
          this.emitGameEvent(state, "tetris_hold", n, { type: heldType, swap: swap || "" });
          if (T.isTopOut(board, type)) {
            state.cur[n] = null;
            this.finishSync(state, n === 1 ? 2 : 1, "ko");
            break;
          }
          state.cur[n] = T.spawnPiece(board, type);
          state.lastRotate[n] = false;
          state.lastDropAt[n] = now;
        }
      }

      const live = state.cur[n];
      if (!live) continue;
      const target = choosePlacement(board, live.type, level, Math.random);
      if (!target) continue;
      state.cur[n] = { type: live.type, rot: target.rot, x: target.x, y: target.y };
      // 电脑的落点由 lockAndNext 统一记成 "place"（不占 actSeq：玩家操作序号不能被电脑挤掉）
      this.lockAndNext(state, n, false, "place");
      any = true;
    }
    await this.setState(state);
    if (state.phase === PHASE.PLAYING) {
      if (any) await this.broadcastBoards(state);
      await this.kickBotIfTurn(state);
    } else {
      await this.broadcastState(state);
    }
  }

  // ===== 有人离席 =====
  // 对局中一方永久离席：另一方直接胜（2 人零和，离席等同认输）
  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const gone = SEATS.filter((n) => !state.seats[String(n)]);
    if (!gone.length) return false;
    const winner = gone.includes(1) ? 2 : 1;
    this.finishSync(state, winner, "leave");
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const winner = a.player === 1 ? 2 : 1;
    this.finishSync(state, winner, "leave");
    await this.setState(state);
    await this.clearLive(state);
    return true;
  }

  // ===== 重开 =====
  async handleRematch(ws, a, state) {
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "只有对局双方可以发起再来一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "这一局还没结束");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (state.rematchBy) return this.err(ws, "已经有人发起了，等对方回应");
    const botWillAgree = othersAllBots(state, a.player);
    if (this.seatedSeats(state).length < 2 && !botWillAgree) {
      return this.err(ws, "没有其他玩家，无法再来一局");
    }
    state.rematchBy = a.player;
    await this.setState(state);
    this.broadcast({ type: "rematchRequest", by: a.player, name: a.name, bot: botWillAgree });
    this.broadcast({ type: "system", text: `${a.name} 想再来一局` });
    if (botWillAgree) await this.queueTimer("rematch", Date.now() + 750, { a: { player: a.player, pid: a.pid } });
  }

  async handleRematchAccept(ws, a, state) {
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "观战者不能代玩家同意");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "这一局还没结束");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.rematchBy || state.rematchBy === a.player) return this.err(ws, "没有需要你回应的邀请");
    if (!(await this.applyRestart(state))) return;
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRematchDecline(ws, a, state) {
    if (a.player !== 1 && a.player !== 2) return this.err(ws, "观战者不能代玩家拒绝");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (!state.rematchBy || state.rematchBy === a.player) return this.err(ws, "没有需要你回应的邀请");
    state.rematchBy = 0;
    await this.cancelTimer("rematch");
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", by: a.player });
    this.broadcast({ type: "system", text: `${a.name} 拒绝了再来一局` });
  }

  // 幂等：电脑的自动同意（alarm）与真人的「同意」可能同时到达，只认第一次
  async applyRestart(state) {
    if (state.phase !== PHASE.FINISHED) return false;
    const by = state.rematchBy;
    const prevGameId = state.eventGameId || "";
    this.reseatBotsForNewGame(state);
    if (this.seatedSeats(state).length < 2) return false;
    await this.beginGame(state);
    this.emitGameEvent(state, "rematch", by, { by, prevGameId });
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    botGreeting(this, state);
    await this.kickBotIfTurn(state);
    return true;
  }

  async autoAgreeRematch(p) {
    if (!p || !p.a) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.rematchBy !== p.a.player) return;
    if (!this.isSeatOwner(st, p.a.player, p.a.pid)) return;
    if (!othersAllBots(st, p.a.player)) return;
    if (!(await this.applyRestart(st))) return;
    const botSeat = firstBotSeat(st, p.a.player);
    if (botSeat) botRematchLine(this, st, botSeat);
  }

  // ===== 结算（幂等 + 失败重试）=====
  async settle(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    try {
      await this.settleResult(state);
    } catch (e) {
      console.error("[tetris] 结算失败，排重试", (e && e.message) || e);
      await this.queueTimer("settle", Date.now() + 3000);
      return;
    }
    const fresh = await this.getState();
    const cur = fresh.phase === PHASE.FINISHED ? fresh : state;
    await this.broadcastState(cur);
    this.broadcast({
      type: "result", winner: cur.winner, reason: cur.reason,
      gameId: cur.eventGameId || "",
      lines: { 1: cur.lines[1] || 0, 2: cur.lines[2] || 0 }
    });
    await this.destroyBotsAfterSettle(cur);
  }

  async retrySettle() {
    const state = await this.getState();
    if (state.phase !== PHASE.FINISHED) return;
    state.settledAt = 0;             // 允许重跑一次落库
    await this.settle(state);
  }

  async settleResult(state) {
    const winner = state.winner;
    const isDraw = winner === 0;
    botFinishLine(this, state, winner);
    // T0 终局事件
    if (isDraw) {
      this.emitGameEvent(state, "draw", 0, { winner: 0, reason: state.reason, lines: state.lines });
    } else {
      const loser = winner === 1 ? 2 : 1;
      this.emitGameEvent(state, "tetris_ko", winner, { winner, loser, reason: state.reason });
      this.emitGameEvent(state, "win", winner, { winner, reason: state.reason, lines: state.lines });
    }

    const db = this.env.DB;
    const seatOf = (n) => state.seats[String(n)] || (state.roster && state.roster[String(n)]) || null;
    if (db) {
      const now = Date.now();
      const humans = SEATS.map((n) => seatOf(n))
        .filter((s) => s && s.pid && !isBotPid(s.pid));
      if (humans.length) {
        await this.clearLive(state);
        if (this.isCustomRules(state)) {
          this.broadcast({ type: "system", text: "自定义房规对局：本局不计入排位积分" });
          return;
        }

        const side = SEATS.map((n) => {
          const s = seatOf(n);
          const bot = !!(s && (s.isBot || (s.pid && isBotPid(s.pid))));
          return {
            num: n, s, bot,
            rating: bot ? botVirtualRating(s?.botLevel || botLevelAt(state, n)) : BASE_RATING,
            games: bot ? BOT_VIRTUAL_GAMES : 0,
            botDay: "", botGain: 0
          };
        });

    try {
      const ids = humans.map((s) => s.pid);
      const ph = ids.map(() => "?").join(",");
      const { results } = await db.prepare(
        `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
          WHERE game = 'tetris' AND user_id IN (${ph})`
      ).bind(...ids).all();
      for (const r of results || []) {
        const g = gamesPlayed(r);
        for (const p of side) {
          if (!p.bot && p.s && p.s.pid === r.user_id) {
            p.rating = r.rating ?? BASE_RATING;
            p.games = g;
            p.botDay = r.bot_day || "";
            p.botGain = r.bot_gain || 0;
          }
        }
      }
    } catch (e) { /* 读失败按初始分算 */ }

    let applied = [0, 0];
    if (side.every((p) => p.s && p.s.pid)) {
      const score1 = winner === 1 ? 1 : (winner === 2 ? 0 : 0.5);
      const [d1, d2] = tetrisDeltas({
        rating1: side[0].rating, rating2: side[1].rating,
        score1, games1: side[0].games, games2: side[1].games
      });
      applied = settleWithBots([d1, d2], [side[0].bot, side[1].bot], humans.length, 2).applied;
    }

    const hasBot = side.some((p) => p.bot);
    const weeklyGain = new Map();
    if (hasBot) {
      try {
        const ids = humans.map((s) => s.pid);
        const ph = ids.map(() => "?").join(",");
        const { results } = await db.prepare(
          `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
            WHERE game = 'tetris' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
        ).bind(weekStartKey(now), ...ids).all();
        for (const r of results || []) weeklyGain.set(r.user_id, Number(r.gain) || 0);
      } catch (e) { /* 读失败按 0 算 */ }
    }
    if (hasBot) {
      const today = dayKey(now);
      for (const p of side) {
        if (p.bot || !p.s || !p.s.pid) continue;
        const c = capBotGain(applied[p.num - 1], today, p.botDay, p.botGain, weeklyGain.get(p.s.pid) || 0);
        applied[p.num - 1] = c.delta;
        p.botDay = c.day;
        p.botGain = c.gain;
      }
    }

    const statements = [];
    for (const p of side) {
      if (p.bot || !p.s || !p.s.pid) continue;
      const d = applied[p.num - 1] || 0;
      const win = winner === p.num ? 1 : 0;
      const loss = winner === 0 ? 0 : (winner === p.num ? 0 : 1);
      const draw = winner === 0 ? 1 : 0;
      statements.push(
        db.prepare(
          `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
           VALUES (?, 'tetris', ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id, game) DO UPDATE SET
             name = excluded.name,
             wins = wins + excluded.wins,
             losses = losses + excluded.losses,
             draws = draws + excluded.draws,
             rating = MAX(100, rating + ?),
             bot_day = CASE WHEN excluded.bot_day != '' THEN excluded.bot_day ELSE game_stats.bot_day END,
             bot_gain = CASE WHEN excluded.bot_day != '' THEN excluded.bot_gain ELSE game_stats.bot_gain END,
             updated_at = excluded.updated_at`
        ).bind(p.s.pid, p.s.name, win, loss, draw, clampRating(BASE_RATING + d),
          p.botDay || "", p.botGain || 0, now, d)
      );
      if (hasBot && d > 0) {
        statements.push(
          db.prepare(
            `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
             VALUES (?, 'tetris', ?, ?, ?)
             ON CONFLICT(user_id, game, day) DO UPDATE SET gain = gain + excluded.gain, updated_at = excluded.updated_at`
          ).bind(p.s.pid, dayKey(now), d, now)
        );
      }
    }

    // 对局记录 + 复盘（bags 必须原样落库：rng.js 的 shuffle 不可种子化，只存 seed 无法复现）
        const participants = SEATS.map((n) => seatOf(n)?.pid)
          .filter((pid) => pid && !isBotPid(pid));
        const scoreboard = SEATS.map((n) => {
          const s = seatOf(n) || {};
          const bot = !!(s.isBot || (s.pid && isBotPid(s.pid)));
          const perf = state.perf[String(n)] || this.emptyPerf();
          return {
            seat: n,
            name: s.name || "玩家",
            uid: bot ? "" : (s.uid || ""),
            isBot: bot,
            lines: state.lines[n] || 0,
            attacks: state.attacks[n] || 0,
            quads: perf.quads,
            pcs: perf.pcs,
            maxCombo: perf.maxCombo,
            tspins: perf.tspins,
            delta: bot ? 0 : (applied[n - 1] || 0),
            isWinner: winner === n
          };
        });
        const locks = Array.isArray(state.locks) ? state.locks : [];
        const replay = {
          bags: { 1: state.bags[1] || [], 2: state.bags[2] || [] },
          ops: { 1: state.ops[1] || [], 2: state.ops[2] || [] },
          locks,
          result: {
            winner, reason: state.reason,
            lines: { 1: state.lines[1] || 0, 2: state.lines[2] || 0 },
            durationMs: Math.max(0, (state.finishedAt || now) - (state.startedAt || now))
          }
        };
        const s1 = seatOf(1);
        const s2 = seatOf(2);
        statements.push(
          db.prepare(
            `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                                black_name, white_name, winner, reason,
                                move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
             VALUES (?, ?, 'tetris', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            state.eventGameId || `${state.roomId}-${now}`,
            state.roomId,
            s1?.pid && !isBotPid(s1.pid) ? s1.pid : null,
            s2?.pid && !isBotPid(s2.pid) ? s2.pid : null,
            s1?.name || "",
            s2?.name || "",
            winner,
            state.reason || "ko",
            locks.length,
            Math.max(0, (state.finishedAt || now) - (state.startedAt || now)),
            JSON.stringify(locks),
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
          throw e;
        }
        this.broadcast({ type: "leaderboardUpdated" });
      }
    }
    // T2 周赛 / T1 成就：在 db.batch 落库之后执行，避免查 games / game_stats 竞态漏算本局
    if (winner === 1 || winner === 2) this.noteSeasonScore(state, "wins", winner);
    const deficit = this.achStat(state).deficit;
    this.judgeSettle(state, SEATS.map((n) => ({
      seat: n,
      won: winner === n,
      quickMs: -1,
      deficit: deficit[String(n)] || 0,
      extra: (winner === n && state.reason === "ko") ? ["tetris_ko_win"] : []
    })));
  }

  // ===== T6 胜率快照 =====
  oddsSnapshot(state) {
    const out = { seats: SEATS.slice(), sides: [] };
    for (const n of SEATS) {
      const board = state.boards[n];
      const m = T.boardMetrics(board || T.createBoard());
      out.sides.push({
        seat: n,
        maxHeight: m.maxHeight,
        holes: m.holes,
        bumpiness: m.bumpiness,
        pending: state.pending[n] || 0,
        lines: state.lines[n] || 0,
        alive: !!state.cur[n]
      });
    }
    return out;
  }

  // ===== 快照与广播 =====
  seatSnapshot(state) {
    const out = {};
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      out[String(n)] = s
        ? { name: s.name, uid: s.uid || "", connected: !!s.connected, bot: this.isBotSeat(state, n) }
        : null;
    }
    return out;
  }

  sideSnapshot(state, seat, full) {
    const board = state.boards[seat] || T.createBoard();
    const base = {
      lines: state.lines[seat] || 0,
      pending: state.pending[seat] || 0,
      combo: state.combo[seat] ?? -1,
      alive: !!state.cur[seat],
      attacks: state.attacks[seat] || 0,
      heights: T.columnHeights(board),
      rows: T.visibleRowsString(board)
    };
    if (!full) return base;
    return {
      ...base,
      board: board.map((r) => r.slice()),
      cur: state.cur[seat] || null,
      queue: (state.queues[seat] || []).slice(0, T.NEXT_COUNT),
      hold: state.hold[seat] || null,
      holdUsed: !!state.holdUsed[seat]
    };
  }

  buildSharedSnapshot(state) {
    const playing = state.phase !== PHASE.WAITING;
    const host = hostInfo(state);
    return {
      playing,
      now: Date.now(),
      seats: this.seatSnapshot(state),
      players: this.getPlayerList(state),
      host,
      mini1: playing ? this.sideSnapshot(state, 1, false) : null,
      mini2: playing ? this.sideSnapshot(state, 2, false) : null,
      full1: null,
      full2: null
    };
  }

  snapshotFor(state, seat, shared = null) {
    const me = (seat === 1 || seat === 2) ? seat : 0;
    const foe = me === 1 ? 2 : (me === 2 ? 1 : 0);
    const playing = shared ? shared.playing : (state.phase !== PHASE.WAITING);
    const now = shared ? shared.now : Date.now();
    const host = shared ? shared.host : hostInfo(state);
    let meSide = null;
    if (me && playing) {
      if (shared) {
        const k = me === 1 ? "full1" : "full2";
        if (!shared[k]) shared[k] = this.sideSnapshot(state, me, true);
        meSide = shared[k];
      } else {
        meSide = this.sideSnapshot(state, me, true);
      }
    }
    const foeSide = foe && playing
      ? (shared ? (foe === 1 ? shared.mini1 : shared.mini2) : this.sideSnapshot(state, foe, false))
      : null;
    const both = (!me && playing)
      ? (shared ? { 1: shared.mini1, 2: shared.mini2 } : { 1: this.sideSnapshot(state, 1, false), 2: this.sideSnapshot(state, 2, false) })
      : null;
    return {
      type: "state",
      phase: state.phase,
      seat: me,
      gameId: state.eventGameId || "",
      startedAt: state.startedAt || 0,
      finishedAt: state.finishedAt || 0,
      actSeq: me ? this.seatActSeq(state, me) : 0,
      winner: state.winner || 0,
      reason: state.reason || "",
      rematchBy: state.rematchBy || 0,
      matchLeftMs: state.matchAt ? Math.max(0, state.matchAt - now) : 0,
      seats: shared ? shared.seats : this.seatSnapshot(state),
      players: shared ? shared.players : this.getPlayerList(state),
      host,
      ...host,
      rules: state.rules || this.defaultRules(),
      customRules: this.isCustomRules(state),
      sessionBoard: this.sessionBoardList(state),
      me: meSide,
      foe: foeSide,
      // 观战者：两边都给摘要（能看到双方盘面进度，但拿不到完整 40×10 矩阵）
      both
    };
  }

  sendStateTo(ws, state, shared = null) {
    const a = ws.deserializeAttachment();
    const seat = a ? a.player : 0;
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat, shared))); } catch (e) { /* 已断 */ }
  }

  _sendAllSnapshots(state) {
    const shared = this.buildSharedSnapshot(state);
    let spectatorJson = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const seat = a ? a.player : 0;
      if (seat !== 1 && seat !== 2) {
        if (spectatorJson === null) spectatorJson = JSON.stringify(this.snapshotFor(state, 0, shared));
        try { ws.send(spectatorJson); } catch (e) { /* 已断 */ }
      } else {
        try { ws.send(JSON.stringify(this.snapshotFor(state, seat, shared))); } catch (e) { /* 已断 */ }
      }
    }
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    this._sendAllSnapshots(state);
    await this.syncRoomRow(state);
  }

  // 对局中：自己收完整盘面、对手收摘要；观战者收两边摘要（循环外预计算，避免 O(N^2)）
  async broadcastBoards(stateArg) {
    const state = stateArg || (await this.getState());
    const now = Date.now();
    const force = now - (state.lastFoeSyncAt || 0) >= FOE_SYNC_MS;
    this._sendAllSnapshots(state);
    if (force) state.lastFoeSyncAt = now;
  }
}
