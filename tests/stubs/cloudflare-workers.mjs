// 仅供 Node 侧单元测试使用：让 worker/room-core.js 能在 Node 里被导入。
// 生产环境用的是 Cloudflare 运行时自带的 "cloudflare:workers"，这里只提供一个同名导出。
export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
