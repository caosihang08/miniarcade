// 房间基础设施：全部游戏房间的 Durable Object 共用（具体清单见 wrangler.jsonc 的 durable_objects.bindings）。
//
// 为什么要抽出来：座位、房主、回收、在局标记、快捷发言这些逻辑原本在三个文件里各写了一份，
// 历史上多次出现"改一处漏一处"（例如 alarm 忘了清过期座位、markLive 忘了过滤电脑）。
// 这里只放**全部 16 个房间 DO 完全一致**的部分；差异一律通过 cfg() 配置或子类钩子表达。
//
// 约束：
//  - Hibernation WebSocket 的回调（fetch / webSocketMessage / webSocketClose / webSocketError / alarm）
//    必须挂在 DO 类的原型链上，继承同样满足要求；子类可以覆盖。
//  - 涉及 D1 的 await 之后，状态可能已被别的消息改过，调用方必须重新 getState() 再改。
import { DurableObject } from "cloudflare:workers";
import { markLive as markLiveDb, clearLive as clearLiveDb, syncRoomRow as syncRoomRowDb } from "./room-db.js";
import { resolveSay, resolveCheer, cheerPromptFor, SAY_MIN_INTERVAL_MS, SAY_MAX_PER_MIN, CHEER_MIN_INTERVAL_MS, CHEER_MAX_PER_MIN } from "./chat.js";
import { isBotPid, botLevelAt, scheduleBotReply, addBot, removeBot, destroyBots, reseatBots } from "./ai-bot.js";
import { initHost, pickEarliest, setHost, saveHost, hostInfo } from "./room-host.js";
import { buildEventRow, writeGameEvent } from "./game-events.js";
import { unlockAchievements, judgeSettle as judgeSettleAchievements, judgeCheer, cheerDailyAllowed } from "./achievements.js";
import { computeAndStoreOdds, pruneOddsAfter } from "./odds.js";
import { addSeasonScore } from "./seasons.js";
import { recordDailyProgress } from "./daily.js";

export class RoomCore extends DurableObject {
  // ===== 子类必须覆盖：房间的静态配置 =====
  // 返回 { game: "gomoku"|"uno"|"ludo"|"go", seats: number[], maxPlayers: number, graceMs: number }
  cfg() {
    throw new Error("RoomCore.cfg() 未实现");
  }

  seatNumbers() {
    return this.cfg().seats;
  }

  // 公共初始状态；子类覆盖时先 super.defaultState() 再追加自己的字段
  defaultState() {
    return {
      phase: "waiting",
      roomId: "",
      seats: Object.fromEntries(this.seatNumbers().map((n) => [String(n), null])),
      hostPid: "",
      hostUid: "",
      hostName: "",
      hostSeen: false,   // 房主是否真的连进来过（没连过就不因为"房主不在"而解散）
      rules: {},         // M4.1 房主自定义房规（由子类校验与消费）
      customRules: false,
      sessionBoard: {}   // M4.2 本房内内存态连胜榜 { pid: { name, uid, wins, streak, bestStreak, rounds } }
    };
  }

  // ===== 房间级串行链：全站 16 个房间 DO 共用，避免 WS 消息 / 断线 / 进房 / alarm 交错覆盖状态 =====
  // 零锁快速心跳：不进 runExclusive、不读存储，0ms 原地回复 pong 供前端测真实 RTT
  tryFastPong(ws, message) {
    if (typeof message !== "string" || !message.includes('"ping"')) return false;
    try {
      const d = JSON.parse(message);
      if (d && d.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", t: Number(d.t) || 0, s: Date.now() }));
        return true;
      }
    } catch (e) { /* 非 ping */ }
    return false;
  }

  runExclusive(fn) {
    const prev = this._roomChain || Promise.resolve();
    const next = prev.catch(() => {}).then(() => fn());
    this._roomChain = next.catch(() => {});
    return next;
  }

  // ===== 状态存取（内存热缓存 + 按需节流落盘，避免每次消息都读/写 DO 存储）=====
  async getState() {
    if (this._stateCache) return this._stateCache;
    const st = (await this.ctx.storage.get("state")) || this.defaultState();
    this._stateCache = st;
    return st;
  }

  async setState(state) {
    this._stateCache = state;
    this._stateDirty = false;
    this._persistAt = Date.now();
    await this.ctx.storage.put("state", state);
  }

  // 高频操作节流落盘：内存态立即可见，存储写最多每 intervalMs 一次（关键节点与断线/回收必刷盘防休眠丢尾写）
  persistSoon(state, intervalMs = 200) {
    this._stateCache = state;
    const now = Date.now();
    if (now - (this._persistAt || 0) < intervalMs) {
      this._stateDirty = true;
      return Promise.resolve();
    }
    this._stateDirty = false;
    this._persistAt = now;
    return this.ctx.storage.put("state", state);
  }

  // ===== T0 事件底座：只加记录，不改任何判定 =====
  // 开局时固定本局事件流的 game_id：结算沿用同一个 id，事件才能与 games 表关联。
  beginEventStream(state) {
    state.eventGameId = `${state.roomId || "room"}-${Date.now()}`;
    state.ach = { deficit: {} };   // T1：本局成就统计，新一局清零（只增字段）
    state.cheerSeat = 0;
    state.cheerSeq = 0;
    return state.eventGameId;
  }

  // 子类覆盖：本局事件的 seq（回合序号）。同一回合可能有多条同类事件，
  // 靠 payload 里的判别字段 + payload_hash 区分，不会被唯一键吞掉。
  eventSeq(state) {
    return Number(state.eventSeq) || 0;
  }

  // 记录一条服务端已判定的事件：写入交给 ctx.waitUntil，不阻塞回合响应；失败只记日志。
  emitGameEvent(state, eventType, actorSeat, payload) {
    try {
      // T4：吃子 / +4 / 进地道 / 五连 / 提子 这类大事件顺带触发观战者的应援按钮（事件源就是 T0）
      this.noteCheerPrompt(state, eventType, actorSeat);
      const seat = state.seats[String(actorSeat)] || null;
      const row = buildEventRow({
        gameId: state.eventGameId,
        roomId: state.roomId,
        game: this.cfg().game,
        seq: this.eventSeq(state),
        actorUserId: seat && seat.pid ? seat.pid : "",
        actorName: seat && seat.name ? seat.name : "",
        eventType,
        payload,
        createdAt: Date.now()
      });
      if (!row) return;
      this.ctx.waitUntil(writeGameEvent(this.env, row));
    } catch (e) {
      console.error("[game-events] 埋点失败", eventType, (e && e.message) || e);
    }
  }

