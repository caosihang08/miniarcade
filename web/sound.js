// 轻量触感震动封装：跟随设置的 haptics 开关，不支持 vibrate 的设备静默忽略
window.MiniArcadeHaptics = (() => {
  function buzz(pattern) {
    try {
      if (window.MiniArcadeSettings && !MiniArcadeSettings.get("haptics")) return;
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate(pattern);
      }
    } catch (e) { /* 静默降级 */ }
  }
  return {
    tap() { buzz(10); },
    impact() { buzz(20); },
    win() { buzz([18, 40, 26]); },
    pulse(kind) {
      if (kind === "win") this.win();
      else if (kind === "error" || kind === "impact") this.impact();
      else this.tap();
    }
  };
})();

// 音效门面：对外只暴露 window.MiniArcadeSound，页面与各游戏脚本只认这个。
// 实际发声交给 sound-synth.js（引擎）与 sound-files.js（录音文件与 BGM）。
window.MiniArcadeSound = (() => {
  const S = window.MiniArcadeSynth;
  const F = window.MiniArcadeSoundFiles;
  const { unlock, play, tone, noise, arp, scale } = S;
  const { playFile, bgmStart, bgmStop, bgmPlaying, bgmSync, bgmState } = F;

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
    test: S.test,
    state: S.state,

    // 五子棋：黑子低沉、白子清脆
    stone(player) {
      if (window.MiniArcadeHaptics) MiniArcadeHaptics.tap();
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
    penalty() {
      if (window.MiniArcadeHaptics) MiniArcadeHaptics.impact();
      play("penalty", (ctx, vol) => arp(ctx, [330, 262, 196], "sine", 0.16, 0.09, 0.13, vol));
    },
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
    fileState: () => ({ ...F.fileState }),
    win() { play("win", (ctx, vol) => arp(ctx, [523.25, 659.25, 783.99, 1046.5], "triangle", 0.18, 0.13, 0.28, vol)); },
    resign() { play("resign", (ctx, vol) => arp(ctx, [392, 311, 262], "sine", 0.16, 0.14, 0.3, vol)); },
    lose() { play("lose", (ctx, vol) => arp(ctx, [392, 311, 262], "sine", 0.12, 0.13, 0.2, vol)); },
    play(kind) {
      const k = String(kind || "");
      if (k === "error") return this.penalty();
      if (k === "click" || k === "tap") return this.seat();
      if (k !== "play" && typeof this[k] === "function") return this[k]();
      return this.seat();
    }
  };
})();

