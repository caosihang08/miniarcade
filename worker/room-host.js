// 房主与解散：两个 Durable Object 共用
// 规则：
//  - 房主退出且没有其他座位玩家 → 解散房间（观战者也会被请出）
//  - 有其他座位玩家 → 房主可指定继任；没指定就交给最早加入的那位
//  - 房主站着观战不算离开，只要连接还在就保留房主身份

export function initHost(state, pid, uid, name) {
  if (state.hostPid) return;
  state.hostPid = pid || "";
  state.hostUid = uid || "";
  state.hostName = name || "";
}

// players: [{ seat, pid, uid, name, joinedAt }]
export function pickEarliest(players, excludePid) {
  return players
    .filter((p) => p && p.pid && p.pid !== excludePid)
    .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))[0] || null;
}

export function setHost(state, player) {
  if (!player) return;
  state.hostPid = player.pid;
  state.hostUid = player.uid || "";
  state.hostName = player.name || "玩家";
}

// 房主换了之后同步 rooms 表，首页房间列表显示"谁的房间"
export async function saveHost(env, roomId, state) {
  if (!env.DB || !roomId) return;
  try {
    await env.DB.prepare(
      "UPDATE rooms SET host_user_id = ?, host_name = ?, updated_at = ? WHERE room_id = ?"
    ).bind(state.hostPid || "", state.hostName || "", Date.now(), roomId).run();
  } catch (e) { /* 列表展示是附加功能，失败不影响对局 */ }
}

export function hostInfo(state) {
  return { hostUid: state.hostUid || "", hostName: state.hostName || "" };
}

// 解散：通知所有人、关闭连接、删房间号与 DO 存储
export async function dissolveRoom(room, state, text) {
  room._dissolving = true;
  // 先把"在局"标记清掉：排行榜的观战入口必须立刻消失，
  // 否则房间号被回收后会指向一个不存在的房间。
  try {
    if (typeof room.clearLive === "function") await room.clearLive(state);
  } catch (e) { /* 统计失败不影响解散 */ }
  room.broadcast({ type: "roomClosed", text });
  for (const ws of room.ctx.getWebSockets()) {
    try { ws.close(1000, "roomClosed"); } catch (e) { /* 已断 */ }
  }
  if (state.roomId && room.env.DB) {
    try {
      await room.env.DB.prepare("DELETE FROM rooms WHERE room_id = ?").bind(state.roomId).run();
    } catch (e) { /* 忽略 */ }
  }
  await room.ctx.storage.deleteAll();
}
