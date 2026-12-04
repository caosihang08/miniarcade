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

// 解散逻辑已收敛到 RoomCore.dissolveRoom()（三个 DO 共用，且会复位 _dissolving）。

