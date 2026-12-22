// 统一 bump 静态资源版本号，并重写"带 ?v= 的资源"的内容指纹清单。
//
// 用法：node tools/bump-version.mjs <新版本号>        例：node tools/bump-version.mjs 20261205b
//
// 背景：web/_headers 给 CSS 与大部分 JS 下了
//   Cache-Control: public, max-age=31536000, immutable
// 浏览器与 Cloudflare 边缘会把同一 URL 的文件缓存很久，只有 URL 里的 ?v= 变了才会重新下载。
// 所以"改了任何带 ?v= 的资源"都必须同时 bump 全站 ?v=。
// tests/suite-ui.mjs 会比对 tools/asset-manifest.json 里的指纹：
// 改了文件却没 bump，npm test 直接失败，不会漏到线上。
//
// 清单覆盖范围 = _headers 里长缓存(immutable)的资源 ∪ 所有带 ?v= 引用的资源
//              （后者包含 CSS 背景图与音频，所以换图/换录音也必须 bump）

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const WEB = path.join(ROOT, "web");
export const MANIFEST_PATH = path.join(ROOT, "tools", "asset-manifest.json");
const SRC_EXT = [".html", ".js", ".css", ".webmanifest"];

// 可能出现 ?v= 引用的源文件：页面、脚本、样式表
export function sourceFiles() {
  return fs.readdirSync(WEB).filter((f) => SRC_EXT.includes(path.extname(f)));
}

// _headers 的规则：非缩进行是路径，其后的缩进行是它的响应头（相邻规则之间可以没有空行）
export function parseHeaders() {
  const lines = fs.readFileSync(path.join(WEB, "_headers"), "utf8").replace(/\r\n/g, "\n").split("\n");
  const rules = [];
  let cur = null;
  for (const raw of lines) {
    if (!raw.trim() || raw.startsWith("#")) continue;
    if (/^\s/.test(raw)) { if (cur) cur.headers.push(raw.trim()); continue; }
    cur = { route: raw.trim(), headers: [] };
    rules.push(cur);
  }
  return rules;
}

// 有效缓存头是 immutable 的资源。
// Cloudflare 会把多条匹配规则的同名响应头合并，所以同一路径只要有一条 no-cache 就按 no-cache 算。
export function immutableFiles() {
  const rules = parseHeaders();
  const noCache = new Set(
    rules.filter((r) => r.headers.some((h) => /Cache-Control:\s*no-cache/i.test(h))).map((r) => r.route)
  );
  const files = new Set();
  for (const r of rules) {
    if (!r.headers.some((h) => /immutable/i.test(h))) continue;
    if (noCache.has(r.route)) continue;
    const byExt = r.route.match(/^\/\*(\.[A-Za-z0-9]+)$/);   // "/*.css"
    const byDir = r.route.match(/^\/(.+)\/\*$/);              // "/img/*"、"/audio/*"
    if (byExt) {
      for (const f of fs.readdirSync(WEB)) if (f.endsWith(byExt[1])) files.add(f);
    } else if (byDir) {
      const dir = byDir[1];
      const abs = path.join(WEB, dir);
      if (!fs.existsSync(abs)) continue;
      for (const f of fs.readdirSync(abs, { withFileTypes: true })) {
        if (f.isFile()) files.add(`${dir}/${f.name}`);
      }
    } else if (r.route.startsWith("/") && !r.route.includes("*")) {
      files.add(r.route.slice(1));
    } else {
      throw new Error(`_headers 里的长缓存规则 ${r.route} 无法解析成具体文件`);
    }
  }
  return [...files].sort();
}

// 所有带 ?v= 的资源引用（相对 web/ 的路径），例如 style.css、img/home-bg.jpg、audio/didao.wav
export function versionedRefs() {
  const refs = new Set();
  for (const f of sourceFiles()) {
    const src = fs.readFileSync(path.join(WEB, f), "utf8");
    for (const m of src.matchAll(/([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)\?v=([0-9a-z]+)/g)) {
      refs.add(m[1].replace(/^\//, ""));
    }
  }
  return [...refs].sort();
}

export function md5(file) {
  return crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex");
}

export function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
}

// 清单应覆盖的文件：长缓存资源 + 所有带 ?v= 的资源
export function trackedFiles() {
  const all = new Set([...immutableFiles(), ...versionedRefs()]);
  for (const f of all) {
    if (!fs.existsSync(path.join(WEB, f))) throw new Error(`带 ?v= 引用的资源不存在：web/${f}`);
  }
  return [...all].sort();
}

function main() {
  const next = process.argv[2];
  if (!next) {
    console.error("用法：node tools/bump-version.mjs <新版本号>（例：20261205b）");
    process.exit(1);
  }
  if (!/^[0-9a-z]+$/.test(next)) {
    console.error(`版本号只能由数字与小写字母组成：${next}`);
    process.exit(1);
  }

  const srcFiles = sourceFiles();
  const versions = new Set();
  for (const f of srcFiles) {
    for (const m of fs.readFileSync(path.join(WEB, f), "utf8").matchAll(/\?v=([0-9a-z]+)/g)) versions.add(m[1]);
  }
  if (versions.size !== 1) {
    console.error(`版本号不唯一：${[...versions].join(", ")}，先手动统一再 bump`);
    process.exit(1);
  }
  const prev = [...versions][0];
  if (prev === next) {
    console.error(`版本号没变（${prev}）`);
    process.exit(1);
  }

  // 1) 改写所有源文件（页面 / 脚本 / 样式表）里的 ?v=，并同步 boot-check.js 里的 BUILD 版本号
  let hits = 0;
  let touched = 0;
  for (const f of srcFiles) {
    const p = path.join(WEB, f);
    const src = fs.readFileSync(p, "utf8");
    let out = src.replace(/\?v=[0-9a-z]+/g, () => { hits++; return "?v=" + next; });
    if (f === "boot-check.js") {
      out = out.replace(/var BUILD = "[0-9a-z]+";/, `var BUILD = "${next}";`);
    }
    if (out !== src) { fs.writeFileSync(p, out); touched++; }
  }

  // 2) 重写指纹清单（改写之后再算，因为 style.css / sound.js 自己也变了）
  const files = trackedFiles();
  const entries = {};
  for (const f of files) entries[f] = md5(path.join(WEB, f));
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify({
    version: next,
    note: "带 ?v= 的资源清单与内容指纹。改了 web/ 下任何 JS / CSS / 图片 / 音频后必须运行 node tools/bump-version.mjs <新版本号>，否则 tests/suite-ui.mjs 会失败。",
    files: entries
  }, null, 2) + "\n");

  console.log(`版本号 ${prev} → ${next}`);
  console.log(`改写 ${touched} 个源文件、共 ${hits} 处 ?v=`);
  console.log(`清单记录 ${files.length} 个资源：${MANIFEST_PATH}`);
  console.log("接下来：npm test → git commit → git push → npx wrangler deploy");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
