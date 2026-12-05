// 一次性校准脚本：用生产导出的 game_odds + games 结果，评估四款胜率估算的可靠性。
//
// 它不改任何线上数据、不参与线上链路，只做离线统计。
//
// 用法：
//   1) 先导出样本（wrangler 的 --json 输出）：
//      npx wrangler d1 execute miniarcade-db --remote --json --command "
//        SELECT o.game, o.method, o.win_prob, o.seat, g.winner
//        FROM game_odds o JOIN games g ON g.game_id = o.game_id
//        WHERE g.winner IN (1, 2) AND o.seat IN (1, 2)
//        LIMIT 200000" > odds-export.json
//   2) 运行：
//      node tools/odds-calibration.mjs odds-export.json
//
// 输入兼容两种形状：wrangler 的 [{ results: [...] }] 或直接的 [{...}, ...]。
// 每行需要：game, method, win_prob, seat, winner（seat === winner 记为胜）。
//
// 注意：同一局的多步高度相关，样本不是独立观测，结果只用于看量级与趋势，
// 不适合做显著性检验，也不应当成"真实胜率"对外展示。
import fs from "node:fs";

const EPS = 1e-6;

function flatten(raw) {
  if (!Array.isArray(raw)) return [];
  if (raw.every((x) => x && Array.isArray(x.results))) return raw.flatMap((x) => x.results);
  return raw;
}

function clamp01(p) {
  return Math.min(1 - EPS, Math.max(EPS, Number(p)));
}

function metrics(rows) {
  const n = rows.length;
  let sumP = 0, sumY = 0, brier = 0, logLoss = 0;
  for (const r of rows) {
    const p = clamp01(r.win_prob);
    const y = Number(r.seat) === Number(r.winner) ? 1 : 0;
    sumP += p;
    sumY += y;
    brier += (p - y) ** 2;
    logLoss -= y * Math.log(p) + (1 - y) * Math.log(1 - p);
  }
  return {
    n,
    meanP: sumP / n,
    actual: sumY / n,
    brier: brier / n,
    logLoss: logLoss / n
  };
}

function bins(rows) {
  const out = [];
  for (let i = 0; i < 5; i++) {
    const lo = i / 5, hi = (i + 1) / 5;
    const part = rows.filter((r) => {
      const p = Number(r.win_prob);
      return p >= lo && (i === 4 ? p <= hi : p < hi);
    });
    if (!part.length) continue;
    const m = metrics(part);
    out.push({ range: `${lo.toFixed(1)}–${hi.toFixed(1)}`, ...m });
  }
  return out;
}

function pct(x) {
  return (x * 100).toFixed(1) + "%";
}

function verdict(brier) {
  if (brier <= 0.2) return "较好";
  if (brier <= 0.25) return "可用（优于恒猜 0.5）";
  return "弱于恒猜 0.5，建议只展示趋势或下调权重";
}

function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("用法：node tools/odds-calibration.mjs <odds-export.json>");
    process.exit(2);
  }
  const rows = flatten(JSON.parse(fs.readFileSync(file, "utf8")))
    .filter((r) => r && Number.isFinite(Number(r.win_prob))
      && Number(r.seat) > 0 && Number(r.winner) > 0);
  if (!rows.length) {
    console.error("没有可用样本：请确认导出里包含 game / method / win_prob / seat / winner");
    process.exit(1);
  }

  const groups = new Map();
  for (const r of rows) {
    const key = `${r.game || "?"} · ${r.method || "?"}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  console.log(`样本 ${rows.length} 条，按「游戏 · 方法」分组（Brier 基线：恒猜 0.5 = 0.2500）\n`);
  console.log("| 游戏 · 方法 | 样本 | 平均预测 | 实际胜率 | Brier | LogLoss | 评价 |");
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | --- |");
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [key, part] of sorted) {
    const m = metrics(part);
    console.log(`| ${key} | ${m.n} | ${pct(m.meanP)} | ${pct(m.actual)} | ${m.brier.toFixed(4)} | ${m.logLoss.toFixed(4)} | ${verdict(m.brier)} |`);
  }

  for (const [key, part] of sorted) {
    console.log(`\n### ${key} 分箱校准`);
    console.log("| 预测区间 | 样本 | 平均预测 | 实际胜率 | 偏差 |");
    console.log("| --- | ---: | ---: | ---: | ---: |");
    for (const b of bins(part)) {
      console.log(`| ${b.range} | ${b.n} | ${pct(b.meanP)} | ${pct(b.actual)} | ${pct(b.actual - b.meanP)} |`);
    }
  }

  console.log("\n提示：样本来自同一局的多步，彼此高度相关；本表只用于判断量级与方向，不作为真实概率对外展示。");
}

main();
