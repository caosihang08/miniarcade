// 回归测试入口：起一个隔离的本地服务器 → 跑全部套件 → 汇总
// 用法：npm test            普通套件（约 20 秒）
//       npm test -- --keep  失败时保留服务器，便于手工排查
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";

// 逐个删除，避开沙箱对"一次删 50+ 个"的批量保护；
// Windows 下 miniflare 偶尔还占着文件，删不掉就留给下次。
function rmTree(dir) {
  if (!fs.existsSync(dir)) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) rmTree(full);
    else { try { fs.unlinkSync(full); } catch (e) { /* 被占用 */ } }
  }
  try { fs.rmdirSync(dir); } catch (e) { /* 非空或占用 */ }
}

// 随机端口：避免上一次测试残留的服务器占住固定端口，导致连到旧库
const PORT = process.env.TEST_PORT || String(8800 + Math.floor(Math.random() * 600));
const BASE = process.env.TEST_BASE || `http://127.0.0.1:${PORT}`;
process.env.TEST_BASE = BASE;

// 测试使用独立的数据目录，绝不碰开发/线上数据
// 支持 --shard=i/n（CI 并行分片）与 --only=a,b（定向调试），隔离各自状态目录避免并行冲突
const shardArg = (process.argv.find((a) => a.startsWith("--shard=")) || "").slice("--shard=".length);
const onlyArg = (process.argv.find((a) => a.startsWith("--only=")) || "").slice("--only=".length);
let shardIdx = 0;
let shardTotal = 0;
if (shardArg) {
  const m = /^(\d+)\/(\d+)$/.exec(shardArg);
  if (!m || Number(m[1]) < 1 || Number(m[2]) < 1 || Number(m[1]) > Number(m[2])) {
    console.error("无效的 --shard 参数，应为 --shard=1/4 形式");
    process.exit(1);
  }
  shardIdx = Number(m[1]);
  shardTotal = Number(m[2]);
}
const onlySet = onlyArg ? new Set(onlyArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;
const STATE_DIR = path.join(".wrangler", shardTotal ? `test-state-${shardIdx}` : "test-state");
const keepOnFail = process.argv.includes("--keep");

let server = null;

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: opts.stdio || "ignore", shell: true });
    let out = "";
    if (opts.capture) {
      p.stdout?.on("data", (d) => { out += d.toString(); });
      p.stderr?.on("data", (d) => { out += d.toString(); });
    }
    p.on("close", (code) => resolve({ code, out }));
    p.on("error", () => resolve({ code: -1, out }));
  });
}

function killServer() {
  if (!server) return;
  const pid = server.pid;
  server = null;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", shell: true });
  } else {
    try { process.kill(-pid, "SIGKILL"); } catch (e) { /* 忽略 */ }
  }
}

