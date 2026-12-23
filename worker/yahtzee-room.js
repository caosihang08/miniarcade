// MiniArcade 第十五款：庄园十三骰 / 快艇骰子（Yahtzee · 2–6 人 13 栏锁骰概率博弈）
// 服务端权威：每轮 5 颗骰子由服务端安全随机数掷出，锁骰与计分栏目均由 worker/yahtzee-rules.js 权威校验。
import { RoomCore } from "./room-core.js";
import {
  ludoDeltas, gamesPlayed, BASE_RATING, dayKey,
  botVirtualRating, BOT_VIRTUAL_GAMES, settleWithBots, capBotGain
} from "./rating.js";
import { hostInfo } from "./room-host.js";
import { loadGameStatsMap, loadWeeklyBotGains, upsertGameStatsStmt, upsertBotGainStmt } from "./room-settle.js";
import { runBatch } from "./http.js";
import { botLevelAt, BotScheduler, addBot, removeBot } from "./ai-bot.js";
import { unlockAchievements } from "./achievements.js";
import { randomInt } from "./rng.js";
import * as Y from "./yahtzee-rules.js";

const MAX_PLAYERS = 6;
const SEATS = [1, 2, 3, 4, 5, 6];
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

function serverRng() {
  return randomInt(1000000) / 1000000;
}

export class YahtzeeRoom extends RoomCore {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  cfg() {
    return { game: "yahtzee", seats: SEATS, maxPlayers: MAX_PLAYERS, graceMs: GRACE_MS };
  }

  defaultState() {
    return {
      ...super.defaultState(),
      phase: PHASE.WAITING,
      rules: { ...Y.DEFAULT_RULES },
      order: [],
      turnIdx: 0,
      round: 1,
      dice: [0, 0, 0, 0, 0],
      holds: [false, false, false, false, false],
      rollsLeft: Y.MAX_ROLLS,
      cards: {},
      turnDeadline: 0,
      lastAction: null,
      startedAt: 0,
      finishedAt: 0,
      winner: 0,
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

  currentSeat(state) {
    if (!Array.isArray(state.order) || !state.order.length) return 0;
    return state.order[state.turnIdx % state.order.length] || 0;
  }

  onSeatsExpired(state) {
    if (state.phase !== PHASE.PLAYING) return false;
    const alive = (state.order || []).filter((n) => !!state.seats[String(n)]);
    if (alive.length <= 1) {
      this.stopBotTimer();
      state.phase = PHASE.FINISHED;
      state.reason = alive.length === 1 ? "last_alive" : "abort";
      state.finishedAt = Date.now();
      return true;
    }
    return false;
  }

  async leaveDuringPlay(ws, a, state) {
    const idx = (state.order || []).indexOf(a.player);
    if (idx < 0) return true;
    const wasTurn = this.currentSeat(state) === a.player;
    state.order = state.order.filter((n) => n !== a.player);
    this.broadcast({ type: "system", text: `${a.name} 退出了本局十三骰` });

    if (state.order.length <= 1) {
      await this.finishGame(state, state.order.length === 1 ? "last_alive" : "abort");
      return true;
    }
    if (idx < state.turnIdx) state.turnIdx = Math.max(0, state.turnIdx - 1);
    if (state.turnIdx >= state.order.length) state.turnIdx = 0;
    if (wasTurn) this.resetTurn(state);
    await this.setState(state);
    await this.broadcastState(state);
    if (wasTurn) this.armTimers(state);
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
    if (state.phase === PHASE.PLAYING) this.armTimers(state);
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
      if (state.phase === PHASE.FINISHED && !state.settledAt) {
        await this.finishGame(state, state.reason || "last_alive");
      }
      if (await this.hostVacancy(state)) return;
    }

    switch (data.type) {
      case "setRules": await this.handleSetRules(ws, a, state, data); break;
      case "start": await this.handleStart(ws, a, state); break;
      case "roll": await this.handleRoll(ws, a, state, data); break;
      case "hold": await this.handleHold(ws, a, state, data); break;
      case "score": await this.handleScore(ws, a, state, data); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state); break;
      case "say": await this.handleSay(ws, a, data); break;
      case "cheer": await this.handleCheer(ws, a, data); break;
    }
  }

  async webSocketClose(ws) {
    await super.webSocketClose(ws);
    if (!this.ctx.getWebSockets().length) this.stopBotTimer();
  }

