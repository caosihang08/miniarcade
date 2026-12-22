// 围棋人机线程：把搜索放到 Web Worker 里，避免思考时卡住界面
// 规则与 AI 都在 go-core.js（与联机服务端共用同一份），这里只做一层转发
self.importScripts("go-core.js");

self.onmessage = (e) => {
  const data = e.data || {};
  const token = data.token;
  try {
    const mv = self.MiniArcadeGo.aiMove(data.state, data.level, { seed: data.seed });
    self.postMessage({ token, mv });
  } catch (err) {
    // 出错就让棋局继续（虚手），而不是把对局卡死
    self.postMessage({ token, mv: { pass: true } });
  }
};