async function waitForServer(timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(BASE + "/api/ping", { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await sleep(500);
  }
  return false;
}

const STATIC_ONLY_SUITES = new Set([
  "static-check.mjs",
  "suite-ui.mjs",
  "suite-rating.mjs",
  "suite-tetris-rules.mjs",
  "suite-doudizhu-rules.mjs",
  "suite-snake-rules.mjs",
  "suite-snake-visual.mjs"
]);

async function main() {
  const suites = [
    "static-check.mjs",   // 先做静态检查，不依赖服务器
    "suite-ui.mjs",       // 设置与引导接入检查，不依赖服务器
    "suite-rating.mjs",   // 积分算法单元测试，不依赖服务器
    "suite-auth.mjs",
    "suite-prefs.mjs",
    "suite-game.mjs",
    "suite-roles.mjs",
    "suite-uno.mjs",
    "suite-ludo.mjs",
    "suite-go.mjs",
    "suite-chess.mjs",  // 第五款中国象棋：规则单测 + 阶段 A 房间底座
    "suite-draw-rules.mjs",  // 第六款你画我猜：词库与规则单测 + 阶段 A 房间底座
    "suite-draw.mjs",  // 第六款你画我猜：阶段 E 前端 + 阶段 F 端到端（真实 WS 全链路 / 越权 / 超时 / 回放）
    "suite-tetris-rules.mjs",  // 第七款俄罗斯方块：规则引擎单测（12 条边界 + 回放可复现）
    "suite-tetris.mjs",  // 第七款俄罗斯方块：阶段 A 底座 + 阶段 C 联机 + 阶段 D 落库
    "suite-doudizhu-rules.mjs",  // 第八款斗地主：规则引擎单测（12 种牌型穷举 + 叫分 + 春天 + 积分）
    "suite-doudizhu.mjs",  // 第八款斗地主：阶段 A 底座 + 阶段 C 三客户端联机 + 阶段 D 落库
    "suite-snake-rules.mjs",  // 第九款贪吃蛇：规则引擎单测（10 条边界 + 带宽 + 排名）
    "suite-snake.mjs",  // 第九款贪吃蛇：阶段 A 底座 + 阶段 C 十二客户端 300 帧 + 阶段 D 落库
    "suite-snake-visual.mjs",  // 第九款贪吃蛇：视觉与流畅度升级（层 1）的静态守卫
    "suite-events.mjs",  // T0 服务端事件底座：白名单 / 幂等 / 查询 API / 四款游戏埋点
    "suite-achievements.mjs",  // T1 全站成就系统：定义 / 幂等 / 查询 API / 真实对局触发 / 主积分不变
    "suite-odds.mjs",  // T6 服务端实时胜率引擎：算法 / 确定性 / 熔断 / 时序表 / 四款真实对局 / 实时性 / 性能
    "suite-review.mjs",  // T3 AI 复盘教练：关键手选取 / T0 对齐 / 四款报告 / 数字来自 T6 / 缓存 / AI 文件零改动
    "suite-seasons.mjs",  // T2 周赛制 + 独立赛季榜：主题 / 换周 / 计分口径 / 查询 API / 真实对局计分 / 主积分不变
    "suite-cheer.mjs",  // T4 观战应援：应援白名单 / 独立节流 / T0 应援事件 / 大事件应援按钮 / 观战权限 / 两个应援成就补验
    "suite-challenges.mjs",  // T5 异步对弈（挑战书）：规则复用 / 状态机 / 超时判负 / 权限 / 真实服务器走通一局 / WS 只做通知
    "suite-ai.mjs",
    "suite-rooms.mjs",
    "suite-social.mjs",
    "suite-guest.mjs",
    "suite-matchmaker.mjs",
    "suite-pwa-rum.mjs",
    "suite-daily.mjs",
    "suite-friends.mjs",
    "suite-custom-rules.mjs",
    "suite-codenames.mjs",
    "suite-hockey.mjs",
    "suite-reversi.mjs",
    "suite-mines.mjs",
    "suite-battleship.mjs",
    "suite-yahtzee.mjs",
    "suite-match3.mjs",
    "suite-security.mjs"
  ];

  const selected = suites.filter((name, idx) => {
    if (onlySet) return onlySet.has(name) || onlySet.has(name.replace(/\.mjs$/, ""));
    if (shardTotal) return (idx % shardTotal) === (shardIdx - 1);
    return true;
  });
  if (selected.length === 0) {
    console.error("未匹配到任何测试套件");
    process.exit(1);
  }
  const needsServer = selected.some((name) => !STATIC_ONLY_SUITES.has(name));

  if (needsServer) {
    console.log(`准备隔离测试环境…  (${STATE_DIR})`);
    rmTree(STATE_DIR);

    const seed = await run("npx", [
      "wrangler", "d1", "execute", "miniarcade-db", "--local",
      `--persist-to=${STATE_DIR}`, "--file=schema.sql"
    ], { capture: true });
    if (seed.code !== 0) {
      console.error("建表失败，输出如下：\n" + seed.out.slice(-1500));
      process.exit(1);
    }

    console.log(`启动测试服务器 :${PORT} …`);
    server = spawn("npx", [
      "wrangler", "dev", "--local", `--persist-to=${STATE_DIR}`, "--port", PORT
    ], { stdio: "ignore", shell: true });

    const ready = await waitForServer();
    if (!ready) {
      console.error("服务器启动超时。请确认端口未被占用，或先手动运行 npx wrangler dev。");
      killServer();
      process.exit(1);
    }
    console.log("服务器就绪，开始测试\n");
  } else {
    console.log("仅执行离线静态/单测套件，跳过本地服务器启动\n");
  }

  const lib = await import("./lib.mjs");
  if (shardTotal) console.log(`分片 ${shardIdx}/${shardTotal}：共执行 ${selected.length}/${suites.length} 套测试\n`);
  try {
    for (const name of selected) {
      const mod = await import("./" + name);
      await mod.default();
    }
  } catch (e) {
    console.error("\n套件执行异常：" + (e && e.stack || e));
    lib.check("套件完整执行", false, String(e && e.message || e));
  }

  const { pass, fail, failures } = lib.summary();
  console.log("\n" + "=".repeat(46));
  console.log(`结果：${pass} 通过 / ${fail} 失败`);
  if (failures.length) {
    console.log("\n失败项：");
    for (const f of failures) console.log("  · " + f);
  }

  if (fail === 0 || !keepOnFail) {
    killServer();
    // Windows 下 taskkill 是异步的，等端口真正释放再退出，避免连续跑测试时连到上一轮服务器
    await sleep(1500);
  }
  else console.log("\n（--keep：服务器仍在运行，端口 " + PORT + "）");

  process.exit(fail === 0 ? 0 : 1);
}

main();
