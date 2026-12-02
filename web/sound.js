// ===== 统一音效 =====
// 用 Web Audio 现场合成，不依赖外部音频文件。
// 音量与开关统一由 settings.js 的 soundScale() 控制（返回 0 即静音），
// 三个游戏共用同一份实现，避免每个页面各抄一遍振荡器代码。
const MiniArcadeSound = (() => {
  let audioCtx = null;

  function audio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") audioCtx.resume();
    return audioCtx;
  }

  function scale() {
    return window.MiniArcadeSettings ? MiniArcadeSettings.soundScale() : 1;
  }

  function tone(freq, dur, type, gain, delay, slideTo) {
    const vol = scale();
    if (!vol) return;
    const ctx = audio();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    const start = ctx.currentTime + (delay || 0);
    osc.type = type || "sine";
    osc.frequency.setValueAtTime(freq, start);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, start + dur * 0.65);
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(gain * vol, start + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, start + dur);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(start);
    osc.stop(start + dur + 0.02);
  }

  function arpeggio(notes, type, gain, step, dur) {
    notes.forEach((freq, i) => tone(freq, dur, type, gain, i * step));
  }

  return {
    // 落子：黑子低沉、白子清脆
    stone(player) {
      const base = player === 1 ? 190 : 280;
      tone(base, 0.14, "sine", 0.28, 0, base * 0.55);
    },
    win() { arpeggio([523.25, 659.25, 783.99, 1046.5], "triangle", 0.18, 0.13, 0.28); },
    resign() { arpeggio([392, 311, 262], "sine", 0.16, 0.14, 0.3); },
    lose() { arpeggio([392, 311, 262], "sine", 0.12, 0.13, 0.2); },
    card() { tone(520, 0.09, "triangle", 0.16); tone(780, 0.06, "sine", 0.09, 0.035); },
    draw() { tone(300, 0.1, "sine", 0.12); }
  };
})();

window.MiniArcadeSound = MiniArcadeSound;
