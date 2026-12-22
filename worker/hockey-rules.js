// M4.3 霓虹桌面冰球（Neon Air Hockey）2D 物理规则引擎
// **纯函数 + 零外部依赖**：web/hockey-core.js 是本文件的逐字节镜像（供前端 60fps 本地预测平滑渲染）。

export const W = 480;
export const H = 760;
export const PUCK_R = 18;
export const MALLET_R = 30;
export const GOAL_W = 184;
export const GOAL_MIN_X = (W - GOAL_W) / 2;
export const GOAL_MAX_X = (W + GOAL_W) / 2;
export const WIN_SCORE = 7;
export const TICK_MS = 33;          // 服务端 30Hz 权威物理帧
export const MAX_PUCK_SPEED = 17.5;
export const MIN_PUCK_SPEED = 0.08;
export const FRICTION = 0.993;
export const MAX_MALLET_STEP = 26;  // 单帧球拍最大移动步长，防瞬移穿模
export const SERVE_FREEZE_TICKS = 24; // 进球后 ~0.8 秒发球定格
export const MATCH_MS = 5 * 60 * 1000;

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clampMallet(seat, x, y) {
  const cx = clamp(Number(x) || W / 2, MALLET_R, W - MALLET_R);
  const cy = seat === 1
    ? clamp(Number(y) || H * 0.82, H / 2 + MALLET_R + 2, H - MALLET_R)
    : clamp(Number(y) || H * 0.18, MALLET_R, H / 2 - MALLET_R - 2);
  return { x: cx, y: cy };
}

export function createMatch() {
  return {
    tick: 0,
    scores: { 1: 0, 2: 0 },
    puck: { x: W / 2, y: H / 2, vx: 0, vy: 0 },
    mallets: {
      1: { x: W / 2, y: H - 110, vx: 0, vy: 0, tx: W / 2, ty: H - 110 },
      2: { x: W / 2, y: 110, vx: 0, vy: 0, tx: W / 2, ty: 110 }
    },
    freeze: SERVE_FREEZE_TICKS,
    lastGoalBy: 0,
    winner: 0,
    reason: ""
  };
}

export function resetAfterGoal(game, scorerSeat) {
  game.puck.x = W / 2;
  // 发球偏给失球方半场，更公平
  game.puck.y = scorerSeat === 1 ? H * 0.38 : H * 0.62;
  game.puck.vx = 0;
  game.puck.vy = 0;
  game.mallets[1].x = W / 2; game.mallets[1].y = H - 110; game.mallets[1].tx = W / 2; game.mallets[1].ty = H - 110; game.mallets[1].vx = 0; game.mallets[1].vy = 0;
  game.mallets[2].x = W / 2; game.mallets[2].y = 110; game.mallets[2].tx = W / 2; game.mallets[2].ty = 110; game.mallets[2].vx = 0; game.mallets[2].vy = 0;
  game.freeze = SERVE_FREEZE_TICKS;
  game.lastGoalBy = scorerSeat;
}

function collideMallet(puck, m, applyImpulse = true) {
  const dx = puck.x - m.x;
  const dy = puck.y - m.y;
  const minDist = PUCK_R + MALLET_R;
  const d2 = dx * dx + dy * dy;
  if (d2 >= minDist * minDist) return false;

  const dist = Math.sqrt(d2) || 0.001;
  const nx = dx / dist;
  const ny = dy / dist;

  // 分离重叠
  const overlap = minDist - dist;
  puck.x += nx * (overlap + 0.5);
  puck.y += ny * (overlap + 0.5);

  if (applyImpulse) {
    // 相对速度冲量 + 球拍速度传递（每帧每个球拍最多施加一次，杜绝子步双倍叠冲量）
    const rvx = puck.vx - m.vx;
    const rvy = puck.vy - m.vy;
    const vn = rvx * nx + rvy * ny;
    if (vn < 0) {
      const restitution = 1.06;
      puck.vx -= (1 + restitution) * vn * nx;
      puck.vy -= (1 + restitution) * vn * ny;
    }
    puck.vx += m.vx * 0.45;
    puck.vy += m.vy * 0.45;

    // 保证被拍击时至少有清晰回弹速度
    const spd = Math.hypot(puck.vx, puck.vy);
    if (spd < 4.2) {
      puck.vx = nx * 4.5 + m.vx * 0.35;
      puck.vy = ny * 4.5 + m.vy * 0.35;
    }
    const clamped = Math.hypot(puck.vx, puck.vy);
    if (clamped > MAX_PUCK_SPEED) {
      const s = MAX_PUCK_SPEED / clamped;
      puck.vx *= s;
      puck.vy *= s;
    }
  }
  return true;
}

