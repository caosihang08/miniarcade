// MiniArcade 第九款：12 人联机贪吃蛇（snake）
//
// 架构要点（任务书 8.2 / 8.3）：
//  - **不用 setTimeout**：DO 用了 hibernation WebSocket，tick 靠「惰性推进 advanceTo + alarm 自驱」。
//    advanceTo 幂等、只依赖时间差；DO 休眠太久时**放弃补算并重置时间基准**（clamp 5 帧），语义上等于「暂停」。
//  - **带宽**：每帧只发「头部坐标 + 长度 + 状态」+ 食物增删 + 死亡蛇身体；蛇身由客户端维护。
//    12 人满房单帧序列化必须 ≤ 2KB（测试断言）。观战者每 3 帧收一次。
//  - **不接胜率**（12 人大乱斗没有两方胜率），改为实时排名侧栏；**不接完整复盘**（只存结算面板数据）。
//  - 死亡即出局转观战；最后存活者胜；同一帧全死按「存活帧数 → 最终长度」排名。
import { RoomCore } from "./room-core.js";
import {
  snakeDeltas, gamesPlayed, clampRating, BASE_RATING,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, dayKey, weekStartKey, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import {
  isBotPid, botLevelAt, BotScheduler, firstBotSeat, othersAllBots,
  botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";
import * as S from "./snake-rules.js";

const SEATS = Array.from({ length: S.MAX_SEATS }, (_, i) => i + 1);
const MAX_PLAYERS = S.MAX_SEATS;
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };
const DIR_MAX_PER_TICK = 2;         // dir 每帧最多 2 条
const BOOST_MAX_PER_SEC = 4;        // boost 每秒最多 4 条
const RANK_EVERY_TICKS = 10;        // 每 10 帧推一次实时排名
const SPECTATE_EVERY = 3;           // 观战者每 3 帧收一次

export class SnakeRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "snake", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultRules() {
    return { matchMinutes: 5 };
  }

  validateRules(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    const m = Number(r.matchMinutes);
    const matchMinutes = (m === 2 || m === 3 || m === 5) ? m : 5;
    return { rules: { matchMinutes }, customRules: matchMinutes !== 5 };
  }

  // 复用 RoomCore.runExclusive，所有入口共享同一条房间串行链

  defaultState() {
    return {
      ...super.defaultState(),
      rules: this.defaultRules(),
      phase: PHASE.WAITING,
      game: null,          // 规则引擎状态（snakes / food / tick …）
      lastTickAt: 0,
      frameSentTick: -1,   // 已广播到客户端的 tick（同一 tick 不重复发帧）
      droppedTicks: 0,
      startedAt: 0, playAt: 0, matchAt: 0, finishedAt: 0,
      winner: 0, reason: "", settledAt: 0, rematchBy: 0,
      practice: false,     // 1 人练习局：不写战绩、不计 Elo、不记周赛
      maxLen: {}, kills: {}, gold: {}, frames: {}
    };
  }

  // ===== 状态读写的内存缓存 + 落盘节流 =====
  // 贪吃蛇的 state 里塞着 12 条蛇的完整身体，是全站最大的 DO 状态之一。
  // 读：开局后走内存，不再每次读存储；写：最多 5 次/秒（< 200ms 跳过）。
  clearCache() {
    this.stopFastTick();
    super.clearCache();
    this._snakeState = null;
    this._persistAt = 0;
    this._pendingFoodAdded = null;
    this._pendingFoodRemoved = null;
  }

  stopFastTick() {
    if (this._fastTickTimer) {
      clearTimeout(this._fastTickTimer);
      this._fastTickTimer = null;
    }
  }

  // 有活跃连接时用内存态自校正 setTimeout 驱动 66ms 节拍，彻底避开 DO Alarm 的 20–150ms 调度抖动；
  // 无人连接或非对局阶段立刻停掉，保证空闲房间照常零成本休眠。
  armFastTick(state, force = false) {
    if (state.phase !== PHASE.PLAYING || !state.game) {
      this.stopFastTick();
      return false;
    }
    if (!this.ctx.getWebSockets().length) {
      this.stopFastTick();
      return false;
    }
    if (this._fastTickTimer) {
      if (!force) return true;
      clearTimeout(this._fastTickTimer);
      this._fastTickTimer = null;
    }
    const now = Date.now();
    const base = Math.max(state.playAt || 0, state.lastTickAt || now);
    const delay = Math.max(1, base + S.TICK_MS - now);
    this._fastTickTimer = setTimeout(() => {
      this._fastTickTimer = null;
      this.runExclusive(() => this.onTickTimer()).catch(() => {});
    }, delay);
    return true;
  }

  async getState() {
    if (this._snakeState) return this._snakeState;
    const st = await super.getState();
    this._snakeState = st;
    return st;
  }

  async setState(state) {
    this._snakeState = state;
    await super.setState(state);
  }

  persistSoon(state) {
    this._snakeState = state;
    const now = Date.now();
    if (now - (this._persistAt || 0) < 200) return Promise.resolve();
    this._persistAt = now;
    return super.setState(state);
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
    // 重连：先补算休眠期间的时间，再发快照（任务书 5.2 第 3 点）
    if (state.phase === PHASE.PLAYING) {
      this.advanceTo(state, Date.now());
      await this.setState(state);
    }
    server.send(JSON.stringify({
      ...this.snapshotFor(state, player),
      type: "welcome",
      player,
      roomId: state.roomId
    }));
    // 完整快照：全量食物 + 每条蛇的完整身体（重连要能恢复）
    if (state.phase !== PHASE.WAITING && state.game) {
      const full = S.snapshot(state.game, { food: true });
      const bodies = {};
      for (const id of Object.keys(state.game.snakes)) {
        const sn = state.game.snakes[id];
        if (sn) bodies[id] = sn.body;
      }
      try { server.send(JSON.stringify({ type: "snake_full", t: state.game.tick, s: full.s, f: full.f, bodies })); } catch (e) { /* 已断 */ }
    }
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    await this.broadcastState(state);
  }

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
      case "dir": await this.handleDir(ws, a, state, data); break;
      case "boost": await this.handleBoost(ws, a, state, data); break;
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

  async onTimer(t) {
    if (!t || !t.kind) return;
    await this.runExclusive(() => {
      if (t.kind === "tick") return this.onTickTimer();
      if (t.kind === "match") return this.onMatchTimeout();
      if (t.kind === "bot") return this.runBotTurn();
      if (t.kind === "rematch") return this.autoAgreeRematch(t.payload);
      if (t.kind === "settle") return this.retrySettle();
    });
  }

  // ===== 开局 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "对局已经开始了");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "至少两人（含电脑）才能开始");
    await this.beginGame(state);
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    // 准备期里客户端就要把蛇摆出来：先发一次全量身体（之后只发头部增量）
    this.broadcastFull(state);
    this.broadcast({ type: "system", text: "对局开始：吃到食物变长，把对手挤死，最后存活者获胜" });
    botGreeting(this, state);
    await this.kickBotIfTurn(state);
  }

  async beginGame(state) {
    this.beginEventStream(state);
    state.phase = PHASE.PLAYING;
    const now = Date.now();
    state.startedAt = now;
    // 准备期：蛇已经摆好，但 tick 从 playAt 才开始。让玩家先看清自己的蛇再动。
    state.playAt = now + S.PREP_MS;
    const matchMs = ((state.rules && Number(state.rules.matchMinutes)) ? Number(state.rules.matchMinutes) * 60 * 1000 : S.MATCH_MS);
    state.matchAt = state.playAt + matchMs;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.rematchBy = 0;
    state.droppedTicks = 0;
    const seated = this.seatedSeats(state);
    state.roster = {};
    for (const n of seated) {
      const s = state.seats[String(n)];
      state.roster[String(n)] = s ? { pid: s.pid, uid: s.uid || "", name: s.name || "玩家", isBot: this.isBotSeat(state, n), botLevel: botLevelAt(state, n) || "" } : null;
    }
    this._pendingFoodAdded = new Map();
    this._pendingFoodRemoved = new Set();
    state.practice = seated.filter((n) => !this.isBotSeat(state, n)).length < 2;
    state.game = S.newState();
    S.initMatch(state.game, seated, state.playAt);
    state.lastTickAt = state.playAt;
    state.frameSentTick = -1;
    state.maxLen = {};
    state.kills = {};
    state.gold = {};
    state.frames = {};
    for (const n of seated) {
      state.maxLen[String(n)] = S.START_LEN;
      state.kills[String(n)] = 0;
      state.gold[String(n)] = 0;
      state.frames[String(n)] = 0;
    }
    this.emitGameEvent(state, "start", 0, { seats: seated, practice: state.practice });
    // **必须 await**：queueTimer 是「读列表 → 写列表」，两个定时器并发会互相覆盖，
    // tick 被 match 挤掉就整局不推进（本地实测过这个坑）
    if (this.armFastTick(state, true)) {
      await this.queueTimer("tick", state.playAt + S.TICK_MS + 1500);
    } else {
      await this.queueTimer("tick", state.playAt + S.TICK_MS);
    }
    await this.queueTimer("match", state.matchAt);
  }

  // ===== 惰性推进：幂等、只依赖时间差；DO 休眠太久就放弃补算并重置时间基准 =====
  advanceTo(state, now) {
    if (state.phase !== PHASE.PLAYING || !state.game) return false;
    const elapsed = now - (state.lastTickAt || now);
    let steps = Math.floor(elapsed / S.TICK_MS);
    if (steps <= 0) return false;
    if (steps > S.MAX_CATCHUP) {
      state.droppedTicks = (state.droppedTicks || 0) + (steps - S.MAX_CATCHUP);
      state.lastTickAt = now;      // 放弃补算：没人操作时蛇本来就不该「瞬移」
      return false;
    }
    let changed = false;
    let stepped = 0;
    for (let i = 0; i < steps; i++) {
      state.lastTickAt += S.TICK_MS;
      const before = new Map();
      for (const f of state.game.food) before.set(f.y * S.COLS + f.x, f.kind || 0);
      const r = S.step(state.game, state.lastTickAt);
      if (!r.changed) break;
      changed = true;
      stepped += 1;
      this.afterStep(state, r, before);
      if (state.game.over) break;
    }
    if (stepped > 1) this._needFullSync = true;
    return changed;
  }

  // 一帧之后：T0 事件 / 成就 / 死亡广播 / 终局
  afterStep(state, r, foodBefore) {
    const g = state.game;
    for (const a of r.ate) {
      const seat = a.id;
      const sn = g.snakes[String(seat)];
      if (!sn) continue;
      if (a.kind) {
        state.gold[String(seat)] = (state.gold[String(seat)] || 0) + 1;
        this.emitGameEvent(state, "snake_gold", seat, { seat, len: sn.len, ply: g.tick });
        if (state.gold[String(seat)] >= 5) this.unlockForSeat(state, seat, ["snake_gold5"]);
      }
      // 普通食物不再逐颗写 D1 game_events（单局 300-600 次写放大且无下游消费），仅统计长度与金果成就
      if (sn.len > (state.maxLen[String(seat)] || 0)) state.maxLen[String(seat)] = sn.len;
      if (sn.len >= 20) this.unlockForSeat(state, seat, ["snake_len20"]);
    }
    for (const d of r.deaths) {
      const sn = g.snakes[String(d.id)];
      if (sn) {
        state.maxLen[String(d.id)] = Math.max(state.maxLen[String(d.id)] || 0, sn.maxLen || sn.len);
        state.kills[String(d.id)] = sn.kills || 0;
        state.frames[String(d.id)] = sn.frames || 0;
      }
      this.emitGameEvent(state, "snake_dead", d.id, {
        seat: d.id, killer: d.killer, len: sn ? sn.len : 0, ply: g.tick
      });
      this.broadcast({ type: "dead", id: d.id, killer: d.killer });
    }
    // 食物增删（用整数键 y*COLS+x 零字符串分配，并累积到下一次广播）
    const after = new Map();
    for (const f of g.food) after.set(f.y * S.COLS + f.x, f.kind || 0);
    if (!this._pendingFoodAdded) this._pendingFoodAdded = new Map();
    if (!this._pendingFoodRemoved) this._pendingFoodRemoved = new Set();
    for (const [k, kind] of after.entries()) {
      if (!foodBefore.has(k) || foodBefore.get(k) !== kind) {
        this._pendingFoodAdded.set(k, kind);
        this._pendingFoodRemoved.delete(k);
      }
    }
    for (const k of foodBefore.keys()) {
      if (!after.has(k)) {
        this._pendingFoodAdded.delete(k);
        this._pendingFoodRemoved.add(k);
      }
    }
    if (g.over) {
      state.winner = (g.ranking[0] && g.ranking[0].id) || 0;
      state.reason = "last";
      this.finishSync(state, state.winner, "last");
    }
  }

  // ===== 广播一帧 =====
  // 全量身体：开始新一局 / 重连时用。之后每帧只发头部增量，身体由客户端自己还原。
  broadcastFull(state) {
    if (!state.game) return;
    const full = S.snapshot(state.game, { food: true });
    const bodies = {};
    for (const id of Object.keys(state.game.snakes)) {
      const sn = state.game.snakes[id];
      if (sn) bodies[id] = sn.body;
    }
    const data = JSON.stringify({ type: "snake_full", t: state.game.tick, s: full.s, f: full.f, bodies });
    state.frameSentTick = state.game.tick;
    this._pendingFoodAdded = new Map();
    this._pendingFoodRemoved = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(data); } catch (e) { /* 已断 */ }
    }
  }

  broadcastFrame(state) {
    const g = state.game;
    if (!g) return;
    // 同一个 tick 只广播一次。转向 / 加速会在两次 tick 之间触发 afterAction，
    // 同一 tick 重复发帧对客户端毫无用处（旧帧会被直接丢弃），
    // 但服务端要为 12 个连接各序列化发送一遍 —— 人越多越亏。
    if (state.frameSentTick === g.tick) return;
    // 罕见的多帧补算（steps > 1）：直接发全量蛇身，防止客户端缺中间拐点画斜线穿身
    if (this._needFullSync) {
      this._needFullSync = false;
      this.broadcastFull(state);
      return;
    }
    state.frameSentTick = g.tick;
    const addedMap = this._pendingFoodAdded || new Map();
    const removedSet = this._pendingFoodRemoved || new Set();
    const deaths = [];
    for (const id of Object.keys(g.snakes)) {
      const sn = g.snakes[id];
      if (sn && !sn.alive && !state.deathSent?.[id]) {
        deaths.push({ id: sn.id, body: sn.body });
        state.deathSent = state.deathSent || {};
        state.deathSent[id] = true;
      }
    }
    const snap = S.snapshot(g, { deaths });
    const msg = { type: "snake", t: snap.t, s: snap.s };
    if (addedMap.size) msg.fa = [...addedMap.entries()].map(([k, kind]) => [k % S.COLS, Math.floor(k / S.COLS), kind]);
    if (removedSet.size) msg.fr = [...removedSet].map((k) => [k % S.COLS, Math.floor(k / S.COLS)]);
    if (snap.d) msg.d = snap.d;
    this._pendingFoodAdded = new Map();
    this._pendingFoodRemoved = new Set();
    const data = JSON.stringify(msg);
    const spectatorOk = g.tick % SPECTATE_EVERY === 0;
    let spectatorData = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a) continue;
      if (a.player === 0) {
        if (!spectatorOk) continue;      // 观战者降频
        // 观战者每 SPECTATE_EVERY 帧收一次：下发当前全量食物 + 完整蛇身，避免隔帧转向出现斜线断层
        if (!spectatorData) {
          const bodies = {};
          for (const id of Object.keys(g.snakes)) {
            const sn = g.snakes[id];
            if (sn && sn.alive) bodies[id] = sn.body;
          }
          const specMsg = { type: "snake", t: snap.t, s: snap.s, f: S.snapshot(g, { food: true }).f, bodies };
          if (snap.d) specMsg.d = snap.d;
          spectatorData = JSON.stringify(specMsg);
        }
        try { ws.send(spectatorData); } catch (e) { /* 已断 */ }
        continue;
      }
      try { ws.send(data); } catch (e) { /* 已断 */ }
    }
    if (g.tick % RANK_EVERY_TICKS === 0) {
      const rank = S.rankOf(g, 0).slice(0, 12);
      this.broadcast({ type: "rank", list: rank.map((r) => [r.id, r.rank, r.len, r.alive ? 1 : 0]) });
    }
  }

  // ===== 操作消息 =====
  async handleDir(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (!seat) return this.err(ws, "只有对局玩家可以转向");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    if (!this.takeDirQuota(a, ws)) return;
    const now = Date.now();
    this.advanceTo(state, now);
    const sn = state.game && state.game.snakes[String(seat)];
    if (!sn || !sn.alive) return;
    const dir = Number(data && data.d);
    if (!Number.isInteger(dir) || dir < 0 || dir > 3) return;
    const last = sn.queue.length ? sn.queue[sn.queue.length - 1] : sn.dir;
    if (S.opposite(last) === dir) return this.err(ws, "不能直接掉头");
    if (!S.queueTurn(sn, dir)) return;
    await this.afterAction(state);
  }

  async handleBoost(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (!seat) return this.err(ws, "只有对局玩家可以加速");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    const on = !!(data && data.on);
    // 松开加速（on=false）豁免限频，避免连按/键盘重复触发限频后卡死在加速状态
    if (on && !this.takeBoostQuota(a, ws)) return;
    const now = Date.now();
    this.advanceTo(state, now);
    const sn = state.game && state.game.snakes[String(seat)];
    if (!sn || !sn.alive) return;
    const ok = S.setBoost(sn, on);
    if (!ok && on) return this.err(ws, "长度太短，不能加速");
    await this.afterAction(state);
  }

  // ===== 退出本局（自杀出局，留在房内观战；若仅剩 <=1 人存活则直接终局）=====
  async handleResign(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    const seat = a.player;
    if (!seat) return this.err(ws, "观战者不能退出本局");
    if (this.isBotSeat(state, seat)) return this.err(ws, "电脑的回合由服务端处理");
    const now = Date.now();
    this.advanceTo(state, now);
    if (state.phase !== PHASE.PLAYING || !state.game) return;
    const sn = state.game.snakes[String(seat)];
    if (!sn || !sn.alive) return this.err(ws, "你已经出局了");
    sn.alive = false;
    sn.boost = false;
    sn.queue = [];
    if (!this._pendingFoodAdded) this._pendingFoodAdded = new Map();
    const existingFood = new Set((state.game.food || []).map((f) => f.y * S.COLS + f.x));
    for (const [x, y] of sn.body || []) {
      const k = y * S.COLS + x;
      if (S.inBounds(x, y) && !existingFood.has(k)) {
        existingFood.add(k);
        state.game.food.push({ x, y, kind: 0, bornAt: now });
        this._pendingFoodAdded.set(k, 0);
      }
    }
    state.maxLen[String(seat)] = Math.max(state.maxLen[String(seat)] || 0, sn.maxLen || sn.len);
    state.frames[String(seat)] = sn.frames || 0;
    this.emitGameEvent(state, "snake_dead", seat, { seat, killer: 0, resign: true, ply: state.game.tick });
    this.broadcast({ type: "dead", id: seat, killer: 0 });
    const aliveList = Object.values(state.game.snakes).filter((s) => s && s.alive);
    if (aliveList.length <= 1) {
      state.game.over = true;
      state.game.ranking = S.rankOf(state.game, aliveList.length === 1 ? aliveList[0].id : 0);
      state.winner = (state.game.ranking[0] && state.game.ranking[0].id) || 0;
      state.reason = "last";
      this.finishSync(state, state.winner, "last");
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    // 发 snake_full 同步最新存活蛇与尸体食物（常规 snake 帧若 tick 未变会被客户端 data.t <= lastTick 丢弃）
    this.broadcastFull(state);
    await this.persistSoon(state);
  }

  // dir 每帧最多 2 条
  takeDirQuota(a, ws) {
    const now = Date.now();
    const win = a.dirWindowStart || 0;
    let count = a.dirCount || 0;
    if (!win || now - win > S.TICK_MS) { ws.serializeAttachment({ ...a, dirWindowStart: now, dirCount: 1 }); return true; }
    if (count >= DIR_MAX_PER_TICK) { this.dirRejected = (this.dirRejected || 0) + 1; return false; }
    ws.serializeAttachment({ ...a, dirWindowStart: win, dirCount: count + 1 });
    return true;
  }

  // boost 每秒最多 4 条
  takeBoostQuota(a, ws) {
    const now = Date.now();
    const win = a.boostWindowStart || 0;
    let count = a.boostCount || 0;
    if (!win || now - win > 1000) { ws.serializeAttachment({ ...a, boostWindowStart: now, boostCount: 1 }); return true; }
    if (count >= BOOST_MAX_PER_SEC) { this.boostRejected = (this.boostRejected || 0) + 1; return false; }
    ws.serializeAttachment({ ...a, boostWindowStart: win, boostCount: count + 1 });
    return true;
  }

  // ===== tick 自驱 =====
  async onTickTimer() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING) {
      this.stopFastTick();
      return;
    }
    const now = Date.now();
    const changed = this.advanceTo(state, now);
    if (state.phase === PHASE.PLAYING) {
      // 先广播再落盘：绕过 Cloudflare DO Output Gate，零存储等待推送 WS 帧
      if (changed) this.broadcastFrame(state);
      await this.persistSoon(state);
      if (!this.hasTimer("bot")) await this.kickBotIfTurn(state);
      const nextAt = Math.max(state.playAt || 0, state.lastTickAt || Date.now()) + S.TICK_MS;
      if (this.armFastTick(state, true)) {
        // DO alarm 仅作 1.5s 休眠/故障兜底，消除每 66ms 一次的 Alarm 调度抖动
        await this.queueTimer("tick", Math.max(nextAt, Date.now()) + 1500);
      } else {
        await this.queueTimer("tick", Math.max(nextAt, Date.now() + 1));
      }
    } else {
      this.stopFastTick();
      await this.broadcastState(state);
      await this.setState(state);
    }
  }

  async onMatchTimeout() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !state.game) return;
    S.finishByTime(state.game);
    state.winner = (state.game.ranking[0] && state.game.ranking[0].id) || 0;
    state.reason = "time";
    this.finishSync(state, state.winner, "time");
    await this.setState(state);
    await this.broadcastState(state);
  }

  // ===== 电脑 =====
  async kickBotIfTurn(state) {
    if (state.phase !== PHASE.PLAYING || !state.game) return;
    let any = false;
    for (const n of this.seatedSeats(state)) {
      if (!this.isBotSeat(state, n)) continue;
      const sn = state.game.snakes[String(n)];
      if (sn && sn.alive) { any = true; break; }
    }
    if (any) {
      const delay = Math.max(120, (state.playAt || 0) - Date.now());
      await this.bot.schedule(delay);
    }
  }

  async runBotTurn() {
    const state = await this.getState();
    if (state.phase !== PHASE.PLAYING || !state.game) return;
    const now = Date.now();
    if (now < (state.playAt || 0)) {
      await this.kickBotIfTurn(state);
      return;
    }
    const changed = this.advanceTo(state, now);
    if (state.phase !== PHASE.PLAYING) { await this.setState(state); await this.broadcastState(state); return; }
    let any = false;
    const blocked = S.buildBlocked(state.game);   // 本回合所有电脑共用一份障碍集合
    for (const n of this.seatedSeats(state)) {
      if (!this.isBotSeat(state, n)) continue;
      const sn = state.game.snakes[String(n)];
      if (!sn || !sn.alive) continue;
      const level = botLevelAt(state, n) || "normal";
      const d = S.botDir(state.game, sn, level, blocked);
      if (d !== sn.dir) S.queueTurn(sn, d);
      any = true;
    }
    if (changed) this.broadcastFrame(state);
    await this.persistSoon(state);
    if (any) await this.kickBotIfTurn(state);
  }

  // ===== 有人离席 =====
  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const gone = this.seatedSeats(state).length;
    if (gone >= 2) return false;
    this.finishSync(state, 0, "abort");
    return true;
  }

  async leaveDuringPlay(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return false;
    if (a.player && state.game && state.game.snakes[String(a.player)]) {
      const sn = state.game.snakes[String(a.player)];
      if (sn.alive) {
        sn.alive = false;                     // 离席即出局，身体转为食物
        sn.boost = false;
        sn.queue = [];
        const now = Date.now();
        if (!this._pendingFoodAdded) this._pendingFoodAdded = new Map();
        const existingFood = new Set((state.game.food || []).map((f) => f.y * S.COLS + f.x));
        for (const [x, y] of sn.body || []) {
          const k = y * S.COLS + x;
          if (S.inBounds(x, y) && !existingFood.has(k)) {
            existingFood.add(k);
            state.game.food.push({ x, y, kind: 0, bornAt: now });
            this._pendingFoodAdded.set(k, 0);
          }
        }
        this.broadcast({ type: "dead", id: a.player, killer: 0 });
      }
      state.maxLen[String(a.player)] = Math.max(state.maxLen[String(a.player)] || 0, sn.maxLen || sn.len);
      state.frames[String(a.player)] = sn.frames || 0;
      this.emitGameEvent(state, "snake_dead", a.player, { seat: a.player, killer: 0, leave: true, ply: state.game.tick });
    }
    const still = Object.values(state.game.snakes).filter((s) => s && s.alive).length;
    if (still <= 1) {
      state.game.over = true;
      state.game.ranking = S.rankOf(state.game, still === 1 ? Object.values(state.game.snakes).find((s) => s && s.alive).id : 0);
      state.winner = (state.game.ranking[0] && state.game.ranking[0].id) || 0;
      state.reason = "last";
      this.finishSync(state, state.winner, "last");
      await this.setState(state);
      await this.clearLive(state);
      return true;
    }
    await this.setState(state);
    return false;
  }

  // ===== 重开 =====
  async handleRematch(ws, a, state) {
    if (a.player === 0) return this.err(ws, "只有对局玩家可以发起再来一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "这一局还没结束");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    if (state.rematchBy === a.player) return this.err(ws, "已经发出邀请了，等对方回应");
    if (state.rematchBy) return this.err(ws, "已经有人发起了，等对方回应");
    // 上一局的电脑在结算时已被销毁（destroyBotsAfterSettle）。
    // 这时看 seats 里有没有电脑一定是「没有」，1 人 + 电脑的房间请求重开后
    // 就永远等不到自动同意 —— 必须看房间偏好里留着的电脑位（othersAllBots），
    // 真正把电脑补回来是在 applyRestart 里。
    const botWillAgree = othersAllBots(state, a.player);
    if (this.seatedSeats(state).length < 2 && !botWillAgree) {
      return this.err(ws, "没有其他玩家，无法再来一局");
    }
    state.rematchBy = a.player;
    await this.setState(state);
    this.broadcast({ type: "rematchRequest", by: a.player, name: a.name, bot: botWillAgree });
    this.broadcast({ type: "system", text: `${a.name} 想再来一局` });
    if (botWillAgree) {
      await this.queueTimer("rematch", Date.now() + 750, { a: { player: a.player, pid: a.pid } });
    }
  }

  async handleRematchAccept(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能代玩家同意");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "这一局还没结束");
    if (!state.rematchBy || state.rematchBy === a.player) return this.err(ws, "没有需要你回应的邀请");
    if (!this.isSeatOwner(state, a.player, a.pid)) return this.err(ws, "座位已失效");
    await this.cancelTimer("rematch");
    if (!(await this.applyRestart(state))) return;
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRematchDecline(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能代玩家拒绝");
    if (!state.rematchBy || state.rematchBy === a.player) return this.err(ws, "没有需要你回应的邀请");
    state.rematchBy = 0;
    await this.cancelTimer("rematch");
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", by: a.player });
    this.broadcast({ type: "system", text: `${a.name} 拒绝了再来一局` });
  }

  async applyRestart(state) {
    if (state.phase !== PHASE.FINISHED) return false;
    const by = state.rematchBy;
    const prevGameId = state.eventGameId || "";
    this.reseatBotsForNewGame(state);
    if (this.seatedSeats(state).length < 2) return false;
    state.deathSent = {};
    await this.beginGame(state);
    this.emitGameEvent(state, "rematch", by, { by, prevGameId });
    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcastFull(state);
    botGreeting(this, state);
    await this.kickBotIfTurn(state);
    return true;
  }

  async autoAgreeRematch(p) {
    if (!p || !p.a) return;
    const st = await this.getState();
    if (st.phase !== PHASE.FINISHED || st.rematchBy !== p.a.player) return;
    if (!this.isSeatOwner(st, p.a.player, p.a.pid)) {
      // 发起者已经离席：清掉邀请，别让其他人一直看到「有人想再来一局」
      st.rematchBy = 0;
      await this.setState(st);
      this.broadcast({ type: "rematchDeclined", by: p.a.player });
      return;
    }
    if (!othersAllBots(st, p.a.player)) return;
    if (!(await this.applyRestart(st))) return;
    const botSeat = firstBotSeat(st, p.a.player);
    if (botSeat) botRematchLine(this, st, botSeat);
  }

  // ===== 终局 =====
  finishSync(state, winner, reason) {
    if (state.phase !== PHASE.PLAYING) return;
    state.phase = PHASE.FINISHED;
    state.winner = winner;
    state.reason = reason;
    state.finishedAt = Date.now();
    this.ctx.waitUntil(this.runExclusive(() => this.afterFinish(state)));
  }

  async afterFinish(state) {
    try {
      await this.cancelTimer("tick");
      await this.cancelTimer("bot");
      await this.cancelTimer("match");
      const st = await this.getState();
      if (st.phase === PHASE.FINISHED && st.finishedAt === state.finishedAt) await this.setState(state);
      await this.settle(st.phase === PHASE.FINISHED ? st : state);
    } catch (e) {
      console.error("[snake] 终局处理失败", (e && e.message) || e);
    }
  }

  async settle(state) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    try {
      await this.settleResult(state);
    } catch (e) {
      console.error("[snake] 结算失败，排重试", (e && e.message) || e);
      await this.queueTimer("settle", Date.now() + 3000);
      return;
    }
    const fresh = await this.getState();
    const cur = fresh.phase === PHASE.FINISHED ? fresh : state;
    await this.broadcastState(cur);
    this.broadcast({
      type: "over",
      gameId: cur.eventGameId || "",
      ranking: cur.game ? S.rankOf(cur.game, 0) : [],
      winner: cur.winner, reason: cur.reason, practice: !!cur.practice
    });
    await this.destroyBotsAfterSettle(cur);
  }

  async retrySettle() {
    const state = await this.getState();
    if (state.phase !== PHASE.FINISHED) return;
    state.settledAt = 0;
    await this.settle(state);
  }

  async settleResult(state) {
    const ranking = state.game ? S.rankOf(state.game, 0) : [];
    const winner = state.winner;
    const aborted = state.reason === "abort";
    botFinishLine(this, state, winner);

    // T0 终局事件
    if (aborted) {
      this.emitGameEvent(state, "draw", 0, { reason: state.reason });
    } else {
      this.emitGameEvent(state, "snake_win", winner, { winner, ranking: ranking.slice(0, 3), reason: state.reason });
      this.emitGameEvent(state, "win", winner, { winner, reason: state.reason });
    }

    const seatOf = (n) => state.seats[String(n)] || (state.roster && state.roster[String(n)]) || null;
    const db = this.env.DB;
    if (db) {
      const now = Date.now();
      const humans = SEATS.map((n) => seatOf(n))
        .filter((s) => s && s.pid && !isBotPid(s.pid));
      if (humans.length) {
        await this.clearLive(state);
        // 1 人练习局：不写战绩、不计 Elo、不记周赛（防一个人刷分）
        if (state.practice || this.isCustomRules(state)) {
          this.broadcast({ type: "system", text: state.practice ? "练习局：不计积分、不写战绩" : "自定义房规对局：本局不计入排位积分" });
        } else {
          const rows = {};
          try {
            const ids = humans.map((s) => s.pid);
            const ph = ids.map(() => "?").join(",");
            const { results } = await db.prepare(
              `SELECT user_id, rating, wins, losses, draws, bot_day, bot_gain FROM game_stats
                WHERE game = 'snake' AND user_id IN (${ph})`
            ).bind(...ids).all();
            for (const r of results || []) rows[r.user_id] = r;
          } catch (e) { /* 读失败按初始分算 */ }

          const side = ranking.map((r) => {
            const s = seatOf(r.id);
            const bot = !!(s && (s.isBot || (s.pid && isBotPid(s.pid))));
            const row = (!bot && s && rows[s.pid]) || null;
            return {
              num: r.id, s, bot, rank: r.rank,
              rating: bot ? botVirtualRating(s?.botLevel || botLevelAt(state, r.id)) : (row ? (row.rating ?? BASE_RATING) : BASE_RATING),
              games: bot ? BOT_VIRTUAL_GAMES : (row ? gamesPlayed(row) : 0),
              botDay: row ? (row.bot_day || "") : "",
              botGain: row ? (row.bot_gain || 0) : 0
            };
          });
          const rawDeltas = aborted ? side.map(() => 0) : snakeDeltas({ ranks: side.map((p) => p.rank) });
          const settled = aborted
            ? rawDeltas
            : settleWithBots(rawDeltas, side.map((p) => p.bot), humans.length, side.length).applied;
          const applied = {};
          side.forEach((p, i) => { applied[p.num] = settled[i] || 0; });

          const hasBot = side.some((p) => p.bot);
          if (hasBot) {
            const weeklyGain = new Map();
            try {
              const ids = humans.map((s) => s.pid);
              const ph = ids.map(() => "?").join(",");
              const { results } = await db.prepare(
                `SELECT user_id, SUM(gain) AS gain FROM bot_daily_gain
                  WHERE game = 'snake' AND day >= ? AND user_id IN (${ph}) GROUP BY user_id`
              ).bind(weekStartKey(now), ...ids).all();
              for (const r of results || []) weeklyGain.set(r.user_id, Number(r.gain) || 0);
            } catch (e) { /* 读失败按 0 算 */ }
            const today = dayKey(now);
            for (const p of side) {
              if (p.bot || !p.s || !p.s.pid) continue;
              const c = capBotGain(applied[p.num] || 0, today, p.botDay, p.botGain, weeklyGain.get(p.s.pid) || 0);
              applied[p.num] = c.delta;
              p.botDay = c.day;
              p.botGain = c.gain;
            }
          }

          const statements = [];
          for (const p of side) {
            if (p.bot || !p.s || !p.s.pid) continue;
            const d = applied[p.num] || 0;
            const win = !aborted && p.rank === 1 ? 1 : 0;
            const loss = aborted ? 0 : (win ? 0 : 1);
            statements.push(
              db.prepare(
                `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, bot_day, bot_gain, updated_at)
                 VALUES (?, 'snake', ?, ?, ?, 0, ?, ?, ?, ?)
                 ON CONFLICT(user_id, game) DO UPDATE SET
                   name = excluded.name,
                   wins = wins + excluded.wins,
                   losses = losses + excluded.losses,
                   rating = MAX(100, rating + ?),
                   bot_day = CASE WHEN excluded.bot_day != '' THEN excluded.bot_day ELSE game_stats.bot_day END,
                   bot_gain = CASE WHEN excluded.bot_day != '' THEN excluded.bot_gain ELSE game_stats.bot_gain END,
                   updated_at = excluded.updated_at`
              ).bind(p.s.pid, p.s.name, win, loss, clampRating(BASE_RATING + d),
                p.botDay || "", p.botGain || 0, now, d)
            );
            if (hasBot && d > 0) {
              statements.push(
                db.prepare(
                  `INSERT INTO bot_daily_gain (user_id, game, day, gain, updated_at)
                   VALUES (?, 'snake', ?, ?, ?)
                   ON CONFLICT(user_id, game, day) DO UPDATE SET gain = gain + excluded.gain, updated_at = excluded.updated_at`
                ).bind(p.s.pid, dayKey(now), d, now)
              );
            }
          }

          // 对局记录：只存结算面板数据，不做逐帧回放（12 人 × 3000 帧不值得）
          const participants = side.map((p) => (p.s && p.s.pid && !isBotPid(p.s.pid) ? p.s.pid : null)).filter(Boolean);
          const scoreboard = side.map((p) => ({
            seat: p.num, name: (p.s && p.s.name) || "玩家", uid: p.bot ? "" : ((p.s && p.s.uid) || ""),
            isBot: p.bot, rank: p.rank, isWinner: !aborted && p.rank === 1,
            maxLen: state.maxLen[String(p.num)] || 0, kills: state.kills[String(p.num)] || 0,
            delta: p.bot ? 0 : (applied[p.num] || 0)
          }));
          const replay = {
            ranking, maxLen: state.maxLen, kills: state.kills, frames: state.frames,
            durationMs: Math.max(0, (state.finishedAt || now) - (state.startedAt || now)),
            droppedTicks: state.droppedTicks || 0, practice: !!state.practice
          };
          statements.push(
            db.prepare(
              `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                                  black_name, white_name, winner, reason,
                                  move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
               VALUES (?, ?, 'snake', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              state.eventGameId || `${state.roomId}-${now}`,
              state.roomId,
              participants[0] || null,
              participants[1] || null,
              (side[0] && side[0].s && side[0].s.name) || "",
              (side[1] && side[1].s && side[1].s.name) || "",
              winner,
              state.reason || "last",
              state.game ? state.game.tick : 0,
              Math.max(0, (state.finishedAt || now) - (state.startedAt || now)),
              JSON.stringify([]),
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
    }

    // T2 周赛 / T1 成就：在 db.batch 落库之后执行
    if (!aborted && !state.practice) {
      for (const r of ranking) {
        const len = Math.max(state.maxLen[String(r.id)] || 0, r.maxLen || 0);
        if (len > 0) this.noteSeasonScore(state, "maxLen", r.id, len);
      }
    }
    this.judgeSettle(state, ranking.map((r) => ({
      seat: r.id,
      won: !aborted && r.id === winner,
      quickMs: -1,
      deficit: 0,
      extra: [
        ...(!aborted && r.id === winner && ranking.length >= 12 ? ["snake_last"] : [])
      ]
    })));
  }

  // ===== 快照 =====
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

  snapshotFor(state, seat) {
    const me = seat > 0 ? seat : 0;
    return {
      type: "state",
      phase: state.phase,
      seat: me,
      gameId: state.eventGameId || "",
      startedAt: state.startedAt || 0,
      prepLeftMs: state.playAt ? Math.max(0, state.playAt - Date.now()) : 0,
      finishedAt: state.finishedAt || 0,
      tick: state.game ? state.game.tick : 0,
      matchLeftMs: state.matchAt ? Math.max(0, state.matchAt - Date.now()) : 0,
      winner: state.winner || 0,
      reason: state.reason || "",
      practice: !!state.practice,
      rematchBy: state.rematchBy || 0,
      maxLen: state.maxLen || {},
      kills: state.kills || {},
      rules: state.rules || this.defaultRules(),
      customRules: this.isCustomRules(state),
      sessionBoard: this.sessionBoardList(state),
      seats: this.seatSnapshot(state),
      players: this.getPlayerList(state),
      host: hostInfo(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state) {
    const a = ws.deserializeAttachment();
    const seat = a ? a.player : 0;
    try { ws.send(JSON.stringify(this.snapshotFor(state, seat))); } catch (e) { /* 已断 */ }
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    const base = this.snapshotFor(state, 0);
    let spectatorJson = null;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      const seat = a ? a.player : 0;
      if (seat <= 0) {
        if (spectatorJson === null) spectatorJson = JSON.stringify(base);
        try { ws.send(spectatorJson); } catch (e) { /* 已断 */ }
      } else {
        try { ws.send(JSON.stringify({ ...base, seat })); } catch (e) { /* 已断 */ }
      }
    }
    await this.syncRoomRow(state);
  }

  async afterAction(state) {
    if (state.phase === PHASE.FINISHED) {
      this.stopFastTick();
      await this.broadcastState(state);
      await this.setState(state);
      return;
    }
    if (state.phase === PHASE.PLAYING && state.game) {
      this.broadcastFrame(state);
      this.armFastTick(state);
      await this.persistSoon(state);
      if (!this.hasTimer("bot")) await this.kickBotIfTurn(state);
    } else {
      await this.persistSoon(state);
    }
  }
}