  // ===== T6 实时胜率：只在服务端权威路径触发，只写独立表，不改任何判定 =====
  // 触发：把「局面快照 + 步号」交给胜率模块，任务走 ctx.waitUntil，不阻塞 WS 回包。
  // 同一房间的任务用一条 Promise 链串行：delta 要读上一步的 win_prob，并发会读到旧值。
  noteOdds(state, ply, snapshot) {
    try {
      if (!this.env || !this.env.DB) return;
      const gameId = String(state.eventGameId || "");
      if (!gameId || !snapshot) return;
      const job = {
        game: this.cfg().game,
        gameId,
        roomId: String(state.roomId || ""),
        ply: Math.max(0, Math.trunc(Number(ply) || 0)),
        snapshot
      };
      const prev = this._oddsChain || Promise.resolve();
      const next = prev
        .then(() => this.runOddsJob(job))
        .catch((e) => { console.error("[odds] 任务失败", job.game, job.ply, (e && e.message) || e); });
      this._oddsChain = next;
      this.ctx.waitUntil(next);
    } catch (e) {
      console.error("[odds] 触发失败", (e && e.message) || e);
    }
  }

  // 悔棋时清理被撤回步号之后的胜率行（串行在 _oddsChain 上，保证在最新 noteOdds 之后执行）
  pruneOdds(state, maxPly) {
    try {
      if (!this.env || !this.env.DB) return;
      const gameId = String(state && state.eventGameId || "");
      if (!gameId) return;
      const prev = this._oddsChain || Promise.resolve();
      const next = prev
        .then(() => pruneOddsAfter(this.env, gameId, maxPly))
        .catch((e) => { console.error("[odds] 悔棋清理失败", gameId, (e && e.message) || e); });
      this._oddsChain = next;
      this.ctx.waitUntil(next);
    } catch (e) { /* 清理失败不影响悔棋 */ }
  }

  // 算完写库后广播一条轻量消息：对局页据此实时显示"本步胜率变化"，不需要刷新
  async runOddsJob(job) {
    const res = await computeAndStoreOdds(this.env, job);
    if (!res || !res.seats || !res.seats.length) return;
    this.broadcast({
      type: "odds",
      gameId: res.gameId,
      ply: res.ply,
      method: res.method,
      degraded: !!res.degraded,
      computeMs: Math.round(res.computeMs * 1000) / 1000,
      seats: res.seats
    });
  }

  // ===== T1 成就系统：只在服务端权威路径调用，只写独立表，不改任何判定 =====
  // 本局成就统计（只增字段）：deficit 记录各座位"曾落后多少"，供「逆转胜」判定。
  achStat(state) {
    if (!state.ach || typeof state.ach !== "object") state.ach = { deficit: {} };
    if (!state.ach.deficit) state.ach.deficit = {};
    return state.ach;
  }

  noteDeficit(state, seat, deficit) {
    const d = Number(deficit);
    if (!Number.isFinite(d) || d <= 0) return;
    const ach = this.achStat(state);
    const key = String(seat);
    if (d > (ach.deficit[key] || 0)) ach.deficit[key] = d;
  }

  // 事件点解锁：把这一下已经服务端判定的事实换成成就，写入交给 ctx.waitUntil，不阻塞回合。
  unlockForSeat(state, seat, keys) {
    try {
      const s = state.seats[String(seat)];
      if (!s || !s.pid || isBotPid(s.pid)) return;
      if (!Array.isArray(keys) || !keys.length) return;
      this.ctx.waitUntil(unlockAchievements(this.env, s.pid, keys, state.eventGameId || ""));
    } catch (e) {
      console.error("[achievements] 事件点解锁失败", (e && e.message) || e);
    }
  }

  // ===== M4.1 房主自定义房规底座（子类可覆盖 defaultRules / validateRules）=====
  defaultRules() {
    return {};
  }

  validateRules() {
    return { rules: this.defaultRules(), customRules: false };
  }

  isCustomRules(state) {
    return !!(state && state.customRules);
  }

  async handleSetRules(ws, a, state, data) {
    if (!a || a.pid !== state.hostPid) return this.err(ws, "只有房主可以调整房规");
    if (state.phase === "playing") return this.err(ws, "开局后无法修改房规");
    const res = this.validateRules((data && data.rules) || data || {});
    if (res && res.error) return this.err(ws, res.error);
    state.rules = (res && res.rules) || {};
    state.customRules = !!(res && res.customRules);
    await this.setState(state);
    this.broadcast({
      type: "rulesChanged",
      rules: state.rules,
      customRules: state.customRules
    });
  }

  // ===== M4.2 房内局内战绩与连胜榜（持久化至 DO state，休眠恢复不丢失）=====
  recordSessionBoard(state, players) {
    if (!state.sessionBoard || typeof state.sessionBoard !== "object") state.sessionBoard = {};
    for (const p of players) {
      if (!p || !p.userId || isBotPid(p.userId)) continue;
      const seat = state.seats[String(p.seat)] || (state.roster && state.roster[String(p.seat)]) || {};
      const prev = state.sessionBoard[p.userId] || {
        name: seat.name || "玩家",
        uid: seat.uid || "",
        wins: 0,
        streak: 0,
        bestStreak: 0,
        rounds: 0
      };
      prev.name = seat.name || prev.name;
      if (seat.uid) prev.uid = seat.uid;
      prev.rounds += 1;
      if (p.won) {
        prev.wins += 1;
        prev.streak += 1;
        if (prev.streak > prev.bestStreak) prev.bestStreak = prev.streak;
      } else {
        prev.streak = 0;
      }
      state.sessionBoard[p.userId] = prev;
    }
    const board = this.sessionBoardList(state);
    if (board.length) {
      this._stateDirty = true;
      this.ctx.waitUntil(this.ctx.storage.put("state", state).catch(() => {}));
      this.broadcast({ type: "sessionBoard", board });
    }
    return board;
  }

  sessionBoardList(state) {
    const map = (state && state.sessionBoard) || {};
    return Object.values(map)
      .sort((a, b) => (b.wins - a.wins) || (b.bestStreak - a.bestStreak) || (b.rounds - a.rounds))
      .slice(0, 8);
  }