// 球门柱圆形碰撞器：防止冰球斜穿门柱时被粗暴瞬移回底壁
const GOAL_POSTS = [
  [GOAL_MIN_X, 0], [GOAL_MAX_X, 0],
  [GOAL_MIN_X, H], [GOAL_MAX_X, H]
];

function collideGoalPosts(puck) {
  let hitPost = false;
  for (const [px, py] of GOAL_POSTS) {
    const dx = puck.x - px;
    const dy = puck.y - py;
    const d2 = dx * dx + dy * dy;
    if (d2 >= PUCK_R * PUCK_R) continue;
    const dist = Math.sqrt(d2) || 0.001;
    const nx = dx / dist;
    const ny = dy / dist;
    puck.x = px + nx * (PUCK_R + 0.3);
    puck.y = py + ny * (PUCK_R + 0.3);
    const vn = puck.vx * nx + puck.vy * ny;
    if (vn < 0) {
      puck.vx -= 1.92 * vn * nx;
      puck.vy -= 1.92 * vn * ny;
    }
    hitPost = true;
  }
  return hitPost;
}

// 推进一帧权威物理（2 个子步插值移动球拍与冰球，防止高速穿透与门柱瞬移）
export function stepPhysics(game) {
  if (!game || game.winner) return { goalBy: 0, hit: false, wall: false };
  game.tick += 1;

  // 发球冻结期内双方球拍保持在发球点，不允许提前贴脸压球
  if (game.freeze > 0) {
    game.freeze -= 1;
    game.mallets[1].vx = 0; game.mallets[1].vy = 0;
    game.mallets[2].vx = 0; game.mallets[2].vy = 0;
    return { goalBy: 0, hit: false, wall: false };
  }

  // 1) 计算本帧双方球拍的目标速度向量
  for (const seat of [1, 2]) {
    const m = game.mallets[seat];
    const tgt = clampMallet(seat, m.tx, m.ty);
    const dx = tgt.x - m.x;
    const dy = tgt.y - m.y;
    const dist = Math.hypot(dx, dy);
    if (dist > MAX_MALLET_STEP) {
      const k = MAX_MALLET_STEP / dist;
      m.vx = dx * k;
      m.vy = dy * k;
    } else {
      m.vx = dx;
      m.vy = dy;
    }
  }

  const p = game.puck;
  let hit = false;
  let wall = false;
  let hit1 = false;
  let hit2 = false;
  const sub = 2;

  for (let s = 0; s < sub; s++) {
    game.mallets[1].x += game.mallets[1].vx / sub;
    game.mallets[1].y += game.mallets[1].vy / sub;
    game.mallets[2].x += game.mallets[2].vx / sub;
    game.mallets[2].y += game.mallets[2].vy / sub;

    p.x += p.vx / sub;
    p.y += p.vy / sub;

    // 球拍碰撞（同一帧内每拍仅施加一次速度冲量，其余子步只做分离）
    if (collideMallet(p, game.mallets[1], !hit1)) { hit = true; hit1 = true; }
    if (collideMallet(p, game.mallets[2], !hit2)) { hit = true; hit2 = true; }

    // 左右边壁
    if (p.x < PUCK_R) {
      p.x = PUCK_R;
      p.vx = Math.abs(p.vx) * 0.96;
      wall = true;
    } else if (p.x > W - PUCK_R) {
      p.x = W - PUCK_R;
      p.vx = -Math.abs(p.vx) * 0.96;
      wall = true;
    }

    // 门柱圆角反弹
    if (collideGoalPosts(p)) wall = true;

    const inGoalX = p.x >= GOAL_MIN_X && p.x <= GOAL_MAX_X;

    // 顶部底壁 / 2 号位球门（1 号位进攻得分）
    if (p.y < PUCK_R) {
      if (inGoalX) {
        if (p.x < GOAL_MIN_X + PUCK_R * 0.5) {
          p.x = GOAL_MIN_X + PUCK_R * 0.5;
          p.vx = Math.abs(p.vx) * 0.9;
        } else if (p.x > GOAL_MAX_X - PUCK_R * 0.5) {
          p.x = GOAL_MAX_X - PUCK_R * 0.5;
          p.vx = -Math.abs(p.vx) * 0.9;
        }
        if (p.y < -PUCK_R * 0.5) {
          game.scores[1] += 1;
          if (game.scores[1] >= WIN_SCORE) {
            game.winner = 1;
            game.reason = "score";
          } else {
            resetAfterGoal(game, 1);
          }
          return { goalBy: 1, hit, wall };
        }
      } else {
        p.y = PUCK_R;
        p.vy = Math.abs(p.vy) * 0.96;
        wall = true;
      }
    }

    // 底部底壁 / 1 号位球门（2 号位进攻得分）
    if (p.y > H - PUCK_R) {
      if (inGoalX) {
        if (p.x < GOAL_MIN_X + PUCK_R * 0.5) {
          p.x = GOAL_MIN_X + PUCK_R * 0.5;
          p.vx = Math.abs(p.vx) * 0.9;
        } else if (p.x > GOAL_MAX_X - PUCK_R * 0.5) {
          p.x = GOAL_MAX_X - PUCK_R * 0.5;
          p.vx = -Math.abs(p.vx) * 0.9;
        }
        if (p.y > H + PUCK_R * 0.5) {
          game.scores[2] += 1;
          if (game.scores[2] >= WIN_SCORE) {
            game.winner = 2;
            game.reason = "score";
          } else {
            resetAfterGoal(game, 2);
          }
          return { goalBy: 2, hit, wall };
        }
      } else {
        p.y = H - PUCK_R;
        p.vy = -Math.abs(p.vy) * 0.96;
        wall = true;
      }
    }
  }

  // 桌面微小阻尼
  p.vx *= FRICTION;
  p.vy *= FRICTION;
  if (Math.hypot(p.vx, p.vy) < MIN_PUCK_SPEED) {
    p.vx = 0;
    p.vy = 0;
  }

  // 防止冰球卡死在边角动弹不得
  const cornerDist = Math.min(
    Math.hypot(p.x, p.y), Math.hypot(W - p.x, p.y),
    Math.hypot(p.x, H - p.y), Math.hypot(W - p.x, H - p.y)
  );
  if (cornerDist < PUCK_R * 2.2 && Math.hypot(p.vx, p.vy) < 0.8) {
    p.vx += (W / 2 - p.x) * 0.015;
    p.vy += (H / 2 - p.y) * 0.015;
  }

  return { goalBy: 0, hit, wall };
}

