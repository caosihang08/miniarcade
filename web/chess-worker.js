// 中国象棋人机线程：把搜索放到 Web Worker 里，避免思考时卡住界面
// 规则与 AI 都在 ai-core.js（与联机服务端共用同一份实现），这里只做一层转发。
// ai-core.js 带 immutable 长缓存，所以按主线程传进来的 ?v= 版本号加载，避免命中旧缓存。
self.onmessage = (e) => {
  const data = e.data || {};
  const token = data.token;
  try {
    if (!self.MiniArcadeAI) {
      self.importScripts(data.v ? "ai-core.js?v=" + data.v : "ai-core.js");
    }
    if (data.type === "init") {
      self.postMessage({ type: "ready" });
      return;
    }
    const mv = self.MiniArcadeAI.chessMove(data.board, data.side, data.level, {
      seed: data.seed,
      timeMs: data.timeMs,
      maxDepth: data.maxDepth,
      historyKeys: data.historyKeys
    });
    self.postMessage({ token, mv: mv || null });
  } catch (err) {
    // 出错就通知主线程回退到主线程计算，而不是把对局卡死
    self.postMessage({ token, error: true });
  }
};
