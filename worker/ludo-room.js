// Durable Object：一个实例 = 一间「老北京飞行棋」房间
// 规则与传统飞行棋一致，只做形式替换：飞机→大一大二大三四大运小人，
// 远途飞行→大运重卡直达，终点→地道。骰子、走子、吃子、积分全部服务端权威。
import { DurableObject } from "cloudflare:workers";
import {
  TRACK, STARTS, ENTRIES, LANES, BASES, CENTER, TRUCK_CELLS, FACTIONS,
  stepPiece, coordFor, sameCell, clonePos, progressOf, boardInfo
} from "./ludo-rules.js";
import { ludoDeltas, gamesPlayed, clampRating, BASE_RATING } from "./rating.js";
import { markLive as markLiveDb, clearLive as clearLiveDb, syncRoomRow as syncRoomRowDb } from "./room-db.js";
import { initHost, pickEarliest, setHost, saveHost, hostInfo, dissolveRoom } from "./room-host.js";
import {
  ai, levelFromHeaders, ensureBot, addBot, removeBot, botLevelAt,
  isBot, isBotPid, BotScheduler,
  othersAllBots, firstBotSeat, scheduleBotReply, botGreeting, botFinishLine, botRematchLine
} from "./ai-bot.js";
import { resolveSay, SAY_MIN_INTERVAL_MS, SAY_MAX_PER_MIN } from "./chat.js";

const MAX_SEATS = 4;
const SEATS = [1, 2, 3, 4];
const MAX_SIX_STREAK = 3;   // 连掷三个 6，本回合作废（传统飞行棋规则）
const GRACE_MS = 60 * 1000;
const PHASE = { WAITING: "waiting", PLAYING: "playing", FINISHED: "finished" };