// 内置 AI 冰球手（支持 easy / medium / hard）
export function aiTarget(game, seat, level = "medium") {
  const p = game.puck;
  const homeY = seat === 1 ? H - 90 : 90;
  const inMyHalf = seat === 1 ? p.y >= H * 0.48 : p.y <= H * 0.52;
  const speedMul = level === "hard" ? 1.0 : level === "easy" ? 0.55 : 0.78;
  const m = game.mallets[seat];

  let tx = W / 2;
  let ty = homeY;

  if (inMyHalf) {
    // 冰球在己方半场：绕到球后方朝对方球门击球
    const attackOffset = seat === 1 ? 18 : -18;
    const isBehind = seat === 1 ? (m.y >= p.y - 6) : (m.y <= p.y + 6);
    if (isBehind) {
      tx = p.x + p.vx * (level === "hard" ? 3 : 1.5);
      ty = p.y + p.vy * 1.5;
    } else {
      tx = p.x + (p.x < W / 2 ? 36 : -36);
      ty = p.y + attackOffset * 2.5;
    }
  } else {
    // 防守站位：跟踪冰球横向位置守门
    const predX = clamp(p.x + p.vx * (level === "hard" ? 8 : 3), GOAL_MIN_X + 16, GOAL_MAX_X - 16);
    tx = predX;
    ty = seat === 1 ? H - 105 : 105;
  }

  const clamped = clampMallet(seat, tx, ty);
  const dx = clamped.x - m.x;
  const dy = clamped.y - m.y;
  const maxStep = MAX_MALLET_STEP * speedMul;
  const d = Math.hypot(dx, dy);
  if (d > maxStep) {
    return clampMallet(seat, m.x + dx / d * maxStep, m.y + dy / d * maxStep);
  }
  return clamped;
}

export function packFrame(game) {
  return {
    type: "frame",
    f: game.tick,
    px: Math.round(game.puck.x * 10) / 10,
    py: Math.round(game.puck.y * 10) / 10,
    pvx: Math.round(game.puck.vx * 100) / 100,
    pvy: Math.round(game.puck.vy * 100) / 100,
    m1x: Math.round(game.mallets[1].x * 10) / 10,
    m1y: Math.round(game.mallets[1].y * 10) / 10,
    m2x: Math.round(game.mallets[2].x * 10) / 10,
    m2y: Math.round(game.mallets[2].y * 10) / 10,
    s1: game.scores[1],
    s2: game.scores[2],
    fr: game.freeze
  };
}
