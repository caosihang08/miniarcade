// MiniArcade 俄罗斯方块对战（tetris）电脑落点决策：纯函数，可单测。
// 放在 worker/ 而不是 web/ai-core.js：电脑是服务端的一部分，落点直接由服务端权威执行，
// 不需要前端参与；这样也不动 web/ai-core.js 的「与开工基线逐字节一致」MD5 守卫。
//
// 三档（任务书 6.7）：
//  - easy  ：随机取评分前 40% 的落点，操作间隔 400ms
//  - normal：取评分最优，偶尔（10%）选次优，间隔 250ms
//  - hard  ：最优 + 预留井 + 有四消机会必打（攒 B2B），间隔 150ms
import {
  COLS, ROWS, SPAWN_Y, SHAPES, collide, lockPiece, clearLines, boardMetrics
} from "./tetris-rules.js";

export const BOT_DELAY_MS = { easy: 400, normal: 250, hard: 150 };

// 枚举当前块的所有可达落点（旋转 × 列），返回落底后的 { rot, x, y }
export function listPlacements(board, type) {
  const out = [];
  const rots = type === "O" ? 1 : (type === "I" || type === "S" || type === "Z" ? 2 : 4);
  for (let rot = 0; rot < rots; rot++) {
    // 同一形状的不同朝向可能落点完全一样（S/Z/I 只有两种不同朝向），这里仍按可达性逐个试
    for (let x = -2; x < COLS; x++) {
      if (collide(board, type, rot, x, SPAWN_Y)) continue;   // 从出生高度就撞：这一列到不了
      let y = SPAWN_Y;
      while (y + 1 < ROWS && !collide(board, type, rot, x, y + 1)) y += 1;
      out.push({ rot, x, y });
    }
  }
  return out;
}

// 局面评分：消行奖励 / 高度惩罚 / 空洞惩罚 / 凹凸惩罚 / 留井奖励
export function evaluateBoard(board, cleared = 0, level = "normal") {
  const m = boardMetrics(board);
  let s = 0;
  s += cleared * 12;
  s -= m.maxHeight * 0.8;
  s -= m.holes * 9;
  s -= m.bumpiness * 1.2;
  // 留井：最右列空着且相邻列有高度 → 给 I 块留的四消井
  const h = m.heights;
  if (h[COLS - 1] === 0 && h[COLS - 2] >= 3) s += (level === "hard" ? 8 : 4);
  // hard 额外：鼓励一次消多行（攒 B2B），压低单消
  if (level === "hard" && cleared === 1) s -= 3;
  return s;
}

// 选落点。rand 形参是为了让自对弈 / 单测可注入确定性随机源。
export function choosePlacement(board, type, level = "normal", rand = Math.random) {
  const cands = listPlacements(board, type);
  if (!cands.length) return null;
  const scored = cands.map((c) => {
    const piece = { type, rot: c.rot, x: c.x, y: c.y };
    const locked = lockPiece(board, piece);
    const { board: after, cleared } = clearLines(locked);
    return { ...c, cleared, score: evaluateBoard(after, cleared, level) };
  }).sort((a, b) => b.score - a.score);

  if (level === "easy") {
    const n = Math.max(1, Math.ceil(scored.length * 0.4));
    return scored[Math.min(n - 1, Math.floor(rand() * n))];
  }
  if (level === "normal") {
    if (scored.length > 1 && rand() < 0.1) return scored[1];
    return scored[0];
  }
  // hard：能四消就四消（攒 B2B），否则取最优
  const quad = scored.find((c) => c.cleared >= 4);
  if (quad) return quad;
  return scored[0];
}

// 电脑是否该用 Hold：hard 档在当前块明显更差时换块
export function shouldHold(board, type, holdType, level = "normal", rand = Math.random) {
  if (level !== "hard") return false;
  if (!holdType) return false;      // 第一次 Hold 只是把当前块存起来，收益不确定：不做
  const cur = choosePlacement(board, type, "hard", rand);
  const alt = choosePlacement(board, holdType, "hard", rand);
  if (!cur || !alt) return false;
  return alt.score > cur.score + 6;
}

// 自对弈用：电脑走一步（返回落点或 null）
export function botStep(board, type, level = "normal", rand = Math.random) {
  return choosePlacement(board, type, level, rand);
}
