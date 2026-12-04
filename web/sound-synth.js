// 发声引擎：AudioContext 管理、Web Audio 合成、兼容模式 WAV、自检与状态。
// 不认识任何具体游戏音效——那些在 sound.js 里用 play(kind, fn) 组合出来。
//
// 移动端要点（踩过的坑）：
//  1. AudioContext 的创建 / resume / 首次发声必须在用户手势的“同步调用栈”里，
//     中间不能 await，也不能放进 .then() 里，否则 iOS 会直接忽略。
//  2. iOS 17+ 可用 navigator.audioSession.type = "playback" 绕过侧边静音拨片。
//  3. 如果 Web Audio 仍被挂起（部分 App 内置浏览器），降级到 <audio> 播放
//     运行时生成的 WAV，保证至少能听到声音。
window.MiniArcadeSynth = (() => {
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

  // 自检：返回真实状态；Web Audio 不可用时用兼容模式发声
  async function test() {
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
  }

  function state() {
    const ctx = audioCtx;
    return {
      supported: !!(window.AudioContext || window.webkitAudioContext),
      state: ctx ? ctx.state : lastState,
      unlocked,
      hasSession: !!navigator.audioSession
    };
  }

  return { audio, unlock, scale, setAudioSession, tone, noise, arp, fallback, play, test, state };
})();
