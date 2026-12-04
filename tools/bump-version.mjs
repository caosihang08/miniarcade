// 统一 bump 静态资源版本号，并重写 immutable 资源的内容指纹清单。
//
// 用法：node tools/bump-version.mjs <新版本号>        例：node tools/bump-version.mjs 20261205a
//
// 背景：web/_headers 给 CSS 与大部分 JS 下了
//   Cache-Control: public, max-age=31536000, immutable
// 浏览器与 Cloudflare 边缘会把同一 URL 的文件缓存一年，只有 URL 里的 ?v= 变了才会重新下载。
// 所以"改了 JS/CSS"必须同时 bump 全站 ?v=。
// tests/suite-ui.mjs 会比对 tools/asset-manifest.json 里的指纹：
// 改了文件却没 bump，npm test 直接失败，不会漏到线上。

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const WEB = path.join(ROOT, "web");
export const MANIFEST_PATH = path.join(ROOT, "tools", "asset-manifest.json");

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
    if (r.route === "/*.css") {
      for (const f of fs.readdirSync(WEB)) if (f.endsWith(".css")) files.add(f);
    } else if (r.route.startsWith("/") && !r.route.includes("*")) {
      files.add(r.route.slice(1));
    } else {
      throw new Error(`_headers 里的长缓存规则 ${r.route} 无法解析成具体文件`);
    }
  }
  return [...files].sort();
}

export function md5(file) {
  return crypto.createHash("md5").update(fs.readFileSync(file)).digest("hex");
}

export function readManifest() {
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
}

function main() {
  const next = process.argv[2];
  if (!next) {
    console.error("用法：node tools/bump-version.mjs <新版本号>（例：20261205a）");
    process.exit(1);
  }
  if (!/^[0-9a-z]+$/.test(next)) {
    console.error(`版本号只能由数字与小写字母组成：${next}`);
    process.exit(1);
  }

  const htmlFiles = fs.readdirSync(WEB).filter((f) => f.endsWith(".html"));
  const versions = new Set();
  for (const f of htmlFiles) {
    for (const m of fs.readFileSync(path.join(WEB, f), "utf8").matchAll(/\?v=([0-9a-z]+)/g)) versions.add(m[1]);
  }
  if (versions.size !== 1) {
    console.error(`页面里的版本号不唯一：${[...versions].join(", ")}，先手动统一再 bump`);
    process.exit(1);
  }
  const prev = [...versions][0];
  if (prev === next) {
    console.error(`版本号没变（${prev}）`);
    process.exit(1);
  }

  // 1) 改写所有页面里的 ?v=
  let hits = 0;
  for (const f of htmlFiles) {
    const p = path.join(WEB, f);
    const src = fs.readFileSync(p, "utf8");
    const out = src.replace(/\?v=[0-9a-z]+/g, () => { hits++; return "?v=" + next; });
    if (out !== src) fs.writeFileSync(p, out);
  }

  // 2) 重写指纹清单
  const files = immutableFiles();
  const entries = {};
  for (const f of files) entries[f] = md5(path.join(WEB, f));
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify({
    version: next,
    note: "immutable 长缓存资源的版本号与内容指纹。改了 web/*.js 或 web/*.css 后必须运行 node tools/bump-version.mjs <新版本号>，否则 tests/suite-ui.mjs 会失败。",
    files: entries
  }, null, 2) + "\n");

  console.log(`版本号 ${prev} → ${next}`);
  console.log(`改写 ${htmlFiles.length} 个页面、共 ${hits} 处 ?v=`);
  console.log(`清单记录 ${files.length} 个 immutable 资源：${MANIFEST_PATH}`);
  console.log("接下来：npm test → git commit → git push → npx wrangler deploy");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
