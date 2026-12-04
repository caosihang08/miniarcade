// ===== 统一音效 =====
// 用 Web Audio 现场合成，不依赖外部音频文件。
// 音量与开关统一由 settings.js 的 soundScale() 控制（返回 0 即静音）。
//
// 移动端要点（踩过的坑）：
//  1. AudioContext 的创建 / resume / 首次发声必须在用户手势的“同步调用栈”里，
//     中间不能 await，也不能放进 .then() 里，否则 iOS 会直接忽略。
//  2. iOS 17+ 可用 navigator.audioSession.type = "playback" 绕过侧边静音拨片。
//  3. 如果 Web Audio 仍被挂起（部分 App 内置浏览器），降级到 <audio> 播放
//     运行时生成的 WAV，保证至少能听到声音。
window.MiniArcadeSound = (() => {
  let audioCtx = null;
  let unlocked = false;
  let fbEl = null;
  const FB = {};          // 兼容模式 WAV 缓存：kind -> dataURI
  let lastState = "none";

  function setAudioSession() {
    try {
      // iOS 17+ Safari：让网页音频走播放通道，不被静音拨片掐断
      if (navigator.audioSession) navigator.audioSession.type = "playback";
    } catch (e) { /* 不支持就算了 */ }
  }

  function audio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) {
      // 先声明播放通道（iOS 17+），再创建上下文，避免被静音拨片接管
      setAudioSession();
      try { audioCtx = new AC(); } catch (e) { audioCtx = null; }
    }
    return audioCtx;
  }

  // 必须在手势里同步调用：创建/恢复上下文 + 同步播一帧静音完成解锁
  function unlock() {
    const ctx = audio();
    if (!ctx) return false;
    setAudioSession();
    try {
      const buf = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    } catch (e) { /* 忽略 */ }
    if (ctx.state === "suspended") {
      try { ctx.resume(); } catch (e) { /* 忽略 */ }
    }
    unlocked = ctx.state === "running";
    lastState = ctx.state;
    return unlocked;
  }

  function scale() {
    return window.MiniArcadeSettings ? MiniArcadeSettings.soundScale() : 1;
  }

  // ===== Web Audio 合成 =====
  function tone(ctx, freq, dur, type, gain, delay, slideTo, vol) {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const start = ctx.currentTime + (delay || 0);
    osc.type = type || "sine";
    osc.frequency.setValueAtTime(freq, start);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, start + dur * 0.65);
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(gain * vol, start + 0.012);
    g.gain.exponentialRampToValueAtTime(0.001, start + dur);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + dur + 0.02);
  }

  // 纸牌摩擦声：短噪声 + 带通滤波，比纯正弦更像翻牌
  function noise(ctx, dur, freq, q, gain, delay, vol) {
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = (Math.random() * 2 - 1) * (1 - i / len);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = freq;
    filter.Q.value = q || 1;
    const g = ctx.createGain();
    const start = ctx.currentTime + (delay || 0);
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(gain * vol, start + 0.008);
    g.gain.exponentialRampToValueAtTime(0.001, start + dur);
    src.connect(filter);
    filter.connect(g);
    g.connect(ctx.destination);
    src.start(start);
    src.stop(start + dur + 0.02);
  }

  function arp(ctx, notes, type, gain, step, dur, vol) {
    notes.forEach((freq, i) => tone(ctx, freq, dur, type, gain, i * step, 0, vol));
  }

  // ===== 兼容模式：运行时生成 WAV，用 <audio> 播放 =====
  function wavData(notes, sr) {
    const rate = sr || 22050;
    const total = notes.reduce((n, x) => n + Math.max(1, Math.floor(rate * x.d)), 0);
    const buf = new ArrayBuffer(44 + total * 2);
    const view = new DataView(buf);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    str(0, "RIFF");
    view.setUint32(4, 36 + total * 2, true);
    str(8, "WAVE");
    str(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    str(36, "data");
    view.setUint32(40, total * 2, true);
    let off = 44;
    for (const n of notes) {
      const len = Math.max(1, Math.floor(rate * n.d));
      for (let i = 0; i < len; i++) {
        const t = i / rate;
        const attack = Math.min(1, i / (rate * 0.004));
        const env = attack * Math.exp(-t * (n.decay || 7));
        const v = Math.sin(2 * Math.PI * n.f * t) * env * (n.vol || 0.6);
        view.setInt16(off, Math.max(-1, Math.min(1, v)) * 32767, true);
        off += 2;
      }
    }
    const bytes = new Uint8Array(buf);
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    try { return "data:audio/wav;base64," + btoa(s); } catch (e) { return ""; }
  }

  const FB_NOTES = {
    test: [{ f: 660, d: 0.28 }, { f: 880, d: 0.34 }],
    stone: [{ f: 520, d: 0.09, decay: 11 }],
    stone2: [{ f: 640, d: 0.085, decay: 11 }],
    click: [{ f: 1300, d: 0.045, decay: 14 }],
    card: [{ f: 1300, d: 0.045, decay: 14 }],
    deal: [{ f: 1200, d: 0.05, decay: 12 }],
    draw: [{ f: 900, d: 0.09, decay: 9 }],
    shuffle: [{ f: 1100, d: 0.1, decay: 8 }],
    skip: [{ f: 300, d: 0.12, decay: 6 }],
    reverse: [{ f: 620, d: 0.09 }, { f: 880, d: 0.1 }],
    penalty: [{ f: 320, d: 0.1 }, { f: 240, d: 0.14 }],
    uno: [{ f: 880, d: 0.1 }, { f: 1120, d: 0.12 }],
    catch: [{ f: 700, d: 0.06 }, { f: 560, d: 0.07 }],
    join: [{ f: 520, d: 0.1 }],
    leave: [{ f: 420, d: 0.1 }],
    seat: [{ f: 900, d: 0.05, decay: 12 }],
    host: [{ f: 660, d: 0.1 }, { f: 880, d: 0.12 }],
    start: [{ f: 520, d: 0.1 }, { f: 660, d: 0.1 }, { f: 784, d: 0.14 }],
    undo: [{ f: 500, d: 0.1 }],
    dice: [{ f: 240, d: 0.05, decay: 14 }, { f: 330, d: 0.05 }, { f: 190, d: 0.06 }],
    truck: [{ f: 92, d: 0.26, decay: 3 }, { f: 140, d: 0.18 }],
    capture: [{ f: 180, d: 0.12, decay: 9 }, { f: 120, d: 0.14 }],
    didao: [{ f: 523, d: 0.16 }, { f: 659, d: 0.16 }, { f: 523, d: 0.2 }],
    win: [{ f: 523, d: 0.12 }, { f: 659, d: 0.12 }, { f: 784, d: 0.12 }, { f: 1046, d: 0.2 }],
    lose: [{ f: 392, d: 0.14 }, { f: 311, d: 0.16 }],
    resign: [{ f: 392, d: 0.14 }, { f: 311, d: 0.16 }],
    take: [{ f: 520, d: 0.06, decay: 12 }, { f: 380, d: 0.08, decay: 10 }],
    pass: [{ f: 392, d: 0.12, decay: 6 }],
    count: [{ f: 523, d: 0.1 }, { f: 659, d: 0.1 }, { f: 784, d: 0.16 }]
  };

  function fallback(kind, vol) {
    const key = FB_NOTES[kind] ? kind : "click";
    if (!FB[key]) FB[key] = wavData(FB_NOTES[key]);
    if (!FB[key]) return false;
    try {
      if (!fbEl) {
        fbEl = new Audio();
        fbEl.preload = "auto";
        fbEl.setAttribute("playsinline", "");
      }
      if (fbEl.src !== FB[key]) fbEl.src = FB[key];
      fbEl.volume = Math.min(1, Math.max(0.05, vol));
      fbEl.currentTime = 0;
      const p = fbEl.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
      return true;
    } catch (e) {
      return false;
    }
  }

  // 统一出口：优先 Web Audio；本次不可用就同步降级到 <audio>，保证“点了有反应”
  function play(kind, fn) {
    const vol = scale();
    if (!vol) return;
    const ctx = audio();
    if (ctx) {
      if (ctx.state === "suspended") {
        try { ctx.resume(); } catch (e) { /* 忽略 */ }
      }
      lastState = ctx.state;
      if (ctx.state === "running") {
        try { fn(ctx, vol); return; } catch (e) { /* 落到兼容模式 */ }
      }
    }
    fallback(kind, Math.min(1, vol));
  }

  // ===== 音频文件（真实录音 / 背景音乐）=====
  // 放在 web/audio/ 下，同源加载，不需要改 CSP。
  // 想换成自己的录音：直接覆盖同名文件即可，不用改代码。
  const VOICE_FILES = {
    didao: "audio/didao.wav?v=20261205b"
  };
  // 背景音乐按顺序尝试：第一个能解码的才会用（mp3 兼容性最好，m4a 留给个别环境）
  const BGM_SOURCES = {
    ludo: ["audio/ludo-bgm.mp3?v=20261205b", "audio/ludo-bgm.m4a?v=20261205b"]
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
    if (known && known.ok === false && known.why !== "blocked") {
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
        el.addEventListener("error", () => fail("decode"));
      }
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
          bgm.failed[bgm.key] = bgm.srcIndex;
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
  // 解锁成功后立刻解绑：否则之后每一次点击/触摸都会再建一个 BufferSource，白白消耗。
  const UNLOCK_EVENTS = ["pointerdown", "touchstart", "touchend", "click", "keydown"];
  function onFirstGesture() {
    let ok = false;
    try { ok = unlock(); } catch (e) { ok = false; }
    if (!ok) return;   // 还没解锁成功（例如浏览器仍挂起）：保留监听，下次手势再试
    UNLOCK_EVENTS.forEach((ev) => {
      try { window.removeEventListener(ev, onFirstGesture, { capture: true }); } catch (e) { /* 老浏览器 */ }
    });
  }
  UNLOCK_EVENTS.forEach((ev) => {
    try { window.addEventListener(ev, onFirstGesture, { capture: true, passive: true }); } catch (e) { /* 老浏览器 */ }
  });

  return {
    unlock,

    // 自检：返回真实状态；Web Audio 不可用时用兼容模式发声
    async test() {
      unlock();
      const ctx = audio();
      // resume 是异步的：等它真正生效再判定，否则首次点击几乎必然读到 suspended，
      // 自检会误报"浏览器把音频挂起了"。最多等 300ms，不阻塞用户。
      if (ctx && ctx.state === "suspended") {
        await new Promise((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            try { ctx.removeEventListener("statechange", done); } catch (e) { /* 忽略 */ }
            resolve();
          };
          try { ctx.addEventListener("statechange", done); } catch (e) { /* 忽略 */ }
          setTimeout(done, 300);
          try { ctx.resume(); } catch (e) { done(); }
        });
      }
      const state = ctx ? ctx.state : "none";
      lastState = state;
      let viaFallback = false;
      if (ctx && state === "running") {
        try {
          tone(ctx, 660, 0.32, "sine", 0.5, 0, 0, 1);
          tone(ctx, 880, 0.4, "sine", 0.42, 0.2, 0, 1);
        } catch (e) { /* 忽略 */ }
      } else {
        viaFallback = fallback("test", 0.9);
      }
      return {
        supported: !!ctx,
        state,
        unlocked: !!unlocked,
        fallback: viaFallback,
        hasSession: !!navigator.audioSession
      };
    },

    state() {
      const ctx = audioCtx;
      return {
        supported: !!(window.AudioContext || window.webkitAudioContext),
        state: ctx ? ctx.state : lastState,
        unlocked,
        hasSession: !!navigator.audioSession
      };
    },

    // 五子棋：黑子低沉、白子清脆
    stone(player) {
      play(player === 2 ? "stone2" : "stone", (ctx, vol) => {
        const base = player === 1 ? 190 : 280;
        tone(ctx, base, 0.14, "sine", 0.28, 0, base * 0.55, vol);
      });
    },
    flip() {
      play("card", (ctx, vol) => {
        noise(ctx, 0.055, 1800, 1.2, 0.16, 0, vol);
        tone(ctx, 620, 0.05, "triangle", 0.07, 0.015, 0, vol);
      });
    },
    card() { this.flip(); },
    deal() {
      play("deal", (ctx, vol) => {
        noise(ctx, 0.05, 1700, 1.2, 0.13, 0, vol);
        noise(ctx, 0.05, 1900, 1.2, 0.12, 0.09, vol);
        noise(ctx, 0.05, 1500, 1.2, 0.11, 0.18, vol);
      });
    },
    draw() {
      play("draw", (ctx, vol) => {
        noise(ctx, 0.12, 900, 0.8, 0.12, 0, vol);
        tone(ctx, 300, 0.07, "sine", 0.06, 0.02, 0, vol);
      });
    },
    shuffle() {
      play("shuffle", (ctx, vol) => {
        noise(ctx, 0.22, 1200, 0.6, 0.1, 0, vol);
        noise(ctx, 0.2, 1500, 0.6, 0.09, 0.12, vol);
        noise(ctx, 0.18, 1000, 0.6, 0.08, 0.24, vol);
      });
    },
    skip() { play("skip", (ctx, vol) => tone(ctx, 180, 0.13, "sine", 0.2, 0, 120, vol)); },
    reverse() {
      play("reverse", (ctx, vol) => {
        tone(ctx, 420, 0.1, "triangle", 0.13, 0, 700, vol);
        tone(ctx, 700, 0.1, "triangle", 0.11, 0.07, 420, vol);
      });
    },
    penalty() { play("penalty", (ctx, vol) => arp(ctx, [330, 262, 196], "sine", 0.16, 0.09, 0.13, vol)); },
    uno() { play("uno", (ctx, vol) => arp(ctx, [784, 1046], "triangle", 0.16, 0.09, 0.12, vol)); },
    catch() {
      play("catch", (ctx, vol) => {
        tone(ctx, 520, 0.05, "square", 0.1, 0, 0, vol);
        tone(ctx, 410, 0.06, "square", 0.09, 0.07, 0, vol);
      });
    },
    join() { play("join", (ctx, vol) => tone(ctx, 440, 0.09, "sine", 0.1, 0, 540, vol)); },
    leave() { play("leave", (ctx, vol) => tone(ctx, 440, 0.11, "sine", 0.1, 0, 300, vol)); },
    seat() { play("seat", (ctx, vol) => tone(ctx, 620, 0.045, "triangle", 0.08, 0, 0, vol)); },
    host() { play("host", (ctx, vol) => arp(ctx, [659, 880], "triangle", 0.14, 0.1, 0.14, vol)); },
    start() { play("start", (ctx, vol) => arp(ctx, [392, 523, 659], "triangle", 0.15, 0.1, 0.16, vol)); },
    undo() { play("undo", (ctx, vol) => tone(ctx, 520, 0.13, "sine", 0.11, 0, 300, vol)); },
    // 老北京飞行棋
    dice() {
      play("dice", (ctx, vol) => {
        noise(ctx, 0.06, 900, 1.4, 0.18, 0, vol);
        noise(ctx, 0.05, 700, 1.2, 0.16, 0.07, vol);
        tone(ctx, 220, 0.05, "square", 0.08, 0.02, 0, vol);
      });
    },
    truck() {
      play("truck", (ctx, vol) => {
        tone(ctx, 82, 0.3, "sawtooth", 0.09, 0, 120, vol);
        noise(ctx, 0.22, 280, 0.7, 0.09, 0.02, vol);
        tone(ctx, 420, 0.12, "square", 0.07, 0.24, 360, vol);
      });
    },
    capture() {
      play("capture", (ctx, vol) => {
        noise(ctx, 0.1, 420, 0.6, 0.2, 0, vol);
        tone(ctx, 110, 0.16, "sine", 0.18, 0, 60, vol);
      });
    },
    // 围棋：提子（两声脆响）、虚手（一声轻响）、终局数子（上行琶音）
    take() {
      play("take", (ctx, vol) => {
        noise(ctx, 0.06, 1000, 0.9, 0.16, 0, vol);
        noise(ctx, 0.06, 1500, 1.1, 0.12, 0.06, vol);
        tone(ctx, 320, 0.06, "triangle", 0.07, 0.02, 0, vol);
      });
    },
    pass() { play("pass", (ctx, vol) => tone(ctx, 392, 0.12, "sine", 0.12, 0, 330, vol)); },
    count() { play("count", (ctx, vol) => arp(ctx, [523, 659, 784], "triangle", 0.14, 0.1, 0.16, vol)); },
    // 到达地道：优先播录音文件，其次浏览器中文语音，最后用合成音兜底
    // 录音被浏览器拦下（不在手势里）或解码失败时，自动降级，不会"静默没声"
    didao() {
      const v = scale();
      if (v <= 0) return;
      const voice = () => {
        try {
          if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
            window.speechSynthesis.cancel();
            const u = new SpeechSynthesisUtterance("地地道道儿，地道");
            u.lang = "zh-CN";
            u.rate = 0.86;
            u.pitch = 0.88;
            u.volume = Math.min(1, Math.max(0.05, 0.95 * v));
            window.speechSynthesis.speak(u);
            return true;
          }
        } catch (e) { /* 落到合成音 */ }
        return false;
      };
      const fallbackOnce = () => {
        if (voice()) return;
        play("didao", (ctx, vol) => arp(ctx, [523, 659, 523], "triangle", 0.2, 0.14, 0.22, vol));
      };
      // 1) 录音文件（web/audio/didao.wav，可用真人录音直接覆盖）
      if (playFile("didao", Math.min(1, 0.95 * v), fallbackOnce)) return;
      // 2) 文件不可用：直接走语音合成 / 合成音
      fallbackOnce();
    },
    // 背景音乐（飞行棋对局中循环）
    bgmStart,
    bgmStop,
    bgmPlaying,
    bgmSync,
    bgmState,
    // 文件播放状态：设置里的"音效自检"可以据此提示
    fileState: () => ({ ...fileState }),
    win() { play("win", (ctx, vol) => arp(ctx, [523.25, 659.25, 783.99, 1046.5], "triangle", 0.18, 0.13, 0.28, vol)); },
    resign() { play("resign", (ctx, vol) => arp(ctx, [392, 311, 262], "sine", 0.16, 0.14, 0.3, vol)); },
    lose() { play("lose", (ctx, vol) => arp(ctx, [392, 311, 262], "sine", 0.12, 0.13, 0.2, vol)); }
  };
})();
