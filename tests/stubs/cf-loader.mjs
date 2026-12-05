// 仅供 Node 侧单元测试使用：把 "cloudflare:workers" 解析到本地 stub，
// 这样 worker/challenges.js（它只读复用 worker/game-room.js 的五子棋判定）就能在 Node 里直接导入。
// 只影响这一个 specifier，不改变其它模块的解析；生产代码零改动。
const STUB = new URL("./cloudflare-workers.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "cloudflare:workers") return { url: STUB, shortCircuit: true };
  return nextResolve(specifier, context);
}
