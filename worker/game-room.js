// Durable Object：一个实例 = 一个棋牌房间
// 负责：玩家身份、棋盘状态、落子校验、胜负判定、消息广播
import { DurableObject } from "cloudflare:workers";

const SIZE = 15;

export class GameRoom extends DurableObject {
  // 玩家连接进来
  async fetch(request) {
    const url = new URL(request.url);
    const name = (url.searchParams.get("name") || "玩家").slice(0, 12);

    // 校验必须是 WebSocket 升级请求
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // 关键：用 acceptWebSocket（不是 server.accept()），才能休眠省钱
    this.ctx.acceptWebSocket(server);

    // 分配身份：第一个连的是黑棋(1)，第二个是白棋(2)
    const sockets = this.ctx.getWebSockets();
    const player = sockets.length === 1 ? 1 : sockets.length === 2 ? 2 : 0; // 0=观众
    server.serializeAttachment({ name, player });

    // 如果是房间第一个人，初始化棋盘状态
    const state = await this.getState();
    if (sockets.length === 1 && !state.started) {
      await this.setState({
        board: Array.from({ length: SIZE }, () => new Array(SIZE).fill(0)),
        currentPlayer: 1,
        winner: 0,
        started: true
      });
    }

    // 发欢迎消息给新玩家（带上他的身份和当前棋盘）
    const fresh = await this.getState();
    server.send(JSON.stringify({
      type: "welcome",
      player,
      board: fresh.board,
      currentPlayer: fresh.currentPlayer,
      winner: fresh.winner,
      players: this.getPlayerList()
    }));

    // 广播有人加入
    this.broadcast({ type: "system", text: `${name} 加入了房间` }, server);
    // 通知所有人最新玩家列表
    this.broadcast({ type: "players", players: this.getPlayerList() });

    return new Response(null, { status: 101, webSocket: client });
  }

  // 收到玩家消息（休眠唤醒后也会走这里）
  async webSocketMessage(ws, message) {
    let data;
    try {
      data = JSON.parse(message);
    } catch (e) {
      return;
    }

    const attachment = ws.deserializeAttachment();
    if (!attachment) return;
    const { name, player } = attachment;

    if (data.type === "move") {
      await this.handleMove(ws, data, player);
    } else if (data.type === "restart") {
      await this.handleRestart(ws, player);
    }
  }

  // 处理落子
  async handleMove(ws, data, player) {
    const state = await this.getState();

    // 观众不能落子
    if (player === 0) {
      ws.send(JSON.stringify({ type: "error", text: "房间已满，你只能观战" }));
      return;
    }
    // 游戏已结束
    if (state.winner) {
      ws.send(JSON.stringify({ type: "error", text: "本局已结束，请等待重开" }));
      return;
    }
    // 还没轮到他
    if (state.currentPlayer !== player) {
      ws.send(JSON.stringify({ type: "error", text: "还没轮到你" }));
      return;
    }

    const row = data.row, col = data.col;
    // 坐标校验
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 0 || row >= SIZE || col < 0 || col >= SIZE) {
      ws.send(JSON.stringify({ type: "error", text: "落子位置无效" }));
      return;
    }
    // 不能覆盖已有棋子
    if (state.board[row][col] !== 0) {
      ws.send(JSON.stringify({ type: "error", text: "这里已经有棋子了" }));
      return;
    }

    // 落子
    state.board[row][col] = player;
    const line = checkWinner(state.board, row, col, player);
    if (line) {
      state.winner = player;
      await this.setState(state);
      this.broadcast({
        type: "move",
        row, col, player,
        board: state.board,
        winner: player,
        winLine: line,
        currentPlayer: player
      });
      this.broadcast({ type: "system", text: `${player === 1 ? "黑棋" : "白棋"}获胜！` });
      // 写入战绩到 D1（胜者 +1 胜，败者 +1 负）
      await this.recordResult(player);
    } else {
      state.currentPlayer = player === 1 ? 2 : 1;
      await this.setState(state);
      this.broadcast({
        type: "move",
        row, col, player,
        board: state.board,
        winner: 0,
        currentPlayer: state.currentPlayer
      });
    }
  }

  // 处理重开
  async handleRestart(ws, player) {
    if (player === 0) return;
    const state = await this.getState();
    state.board = Array.from({ length: SIZE }, () => new Array(SIZE).fill(0));
    state.currentPlayer = 1;
    state.winner = 0;
    await this.setState(state);
    this.broadcast({
      type: "restart",
      board: state.board,
      currentPlayer: 1,
      winner: 0
    });
    this.broadcast({ type: "system", text: "新的一局开始了" });
  }

  // 玩家断开
  async webSocketClose(ws, code, reason, wasClean) {
    const attachment = ws.deserializeAttachment();
    if (attachment) {
      this.broadcast({ type: "system", text: `${attachment.name} 离开了房间` });
    }
    try { ws.close(); } catch (e) { /* 已关闭 */ }
    this.broadcast({ type: "players", players: this.getPlayerList() });
  }

  // ===== 战绩写入 =====

  // 对局结束时把双方战绩写入 D1
  // winner: 1=黑胜 2=白胜
  async recordResult(winner) {
    const db = this.env.DB;
    if (!db) return; // 没有绑定数据库时跳过

    // 找到黑方和白方的昵称（从连接的 attachment 恢复）
    const players = this.getPlayerList();
    const winnerInfo = players.find(p => p.player === winner);
    const loserInfo = players.find(p => p.player === (winner === 1 ? 2 : 1));

    // 胜者 +1 胜
    if (winnerInfo && winnerInfo.name) {
      await this.upsertPlayer(db, winnerInfo.name, 1, 0);
    }
    // 败者 +1 负
    if (loserInfo && loserInfo.name) {
      await this.upsertPlayer(db, loserInfo.name, 0, 1);
    }

    // 通知客户端排行榜可能已更新
    this.broadcast({ type: "leaderboardUpdated" });
  }

  // 插入或更新玩家战绩（SQLite UPSERT）
  async upsertPlayer(db, name, winDelta, lossDelta) {
    await db.prepare(
      `INSERT INTO players (name, wins, losses) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET
         wins = wins + excluded.wins,
         losses = losses + excluded.losses`
    ).bind(name, winDelta, lossDelta).run();
  }

  // ===== 工具方法 =====

  // 向房间内所有人广播（exclude 用于排除发送者）
  broadcast(msg, exclude = null) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      try { ws.send(data); } catch (e) { /* 连接已断 */ }
    }
  }

  // 当前玩家列表（从连接的 attachment 恢复，休眠后仍可用）
  getPlayerList() {
    return this.ctx.getWebSockets().map((ws) => {
      const a = ws.deserializeAttachment();
      return a ? { name: a.name, player: a.player } : null;
    }).filter(Boolean);
  }

  // 读写棋盘状态（存在 DO 的存储里，休眠不丢）
  async getState() {
    const state = await this.ctx.storage.get("state");
    return state || {
      board: Array.from({ length: SIZE }, () => new Array(SIZE).fill(0)),
      currentPlayer: 1,
      winner: 0,
      started: false
    };
  }

  async setState(state) {
    await this.ctx.storage.put("state", state);
  }
}

// 检查是否五连，返回胜利线的坐标数组，没赢返回 null
function checkWinner(board, row, col, player) {
  const directions = [
    [0, 1],  // 横
    [1, 0],  // 竖
    [1, 1],  // 主对角
    [1, -1]  // 副对角
  ];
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