export class LudoRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.bot = new BotScheduler(this);
  }

  // ===== 连接入口 =====
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    const pid = request.headers.get("X-User-Id") || "";
    if (!pid) return new Response("请先登录", { status: 401 });
    let name = "玩家";
    try { name = decodeURIComponent(request.headers.get("X-Display-Name") || "") || "玩家"; } catch (e) { /* 默认 */ }
    name = name.trim().slice(0, 12) || "玩家";
    const uid = request.headers.get("X-User-Uid") || "";
    const silent = request.headers.get("X-Silent") === "1";
    const roomId = request.headers.get("X-Room-Id") || "";
    const mode = new URL(request.url).searchParams.get("mode") || "auto";
    let hostName = "";
    try { hostName = decodeURIComponent(request.headers.get("X-Host-Name") || ""); } catch (e) { /* 默认 */ }

    const state = await this.getState();
    state.roomId = roomId;
    initHost(state, request.headers.get("X-Host-Id") || "", "", hostName);
    if (state.hostPid === pid) { state.hostUid = uid; state.hostName = name; }
    // 人机房间：座位 2 放 bot，随后正常按入座顺序分阵营
    const botLevel = levelFromHeaders(request);
    if (botLevel) ensureBot(state, 2, botLevel);
    this.expireSeats(state);

    await this.ctx.storage.deleteAlarm();
    if (roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("UPDATE rooms SET last_active_at = ? WHERE room_id = ?")
          .bind(Date.now(), roomId).run();
      } catch (e) { /* 忽略 */ }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    for (const old of this.ctx.getWebSockets()) {
      const oa = old.deserializeAttachment();
      if (oa && oa.pid === pid) {
        old.serializeAttachment({ ...oa, kicked: true });
        try { old.send(JSON.stringify({ type: "kicked", text: "该账号已在其他窗口进入房间" })); } catch (e) { /* 已断 */ }
        try { old.close(1000, "kicked"); } catch (e) { /* 已关 */ }
      }
    }

    this.ctx.acceptWebSocket(server);
    const player = this.assignSeat(state, pid, name, uid, mode === "spectate");
    server.serializeAttachment({ pid, name, uid, silent, player, joinedAt: Date.now() });

    if (!state.hostPid && player > 0) {
      setHost(state, { pid, uid, name });
      await saveHost(this.env, state.roomId, state);
    }
    if (state.phase !== PHASE.PLAYING && !state.factions[String(player)] && player > 0) {
      // 未开局时按入座顺序分配阵营，开局后锁定
      const order = this.seatedSeats(state);
      order.forEach((seat, idx) => { state.factions[String(seat)] = idx; });
    }
    await this.setState(state);
    if (await this.hostVacancy(state)) return new Response("房间已解散", { status: 409 });

    try {
      server.send(JSON.stringify({
        type: "welcome",
        player,
        roomId,
        phase: state.phase,
        factions: state.factions || {},
        pieces: state.pieces || {},
        players: this.getPlayerList(state),
        ...hostInfo(state)
      }));
    } catch (e) { /* 忽略 */ }
    this.sendStateTo(server, state);
    this.broadcast({ type: "system", text: `${name} ${player === 0 ? "进入观战" : "加入了房间"}` }, server);
    this.broadcast({ type: "presence", action: "join", player, name }, server);
    this.broadcastState(state);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ===== 消息入口 =====
  async webSocketMessage(ws, message) {
    let data;
    try { data = JSON.parse(message); } catch (e) { return; }
    const a = ws.deserializeAttachment();
    if (!a) return;
    const state = await this.getState();
    const before = JSON.stringify(state.seats);
    this.expireSeats(state);
    if (before !== JSON.stringify(state.seats)) {
      await this.setState(state);
      await this.broadcastState(state);
      if (await this.hostVacancy(state)) return;
    }

    switch (data.type) {
      case "start": await this.handleStart(ws, a, state); break;
      case "rematch": await this.handleRematch(ws, a, state); break;
      case "rematchAccept": await this.handleRematchAccept(ws, a, state); break;
      case "rematchDecline": await this.handleRematchDecline(ws, a, state); break;
      case "addBot": await this.handleBot(ws, a, state, data, true); break;
      case "removeBot": await this.handleBot(ws, a, state, data, false); break;
      case "roll": await this.handleRoll(ws, a, state); break;
      case "move": await this.handleMove(ws, a, state, data); break;
      case "pass": await this.handlePass(ws, a, state); break;
      case "say": await this.handleSay(ws, a, state, data); break;
      case "sit":
      case "takeSeat": await this.handleSit(ws, a, state, data); break;
      case "stand": await this.handleStand(ws, a, state); break;
      case "leave": await this.handleLeave(ws, a, state, data); break;
    }
  }

  // ===== 电脑座位：房主可给任意空位补人机，支持四个座位多个电脑 =====
  async handleBot(ws, a, state, data, adding) {
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以安排电脑");
    const result = adding
      ? addBot(state, data && data.seat, data && data.level, MAX_SEATS)
      : removeBot(state, data && data.seat);
    if (!result.ok) return this.err(ws, result.error);
    if (state.phase === PHASE.WAITING) this.assignFactions(state);
    await this.setState(state);
    await this.broadcastState(state);
    this.broadcast({
      type: "system",
      text: adding ? `${result.name} 坐上了 ${data.seat} 号位` : `电脑离开了 ${data.seat} 号位`
    });
  }

  async webSocketClose(ws) {
    if (this._dissolving) return;
    const a = ws.deserializeAttachment();
    try { ws.close(); } catch (e) { /* 已关 */ }
    if (a && a.kicked) return;
    const state = await this.getState();
    if (!a || a.player === 0) {
      this.broadcast({ type: "presence", action: "leave", player: 0, name: a ? a.name : "" }, ws);
      if (await this.hostVacancy(state)) return;
      await this.broadcastState(state);
      if (this.seatedCount(state) === 0) await this.scheduleReclaim();
      return;
    }
    const seat = state.seats[String(a.player)];
    const already = seat && seat.pid === a.pid && seat.connected === false;
    if (seat && seat.pid === a.pid && !already) {
      seat.connected = false;
      seat.disconnectedAt = Date.now();
      await this.setState(state);
      this.broadcast({ type: "presence", action: "leave", player: a.player, name: a.name }, ws);
      this.broadcast({ type: "opponentLeft", text: `${a.name} 掉线了，60 秒内可重连回原座位` });
    }
    if (already) return;
    await this.broadcastState(state);
    await this.scheduleReclaim();
  }

  async webSocketError() { /* 交给 close 统一处理 */ }

  // ===== 开局 =====
  async handleStart(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能开始游戏");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局已经开始了");
    const seats = this.seatedSeats(state);
    if (seats.length < 2) return this.err(ws, "至少两人到齐才能开始");
    if (state.hostPid && a.pid !== state.hostPid) return this.err(ws, "只有房主可以开始游戏");

    await this.beginGame(state, a);
  }

  async beginGame(state, a) {
    const seats = this.seatedSeats(state);
    state.rematchBy = 0;
    state.phase = PHASE.PLAYING;
    state.turn = seats[0];
    state.dice = 0;
    state.needPass = false;
    state.sixStreak = 0;
    state.winner = 0;
    state.ranks = [];
    state.scoreboard = [];
    state.lastAction = "对局开始，掷出 6 才能派大运出发";
    state.startedAt = Date.now();
    state.finishedAt = 0;
    state.pieces = {};
    state.factions = {};
    seats.forEach((seat, idx) => {
      state.factions[String(seat)] = idx;
      state.pieces[String(seat)] = [0, 1, 2, 3].map((i) => ({ z: "base", i }));
    });
    state.history = [];
    state.replay = {
      v: 1,
      initial: {
        seats: seats.map((s) => ({ seat: s, name: state.seats[String(s)].name, faction: state.factions[String(s)] })),
        pieces: JSON.parse(JSON.stringify(state.pieces)),
        startedAt: state.startedAt
      },
      events: []
    };

    await this.setState(state);
    await this.markLive(state);
    await this.broadcastState(state);
    this.broadcast({ type: "started" });
    this.broadcast({ type: "system", text: "对局开始，掷出 6 派大运出发" });
    botGreeting(this, state);
    this.kickBot();
  }

  // ===== 再来一局：电脑自动同意，真人按邀请/同意走 =====
  async handleRematch(ws, a, state) {
    if (a.player === 0) return this.err(ws, "观战者不能邀请重开");
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "本局还没结束");
    if (state.seats[String(a.player)]?.pid !== a.pid) return this.err(ws, "座位已失效");
    if (state.rematchBy && state.rematchBy !== a.player) return this.err(ws, "已经有人在邀请了");

    state.rematchBy = a.player;
    await this.setState(state);
    this.broadcast({
      type: "rematchRequested", by: a.player, name: a.name,
      bot: othersAllBots(state, a.player)
    });

    if (othersAllBots(state, a.player)) {
      const botSeat = firstBotSeat(state, a.player);
      setTimeout(async () => {
        const st = await this.getState();
        if (st.phase !== PHASE.FINISHED || st.rematchBy !== a.player) return;
        await this.beginGame(st, a);
        if (botSeat) botRematchLine(this, st, botSeat);
      }, 750);
    }
  }

  async handleRematchAccept(ws, a, state) {
    if (a.player === 0) return;
    if (state.phase !== PHASE.FINISHED) return this.err(ws, "本局还没结束");
    if (!state.rematchBy) return this.err(ws, "当前没有邀请");
    if (state.rematchBy === a.player) return this.err(ws, "需要等对方同意");
    if (state.seats[String(a.player)]?.pid !== a.pid) return this.err(ws, "座位已失效");
    await this.beginGame(state, a);
    this.broadcast({ type: "system", text: "双方同意，新的一局开始了" });
  }

  async handleRematchDecline(ws, a, state) {
    if (a.player === 0) return;
    if (!state.rematchBy || state.rematchBy === a.player) return;
    state.rematchBy = 0;
    await this.setState(state);
    this.broadcast({ type: "rematchDeclined", text: "对方拒绝了重开邀请" });
  }

  // ===== 掷骰：服务端权威 =====
  async handleRoll(ws, a, state) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    if (a.player === 0 || a.player !== state.turn) return this.err(ws, "还没轮到你掷骰");
    if (state.dice) return this.err(ws, "请先走棋或过牌");

    const buf = new Uint8Array(1);
    crypto.getRandomValues(buf);
    const value = (buf[0] % 6) + 1;
    state.dice = value;
    state.sixStreak = value === 6 ? (state.sixStreak || 0) + 1 : 0;
    state.lastAction = `${this.seatName(state, a.player)} 掷出 ${value}`;
    this.recordEvent(state, { t: "roll", seat: a.player, value });

    // 连掷三个 6：本次点数作废并交出回合，避免无限连掷
    if (value === 6 && state.sixStreak >= MAX_SIX_STREAK) {
      state.dice = 0;
      state.needPass = false;
      state.sixStreak = 0;
      state.lastAction = `${this.seatName(state, a.player)} 连掷三个 6，回合作废`;
      this.recordEvent(state, { t: "burn", seat: a.player });
      this.advanceTurn(state, a.player);
      await this.setState(state);
      this.broadcast({ type: "rolled", seat: a.player, value, needPass: false, burned: true });
      this.broadcast({ type: "system", text: `${this.seatName(state, a.player)} 连掷三个 6，回合作废` });
      await this.broadcastState(state);
      this.kickBot();
      return;
    }

    const moves = this.legalMoves(state, a.player, value);
    state.needPass = moves.length === 0;

    await this.setState(state);
    this.broadcast({ type: "rolled", seat: a.player, value, needPass: state.needPass });
    this.broadcast({ type: "system", text: `${this.seatName(state, a.player)} 掷出 ${value}` });
    await this.broadcastState(state);
    this.kickBot();
  }

  legalMoves(state, seat, value) {
    const faction = state.factions[String(seat)];
    const list = state.pieces[String(seat)] || [];
    const out = [];
    list.forEach((p, idx) => {
      if (!p || p.z === "home") return;
      if (p.z === "base") { if (value === 6) out.push(idx); return; }
      out.push(idx);
    });
    return out;
  }

  // ===== 走棋 =====
  async handleMove(ws, a, state, data) {
    if (state.phase !== PHASE.PLAYING) return this.err(ws, "对局还没开始");
    if (a.player === 0 || a.player !== state.turn) return this.err(ws, "还没轮到你走棋");
    if (!state.dice) return this.err(ws, "请先掷骰");
    const idx = Number(data && data.piece);
    if (!this.legalMoves(state, a.player, state.dice).includes(idx)) {
      return this.err(ws, "这枚大运现在不能走");
    }

    const seat = a.player;
    const faction = state.factions[String(seat)];
    const pieces = state.pieces[String(seat)];
    const from = clonePos(pieces[idx]);
    const walked = from.z === "base" ? null : stepPiece(from, faction, state.dice);
    const to = walked ? walked.pos : { z: "track", i: STARTS[faction] };
    const effects = walked ? walked.events : [{ t: "takeoff", seat, faction }];

    pieces[idx] = to;
    this.recordEvent(state, {
      t: from.z === "base" ? "takeoff" : "move", seat, piece: idx,
      from, to, steps: state.dice, effects
    });
    this.broadcast({ type: "moved", seat, piece: idx, from, to, steps: state.dice, effects });

    // 吃子：踩到对方大运，对方回营，己方再来一次
    let captured = false;
    if (to.z === "track") {
      for (const other of this.seatedSeats(state)) {
        if (other === seat) continue;
        (state.pieces[String(other)] || []).forEach((op, oi) => {
          if (op && op.z === "track" && op.i === to.i) {
            state.pieces[String(other)][oi] = { z: "base", i: oi };
            captured = true;
            this.recordEvent(state, { t: "capture", by: seat, victim: other, piece: oi, at: to.i });
            this.broadcast({ type: "captured", by: seat, victim: other, piece: oi });
          }
        });
      }
    }

    // 只有真正停在 home 才算抵达；点位超出会回弹到归家道，不能播报"进地道"
    if (to.z === "home") {
      state.homeShow = { seat, piece: idx, seq: state.turnSeq || 0 };
      this.broadcast({ type: "arrived", seat, piece: idx });
    }

    const done = pieces.every((p) => p && p.z === "home");
    state.dice = 0;
    state.needPass = false;
    state.lastAction = captured
      ? `${this.seatName(state, seat)} 逮住对手，再来一次`
      : state.sixStreak
        ? `${this.seatName(state, seat)} 掷出 6，再来一次`
        : `${this.seatName(state, seat)} 前进一步`;

    if (done) { await this.finishGame(state, seat); return; }

    // 掷 6 / 吃子 → 再来一次
    if (state.sixStreak > 0 || captured) {
      await this.setState(state);
      await this.broadcastState(state);
      this.kickBot();
      return;
    }
    this.advanceTurn(state, seat);
    await this.setState(state);
    await this.broadcastState(state);
    this.kickBot();
  }

  async handlePass(ws, a, state) {
    if (state.phase !== PHASE.PLAYING || a.player !== state.turn) return this.err(ws, "还没轮到你");
    if (!state.needPass) return this.err(ws, "现在有棋可走，不能过牌");
    this.recordEvent(state, { t: "pass", seat: a.player, value: state.dice });
    state.dice = 0;
    state.needPass = false;
    state.lastAction = `${this.seatName(state, a.player)} 无棋可走，过牌`;
    this.advanceTurn(state, a.player);
    await this.setState(state);
    await this.broadcastState(state);
    this.kickBot();
  }

  // ===== 局内快捷发言：白名单 + 防刷屏，与另外两款游戏一致 =====
  async handleSay(ws, a, state, data) {
    const resolved = resolveSay(data);
    if (!resolved) return this.err(ws, "这条消息不可用");
    const now = Date.now();
    if (now - (a.lastSayAt || 0) < SAY_MIN_INTERVAL_MS) return this.err(ws, "说太快了，缓一缓");

    let windowStart = a.sayWindowStart || 0;
    let count = a.sayCount || 0;
    if (!windowStart || now - windowStart > 60000) { windowStart = now; count = 0; }
    if (count >= SAY_MAX_PER_MIN) return this.err(ws, "发言太频繁，休息一下");

    ws.serializeAttachment({ ...a, lastSayAt: now, sayWindowStart: windowStart, sayCount: count + 1 });
    this.broadcast({
      type: "say", player: a.player, name: a.name, uid: a.uid || "",
      kind: resolved.kind, text: resolved.text || "", emoji: resolved.emoji || "", tone: resolved.tone || ""
    });
    scheduleBotReply(this, state, a.player, resolved);
  }

  // 未开局时按座位顺序重排阵营；补电脑/换座后调用，避免颜色与座位对不上
  assignFactions(state) {
    const order = this.seatedSeats(state);
    state.factions = {};
    order.forEach((seat, idx) => { state.factions[String(seat)] = idx; });
  }

  advanceTurn(state, from) {
    const seats = this.seatedSeats(state);
    if (!seats.length) return;
    const at = seats.indexOf(from);
    state.turn = seats[(at + 1) % seats.length];
    state.sixStreak = 0;
    // 每次换手算一个"回合"，地道里的展示棋靠它判断何时收回营地
    state.turnSeq = (state.turnSeq || 0) + 1;
  }

  // ===== 终局与结算 =====
  async finishGame(state, winnerSeat) {
    if (state.phase === PHASE.FINISHED) return;      // 幂等：并发消息不重复结算
    state.phase = PHASE.FINISHED;
    state.winner = winnerSeat;
    state.finishedAt = Date.now();

    const seats = this.seatedSeats(state);
    const score = (seat) => (state.pieces[String(seat)] || [])
      .reduce((sum, p) => sum + progressOf(p, state.factions[String(seat)]), 0);
    const rest = seats.filter((s) => s !== winnerSeat).sort((x, y) => score(y) - score(x));
    const order = [winnerSeat, ...rest];
    state.ranks = order;

    // 含电脑的对局不计积分：电脑不进场，真人之间也无法保证零和（尤其电脑夺冠时）
    const hasBot = seats.some((seat) => isBotPid(state.seats[String(seat)]?.pid || ""));
    const humans = hasBot ? [] : order.filter((seat) => !isBotPid(state.seats[String(seat)]?.pid || ""));
    const ratings = [];
    const games = [];
    for (const seat of humans) {
      const pid = state.seats[String(seat)]?.pid || "";
      try {
        const row = await this.env.DB.prepare(
          "SELECT rating, wins, losses, draws FROM game_stats WHERE game = 'ludo' AND user_id = ?"
        ).bind(pid).first();
        ratings.push(row?.rating ?? BASE_RATING);
        games.push(gamesPlayed(row));
      } catch (e) {
        ratings.push(BASE_RATING);
        games.push(0);
      }
    }
    const humanRanks = humans.map((_, i) => i + 1);
    const deltas = humans.length >= 2
      ? ludoDeltas({ ratings, games, ranks: humanRanks })
      : new Array(humans.length).fill(0);
    const deltaBySeat = new Map(humans.map((seat, i) => [seat, deltas[i] || 0]));

    state.scoreboard = order.map((seat, i) => ({
      seat,
      name: state.seats[String(seat)]?.name || "玩家",
      rank: i + 1,
      isBot: isBotPid(state.seats[String(seat)]?.pid || ""),
      rated: humans.length >= 2 && deltaBySeat.has(seat),
      delta: deltaBySeat.get(seat) || 0,
      done: i === 0
    }));

    this.recordEvent(state, { t: "win", seat: winnerSeat });
    botFinishLine(this, state, winnerSeat);
    await this.setState(state);
    this.broadcast({ type: "finished", winner: winnerSeat, scoreboard: state.scoreboard });
    this.broadcast({ type: "system", text: `${this.seatName(state, winnerSeat)} 全员进地道，本局结束` });
    await this.recordResult(state, winnerSeat);
    await this.broadcastState(state);
  }

  async recordResult(state, winnerSeat) {
    const db = this.env.DB;
    if (!db) return;
    const seats = this.seatedSeats(state);
    if (!seats.length) return;
    await this.clearLive(state);
    const now = Date.now();
    const scoreboard = state.scoreboard || [];
    const deltaBySeat = new Map(scoreboard.map((r) => [r.seat, r.delta || 0]));
    const statements = [];
    for (const seat of seats) {
      const s = state.seats[String(seat)];
      if (!s || !s.pid || isBotPid(s.pid)) continue;
      const d = deltaBySeat.get(seat) || 0;
      const win = seat === winnerSeat ? 1 : 0;
      statements.push(db.prepare(
        `INSERT INTO game_stats (user_id, game, name, wins, losses, draws, rating, updated_at)
         VALUES (?, 'ludo', ?, ?, ?, 0, ?, ?)
         ON CONFLICT(user_id, game) DO UPDATE SET
           name = excluded.name,
           wins = wins + excluded.wins,
           losses = losses + excluded.losses,
           rating = MAX(100, rating + ?),
           updated_at = excluded.updated_at`
      ).bind(s.pid, s.name, win, win ? 0 : 1, clampRating(BASE_RATING + d), now, d));
    }
    const participants = seats.map((n) => state.seats[String(n)].pid)
      .filter((pid) => pid && !isBotPid(pid));
    statements.push(db.prepare(
      `INSERT INTO games (game_id, room_id, game, black_user_id, white_user_id,
                          black_name, white_name, winner, reason,
                          move_count, duration_ms, moves, players_json, score_json, replay_json, played_at)
       VALUES (?, ?, 'ludo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      `${state.roomId}-${now}`, state.roomId,
      state.seats["1"]?.pid && !isBotPid(state.seats["1"].pid) ? state.seats["1"].pid : null,
      state.seats["2"]?.pid && !isBotPid(state.seats["2"].pid) ? state.seats["2"].pid : null,
      state.seats["1"]?.name || "", state.seats["2"]?.name || "",
      winnerSeat, "didao",
      (state.history || []).length,
      Math.max(0, now - (state.startedAt || now)),
      JSON.stringify(state.history || []),
      JSON.stringify(participants),
      JSON.stringify(scoreboard),
      state.replay ? JSON.stringify(state.replay) : "",
      now
    ));
    try { await db.batch(statements); }
    catch (e) { this.broadcast({ type: "leaderboardStale" }); return; }
    this.broadcast({ type: "leaderboardUpdated" });
  }

  // ===== 座位 / 房主 =====
  async handleSit(ws, a, state, data) {
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中，不能换座位");
    const want = Number(data && data.seat);
    const current = this.seatedSeats(state).find((n) => state.seats[String(n)].pid === a.pid);
    let target = SEATS.includes(want) ? want : 0;
    if (target && state.seats[String(target)] && state.seats[String(target)].pid !== a.pid) {
      return this.err(ws, "这个座位已经有人了");
    }
    if (!target) target = SEATS.find((n) => !state.seats[String(n)] || state.seats[String(n)].pid === a.pid) || 0;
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
    this.seatedSeats(state).forEach((n, idx) => { state.factions[String(n)] = idx; });
    await this.setState(state);
    ws.serializeAttachment({ ...a, player: target });
    ws.send(JSON.stringify({ type: "seat", player: target }));
    await this.broadcastState(state);
    this.broadcast({ type: "seatChanged", player: target, name: a.name });
  }

  async handleStand(ws, a, state) {
    if (a.player === 0) return this.err(ws, "你已经在观战席");
    if (state.phase === PHASE.PLAYING) return this.err(ws, "对局进行中，不能退出座位");
    if (state.seats[String(a.player)] && state.seats[String(a.player)].pid === a.pid) {
      state.seats[String(a.player)] = null;
    }
    this.seatedSeats(state).forEach((n, idx) => { state.factions[String(n)] = idx; });
    await this.setState(state);
    ws.serializeAttachment({ ...a, player: 0 });
    ws.send(JSON.stringify({ type: "seat", player: 0 }));
    await this.broadcastState(state);
  }

  async handleLeave(ws, a, state, data) {
    if (this._dissolving) return;
    const players = this.playerEntries(state);
    if (state.hostPid === a.pid) {
      const requested = players.find((p) => p.pid !== a.pid && p.uid && p.uid === (data && data.nextHostUid));
      const next = requested || pickEarliest(players, a.pid);
      if (!next) { await dissolveRoom(this, state, "房主已离开，房间已解散"); return; }
      setHost(state, next);
      await this.setState(state);
      await saveHost(this.env, state.roomId, state);
      this.broadcast({ type: "hostChanged", ...hostInfo(state) });
      this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    }
    if (a.player !== 0 && state.phase === PHASE.PLAYING) {
      this.abortGame(state, `${a.name} 离开了，本局作废`);
    }
    this.releaseSeat(state, a);
    await this.setState(state);
    await this.broadcastState(state);
    try { ws.send(JSON.stringify({ type: "left" })); } catch (e) { /* 已断 */ }
    try { ws.close(1000, "leave"); } catch (e) { /* 已关 */ }
  }

  async hostVacancy(state) {
    if (this._dissolving || !state.hostPid) return false;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (a && a.pid === state.hostPid && !a.kicked) return false;
    }
    const next = pickEarliest(this.playerEntries(state), state.hostPid);
    if (!next) { await dissolveRoom(this, state, "房主已离开，房间已解散"); return true; }
    setHost(state, next);
    await this.setState(state);
    await saveHost(this.env, state.roomId, state);
    this.broadcast({ type: "hostChanged", ...hostInfo(state) });
    this.broadcast({ type: "system", text: `房主已转交给 ${state.hostName}` });
    return false;
  }

  playerEntries(state) {
    return this.seatedSeats(state)
      .filter((n) => !isBot(state, n))
      .map((n) => ({ seat: n, ...state.seats[String(n)] }));
  }

  releaseSeat(state, a) {
    if (a.player !== 0 && state.seats[String(a.player)] && state.seats[String(a.player)].pid === a.pid) {
      state.seats[String(a.player)] = null;
    }
  }

  abortGame(state, text) {
    state.phase = PHASE.WAITING;
    state.pieces = {};
    state.dice = 0;
    state.needPass = false;
    state.winner = 0;
    state.scoreboard = [];
    state.replay = null;
    state.lastAction = text;
  }

  // ===== 回收 =====
  async scheduleReclaim() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.setAlarm(Date.now() + GRACE_MS + 5000);
  }

  async alarm() {
    const state = await this.getState();
    if (await this.hostVacancy(state)) return;
    if (this.ctx.getWebSockets().length > 0) return;
    if (state.phase === PHASE.PLAYING) this.abortGame(state, "全员掉线，本局作废");
    const roomId = state.roomId || "";
    await this.clearLive(state);
    await this.ctx.storage.deleteAll();
    // 与其他两种房间一致：号码必须从 rooms 表删掉，否则首页/排行榜会留下幽灵房间
    if (roomId && this.env.DB) {
      try {
        await this.env.DB.prepare("DELETE FROM rooms WHERE room_id = ?").bind(roomId).run();
      } catch (e) { /* 忽略 */ }
    }
  }

  // ===== 工具 =====
  err(ws, text) { ws.send(JSON.stringify({ type: "error", text })); }
  recordEvent(state, event) {
    state.history = state.history || [];
    state.history.push(event);
    if (state.replay && Array.isArray(state.replay.events)) state.replay.events.push(event);
  }

  // ===== 人机：骰子仍由服务端生成，bot 只选棋子 =====
  kickBot() {
    this.bot.schedule(async () => {
      const state = await this.getState();
      if (state.phase !== PHASE.PLAYING || !isBot(state, state.turn)) return;
      await this.botTurn(state);
      const after = await this.getState();
      // 掷 6 / 吃子会保留回合，继续让 bot 走；轮到真人就停
      if (after.phase === PHASE.PLAYING && isBot(after, after.turn)) this.kickBot();
    }, 380);
  }

  moveSummary(state, seat, idx) {
    const faction = state.factions[String(seat)];
    const pieces = state.pieces[String(seat)] || [];
    const from = clonePos(pieces[idx]);
    const walked = from.z === "base" ? null : stepPiece(from, faction, state.dice);
    const to = walked ? walked.pos : { z: "track", i: STARTS[faction] };
    const events = walked ? walked.events : [{ t: "takeoff" }];
    // 吃子价值按被吃棋子的进度算；风险按"对手掷出确切点数的概率"算（每个点数 1/6）
    let capture = 0, captureValue = 0, risk = 0, threatValue = 0;
    if (to.z === "track") {
      for (const other of this.seatedSeats(state)) {
        if (other === seat) continue;
        const of = state.factions[String(other)];
        let baseThreat = false;
        for (const op of state.pieces[String(other)] || []) {
          if (!op) continue;
          if (op.z === "track") {
            if (op.i === to.i) {
              capture++;
              captureValue += progressOf(op, of);
            }
            const dist = (to.i - op.i + 52) % 52;
            if (dist >= 1 && dist <= 6) risk += 1 / 6;
            const ahead = (op.i - to.i + 52) % 52;
            if (ahead >= 1 && ahead <= 6) threatValue += progressOf(op, of) / 6;
          } else if (op.z === "base" && to.i === STARTS[of]) {
            // 对手在营地，掷 6 起飞正好踩到你的落点；同一对手最多算一次
            baseThreat = true;
          }
        }
        if (baseThreat) risk += 1 / 6;
      }
      if (risk > 1) risk = 1;
    }
    return {
      idx, to, from, events,
      takeoff: from.z === "base",
      home: to.z === "home",
      lane: to.z === "lane",
      bounce: events.some((e) => e.t === "bounce"),
      entersLane: to.z === "lane" && from.z !== "lane",
      jump: events.some((e) => e.t === "jump"),
      truck: events.some((e) => e.t === "truck"),
      capture, captureValue, risk, threatValue,
      loss: progressOf(to, faction),
      progress: progressOf(to, faction) - progressOf(from, faction)
    };
  }

  async botTurn(state) {
    const seat = state.turn;
    const bot = state.bots[String(seat)];
    if (!bot) return;
    if (!state.dice) {
      const buf = new Uint8Array(1);
      crypto.getRandomValues(buf);
      const value = (buf[0] % 6) + 1;
      state.dice = value;
      state.sixStreak = value === 6 ? (state.sixStreak || 0) + 1 : 0;
      state.lastAction = `${bot.name} 掷出 ${value}`;
      this.recordEvent(state, { t: "roll", seat, value });
      if (value === 6 && state.sixStreak >= MAX_SIX_STREAK) {
        state.dice = 0;
        state.needPass = false;
        state.sixStreak = 0;
        state.lastAction = `${bot.name} 连掷三个 6，回合作废`;
        this.recordEvent(state, { t: "burn", seat });
        this.advanceTurn(state, seat);
        await this.setState(state);
        this.broadcast({ type: "rolled", seat, value, needPass: false, burned: true });
        this.broadcast({ type: "system", text: `${bot.name} 连掷三个 6，回合作废` });
        await this.broadcastState(state);
        return;
      }
      const moves = this.legalMoves(state, seat, value);
      state.needPass = moves.length === 0;
      await this.setState(state);
      this.broadcast({ type: "rolled", seat, value, needPass: state.needPass });
      this.broadcast({ type: "system", text: `${bot.name} 掷出 ${value}` });
      await this.broadcastState(state);
      return;
    }
    if (state.needPass) {
      this.recordEvent(state, { t: "pass", seat, value: state.dice });
      state.dice = 0; state.needPass = false;
      state.lastAction = `${bot.name} 无棋可走，过牌`;
      this.advanceTurn(state, seat);
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    const choices = this.legalMoves(state, seat, state.dice)
      .map((idx) => this.moveSummary(state, seat, idx));
    const opponents = this.seatedSeats(state).filter((n) => n !== seat).map((n) => {
      const list = state.pieces[String(n)] || [];
      return {
        seat: n,
        progress: list.reduce((sum, p) => sum + progressOf(p, state.factions[String(n)]), 0),
        home: list.filter((p) => p && p.z === "home").length
      };
    });
    const idx = ai().ludoMove({ moves: choices, opponents }, bot.level, { seed: Date.now() + seat });
    const pick = choices.find((m) => m.idx === idx) || choices[0];
    if (!pick) return;
    await this.botMove(state, seat, pick, bot.name);
  }

  async botMove(state, seat, pick, botName) {
    const faction = state.factions[String(seat)];
    const pieces = state.pieces[String(seat)];
    const idx = pick.idx;
    pieces[idx] = pick.to;
    this.recordEvent(state, {
      t: pick.takeoff ? "takeoff" : "move", seat, piece: idx,
      from: pick.from, to: pick.to, steps: state.dice, effects: pick.events
    });
    this.broadcast({ type: "moved", seat, piece: idx, from: pick.from,
      to: pick.to, steps: state.dice, effects: pick.events });

    let captured = false;
    if (pick.to.z === "track") {
      for (const other of this.seatedSeats(state)) {
        if (other === seat) continue;
        (state.pieces[String(other)] || []).forEach((op, oi) => {
          if (op && op.z === "track" && op.i === pick.to.i) {
            state.pieces[String(other)][oi] = { z: "base", i: oi };
            captured = true;
            this.recordEvent(state, { t: "capture", by: seat, victim: other, piece: oi, at: pick.to.i });
            this.broadcast({ type: "captured", by: seat, victim: other, piece: oi });
          }
        });
      }
    }
    if (pick.to.z === "home") {
      state.homeShow = { seat, piece: idx, seq: state.turnSeq || 0 };
      this.broadcast({ type: "arrived", seat, piece: idx });
    }

    const done = pieces.every((p) => p && p.z === "home");
    state.dice = 0;
    state.needPass = false;
    state.lastAction = captured ? `${botName} 逮住对手，再来一次`
      : `${botName} 的大运前进${state.sixStreak ? "（额外回合）" : ""}`;
    if (done) { await this.finishGame(state, seat); return; }
    if (state.sixStreak > 0 || captured) {
      await this.setState(state);
      await this.broadcastState(state);
      return;
    }
    this.advanceTurn(state, seat);
    await this.setState(state);
    await this.broadcastState(state);
  }

  getPlayerList(state) {
    const list = [];
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (!s) continue;
      list.push({
        player: n, name: s.name, uid: s.uid || "", connected: s.connected,
        faction: state.factions[String(n)] ?? 0,
        isBot: !!s.isBot, botLevel: botLevelAt(state, n),
        isHost: s.pid === state.hostPid, joinedAt: s.joinedAt || 0
      });
    }
    const spectators = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment();
      if (!a || a.player !== 0 || a.silent) continue;
      const key = a.pid || a.name;
      if (!spectators.has(key)) spectators.set(key, {
        player: 0, name: a.name, uid: a.uid || "", connected: true,
        isHost: a.pid === state.hostPid, joinedAt: a.joinedAt || 0
      });
    }
    return list.concat([...spectators.values()]);
  }

  snapshotFor(state, seat) {
    return {
      type: "state",
      you: seat,
      phase: state.phase,
      players: this.getPlayerList(state),
      factions: state.factions || {},
      pieces: state.pieces || {},
      turn: state.turn,
      rematchBy: state.rematchBy || 0,
      turnSeq: state.turnSeq || 0,
      homeShow: state.homeShow || null,
      dice: state.dice || 0,
      needPass: !!state.needPass,
      winner: state.winner || 0,
      ranks: state.ranks || [],
      scoreboard: state.scoreboard || [],
      lastAction: state.lastAction || "",
      seatedCount: this.seatedCount(state),
      canStart: state.phase !== PHASE.PLAYING && this.seatedCount(state) >= 2,
      maxSeats: MAX_SEATS,
      ...hostInfo(state),
      roomId: state.roomId
    };
  }

  sendStateTo(ws, state) {
    const a = ws.deserializeAttachment();
    try { ws.send(JSON.stringify(this.snapshotFor(state, a ? a.player : 0))); } catch (e) { /* 已断 */ }
  }

  async broadcastState(stateArg) {
    const state = stateArg || (await this.getState());
    for (const ws of this.ctx.getWebSockets()) this.sendStateTo(ws, state);
    await this.syncRoomRow(state);
  }

  broadcast(msg, exclude = null) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(text); } catch (e) { /* 已断 */ }
    }
  }

  async markLive(state) {
    const players = this.seatedSeats(state)
      .map((n) => state.seats[String(n)])
      .filter((s) => s && s.pid && !isBotPid(s.pid));
    await markLiveDb(this.env, "ludo", state.roomId, players);
  }

  async clearLive(state) {
    const ids = this.seatedSeats(state).map((n) => state.seats[String(n)]?.pid).filter(Boolean);
    await clearLiveDb(this.env, "ludo", ids);
  }

  async syncRoomRow(state) {
    await syncRoomRowDb(this.env, state.roomId, this.seatedCount(state), state.phase, MAX_SEATS, this);
  }

  async getState() { return (await this.ctx.storage.get("state")) || this.defaultState(); }
  async setState(state) { await this.ctx.storage.put("state", state); }

  defaultState() {
    return {
      phase: PHASE.WAITING, roomId: "",
      seats: Object.fromEntries(SEATS.map((n) => [String(n), null])),
      factions: {}, pieces: {}, turn: 1, dice: 0, needPass: false, sixStreak: 0,
      turnSeq: 0, homeShow: null, rematchBy: 0,
      winner: 0, ranks: [], scoreboard: [], history: [], replay: null,
      lastAction: "", startedAt: 0, finishedAt: 0,
      hostPid: "", hostUid: "", hostName: ""
    };
  }

  seatedSeats(state) { return SEATS.filter((n) => !!state.seats[String(n)]); }
  seatedCount(state) { return this.seatedSeats(state).length; }
  seatName(state, seat) { return state.seats[String(seat)]?.name || "玩家"; }

  assignSeat(state, pid, name, uid, spectate = false) {
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (s && s.pid === pid) {
        s.connected = true; s.disconnectedAt = 0; s.name = name;
        if (uid) s.uid = uid;
        return n;
      }
    }
    if (spectate) return 0;
    for (const n of SEATS) {
      if (!state.seats[String(n)]) {
        state.seats[String(n)] = {
          pid, uid: uid || "", name, connected: true, disconnectedAt: 0, joinedAt: Date.now()
        };
        return n;
      }
    }
    return 0;
  }

  expireSeats(state) {
    const now = Date.now();
    let changed = false;
    for (const n of SEATS) {
      const s = state.seats[String(n)];
      if (!s || s.isBot || s.connected || !s.disconnectedAt) continue;
      if (now - s.disconnectedAt > GRACE_MS) {
        state.seats[String(n)] = null;
        changed = true;
      }
    }
    if (changed && state.phase === PHASE.PLAYING) this.abortGame(state, "有人离开，本局作废");
  }
}

// 供路由/前端展示的棋盘数据（同一份几何）
export { boardInfo, TRACK, STARTS, ENTRIES, LANES, BASES, CENTER, TRUCK_CELLS, FACTIONS };