  // 结算点统一判定：list = [{ seat, won, quickMs, deficit, extra }]，只有真人才会进表。
  judgeSettle(state, list) {
    try {
      const players = [];
      for (const item of (Array.isArray(list) ? list : [])) {
        const s = state.seats[String(item && item.seat)];
        if (!s || !s.pid || isBotPid(s.pid)) continue;
        players.push({
          userId: s.pid,
          seat: item.seat,
          won: !!item.won,
          quickMs: Number.isFinite(Number(item.quickMs)) ? Number(item.quickMs) : -1,
          deficit: Number(item.deficit) || 0,
          extra: Array.isArray(item.extra) ? item.extra : []
        });
      }
      if (!players.length) return;
      this.recordSessionBoard(state, players);
      this.ctx.waitUntil(Promise.all([
        judgeSettleAchievements(this.env, {
        game: this.cfg().game,
        gameId: state.eventGameId || "",
        hasBot: this.seatedSeats(state).some((n) => this.isBotSeat(state, n)),
        players
      }),
        ...players.map((p) => recordDailyProgress(this.env, p.userId, p.won ? ["play_any", "win_any"] : ["play_any"], 1))
      ]));
    } catch (e) {
      console.error("[achievements] 结算判定失败", (e && e.message) || e);
    }
  }

  // ===== T2 周赛制：只在服务端权威结算点 / T0 事件点记分，只写独立表 =====
  // 规则变体只用项目里真实存在的开关；子类按需覆盖（围棋用现有的 size）。
  seasonVariant(state) {
    return "";
  }

  // 记分交给 ctx.waitUntil，不阻塞回合；只有本周主题匹配这款游戏 + 口径 + 变体时才会计分。
  noteSeasonScore(state, metric, seat, points = 1) {
    try {
      const s = state.seats[String(seat)];
      if (!s || !s.pid || isBotPid(s.pid)) return;
      if (!this.env || !this.env.DB) return;
      this.ctx.waitUntil(addSeasonScore(this.env, {
        game: this.cfg().game,
        metric,
        variant: this.seasonVariant(state),
        userId: s.pid,
        points,
        now: Date.now()
      }));
    } catch (e) {
      console.error("[seasons] 记分触发失败", metric, (e && e.message) || e);
    }
  }

