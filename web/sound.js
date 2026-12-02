// ===== 统一音效 =====
// 用 Web Audio 现场合成，不依赖外部音频文件。
// 音量与开关统一由 settings.js 的 soundScale() 控制（返回 0 即静音），
// 三款游戏 + 回放共用同一份实现，避免每个页面各抄一遍振荡器代码。
const MiniArcadeSound = (() => {
  let audioCtx = null;
  let unlocked = false;

  function audio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    return audioCtx;
  }

  // iOS / 安卓浏览器要求音频在用户手势里解锁；解锁时播一段 1 帧静音，
  // 之后即使 AudioContext 曾被挂起，也能恢复播放。
  function unlock() {
    const ctx = audio();
    if (!ctx) return;
    const mark = () => {
      if (unlocked) return;
      unlocked = true;
      try {
        const buf = ctx.createBuffer(1, 1, ctx.sampleRate);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      } catch (e) { /* 忽略 */ }
    };
    if (ctx.state === "suspended") {
      const p = ctx.resume();
      if (p && typeof p.then === "function") p.then(mark).catch(() => {});
      else mark();
    } else {
      mark();
    }
  }

  // 播放前确保上下文是 running；挂起时等 resume 完成再排程，避免声音被吞掉
  function withCtx(run) {
    const ctx = audio();
    if (!ctx) return;
    if (ctx.state === "running") { run(ctx); return; }
    const p = ctx.resume();
    if (p && typeof p.then === "function") {
      p.then(() => run(ctx)).catch(() => {});
    } else {
      run(ctx);
    }
  }

  ["pointerdown", "touchstart", "keydown"].forEach((ev) => {
    try { window.addEventListener(ev, unlock, { passive: true }); } catch (e) { /* 老浏览器 */ }
  });

  function scale() {
    return window.MiniArcadeSettings ? MiniArcadeSettings.soundScale() : 1;
  }

  function tone(freq, dur, type, gain, delay, slideTo) {
    const vol = scale();
    if (!vol) return;
    withCtx((ctx) => {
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
    });
  }

  // 纸牌摩擦声：短噪声 + 带通滤波，比纯正弦更像翻牌
  function noise(dur, freq, q, gain, delay) {
    const vol = scale();
    if (!vol) return;
    withCtx((ctx) => {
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
    });
  }

  function arpeggio(notes, type, gain, step, dur) {
    notes.forEach((freq, i) => tone(freq, dur, type, gain, i * step));
  }

  return {
    unlock,
    // 五子棋：黑子低沉、白子清脆
    stone(player) {
      const base = player === 1 ? 190 : 280;
      tone(base, 0.14, "sine", 0.28, 0, base * 0.55);
    },
    // 纸牌：翻牌 / 出牌
    flip() {
      noise(0.055, 1800, 1.2, 0.16);
      tone(620, 0.05, "triangle", 0.07, 0.015);
    },
    card() { this.flip(); },
    // 发牌：三下连续的牌面摩擦
    deal() {
      noise(0.05, 1700, 1.2, 0.13, 0);
      noise(0.05, 1900, 1.2, 0.12, 0.09);
      noise(0.05, 1500, 1.2, 0.11, 0.18);
    },
    // 摸牌：牌从牌堆抽出的滑动声
    draw() {
      noise(0.12, 900, 0.8, 0.12);
      tone(300, 0.07, "sine", 0.06, 0.02);
    },
    // 洗牌：几段更长的摩擦
    shuffle() {
      noise(0.22, 1200, 0.6, 0.1, 0);
      noise(0.2, 1500, 0.6, 0.09, 0.12);
      noise(0.18, 1000, 0.6, 0.08, 0.24);
    },
    skip() { tone(180, 0.13, "sine", 0.2, 0, 120); },
    reverse() {
      tone(420, 0.1, "triangle", 0.13, 0, 700);
      tone(700, 0.1, "triangle", 0.11, 0.07, 420);
    },
    penalty() { arpeggio([330, 262, 196], "sine", 0.16, 0.09, 0.13); },
    uno() { arpeggio([784, 1046], "triangle", 0.16, 0.09, 0.12); },
    catch() {
      tone(520, 0.05, "square", 0.1);
      tone(410, 0.06, "square", 0.09, 0.07);
    },
    // 房间与座位
    join() { tone(440, 0.09, "sine", 0.1, 0, 540); },
    leave() { tone(440, 0.11, "sine", 0.1, 0, 300); },
    seat() { tone(620, 0.045, "triangle", 0.08); },
    host() { arpeggio([659, 880], "triangle", 0.14, 0.1, 0.14); },
    start() { arpeggio([392, 523, 659], "triangle", 0.15, 0.1, 0.16); },
    undo() { tone(520, 0.13, "sine", 0.11, 0, 300); },
    // 胜负
    win() { arpeggio([523.25, 659.25, 783.99, 1046.5], "triangle", 0.18, 0.13, 0.28); },
    resign() { arpeggio([392, 311, 262], "sine", 0.16, 0.14, 0.3); },
    lose() { arpeggio([392, 311, 262], "sine", 0.12, 0.13, 0.2); }
  };
})();

window.MiniArcadeSound = MiniArcadeSound;
