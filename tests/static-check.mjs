// 静态检查：页面脚本顶层的 let/const 不能与浏览器内置全局属性重名
// 原因：像 `let top = null` 这种写法，浏览器会在解析阶段直接抛
//       SyntaxError: Identifier 'top' has already been declared
//       整个脚本一行都不会执行，页面表现为"卡在加载中"，非常难排查。
// 这类问题 node --check 查不出来（Node 环境没有 window.top），所以单独扫一遍。
import fs from "node:fs";
import path from "node:path";
import { check } from "./lib.mjs";

// 这些名字在 window 上是不可重定义的，顶层声明会直接导致语法错误
const FORBIDDEN = new Set([
  "top", "window", "self", "parent", "frames", "frameElement",
  "location", "document", "navigator", "history", "screen", "closed", "length",
  "name", "status", "origin", "external", "clientInformation",
  "localStorage", "sessionStorage", "indexedDB", "caches", "crypto", "performance",
  "fetch", "open", "close", "focus", "blur", "print", "alert", "confirm", "prompt",
  "scroll", "scrollTo", "stop", "find", "event", "customElements"
]);

// 匹配顶层声明（行首没有缩进）
const DECL = /^(?:let|const|var|function)\s+([A-Za-z_$][\w$]*)/;

export default async function run() {
  console.log("\n[页面脚本静态检查]");

  const dir = "web";
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js"));
  let scanned = 0;
  let violations = [];

  for (const file of files) {
    const full = path.join(dir, file);
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    scanned++;
    lines.forEach((line, i) => {
      const m = line.match(DECL);
      if (!m) return;
      const name = m[1];
      if (FORBIDDEN.has(name)) {
        violations.push(`${file}:${i + 1} 顶层声明 ${name}`);
      }
    });
  }

  check(`扫描 ${scanned} 个页面脚本`, scanned > 0);
  check("没有与浏览器内置属性重名的顶层声明",
    violations.length === 0,
    violations.join("；"));
}