  // ===== T4 观战应援：只给观战者用，独立节流，写 T0 事件，不改任何对局判定 =====
  // 只发给观战连接：对局双方收不到任何应援触发消息，结构上保证"对局者不受干扰"。
  broadcastToSpectators(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== 0) continue;
      try { ws.send(data); } catch (e) { /* 连接已断 */ }
    }
  }

  // T0 大事件 → 给观战者推一条应援按钮（吃子 / +4 / 进地道 / 五连 / 提子）
  noteCheerPrompt(state, eventType, actorSeat) {
    try {
      const prompt = cheerPromptFor(this.cfg().game, eventType);
      if (!prompt) return;
      const seat = Number(actorSeat) || 0;
      if (seat > 0) state.cheerSeat = seat;   // 只增字段：观战者不指定对象时应援给这位
      this.broadcastToSpectators({
        type: "cheerPrompt",
        event: String(eventType),
        label: prompt.label,
        seat,
        name: seat > 0 ? this.seatName(state, seat) : "",
        options: prompt.options,
        at: Date.now()
      });
    } catch (e) {
      console.error("[cheer] 应援触发失败", eventType, (e && e.message) || e);
    }
  }

  // 应援对象：客户端指定的座位优先（必须在座），否则服务端按
  // "最近一次大事件的座位 → 当前行动方 → 第一个在座玩家" 决定，保证结果可复现。
  cheerTurnSeat(state) {
    const cands = [state.currentPlayer, state.turn, state.go && state.go.current];
    for (const c of cands) {
      const n = Number(c);
      if (Number.isInteger(n) && n > 0) return n;
    }
    return 0;
  }

  cheerTarget(state, data) {
    const seats = this.seatedSeats(state);
    if (!seats.length) return null;
    const want = Number(data && data.to);
    let seat = Number.isInteger(want) && seats.includes(want) ? want : 0;
    if (!seat) {
      const last = Number(state.cheerSeat) || 0;
      const turn = this.cheerTurnSeat(state);
      seat = [last, turn, ...seats].find((n) => seats.includes(n) && !this.isBotSeat(state, n)) || 0;
    }
    if (!seat) return null;
    const s = state.seats[String(seat)];
    return { seat, userId: String((s && s.pid) || ""), name: (s && s.name) || "" };
  }

  // 应援：内容走白名单（resolveSay + 应援语池），独立节流，写 T0 `cheer` 事件并触发 T1 社交成就判定
  async handleCheer(ws, a, data) {
    if (!a || a.player !== 0) return this.err(ws, "应援只有观战者可以发，对局中请用快捷语");
    if (isBotPid(a.pid)) return this.err(ws, "这条应援不可用");
    const resolved = data && typeof data === "object" ? resolveCheer(data) : null;
    if (!resolved) return this.err(ws, "这条应援不可用");

    const now = Date.now();
    if (now - (a.lastCheerAt || 0) < CHEER_MIN_INTERVAL_MS) return this.err(ws, "应援太快了，缓一缓");
    let windowStart = a.cheerWindowStart || 0;
    let count = a.cheerCount || 0;
    if (!windowStart || now - windowStart > 60000) { windowStart = now; count = 0; }
    if (count >= CHEER_MAX_PER_MIN) return this.err(ws, "应援太频繁，休息一下");

    const state0 = await this.getState();
    if (!state0.eventGameId) return this.err(ws, "对局开始后才能应援");
    const target = this.cheerTarget(state0, data);
    // P9 防刷：每日应援计数上限（按北京时间自然日）。超限的应援不广播、不写 T0、不计入应援成就。
    const gate = await cheerDailyAllowed(this.env, {
      fromUserId: a && a.pid ? a.pid : "",
      toUserId: target ? target.userId : "",
      now
    });
    if (!gate.allowed) return this.err(ws, "今天的应援次数已经用完了，明天再来");
    // D1 await 之后重新读 state 再改 cheerSeq，避免把并发落子/结算回滚成旧状态
    const state = await this.getState();
    if (!state.eventGameId) return this.err(ws, "对局开始后才能应援");
    // 只增字段：同一回合里的多条相同应援靠它区分，不会被 T0 的 4 列唯一键吞掉
    state.cheerSeq = (Number(state.cheerSeq) || 0) + 1;
    await this.setState(state);

    ws.serializeAttachment({
      ...a,
      lastCheerAt: now,
      cheerWindowStart: windowStart,
      cheerCount: count + 1
    });

    const trigger = String((data && data.trigger) || "").slice(0, 24);
    this.broadcast({
      type: "cheer",
      name: a.name,
      uid: a.uid || "",
      kind: resolved.kind,
      text: resolved.text || "",
      emoji: resolved.emoji || "",
      tone: resolved.tone || "",
      to: target ? target.seat : 0,
      toName: target ? target.name : "",
      trigger,
      at: now
    });
    // 机器人不对应援做任何回复（不调用 scheduleBotReply），因此不存在应援刷屏
    this.emitCheerEvent(state, a, resolved, target, trigger, now);
  }

  // 应援写 T0 事件表；写完再判 T1 社交成就（顺序固定，避免计数读到旧值）
  emitCheerEvent(state, a, resolved, target, trigger, at) {
    try {
      const row = buildEventRow({
        gameId: state.eventGameId,
        roomId: state.roomId,
        game: this.cfg().game,
        seq: this.eventSeq(state),
        actorUserId: a && a.pid ? a.pid : "",
        actorName: a && a.name ? a.name : "",
        eventType: "cheer",
        payload: {
          kind: resolved.kind,
          text: resolved.text || "",
          emoji: resolved.emoji || "",
          to: target ? target.seat : 0,
          toUserId: target ? target.userId : "",
          trigger: trigger || "",
          n: Number(state.cheerSeq) || 0,
          at
        },
        createdAt: at
      });
      if (!row) return;
      const fromUserId = String((a && a.pid) || "");
      const toUserId = target ? target.userId : "";
      const gameId = String(state.eventGameId || "");
      this.ctx.waitUntil((async () => {
        const ok = await writeGameEvent(this.env, row);
        if (ok) await judgeCheer(this.env, { fromUserId, toUserId, gameId });
      })());
    } catch (e) {
      console.error("[cheer] 应援埋点失败", (e && e.message) || e);
    }
  }

  // ===== T5 挑战书：只做在线通知（对局状态全在 D1，DO 不承载任何挑战书状态）=====
  // 入口是 Worker 内部的 stub.fetch（带 X-Internal-Notify 头）：只把一条已经算好的通知
  // 转给这个房间里 pid 匹配的连接，不读不写任何对局状态、不进座位、不进状态机。
  async handleInternalNotify(request) {
    if (request.headers.get("X-Internal-Notify") !== "1") return null;
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    let data = null;
    try { data = await request.json(); } catch (e) { return new Response("Bad Request", { status: 400 }); }
    const userId = String((data && data.userId) || "");
    const message = data && data.message;
    if (!userId || !message || typeof message !== "object" || Array.isArray(message)) {
      return new Response("Bad Request", { status: 400 });
    }
    const text = JSON.stringify(message);
    let sent = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.pid !== userId) continue;
      try { ws.send(text); sent++; } catch (e) { /* 连接已断 */ }
    }
    return new Response(JSON.stringify({ sent }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }

  // ===== 通信 =====
  err(ws, text) {
    ws.send(JSON.stringify({ type: "error", text }));
  }

  broadcast(msg, exclude = null) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(data); } catch (e) { /* 连接已断 */ }
    }
  }

  // ===== 座位 =====
  seatedSeats(state) {
    return this.seatNumbers().filter((n) => !!state.seats[String(n)]);
  }

  seatedCount(state) {
    return this.seatedSeats(state).length;
  }

  seatName(state, seat) {
    return state.seats[String(seat)]?.name || "玩家";
  }

  isSeatOwner(state, seat, pid) {
    const s = state.seats[String(seat)];
    return !!s && s.pid === pid;
  }

  // 这个座位上是不是电脑：三种标记任一命中都算（isBot 字段、bot: 前缀的 pid、state.bots 登记）
  isBotSeat(state, n) {
    const s = state.seats[String(n)];
    if (!s) return false;
    return !!s.isBot || isBotPid(s.pid) || !!(state.bots && state.bots[String(n)]);
  }

  // 房主继任、战绩写入、在线计数都要排除电脑
  playerEntries(state) {
    return this.seatedSeats(state)
      .filter((n) => !this.isBotSeat(state, n))
      .map((n) => ({ seat: n, ...state.seats[String(n)] }));
  }

  // 座位分配：优先认领旧座位 > 空位 > 观战；spectate=true 时不入座
  assignSeat(state, pid, name, uid, spectate = false) {
    const seats = this.seatNumbers();
    for (const n of seats) {
      const s = state.seats[String(n)];
      if (s && s.pid === pid) {
        s.connected = true;
        s.disconnectedAt = 0;
        s.name = name;
        if (uid) s.uid = uid;
        return n;
      }
    }
    if (spectate) return 0;
    for (const n of seats) {
      if (!state.seats[String(n)]) {
        state.seats[String(n)] = {
          pid, uid: uid || "", name, connected: true, disconnectedAt: 0, joinedAt: Date.now()
        };
        return n;
      }
    }
    return 0; // 观众
  }

  // 释放自己的座位；子类通过 onSeatVacated 清理该座位名下的对局数据
  releaseSeat(state, a) {
    const seat = state.seats[String(a.player)];
    if (a.player !== 0 && seat && seat.pid === a.pid) {
      state.seats[String(a.player)] = null;
      this.onSeatVacated(state, a.player);
    }
  }

  // 钩子：座位被释放（离席 / 转观战 / 过期）后清理该座位的对局数据
  onSeatVacated(state, seat) { /* 子类按需覆盖 */ }

  // 钩子：座位变动后需要同步的派生数据（例如飞行棋重排阵营）
  afterSeatChange(state, info = {}) { /* 子类按需覆盖 */ }

  // 钩子：座位变动是否被锁（对局中一定锁；飞行棋终局后也锁）
  seatLocked(state) {
    return state.phase === "playing";
  }

  // 钩子：座位变动后是否自动开局（五子棋两人到齐自动开；UNO / 飞行棋由房主点开始）
  maybeStart(state) {
    return false;
  }

  // 钩子：轮到电脑时触发它行动
  kickBotIfTurn(state) { /* 子类按需覆盖 */ }

  // ===== 过期座位清理 =====
  // 掉线超过宽限期：清座位。返回 { removed, aborted, expiredPids }，aborted 表示因此作废了一局。
  expireSeats(state) {
    const grace = this.cfg().graceMs;
    const now = Date.now();
    let removed = false;
    const expiredPids = [];
    for (const n of this.seatNumbers()) {
      const s = state.seats[String(n)];
      if (!s || this.isBotSeat(state, n) || s.connected || !s.disconnectedAt) continue;
      if (now - s.disconnectedAt > grace) {
        if (s.pid) expiredPids.push(s.pid);
        state.seats[String(n)] = null;
        this.onSeatVacated(state, n);
        removed = true;
      }
    }
    if (!removed) return { removed: false, aborted: false, expiredPids };
    return { removed: true, aborted: !!this.onSeatsExpired(state), expiredPids };
  }

  // 钩子：有人永久离席后如何处理对局；返回 true 表示作废了一局
  onSeatsExpired(state) {
    return false;
  }

  // 过期清理 + 落盘 + 清在局标记 + 广播，供消息入口与 alarm 复用
  async settleExpiredSeats(state) {
    const { removed, aborted, expiredPids } = this.expireSeats(state);
    if (!removed) return { removed: false, aborted: false };
    await this.setState(state);
    if (expiredPids.length) await clearLiveDb(this.env, this.cfg().game, expiredPids);
    if (aborted) await this.clearLive(state);
    await this.broadcastState(state);
    return { removed: true, aborted };
  }

  // ===== 连接入口的公共前半段 =====
  // 身份解析、房主初始化、过期清理、顶号、acceptWebSocket、分配座位、房主兜底都在这里；
  // 子类在 afterConnect() 里补"欢迎消息 + 进场广播"。
  async acceptConnection(request) {
    const pid = request.headers.get("X-User-Id") || "";
    if (!pid) return null;
    let name = "玩家";
    try { name = decodeURIComponent(request.headers.get("X-Display-Name") || "") || "玩家"; } catch (e) { /* 编码异常用默认值 */ }
    name = name.trim().slice(0, 12) || "玩家";
    const uid = request.headers.get("X-User-Uid") || "";
    const silent = request.headers.get("X-Silent") === "1";
    const roomId = request.headers.get("X-Room-Id") || "";
    const mode = new URL(request.url).searchParams.get("mode") || "auto";
    let hostName = "";
    try { hostName = decodeURIComponent(request.headers.get("X-Host-Name") || ""); } catch (e) { /* 忽略 */ }
    const hostId = request.headers.get("X-Host-Id") || "";

    if (roomId && this.env.DB) {
      // 活跃时间更新不阻塞进房锁
      this.ctx.waitUntil(
        this.env.DB.prepare("UPDATE rooms SET last_active_at = ? WHERE room_id = ?")
          .bind(Date.now(), roomId).run().catch(() => {})
      );
    }

    return this.runExclusive(async () => {
      const state = await this.getState();
      state.roomId = roomId;
      initHost(state, hostId, "", hostName);
      if (state.hostPid === pid) { state.hostUid = uid; state.hostName = name; state.hostSeen = true; }

      // 清掉超过宽限期的断线座位（电脑座位不会被清）
      const expired = this.expireSeats(state);
      if (expired.expiredPids.length) await clearLiveDb(this.env, this.cfg().game, expired.expiredPids);
      if (expired.aborted) await this.clearLive(state);

      // 有人进房：重排回收检查，而不是直接取消。
      // 直接 deleteAlarm 会把别人掉线后的清理也一起取消，座位可能永久卡住。
      await this.scheduleReclaim();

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
      const player = this.assignSeat(state, pid, name, uid, mode === "spectate");
      server.serializeAttachment({ pid, name, uid, silent, player, joinedAt: Date.now() });

      // 兜底：老房间没有房主记录时，把第一个入座的玩家设为房主
      if (!state.hostPid && player > 0) {
        setHost(state, { pid, uid, name });
        await saveHost(this.env, state.roomId, state);
      }
      this.afterSeatChange(state, { kind: "connect", player });
      const justStarted = this.maybeStart(state);
      await this.setState(state);
      if (justStarted) await this.markLive(state);
      await this.kickBotIfTurn(state);
      const dissolved = await this.hostVacancy(state);
      return { client, server, state, pid, name, uid, player, roomId, justStarted, dissolved };
    });
  }

  // 统一 HTTP / WebSocket 升级入口：全部 16 个房间 DO 直接继承复用
  async fetch(request) {
    // T5：挑战书在线通知（Worker 内部请求；只转发一条通知，不承载任何对局状态）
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

  // 钩子：子类可为座位/观战列表追加专属字段（如飞行棋阵营、UNO 牌数、行动代号身份、画猜得分）
  seatPlayerExtra() { return null; }
  spectatorPlayerExtra() { return null; }

  // 统一成员与观战者列表（按账号去重、静默观战隐藏），全部 16 个房间共用
  getPlayerList(state) {
    const list = [];
    for (const num of this.seatNumbers()) {
      const s = state.seats[String(num)];
      if (!s) continue;
      const extra = this.seatPlayerExtra(state, num, s);
      list.push({
        player: num,
        name: s.name,
        uid: s.uid || "",
        connected: s.connected,
        isBot: this.isBotSeat(state, num),
        botLevel: botLevelAt(state, num),
        isHost: s.pid === state.hostPid,
        joinedAt: s.joinedAt || 0,
        ...(extra || {})
      });
    }
    // 同一账号可能有新旧两条连接（顶号瞬间），按账号聚合：任一连接静默即整体隐藏
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked || a.player !== 0) continue;
      const key = a.pid || a.name;
      const prev = spectators.get(key);
      if (!prev) {
        spectators.set(key, {
          name: a.name,
          uid: a.uid || "",
          silent: !!a.silent,
          isHost: a.pid === state.hostPid,
          joinedAt: a.joinedAt || 0
        });
      } else {
        prev.silent = prev.silent || !!a.silent;
      }
    }
    for (const sp of spectators.values()) {
      if (sp.silent) continue;
      const extra = this.spectatorPlayerExtra(state, sp);
      list.push({
        player: 0,
        name: sp.name,
        uid: sp.uid,
        connected: true,
        isHost: sp.isHost,
        joinedAt: sp.joinedAt,
        ...(extra || {})
      });
    }
    return list;
  }

  // 钩子：连接建立后的欢迎消息与进场广播
  async afterConnect(ctx) { /* 子类覆盖 */ }

  // ===== 断线处理：座位不立即释放，保留宽限期 =====
  async webSocketClose(ws) {
    if (this._dissolving) return;
    try { ws.close(); } catch (e) { /* 已关闭 */ }

    await this.runExclusive(async () => {
      if (this._dissolving) return;
      // 必须在 runExclusive 锁内读取附件：避免重连踢掉旧连接后，旧 close 拿到陈旧 kicked=undefined 误标掉线
      const a = ws.deserializeAttachment();
      if (a && a.kicked) return;
      const state = await this.getState();
      if (this._stateDirty) await this.setState(state);
      if (!a || a.player === 0) {
        this.broadcast({ type: "presence", action: "leave", player: 0, name: a ? a.name : "" }, ws);
        if (await this.hostVacancy(state, ws)) return;
        await this.broadcastState(state);
        if (this.seatedCount(state) === 0) await this.scheduleReclaim();
        return;
      }
      const seat = state.seats[String(a.player)];
      // 幂等：同一连接多次触发关闭事件时只处理第一次
      const already = seat && seat.pid === a.pid && seat.connected === false;
      if (seat && seat.pid === a.pid && !already) {
        seat.connected = false;
        seat.disconnectedAt = Date.now();
        await this.setState(state);
        this.broadcast({ type: "presence", action: "leave", player: a.player, name: a.name }, ws);
        this.broadcast({ type: "opponentLeft", text: `${a.name} 掉线了，60 秒内可重连回到原座位` });
      }
      if (already) return;
      await this.broadcastState(state);
      await this.scheduleReclaim();
    });
  }

  async webSocketError() {
    // 出错后 Cloudflare 还会触发 webSocketClose，交给它统一处理，避免重复执行
  }

  // ===== 房主与解散 =====
  // 房主不在时的处理：还连着 / 座位还在宽限期 → 不动；否则转交给最早的玩家；
  // 没有其他玩家才解散（房主从没进过房、房里也没人时不解散，等房主来）。
  async hostVacancy(state, excludeWs = null) {
    if (this._dissolving || !state.hostPid) return false;
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      const a = ws.deserializeAttachment();
      if (a && a.pid === state.hostPid && !a.kicked) return false;
    }
    // 房主的座位还在（掉线宽限期内）：等他回来
    const hostSeat = this.seatNumbers().find((n) => state.seats[String(n)]?.pid === state.hostPid);
    if (hostSeat) return false;

    const next = pickEarliest(this.playerEntries(state), state.hostPid);
    if (next) {
      setHost(state, next);
      await this.setState(state);
      await saveHost(this.env, state.roomId, state);
      this.broadcast({ type: "hostChanged", ...hostInfo(state) });
      this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
      return false;
    }
    // 房主从没连进来过、房里也没有其他玩家：这是刚建的房间，等房主来
    if (!state.hostSeen) return false;
    await this.dissolveRoom(state, "房主已离开，房间已解散");
    return true;
  }

  // 钩子：清空存储后顺手清内存缓存（状态 / 定时器 / alarm / 同步节流）
  clearCache() {
    this._stateCache = null;
    this._timers = null;
    this._alarmAt = null;
    this._nextReclaimAt = 0;
    this._persistAt = 0;
    this._syncKey = "";
    this._syncAt = 0;
  }

  // 解散：清在局标记 → 通知所有人 → 关连接 → 删房间号 → 清 DO 存储
  async dissolveRoom(state, text) {
    this._dissolving = true;
    // 先把"在局"标记清掉：排行榜的观战入口必须立刻消失
    try { await this.clearLive(state); } catch (e) { /* 统计失败不影响解散 */ }
    this.broadcast({ type: "roomClosed", text });
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.close(1000, "roomClosed"); } catch (e) { /* 已断 */ }
    }
    if (state.roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("DELETE FROM rooms WHERE room_id = ?").bind(state.roomId).run();
      } catch (e) { /* 忽略 */ }
    }
    await this.ctx.storage.deleteAll();
    try { await this.ctx.storage.deleteAlarm(); } catch (e) { /* 忽略 */ }
    this.clearCache();
    // 必须复位：房间号可能被重新分配，同一实例上的新房间不能继承"已解散"状态
    this._dissolving = false;
  }

  // ===== 房间操作：离席 / 入座 / 转观战 / 安排电脑 =====
  async handleLeave(ws, a, state, data) {
    if (this._dissolving) return;
    const players = this.playerEntries(state);
    if (state.hostPid === a.pid) {
      const requested = players.find((p) => p.pid !== a.pid && p.uid && p.uid === (data && data.nextHostUid));
      const next = requested || pickEarliest(players, a.pid);
      if (!next) {
        // 房主独自离开对局中的人机局：先执行对局中离开判定（认输结算），再解散房间，杜绝退房逃分刷人机连胜
        if (a.player !== 0 && state.phase === "playing" && Object.keys(state.bots || {}).length > 0) {
          await this.leaveDuringPlay(ws, a, state);
          state = await this.getState();
        }
        await this.dissolveRoom(state, "房主已离开，房间已解散");
        return;
      }
      setHost(state, next);
      await this.setState(state);
      await saveHost(this.env, state.roomId, state);
      this.broadcast({ type: "hostChanged", ...hostInfo(state) });
      this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    }

    // D1 await 之后状态可能已被别的消息改过：重新读取再决定是否判负 / 作废，
    // 否则会和"对手刚好在这一刻落子成五"撞车，导致同一局结算两次。
    let cur = await this.getState();
    const wasSeated = a.player !== 0;
    if (wasSeated && (cur.phase === "playing" || (this.seatLocked(cur) && cur.phase !== "finished"))) {
      if (await this.leaveDuringPlay(ws, a, cur)) cur = await this.getState();
    }

    this.releaseSeat(cur, a);
    await this.setState(cur);
    if (wasSeated && a.pid) await clearLiveDb(this.env, this.cfg().game, [a.pid]);
    await this.broadcastState(cur);
    try { ws.send(JSON.stringify({ type: "left" })); } catch (e) { /* 已断 */ }
    try { ws.close(1000, "leave"); } catch (e) { /* 已关 */ }
  }

  // 钩子：对局中主动离开如何处理（五子棋按认输，UNO / 飞行棋按作废）；
  // 返回 true 表示子类已经自行落盘。
  async leaveDuringPlay(ws, a, state) {
    return false;
  }

  async handleSit(ws, a, state, data) {
    if (this.seatLocked(state)) return this.err(ws, "对局进行中，不能换座位");
    const now = Date.now();
    if (now - (a.lastSeatAt || 0) < 250) return;
    const seats = this.seatNumbers();
    const want = Number(data && data.seat);
    const current = this.seatedSeats(state).find((n) => state.seats[String(n)].pid === a.pid);
    let target = seats.includes(want) ? want : 0;
    if (target && state.seats[String(target)] && state.seats[String(target)].pid !== a.pid) {
      return this.err(ws, "这个座位已经有人了");
    }
    if (!target) {
      // 没指定座位：已在座的人保持原位（不能被挪到最小空位），观战者坐第一个空位
      target = current || seats.find((n) => !state.seats[String(n)]) || 0;
    }
    if (!target) return this.err(ws, "座位已满，只能观战");

    if (current && current !== target) {
      state.seats[String(current)] = null;
      this.onSeatVacated(state, current);
    }
    const seat = state.seats[String(target)];
    if (!seat || seat.pid !== a.pid) {
      state.seats[String(target)] = {
        pid: a.pid, uid: a.uid || "", name: a.name,
        connected: true, disconnectedAt: 0, joinedAt: now
      };
    } else {
      seat.connected = true;
      seat.disconnectedAt = 0;
    }

    this.afterSeatChange(state, { kind: "sit", player: target });
    const justStarted = this.maybeStart(state);
    await this.setState(state);
    if (justStarted) await this.markLive(state);
    await this.kickBotIfTurn(state);

    ws.serializeAttachment({ ...a, player: target, lastSeatAt: now });
    try { ws.send(JSON.stringify({ type: "seat", player: target })); } catch (e) { /* 已断 */ }
    await this.broadcastState(state);
    this.broadcast({ type: "seatChanged", player: target, name: a.name });
    this.broadcast({ type: "system", text: `${a.name} 入座 ${target} 号位${justStarted ? "，对局开始" : ""}` });
    if (justStarted) this.broadcast({ type: "started" });
  }

  async handleStand(ws, a, state) {
    if (a.player === 0) return this.err(ws, "你已经在观战席");
    if (this.seatLocked(state)) return this.err(ws, "对局进行中，不能退出座位");
    const now = Date.now();
    if (now - (a.lastSeatAt || 0) < 250) return;
    const seat = state.seats[String(a.player)];
    if (!seat || seat.pid !== a.pid) return this.err(ws, "座位已失效");
    state.seats[String(a.player)] = null;
    this.onSeatVacated(state, a.player);
    this.afterSeatChange(state, { kind: "stand", player: a.player });
    await this.setState(state);
    ws.serializeAttachment({ ...a, player: 0, lastSeatAt: now });
    try { ws.send(JSON.stringify({ type: "seat", player: 0 })); } catch (e) { /* 已断 */ }
    await this.broadcastState(state);
    this.broadcast({ type: "seatChanged", player: 0, name: a.name });
    this.broadcast({ type: "system", text: `${a.name} 转入观战` });
  }

  // 电脑座位：房主可给指定或首个空位补人机，也可原地切换电脑难度或在等待/终局阶段移除
  async handleBot(ws, a, state, data, adding) {
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以安排电脑");
    if (this.seatLocked(state)) return this.err(ws, "对局进行中，不能增删电脑");
    const seats = this.seatNumbers();
    let targetSeat = Number(data && data.seat);
    if (adding && (data == null || data.seat == null || data.seat === "")) {
      targetSeat = seats.find((n) => !state.seats[String(n)]) || 0;
      if (!targetSeat) return this.err(ws, "座位已满");
    }
    const result = adding
      ? addBot(state, targetSeat, data && data.level, this.cfg().maxPlayers)
      : removeBot(state, targetSeat);
    if (!result.ok) return this.err(ws, result.error);

    this.afterSeatChange(state, { kind: "bot", player: targetSeat, adding });
    const justStarted = adding ? this.maybeStart(state) : false;
    await this.setState(state);
    if (justStarted) await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({
      type: "system",
      text: adding ? `${result.name} 坐上了 ${targetSeat} 号位` : `电脑离开了 ${targetSeat} 号位`
    });
    if (justStarted) this.broadcast({ type: "started" });
    await this.kickBotIfTurn(state);
  }

  // ===== 临时人机的生命周期 =====
  // 铁律：电脑只活在这一局 —— 结算完成后立刻销毁，不留身份、不写任何数据、不进排行榜。
  async destroyBotsAfterSettle(state) {
    const gone = destroyBots(state);
    if (!gone.length) return;
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({ type: "system", text: "本局的电脑已离场，下一局会补一台全新的电脑" });
  }

  // 新一局开始前：按房间记住的难度，在原座位补上全新的临时人机（pid 全新，不复用上一局）
  reseatBotsForNewGame(state) {
    return reseatBots(state, this.cfg().maxPlayers);
  }

  // ===== 房间号延迟回收 =====
  // 有人断开时无条件安排一次回收检查；alarm 里既清过期座位，也决定是否回收房间号
  async scheduleReclaim() {
    await this.armAlarmAt(Date.now() + this.cfg().graceMs + 5000);
  }

  // 一个 DO 同时只能有一个 alarm：用内存缓存避免高频 tick 反复 storage.getAlarm()
  async armAlarmAt(t) {
    if (this._alarmAt === undefined) {
      this._alarmAt = await this.ctx.storage.getAlarm();
    }
    if (this._alarmAt == null || t < this._alarmAt) {
      this._alarmAt = t;
      await this.ctx.storage.setAlarm(t);
    }
  }

  // 串行化对 timers 的读改写，防止并发/未 await 的 queueTimer/cancelTimer 互相覆盖
  _withTimersLock(fn) {
    const prev = this._timerChain || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this._timerChain = next.catch(() => {});
    return next;
  }

  async _loadTimers() {
    if (!Array.isArray(this._timers)) {
      this._timers = (await this.ctx.storage.get("timers")) || [];
    }
    return this._timers;
  }

  hasTimer(kind) {
    return Array.isArray(this._timers) && this._timers.some((t) => t.kind === kind);
  }

  // ===== 持久化定时器（alarm 驱动 + 内存热缓存）=====
  // setTimeout 在 DO 休眠后会被丢弃，所以待触发的定时器放在 storage 里，由 alarm 统一触发；
  // 内存镜像 this._timers 消除高频 tick 下每次重复 storage.get("timers") 的开销。
  async queueTimer(kind, at, payload = null) {
    return this._withTimersLock(async () => {
      const list = await this._loadTimers();
      const cur = list.find((t) => t.kind === kind);
      if (cur && cur.at <= at && payload === null) {
        // 已排了更早的同类无载荷定时器：无需写盘，只确保 alarm 不晚于它
        await this.armAlarmAt(cur.at);
        return;
      }
      const kept = list.filter((t) => t.kind !== kind);
      kept.push({ kind, at, payload });
      this._timers = kept;
      await this.ctx.storage.put("timers", kept);
      await this.armAlarmAt(Math.min(...kept.map((t) => t.at)));
    });
  }

  async cancelTimer(kind) {
    return this._withTimersLock(async () => {
      const list = await this._loadTimers();
      const kept = list.filter((t) => t.kind !== kind);
      if (kept.length !== list.length) {
        this._timers = kept;
        await this.ctx.storage.put("timers", kept);
      }
    });
  }

  async takeDueTimers(now = Date.now()) {
    return this._withTimersLock(async () => {
      const list = await this._loadTimers();
      const due = list.filter((t) => t.at <= now);
      if (!due.length) return [];
      const rest = list.filter((t) => t.at > now);
      this._timers = rest;
      await this.ctx.storage.put("timers", rest);
      return due;
    });
  }

  async nextTimerAt() {
    return this._withTimersLock(async () => {
      const list = await this._loadTimers();
      return list.length ? Math.min(...list.map((t) => t.at)) : null;
    });
  }

  // 子类按需覆盖：处理到点的定时器（人机落子、自动同意重开、结算重试）
  async onTimer() { /* 默认什么都不做 */ }

  _needsReclaimNow(now) {
    if (this.ctx.getWebSockets().length === 0) return true;
    if (now >= (this._nextReclaimAt || 0)) return true;
    const st = this._stateCache;
    if (!st || !st.seats) return false;
    const grace = this.cfg().graceMs;
    for (const n of this.seatNumbers()) {
      const s = st.seats[String(n)];
      if (s && !s.connected && s.disconnectedAt && now - s.disconnectedAt > grace) return true;
    }
    return false;
  }

  async alarm() {
    // 醒来时当前 alarm 已经触发消耗掉，清空缓存让后续 armAlarmAt 重新排程
    this._alarmAt = null;
    const now = Date.now();
    // 1) 先触发到点的定时器
    for (const t of await this.takeDueTimers(now)) {
      try { await this.onTimer(t); } catch (e) { /* 定时任务不能让房间崩溃 */ }
    }

    // 2) 座位过期与房间号回收：对局高频 tick 期间节流为每 5 秒检查一次，避免 15Hz 重复抢锁与扫描
    let destroyed = false;
    if (this._needsReclaimNow(Date.now())) {
      this._nextReclaimAt = Date.now() + 5000;
      destroyed = !!(await this.reclaim());
    }

    // 已解散/已回收的空房严禁再挂兜底 alarm，彻底杜绝 65 秒无限僵尸唤醒循环
    if (destroyed) return;

    // 3) 还有定时器在排队：把 alarm 排到最早那个；若无定时器则确保至少有一次回收兜底
    const nextAt = await this.nextTimerAt();
    if (nextAt != null) await this.armAlarmAt(nextAt);
    else if (this._alarmAt == null) await this.scheduleReclaim();
  }

  // 原 alarm 主体：清理过期座位 + 决定是否回收房间号（返回 true 表示已彻底销毁）
  async reclaim() {
    return this.runExclusive(async () => {
      const state = await this.getState();
      if (this._stateDirty) await this.setState(state);

      // 关键：除了回收房间，还必须清理过期座位，
      // 否则"对手掉线、自己留在房间"的人会永远卡在等待
      const { removed, aborted, expiredPids } = this.expireSeats(state);
      if (removed) {
        await this.setState(state);
        if (expiredPids.length) await clearLiveDb(this.env, this.cfg().game, expiredPids);
        if (aborted) {
          await this.clearLive(state);
          this.broadcast({ type: "system", text: "有人离开，本局作废，等待新玩家加入" });
        }
        await this.broadcastState(state);
      }

      if (await this.hostVacancy(state)) return true;

      // 还有人连着：保留房间号，但继续排下一次检查，保证掉线座位最终会被清理
      if (this.ctx.getWebSockets().length > 0) {
        await this.scheduleReclaim();
        return false;
      }

      // 还有真人座位在掉线重连宽限期内：绝不能提前回收房间，把 alarm 排到最早过期时刻
      const grace = this.cfg().graceMs;
      const now = Date.now();
      let earliestExpire = Infinity;
      for (const n of this.seatNumbers()) {
        const s = state.seats[String(n)];
        if (!s || this.isBotSeat(state, n) || !s.disconnectedAt) continue;
        const exp = s.disconnectedAt + grace;
        if (exp >= now && exp < earliestExpire) earliestExpire = exp;
      }
      if (earliestExpire < Infinity) {
        await this.armAlarmAt(earliestExpire + 1000);
        return false;
      }

      const roomId = state.roomId || "";
      // 清掉在局标记，防止排行榜继续给出已回收房间的观战入口
      await this.clearLive(state);
      // 清空房间状态与残留 alarm，避免号码被重新分配时残留旧棋局或进入僵尸唤醒循环
      await this.ctx.storage.deleteAll();
      try { await this.ctx.storage.deleteAlarm(); } catch (e) { /* 忽略 */ }
      this.clearCache();
      // 从 rooms 表删除号码，之后可重新分配
      if (roomId && this.env.DB) {
        try {
          await this.env.DB.prepare("DELETE FROM rooms WHERE room_id = ?").bind(roomId).run();
        } catch (e) { /* 数据库暂不可用不影响状态清理 */ }
      }
      return true;
    });
  }

  // ===== D1 投影 =====
  // 开局时把座位标记为"在局"，排行榜据此给出观战入口；电脑不进榜
  async markLive(state) {
    const players = this.seatedSeats(state)
      .map((n) => state.seats[String(n)])
      .filter((s) => s && s.pid && !isBotPid(s.pid));
    await markLiveDb(this.env, this.cfg().game, state.roomId, players);
  }

  // 对局结束 / 房间回收时清除在局标记（电脑的 pid 也一并清掉，避免残留行）
  async clearLive(state) {
    const ids = this.seatedSeats(state)
      .map((n) => state.seats[String(n)]?.pid)
      .filter(Boolean);
    await clearLiveDb(this.env, this.cfg().game, ids);
  }

  // 把人数与阶段同步到 rooms 表：人数/阶段变化时立刻同步，15 秒周期续活走 waitUntil 不阻塞对局串行锁
  async syncRoomRow(state) {
    const c = this.cfg();
    const count = this.seatedCount(state);
    const key = `${count}|${state.phase}`;
    if (this._syncKey === key) {
      const now = Date.now();
      if (now - (this._syncAt || 0) < 15000) return;
      this.ctx.waitUntil(syncRoomRowDb(this.env, state.roomId, count, state.phase, c.maxPlayers, this));
      return;
    }
    await syncRoomRowDb(this.env, state.roomId, count, state.phase, c.maxPlayers, this);
  }

  // ===== 局内快捷发言：只允许白名单内容，带防刷屏 =====
  // 限流计数存在每连接的 attachment 里，休眠后也能恢复。
  // 观战者（player 0）用同一个快捷语面板发言时改走应援通道：独立节流 + 应援条 + T0 应援事件。
  async handleSay(ws, a, data) {
    if (a && a.player === 0) return this.handleCheer(ws, a, data);
    const resolved = resolveSay(data);
    if (!resolved) return this.err(ws, "这条消息不可用");

    const now = Date.now();
    if (now - (a.lastSayAt || 0) < SAY_MIN_INTERVAL_MS) return this.err(ws, "说太快了，缓一缓");

    let windowStart = a.sayWindowStart || 0;
    let count = a.sayCount || 0;
    if (!windowStart || now - windowStart > 60000) { windowStart = now; count = 0; }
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
    const state = await this.getState();
    scheduleBotReply(this, state, a.player, resolved);
  }
}
