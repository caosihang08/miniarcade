// 录音文件与背景音乐：真实音频文件（web/audio/）的播放、失败降级与 BGM 循环。
// 依赖 sound-synth.js 的 scale()（音量）与 fallback()（兜底发声）。
window.MiniArcadeSoundFiles = (() => {
  const scale = () => window.MiniArcadeSynth.scale();
  const setAudioSession = () => window.MiniArcadeSynth.setAudioSession();
  // ===== 音频文件（真实录音 / 背景音乐）=====
  // 放在 web/audio/ 下，同源加载，不需要改 CSP。
  // 想换成自己的录音：直接覆盖同名文件即可，不用改代码。
  const VOICE_FILES = {
    didao: "audio/didao.wav?v=20261222a"
  };
  // 背景音乐按顺序尝试：第一个能解码的才会用（mp3 兼容性最好，m4a 留给个别环境）
  const BGM_SOURCES = {
    ludo: ["audio/ludo-bgm.mp3?v=20261222a", "audio/ludo-bgm.m4a?v=20261222a"]
  };
  const fileState = {};   // key -> { ok: boolean, why?: string }
  const bgm = { el: null, key: "", srcIndex: 0, want: "", blocked: false, disarm: null, failed: {} };

  // 下一次用户手势里执行一次（自动播放被拦时用）
  function onNextGesture(fn) {
    const events = ["pointerdown", "touchend", "click", "keydown"];
    const handler = () => {
      events.forEach((e) => window.removeEventListener(e, handler, true));
      try { fn(); } catch (e) { /* 忽略 */ }
    };
    events.forEach((e) => {
      try { window.addEventListener(e, handler, { capture: true, passive: true }); } catch (e) { /* 老浏览器 */ }
    });
    return () => events.forEach((e) => window.removeEventListener(e, handler, true));
  }

  function clearBgmRetry() {
    if (bgm.disarm) { try { bgm.disarm(); } catch (e) { /* 忽略 */ } }
    bgm.disarm = null;
    bgm.blocked = false;
  }

  // 播放一个音频文件；被浏览器拦下或解码失败时调用 onFail 交给调用方兜底
  // 同一个 key 复用同一个 <audio>（不每次新建），并且记住"已知播不了"，
  // 否则一局里每次进地道都会重新发一次请求、再降级一次。
  const fileEls = {};
  function playFile(key, vol, onFail) {
    const src = VOICE_FILES[key];
    if (!src) return false;
    const v = Math.min(1, Math.max(0.05, vol === undefined ? scale() : vol));
    if (!v) return false;
    // 已知这个文件解不了：直接走兜底，不再重复请求。
    // 注意"被自动播放策略拦下（blocked）"不算文件坏了——下一次手势里还要再试。
    const known = fileState[key];
    if (known && known.ok === false && known.why !== "blocked" && known.why !== "NotAllowedError") {
      if (typeof onFail === "function") { try { onFail(); } catch (e) { /* 忽略 */ } }
      return true;
    }
    let settled = false;
    const fail = (why) => {
      if (settled) return;
      settled = true;
      fileState[key] = { ok: false, why: String(why || "") };
      if (typeof onFail === "function") { try { onFail(); } catch (e) { /* 忽略 */ } }
    };
    try {
      let el = fileEls[key];
      if (!el) {
        el = fileEls[key] = new Audio(src);
        el.preload = "auto";
        el.setAttribute("playsinline", "");
        el.addEventListener("error", () => { if (el._onFail) el._onFail("decode"); });
      }
      el._onFail = fail;
      el.volume = v;
      try { el.currentTime = 0; } catch (e) { /* 还没加载完时忽略 */ }
      const p = el.play();
      if (p && typeof p.then === "function") {
        p.then(() => { settled = true; fileState[key] = { ok: true }; })
          .catch((e) => fail((e && e.name) || "blocked"));
      }
      return true;
    } catch (e) {
      fail("exception");
      return false;
    }
  }

  // 背景音乐：循环播放。
  // 对局开始是 WebSocket 消息触发的，不在用户手势里，浏览器可能拦截自动播放；
  // 被拦时挂到下一次点击/触摸上重试，而不是静默放弃。
  function bgmStart(key) {
    const list = BGM_SOURCES[key];
    if (!list || !list.length) return false;
    const vol = scale();
    if (!vol) return false;
    // 同一首已经在等手势重试：不要重复挂监听
    if (bgm.want === key && bgm.blocked) return true;
    bgm.want = key;
    clearBgmRetry();
    try {
      if (!bgm.el) {
        bgm.el = new Audio();
        bgm.el.preload = "auto";
        bgm.el.loop = true;
        bgm.el.setAttribute("playsinline", "");
        bgm.el.addEventListener("error", () => {
          // 当前音源解不了（比如浏览器不支持 AAC）：记住它，换下一个音源
          const srcs = BGM_SOURCES[bgm.key] || [];
          bgm.failed[bgm.key] = bgm.srcIndex + 1;
          if (bgm.srcIndex + 1 < srcs.length) {
            bgm.srcIndex += 1;
            bgm.el.src = srcs[bgm.srcIndex];
            const p2 = bgm.el.play();
            if (p2 && typeof p2.catch === "function") p2.catch(() => {});
          } else {
            fileState["bgm:" + bgm.key] = { ok: false, why: "decode" };
          }
        });
      }
      const startIdx = Math.min(bgm.failed[key] || 0, list.length - 1);
      if (bgm.key !== key || bgm.srcIndex !== startIdx) {
        bgm.key = key;
        bgm.srcIndex = startIdx;
        bgm.el.src = list[startIdx];
      }
      bgm.el.volume = Math.min(1, Math.max(0.02, vol * 0.45)); // 背景音乐压低，别盖过音效
      const p = bgm.el.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          fileState["bgm:" + key] = { ok: true };
          clearBgmRetry();
        }).catch((e) => {
          const why = (e && e.name) || "blocked";
          fileState["bgm:" + key] = { ok: false, why };
          // NotAllowedError：等下一次手势再播；其它错误（解码失败等）不重试
          if (why !== "NotAllowedError" && why !== "blocked") return;
          if (bgm.disarm) return;
          bgm.blocked = true;
          bgm.disarm = onNextGesture(() => {
            bgm.disarm = null;
            bgm.blocked = false;
            if (bgm.want !== key || !bgm.el) return;
            const again = bgm.el.play();
            if (again && typeof again.then === "function") {
              again.then(() => { fileState["bgm:" + key] = { ok: true }; })
                .catch(() => { fileState["bgm:" + key] = { ok: false, why: "blocked" }; });
            }
          });
        });
      }
      return true;
    } catch (e) {
      fileState["bgm:" + key] = { ok: false, why: "exception" };
      return false;
    }
  }

  function bgmStop() {
    clearBgmRetry();
    bgm.want = "";
    try {
      if (bgm.el) { bgm.el.pause(); bgm.el.currentTime = 0; }
    } catch (e) { /* 忽略 */ }
    bgm.key = "";
  }

  function bgmPlaying() {
    return !!(bgm.el && !bgm.el.paused);
  }

  // 背景音乐跟随设置：对局中改音量或关掉音效时立刻生效，不用等下一条状态消息
  function bgmSync() {
    if (!bgm.el) return;
    const vol = scale();
    if (!vol) { bgmStop(); return; }
    try { bgm.el.volume = Math.min(1, Math.max(0.02, vol * 0.45)); } catch (e) { /* 忽略 */ }
  }

  function bgmState() {
    return {
      key: bgm.key,
      playing: bgmPlaying(),
      blocked: bgm.blocked,
      source: bgm.el ? bgm.el.src : ""
    };
  }

  // 页面加载时就尝试声明播放通道；不支持的环境会被 try/catch 忽略
  setAudioSession();

  // 首次手势解锁：pointerdown/touchstart/click 都在同步栈里。
  return { playFile, bgmStart, bgmStop, bgmPlaying, bgmSync, bgmState, fileState };
})();
