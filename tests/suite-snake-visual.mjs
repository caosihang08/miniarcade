// 贪吃蛇视觉与流畅度升级（层 1）的静态守卫
// 纯读文件，不依赖服务器。这些断言测的不是「好不好看」，而是「该有的行为有没有、该守的底线破没破」。
import fs from "node:fs";
import path from "node:path";
import { check } from "./lib.mjs";
import { md5 } from "../tools/bump-version.mjs";

const read = (p) => fs.readFileSync(p, "utf8");

export default async function run() {
  console.log("\n[贪吃蛇 · 视觉与流畅度]");

  const src = read("web/snake.js");

  // 1) 蛇身不许退回逐段方块
  check("蛇身不再逐段 fillRect（防退回方块画法）",
    !/fillRect\(\s*[a-z]\w*\s*\*\s*cell/.test(src),
    (src.match(/fillRect\([^)]*\)/g) || []).join(" | ").slice(0, 160));

  // 2) 圆角接头
  check("蛇身用圆角接头（lineJoin / lineCap 都是 round）",
    /lineJoin\s*=\s*"round"/.test(src) && /lineCap\s*=\s*"round"/.test(src));

  // 3) 平滑函数存在且被 draw 调用链引用
  check("存在 chaikin 平滑并被 draw 调用链引用",
    /function chaikin/.test(src) && /function smoothBody\(/.test(src)
    && /function draw\(\)/.test(src) && /smoothBody\(sn, pts, n/.test(src));

  // 4) 全身插值：帧更新时保存 prevBody，且新旧数组不是同一个（踩坑点）
  check("帧更新时保存 prevBody（全身插值的前提），且不是同一个数组",
    /sn\.prevBody\s*=\s*prev/.test(src) && /const next = new Array\(prev\.length \+ 1\)/.test(src)
    && !/sn\.prevBody\s*=\s*sn\.body;\s*\r?\n\s*sn\.body\.unshift/.test(src));

  // 5) sizeCanvas 尺寸未变提前返回
  check("sizeCanvas 尺寸未变时提前返回（不每帧重设 canvas.width）",
    /if \(canvasMeta && canvasMeta\.pxW === pxW && canvasMeta\.pxH === pxH\)/.test(src));

  // 6) 规则引擎双份同源（层 2/3 改过也必须相等）
  check("web/snake-core.js 与 worker/snake-rules.js 逐字节一致",
    md5(path.join("web", "snake-core.js")) === md5(path.join("worker", "snake-rules.js")),
    "MD5 不一致：改了规则引擎必须同步另一份");

  // 7) 皮肤表 ≥ 12 且主色两两不同
  const skins = [...src.matchAll(/\{\s*main:\s*"(#[0-9a-fA-F]{6})",\s*dark:\s*"(#[0-9a-fA-F]{6})",\s*light:\s*"(#[0-9a-fA-F]{6})"\s*\}/g)]
    .map((m) => m[1]);
  check("皮肤表 ≥ 12 款且主色两两不重复",
    skins.length >= 12 && new Set(skins).size === skins.length,
    `n=${skins.length} uniq=${new Set(skins).size}`);

  // ===== 追加的硬约束守卫（任务书第 9 节 + 第 6 节性能雷区）=====
  check("不用 shadowBlur 做发光", !/shadowBlur/.test(src));
  check("光晕 / 噪点 / 背景渐变都是缓存的（不每帧重建）",
    /haloCache/.test(src) && /noisePattern/.test(src) && /bgGradient/.test(src)
    && /if \(!noisePattern\) noisePattern = buildNoisePattern/.test(src));
  check("getContext 只取一次并缓存（不透明 + 低延迟）",
    /if \(!ctx2d\) ctx2d = boardCanvas\.getContext\("2d", \{ alpha: false, desynchronized: true \}\)/.test(src));
  check("本地预测只动自己的头，且有 120ms 与 0.5 格上限",
    /mine && sn\.predictedAt/.test(src) && /e >= 120/.test(src) && /0\.5 \* w/.test(src));
  check("服务端判定死亡时立刻放弃预测", /sn\.predictedAt = 0;/.test(src));
  check("插值缓冲按实测帧间隔自适应（人多/抖动时自动放大）",
    /frameGapHist/.test(src) && /frameDelayMs/.test(src) && /p90 \* 1\.45/.test(src));
  check("用最近 3 帧身体做缓冲插值（不再靠 1.25 超调硬撑）",
    /sn\.hist/.test(src) && /function sampleBody/.test(src)
    && /while \(sn\.hist\.length > 3\)/.test(src) && !/Math\.min\(1\.25,/.test(src));
  check("背景整张预渲染到离屏 canvas（不每帧重画渐变/噪点/参考线）",
    /let bgCanvas = null/.test(src) && /ctx\.drawImage\(bgCanvas/.test(src));
  check("画布尺寸用脏标记 + ResizeObserver，不每帧读 clientWidth",
    /let sizeDirty = true/.test(src) && /new ResizeObserver/.test(src) && /if \(!sizeDirty && canvasMeta/.test(src));
  check("死亡粒子有 200 上限", /while \(particles\.length > 200\)/.test(src));
  check("长蛇（>120 段）只平滑前 80 段", /n > 120 \? 81 : 0/.test(src) && /chaikinOnce\(sn, pts, limit\)/.test(src));
  check("画布 touch-action: none", /boardCanvas\.style\.touchAction = "none"/.test(src));
  check("蛇身线宽在手机上不低于 4px", /Math\.max\(cell \* 0\.68, 4\)/.test(src));
  check("自己那条蛇有白色外描边", /strokeStyle = "#ffffff"/.test(src) && /opts\.mine/.test(src));
  check("自己的蛇有脉冲光圈 + 头顶「你」标签", /function drawMineMarker/.test(src) && /const label = "你"/.test(src));
  check("自己的蛇最后画（不会被别人盖住）", /最后画自己/.test(src) && /if \(me\) drawOneSnake/.test(src));
  check("开局准备期有倒计时提示条", /function drawPrepBadge/.test(src) && /prepLeftMs/.test(src));
  check("准备期把别人的蛇压暗", /prep && !mine/.test(src));
  check("加速时沿路径画虚线高光", /setLineDash\(\[cell \* 0\.6, cell \* 0\.6\]\)/.test(src));
  check("死亡后 200ms 淡出残影（不瞬间消失）", /age >= 200/.test(src) && /sn\.ghost/.test(src));
  check("背景不再是每格一条网格线", !/for \(let c = 1; c < S\.COLS; c\+\+\)/.test(src));
  check("没有外部图片素材与外链", !/https?:\/\//.test(src) && !/\.(png|jpe?g|gif|webp|svg)"/i.test(src));

  const roomSrc = read("worker/snake-room.js");
  const rulesSrc = read("worker/snake-rules.js");

  // ===== 人多时的性能守卫 =====
  check("蛇身描边不再每帧 new Path2D（复用 ctx 当前路径）",
    !/const path = new Path2D/.test(src) && /ctx\.stroke\(\)/.test(src));
  check("高光不再每帧建线性渐变（12 人局的主要开销）",
    !/createLinearGradient/.test(src.slice(src.indexOf("function drawHighlight"), src.indexOf("function drawHead"))));
  check("人多时自动降级（平滑限制在头部 + 实色光晕，保 60fps）",
    /lite = aliveN > 6 \|\| segs > 260/.test(src) && /lite \? 41 : 0/.test(src)
    && /st\.glow/.test(src) && /drawFood\(ctx, cell, now, lite\)/.test(src));
  check("食物绘制不再逐颗 save/translate/restore", !/ctx\.translate\(\(x \+ 0\.5\)/.test(src));
  check("服务端同一 tick 不重复广播（转向触发的重复帧直接跳过）",
    /state\.frameSentTick === g\.tick/.test(roomSrc));
  check("一屋子电脑共用一份障碍集合（不再每个电脑重建 500+ 键的 Set）",
    /export function buildBlocked/.test(rulesSrc) && /S\.buildBlocked\(state\.game\)/.test(roomSrc));
  check("tick 不再每帧读写 DO 存储（内存缓存 + 200ms 落盘）",
    /async getState\(\)/.test(roomSrc) && /persistSoon\(state\)/.test(roomSrc) && /< 200/.test(roomSrc));

  // ===== 房间侧：再来一局 / 开局准备期 =====
  check("再来一局不再依赖「结算时已被销毁」的电脑座位",
    /othersAllBots\(state, a\.player\)/.test(roomSrc)
    && !/const botSeat = firstBotSeat\(state, a\.player\);\s*\r?\n\s*if \(botSeat\) await this\.queueTimer\("rematch"/.test(roomSrc));
  check("再来一局：观战者不能代玩家同意 / 拒绝",
    /观战者不能代玩家同意/.test(roomSrc) && /观战者不能代玩家拒绝/.test(roomSrc));
  check("开局准备期：规则有 PREP_MS，房间快照下发 prepLeftMs",
    /export const PREP_MS = 2500/.test(rulesSrc) && /prepLeftMs:/.test(roomSrc));
  check("新一局先下发全量蛇身（准备期就能看到自己的蛇）", /broadcastFull\(state\)/.test(roomSrc));
}