  async onTimer(t) {
    await this.runExclusive(async () => {
      const state = await this.getState();
      if (state.phase !== PHASE.PLAYING) return;
      const now = Date.now();
      const cur = this.currentSeat(state);
      if (t.kind === "bot" && this.isBotSeat(state, cur)) {
        await this.stepBot(state);
        return;
      }
      if (t.kind === "turn" && state.turnDeadline && now >= state.turnDeadline) {
        await this.autoFinishTurnTimeout(state);
      }
    });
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

  buildRankings(state) {
    const mode = Y.normalizeRules(state.rules).mode;
    const list = (state.order || []).map((seat) => {
      const s = state.seats[String(seat)];
      const card = state.cards[String(seat)] || Y.createEmptyCard(mode);
      const totals = Y.computeTotals(card, mode);
      return {
        seat,
        uid: s?.uid || "",
        name: s?.name || `${seat} 号位`,
        isBot: this.isBotSeat(state, seat),
        botLevel: botLevelAt(state, seat),
        totals,
        card
      };
    });
    list.sort((a, b) => (b.totals.total - a.totals.total) || (b.totals.upperBonus - a.totals.upperBonus) || (a.seat - b.seat));
    return list;
  }

  snapshotFor(state, viewerSeat) {
    const rules = Y.normalizeRules(state.rules);
    const curSeat = this.currentSeat(state);
    const totalsBySeat = {};
    for (const n of state.order || []) {
      totalsBySeat[String(n)] = Y.computeTotals(state.cards[String(n)], rules.mode);
    }
    const preview = state.phase === PHASE.PLAYING && state.rollsLeft < Y.MAX_ROLLS && curSeat > 0
      ? Y.scorePreview(state.dice, state.cards[String(curSeat)], rules.mode)
      : {};

    return {
      type: "state",
      game: "yahtzee",
      roomId: state.roomId,
      phase: state.phase,
      rules,
      customRules: !!state.customRules,
      players: this.getPlayerList(state),
      mySeat: viewerSeat,
      order: state.order || [],
      currentSeat: curSeat,
      round: state.round || 1,
      totalRounds: Y.upperBonusMeta(rules.mode).rounds,
      dice: state.dice || [0, 0, 0, 0, 0],
      holds: state.holds || [false, false, false, false, false],
      rollsLeft: state.rollsLeft,
      cards: state.cards || {},
      totals: totalsBySeat,
      preview,
      turnDeadline: state.turnDeadline || 0,
      serverNow: Date.now(),
      lastAction: state.lastAction,
      startedAt: state.startedAt || 0,
      finishedAt: state.finishedAt || 0,
      winner: state.winner || 0,
      reason: state.reason || "",
      scoreboard: state.scoreboard || [],
      sessionBoard: this.sessionBoardList(state),
      ...hostInfo(state)
    };
  }

  sendStateTo(ws, state, viewerSeat) {
    try { ws.send(JSON.stringify(this.snapshotFor(state, viewerSeat))); } catch (e) { /* 忽略 */ }
  }

  async broadcastState(state) {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.kicked) continue;
      this.sendStateTo(ws, state, a.player || 0);
    }
    await this.syncRoomRow(state);
  }

  resetTurn(state) {
    const rules = Y.normalizeRules(state.rules);
    state.dice = [0, 0, 0, 0, 0];
    state.holds = [false, false, false, false, false];
    state.rollsLeft = Y.MAX_ROLLS;
    state.turnDeadline = Date.now() + rules.turnSec * 1000;
  }

  armTimers(state) {
    this.stopBotTimer();
    if (state.phase !== PHASE.PLAYING) return;
    const cur = this.currentSeat(state);
    if (this.isBotSeat(state, cur)) {
      const delay = 580;
      this.queueTimer("bot", Date.now() + delay + 900).catch(() => {});
      this._botTimer = setTimeout(() => {
        this._botTimer = null;
        this.runExclusive(async () => {
          const latest = await this.getState();
          if (latest.phase === PHASE.PLAYING && this.isBotSeat(latest, this.currentSeat(latest))) {
            await this.stepBot(latest);
          }
        });
      }, delay);
    } else if (state.turnDeadline) {
      this.queueTimer("turn", state.turnDeadline).catch(() => {});
    }
  }

  async handleSetRules(ws, a, state, data) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以修改房规");
    if (state.phase !== PHASE.WAITING) return this.err(ws, "对局已开始，无法修改房规");
    const next = Y.normalizeRules(data && data.rules ? data.rules : data);
    state.rules = next;
    state.customRules = next.mode !== Y.DEFAULT_RULES.mode || next.turnSec !== Y.DEFAULT_RULES.turnSec;
    await this.setState(state);
    this.broadcast({ type: "rulesChanged", rules: next, customRules: state.customRules });
    await this.broadcastState(state);
  }

  async handleBot(ws, a, state, data, adding) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以管理电脑玩家");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中不能增删电脑");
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
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开局");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    if (state.phase === PHASE.FINISHED) this.reseatBotsForNewGame(state);
    const seated = this.seatedSeats(state);
    if (seated.length < 2) return this.err(ws, "至少需要 2 位玩家入座（可补电脑）");
    await this.startMatch(state, seated);
  }

  async handleRematch(ws, a, state) {
    if (a.pid !== state.hostPid) return this.err(ws, "只有房主可以开启新一局");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "当前尚未终局");
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("turn");
    this.reseatBotsForNewGame(state);
    state.phase = PHASE.WAITING;
    state.order = [];
    state.cards = {};
    state.dice = [0, 0, 0, 0, 0];
    state.holds = [false, false, false, false, false];
    state.rollsLeft = Y.MAX_ROLLS;
    state.lastAction = null;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    await this.setState(state);
    await this.broadcastState(state);
  }

  async startMatch(state, seated) {
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("turn");
    const rules = Y.normalizeRules(state.rules);
    const now = Date.now();
    state.phase = PHASE.PLAYING;
    state.order = seated.slice();
    state.turnIdx = 0;
    state.round = 1;
    state.cards = {};
    for (const n of state.order) state.cards[String(n)] = Y.createEmptyCard(rules.mode);
    state.lastAction = null;
    state.startedAt = now;
    state.finishedAt = 0;
    state.winner = 0;
    state.reason = "";
    state.settledAt = 0;
    state.scoreboard = [];
    this.resetTurn(state);
    this.beginEventStream(state);

    await this.markLive(state);
    await this.setState(state);
    this.broadcast({ type: "system", text: `庄园十三骰开局（${Y.upperBonusMeta(rules.mode).label}），祝各位手气长虹！` });
    await this.broadcastState(state);
    this.armTimers(state);
  }

  async handleRoll(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局未开始");
    const cur = this.currentSeat(state);
    if (a.player !== cur) return this.err(ws, "还没轮到你掷骰");
    if (state.rollsLeft <= 0) return this.err(ws, "本回合掷骰次数已用完，请选择一栏填入分数");

    const useHolds = state.rollsLeft < Y.MAX_ROLLS
      ? (Array.isArray(data?.holds) && data.holds.length === Y.DICE_COUNT ? data.holds.map(Boolean) : state.holds)
      : [false, false, false, false, false];

    state.holds = useHolds.slice();
    state.dice = Y.rollDice(state.dice, state.holds, serverRng);
    state.rollsLeft -= 1;
    state.turnDeadline = Date.now() + Y.normalizeRules(state.rules).turnSec * 1000;

    await this.setState(state);
    await this.broadcastState(state);
    this.armTimers(state);
  }

  async handleHold(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return;
    if (a.player !== this.currentSeat(state)) return;
    if (state.rollsLeft >= Y.MAX_ROLLS || state.rollsLeft <= 0) return;
    const idx = Number(data && data.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= Y.DICE_COUNT) return;
    state.holds[idx] = !state.holds[idx];
    await this.persistSoon(state, 150);
    await this.broadcastState(state);
  }

  async handleScore(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局未开始");
    const cur = this.currentSeat(state);
    if (a.player !== cur) return this.err(ws, "还没轮到你计分");
    if (state.rollsLeft >= Y.MAX_ROLLS) return this.err(ws, "请先掷出本回合的第一把骰子");
    const catKey = String(data && data.category || "");
    const ok = await this.commitScore(state, cur, catKey);
    if (!ok.ok) return this.err(ws, ok.error || "计分无效");
  }

  async commitScore(state, seat, catKey) {
    const rules = Y.normalizeRules(state.rules);
    const cats = Y.categoriesForMode(rules.mode);
    const cat = cats.find((c) => c.key === catKey);
    if (!cat) return { ok: false, error: "计分栏目不存在" };
    const card = state.cards[String(seat)];
    if (!card) return { ok: false, error: "找不到计分卡" };
    if (card[catKey] !== null && card[catKey] !== undefined) return { ok: false, error: "该栏目已经填过了" };

    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("turn");

    const points = Y.scoreCategory(state.dice, catKey);
    card[catKey] = points;

    const name = state.seats[String(seat)]?.name || `${seat} 号位`;
    state.lastAction = { seat, name, category: catKey, catName: cat.name, points, dice: state.dice.slice() };

    if (catKey === "five_kind" && points === 50) {
      this.broadcast({ type: "system", text: `★ ${name} 掷出【五连星】斩获 50 分满贯！` });
    } else if (catKey === "large_straight" && points === 40) {
      this.broadcast({ type: "system", text: `${name} 达成【大顺】拿下 40 分！` });
    }

    const totalCats = cats.length;
    const allDone = (state.order || []).every((n) => Y.computeTotals(state.cards[String(n)], rules.mode).filledCount >= totalCats);
    if (allDone) {
      await this.finishGame(state, "completed");
      return { ok: true };
    }

    for (let step = 0; step < state.order.length; step++) {
      state.turnIdx = (state.turnIdx + 1) % state.order.length;
      if (state.turnIdx === 0) state.round = Math.min(totalCats, (state.round || 1) + 1);
      const nextSeat = this.currentSeat(state);
      if (Y.computeTotals(state.cards[String(nextSeat)], rules.mode).filledCount < totalCats) break;
    }

    this.resetTurn(state);
    await this.setState(state);
    await this.broadcastState(state);
    this.armTimers(state);
    return { ok: true };
  }

  async autoFinishTurnTimeout(state) {
    if (state.phase !== PHASE.PLAYING) return;
    const seat = this.currentSeat(state);
    const rules = Y.normalizeRules(state.rules);
    if (state.rollsLeft >= Y.MAX_ROLLS) {
      state.dice = Y.rollDice([0, 0, 0, 0, 0], [], serverRng);
      state.rollsLeft = Y.MAX_ROLLS - 1;
    }
    const dec = Y.aiDecide(state.dice, 0, state.cards[String(seat)], rules.mode, "normal", serverRng);
    const name = state.seats[String(seat)]?.name || `${seat} 号位`;
    this.broadcast({ type: "system", text: `${name} 回合超时，系统已自动结算本轮计分` });
    await this.commitScore(state, seat, dec.category);
  }

  async stepBot(state) {
    if (state.phase !== PHASE.PLAYING) return;
    const seat = this.currentSeat(state);
    if (!this.isBotSeat(state, seat)) return;
    const rules = Y.normalizeRules(state.rules);
    const lv = botLevelAt(state, seat) || "normal";

    if (state.rollsLeft >= Y.MAX_ROLLS) {
      state.holds = [false, false, false, false, false];
      state.dice = Y.rollDice([0, 0, 0, 0, 0], state.holds, serverRng);
      state.rollsLeft = Y.MAX_ROLLS - 1;
      await this.setState(state);
      await this.broadcastState(state);
      this.armTimers(state);
      return;
    }

    const dec = Y.aiDecide(state.dice, state.rollsLeft, state.cards[String(seat)], rules.mode, lv, serverRng);
    if (dec.action === "roll" && state.rollsLeft > 0) {
      state.holds = dec.holds.slice();
      state.dice = Y.rollDice(state.dice, state.holds, serverRng);
      state.rollsLeft -= 1;
      await this.setState(state);
      await this.broadcastState(state);
      this.armTimers(state);
    } else {
      await this.commitScore(state, seat, dec.category);
    }
  }

  async finishGame(state, reason) {
    this.stopBotTimer();
    await this.cancelTimer("bot");
    await this.cancelTimer("turn");
    state.phase = PHASE.FINISHED;
    state.reason = reason;
    state.finishedAt = Date.now();
    state.turnDeadline = 0;

    const ranked = this.buildRankings(state);
    state.winner = ranked.length ? ranked[0].seat : 0;

    await this.setState(state);
    await this.settleResult(state, ranked);
    await this.destroyBotsAfterSettle(state);
    await this.broadcastState(state);
  }

  async settleResult(state, ranked) {
    if (state.settledAt) return;
    state.settledAt = Date.now();
    await this.setState(state);
    await this.clearLive(state);

    if (!ranked || ranked.length < 2) return;
    const winnerSeat = ranked[0].seat;

    const db = this.env.DB;
    const now = Date.now();
    const today = dayKey(now);
    const humans = ranked.filter((r) => !r.isBot && state.seats[String(r.seat)]?.pid);
    if (!db || !humans.length) {
      state.scoreboard = ranked.map((r, i) => ({
        seat: r.seat, uid: r.uid, name: r.name, isBot: r.isBot,
        rank: i + 1, total: r.totals.total, upperBonus: r.totals.upperBonus,
        isWinner: i === 0, delta: 0
      }));
      await this.setState(state);
      return;
    }

    const pids = humans.map((r) => state.seats[String(r.seat)].pid);
    const statsMap = await loadGameStatsMap(db, "yahtzee", pids);
    const hasBot = ranked.some((r) => r.isBot);
    const weeklyGain = hasBot ? await loadWeeklyBotGains(db, "yahtzee", pids, now) : new Map();

    const ratings = [];
    const games = [];
    const ranks = [];
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const s = state.seats[String(r.seat)];
      const row = (!r.isBot && s && s.pid) ? statsMap.get(s.pid) : null;
      ratings.push(r.isBot ? botVirtualRating(r.botLevel) : (row?.rating ?? BASE_RATING));
      games.push(r.isBot ? BOT_VIRTUAL_GAMES : gamesPlayed(row));
      ranks.push(i + 1);
    }

    const rawArr = ludoDeltas({ ratings, games, ranks });
    const applied = settleWithBots(rawArr, ranked.map((r) => r.isBot), humans.length, ranked.length).applied;

    const stmts = [];
    const scoreRows = [];
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const s = state.seats[String(r.seat)];
      const won = i === 0;
      let delta = r.isBot ? 0 : (applied[i] || 0);
      const row = (!r.isBot && s && s.pid) ? statsMap.get(s.pid) : null;
      let botDay = row?.bot_day || "";
      let botGain = row?.bot_gain || 0;
      if (!r.isBot && hasBot && s && s.pid) {
        const c = capBotGain(delta, today, botDay, botGain, weeklyGain.get(s.pid) || 0);
        delta = c.delta;
        botDay = c.day;
        botGain = c.gain;
      }
      scoreRows.push({
        seat: r.seat, uid: r.uid, name: r.name, isBot: r.isBot,
        rank: i + 1, total: r.totals.total, upperBonus: r.totals.upperBonus,
        isWinner: won, delta
      });
      if (!r.isBot && s && s.pid) {
        stmts.push(upsertGameStatsStmt(db, {
          userId: s.pid, game: "yahtzee", name: s.name,
          win: won ? 1 : 0, loss: won ? 0 : 1, draw: 0,
          delta, botDay: hasBot ? botDay : "", botGain: hasBot ? botGain : 0, now
        }));
        if (hasBot && delta > 0) {
          stmts.push(upsertBotGainStmt(db, { userId: s.pid, game: "yahtzee", delta, now }));
        }
      }
    }

    state.scoreboard = scoreRows;
    await this.setState(state);

    const gameId = state.eventGameId || `${state.roomId}-${now}`;
    stmts.push(db.prepare(
      `INSERT OR IGNORE INTO games
        (game_id, room_id, game, black_user_id, white_user_id, black_name, white_name,
         winner, reason, move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
       VALUES (?, ?, 'yahtzee', ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'null', ?)`
    ).bind(
      gameId, state.roomId || "",
      pids[0] || null, pids[1] || null,
      scoreRows[0]?.name || "第 1 名",
      scoreRows[1]?.name || "第 2 名",
      winnerSeat, state.reason || "completed",
      Y.upperBonusMeta(Y.normalizeRules(state.rules).mode).rounds * ranked.length,
      Math.max(0, now - (state.startedAt || now)),
      JSON.stringify(pids),
      JSON.stringify(scoreRows),
      now
    ));

    try {
      await runBatch(db, stmts);
      this.broadcast({ type: "leaderboardUpdated" });
    } catch (e) {
      this.broadcast({ type: "leaderboardStale" });
    }

    this.judgeSettle(state, ranked.map((r, i) => ({ seat: r.seat, won: i === 0 })));

    const unlockJobs = [];
    for (let i = 0; i < ranked.length; i++) {
      const r = ranked[i];
      const s = state.seats[String(r.seat)];
      if (r.isBot || !s || !s.pid) continue;
      const keys = [];
      if (i === 0) keys.push("yahtzee_win_1");
      if (Number(r.card?.five_kind) === 50) keys.push("yahtzee_five_kind");
      if (r.totals.upperBonus > 0) keys.push("yahtzee_upper_bonus");
      if (r.totals.total >= 250) keys.push("yahtzee_score_250");
      if (keys.length) unlockJobs.push(unlockAchievements(this.env, s.pid, keys, gameId));
    }
    if (unlockJobs.length) await Promise.allSettled(unlockJobs);
  }
}
