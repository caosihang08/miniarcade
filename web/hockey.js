// M4.3 霓虹桌面冰球（Neon Air Hockey）60fps 客户端渲染 + 0ms 本地跟手预测
(() => {
  const el = (id) => document.getElementById(id);
  const W = 480, H = 760, PUCK_R = 18, MALLET_R = 30, GOAL_W = 184;
  const GOAL_MIN = (W - GOAL_W) / 2, GOAL_MAX = (W + GOAL_W) / 2;

  const params = new URLSearchParams(location.search);
  const roomId = (params.get("room") || "").trim();
  let ws = null;
  let me = null;
  let state = null;
  let mySeat = 0;

  // 渲染插值状态
  let srvFrame = null;
  let srvAt = 0;
  let localMallet = null;
  let lastSendAt = 0;
  let trail = [];
  let goalFlash = 0;
  let rafId = 0;
  let canvasDpr = 0;

  function ensureCanvasDpr() {
    const cv = el("hkCanvas");
    if (!cv) return null;
    const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    if (canvasDpr !== dpr) {
      canvasDpr = dpr;
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  function stopLoop() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
  }

  function syncLoop() {
    const active = !document.hidden && state && state.phase === "playing";
    if (active) {
      if (!rafId) rafId = requestAnimationFrame(loopFrame);
    } else {
      stopLoop();
      drawFrame();
    }
  }

  function loopFrame() {
    rafId = 0;
    drawFrame();
    if (!document.hidden && state && state.phase === "playing") {
      rafId = requestAnimationFrame(loopFrame);
    }
  }

  function notice(text, isErr) {
    const n = el("notice");
    if (!n) return;
    n.textContent = String(text || "");
    n.classList.toggle("hidden", !text);
    n.classList.toggle("is-error", !!isErr);
  }

  function addFeed(text) {
    const box = el("feed");
    if (!box) return;
    const row = document.createElement("div");
    row.className = "feed-item";
    row.textContent = String(text || "");
    box.prepend(row);
    while (box.children.length > 12) box.lastChild.remove();
  }

  function send(msg) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  }

  async function ensureLogin() {
    try {
      const r = await fetch("/api/me");
      const d = await r.json();
      me = d.user || null;
    } catch (e) { me = null; }
    if (!me) {
      location.replace("auth.html?next=" + encodeURIComponent(location.pathname.replace(/^\//, "") + location.search));
      return false;
    }
    return true;
  }

  async function createRoom(isPrivate) {
    el("hkLobbyMsg").textContent = "正在创建房间…";
    try {
      const r = await fetch("/api/room/new?game=hockey" + (isPrivate ? "&private=1" : ""), { method: "POST" });
      const d = await r.json();
      if (r.ok && d.room) location.href = "hockey.html?room=" + encodeURIComponent(d.room);
      else el("hkLobbyMsg").textContent = d.error || "创建房间失败";
    } catch (e) {
      el("hkLobbyMsg").textContent = "网络异常，请重试";
    }
  }

  // 2 号位玩家视角上下翻转，确保双方都从屏幕下方操控球拍
  const isFlipped = () => mySeat === 2;
  const toViewX = (x) => isFlipped() ? W - x : x;
  const toViewY = (y) => isFlipped() ? H - y : y;
  const toWorldX = (vx) => isFlipped() ? W - vx : vx;
  const toWorldY = (vy) => isFlipped() ? H - vy : vy;

  function renderHud() {
    if (!state) return;
    const players = state.players || [];
    const isHost = players.some((p) => p.player === mySeat && p.isHost);
    const p1 = players.find((p) => p.player === 1);
    const p2 = players.find((p) => p.player === 2);
    const botP = isFlipped() ? p2 : p1;
    const topP = isFlipped() ? p1 : p2;
    el("hkBotName").textContent = botP ? botP.name : "等待入座";
    el("hkTopName").textContent = topP ? topP.name : "等待对手";

    const s1 = srvFrame ? srvFrame.s1 : 0;
    const s2 = srvFrame ? srvFrame.s2 : 0;
    el("hkBotScore").textContent = String(isFlipped() ? s2 : s1);
    el("hkTopScore").textContent = String(isFlipped() ? s1 : s2);

    const waiting = state.phase === "waiting";
    const playing = state.phase === "playing";
    const finished = state.phase === "finished";
    el("hkAddBotBtn").classList.toggle("hidden", !isHost || !waiting || players.filter((p) => p.player > 0).length >= 2);
    el("hkStartBtn").classList.toggle("hidden", !isHost || !waiting);
    el("hkRematchBtn").classList.toggle("hidden", !isHost || !finished);

    if (waiting) el("hkStatus").textContent = players.filter((p) => p.player > 0).length >= 2 ? "准备就绪，房主可开局" : "等待对手加入或补电脑";
    else if (playing) el("hkStatus").textContent = "先得 7 分获胜";
    else if (finished) {
      const wP = players.find((p) => p.player === state.winner);
      el("hkStatus").textContent = state.winner ? `${wP ? wP.name : state.winner + "号位"} 获胜！` : "平局结束";
    }
  }

  function drawFrame() {
    const ctx = ensureCanvasDpr();
    if (!ctx) return;
    const light = document.documentElement.dataset.theme === "light";

    // 球台底色
    ctx.fillStyle = light ? "#ebe4d6" : "#111317";
    ctx.fillRect(0, 0, W, H);

    // 球门区光带
    ctx.fillStyle = "rgba(224, 109, 59, 0.22)";
    ctx.fillRect(GOAL_MIN, 0, GOAL_W, 12);
    ctx.fillStyle = "rgba(56, 189, 248, 0.22)";
    ctx.fillRect(GOAL_MIN, H - 12, GOAL_W, 12);

    // 边界线与中场线
    ctx.strokeStyle = light ? "rgba(28,26,23,0.16)" : "rgba(255,255,255,0.14)";
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, W - 4, H - 4);
    ctx.beginPath();
    ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2);
    ctx.stroke();

    // 中圈与球门半圆
    ctx.beginPath();
    ctx.arc(W / 2, H / 2, 74, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(W / 2, 0, GOAL_W / 2, 0, Math.PI);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(W / 2, H, GOAL_W / 2, Math.PI, Math.PI * 2);
    ctx.stroke();

    // 球门缺口亮条
    ctx.strokeStyle = "#e06d3b";
    ctx.lineWidth = 6;
    ctx.beginPath(); ctx.moveTo(GOAL_MIN, 3); ctx.lineTo(GOAL_MAX, 3); ctx.stroke();
    ctx.strokeStyle = "#38bdf8";
    ctx.beginPath(); ctx.moveTo(GOAL_MIN, H - 3); ctx.lineTo(GOAL_MAX, H - 3); ctx.stroke();

    if (srvFrame) {
      // 冰球客户端速度外推（最多 1.3 帧，保证 60fps 丝滑无阶梯跳动）
      const dtTicks = Math.min(1.3, Math.max(0, (performance.now() - srvAt) / 33));
      const frozen = srvFrame.fr > 0;
      const px = frozen ? srvFrame.px : Math.max(PUCK_R, Math.min(W - PUCK_R, srvFrame.px + srvFrame.pvx * dtTicks));
      const py = frozen ? srvFrame.py : Math.max(0, Math.min(H, srvFrame.py + srvFrame.pvy * dtTicks));

      const vpx = toViewX(px), vpy = toViewY(py);
      trail.push({ x: vpx, y: vpy });
      if (trail.length > 9) trail.shift();

      // 冰球拖尾
      for (let i = 0; i < trail.length; i++) {
        const t = trail[i];
        const a = (i + 1) / trail.length * 0.25;
        ctx.beginPath();
        ctx.arc(t.x, t.y, PUCK_R * (0.45 + i / trail.length * 0.5), 0, Math.PI * 2);
        ctx.fillStyle = `rgba(250, 204, 21, ${a.toFixed(3)})`;
        ctx.fill();
      }

      // 冰球本体
      ctx.beginPath();
      ctx.arc(vpx, vpy, PUCK_R, 0, Math.PI * 2);
      ctx.fillStyle = "#facc15";
      ctx.fill();
      ctx.strokeStyle = "#fff7cc";
      ctx.lineWidth = 3;
      ctx.stroke();

      // 双方球拍（本地自己的球拍 0ms 跟手混合，零延迟感）
      let m1x = srvFrame.m1x, m1y = srvFrame.m1y;
      let m2x = srvFrame.m2x, m2y = srvFrame.m2y;
      if (localMallet && state && state.phase === "playing") {
        if (mySeat === 1) { m1x = m1x * 0.25 + localMallet.x * 0.75; m1y = m1y * 0.25 + localMallet.y * 0.75; }
        else if (mySeat === 2) { m2x = m2x * 0.25 + localMallet.x * 0.75; m2y = m2y * 0.25 + localMallet.y * 0.75; }
      }

      const drawMallet = (wx, wy, color, ring) => {
        const vx = toViewX(wx), vy = toViewY(wy);
        ctx.beginPath();
        ctx.arc(vx, vy, MALLET_R, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = ring;
        ctx.lineWidth = 4;
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(vx, vy, MALLET_R * 0.42, 0, Math.PI * 2);
        ctx.fillStyle = "rgba(255,255,255,0.28)";
        ctx.fill();
      };
      drawMallet(m1x, m1y, "#0284c7", "#7dd3fc");
      drawMallet(m2x, m2y, "#c2410c", "#fdba74");
    }

    if (goalFlash > 0) {
      ctx.fillStyle = `rgba(224, 109, 59, ${(goalFlash * 0.26).toFixed(3)})`;
      ctx.fillRect(0, 0, W, H);
      goalFlash = Math.max(0, goalFlash - 0.05);
    }

  }

  function handlePointer(e) {
    if (!state || state.phase !== "playing" || mySeat <= 0) return;
    const cv = el("hkCanvas");
    const rect = cv.getBoundingClientRect();
    const vx = ((e.clientX - rect.left) / rect.width) * W;
    const vy = ((e.clientY - rect.top) / rect.height) * H;
    const wx = Math.max(MALLET_R, Math.min(W - MALLET_R, toWorldX(vx)));
    const wy = mySeat === 1
      ? Math.max(H / 2 + MALLET_R + 2, Math.min(H - MALLET_R, toWorldY(vy)))
      : Math.max(MALLET_R, Math.min(H / 2 - MALLET_R - 2, toWorldY(vy)));
    localMallet = { x: wx, y: wy };
    const now = performance.now();
    if (now - lastSendAt >= 16) {
      lastSendAt = now;
      send({ type: "move", x: Math.round(wx), y: Math.round(wy) });
    }
  }

  function connectRoom() {
    el("hkLobby").classList.add("hidden");
    el("hkRoom").classList.remove("hidden");
    el("hkRoomHead").textContent = "房间号 " + roomId;

    const cv = el("hkCanvas");
    cv.addEventListener("pointermove", handlePointer);
    cv.addEventListener("pointerdown", (e) => {
      if (cv.setPointerCapture) try { cv.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
      handlePointer(e);
    });

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(roomId)}`);
    if (window.MiniArcadeRoomUI && MiniArcadeRoomUI.trackRtt) {
      MiniArcadeRoomUI.trackRtt(ws, "hockey");
    }
    if (window.MiniArcadeCheer) MiniArcadeCheer.setSender(send);

    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "frame") {
        srvFrame = msg;
        srvAt = performance.now();
        el("hkBotScore").textContent = String(isFlipped() ? msg.s2 : msg.s1);
        el("hkTopScore").textContent = String(isFlipped() ? msg.s1 : msg.s2);
        if (msg.goalBy) {
          goalFlash = 1;
          trail = [];
          addFeed(`漂亮进球！比分 ${msg.s1} : ${msg.s2}`);
          if (window.MiniArcadeSound) MiniArcadeSound.play("win");
          if (window.MiniArcadeHaptics) MiniArcadeHaptics.pulse("win");
        } else if (msg.hit) {
          if (window.MiniArcadeSound) MiniArcadeSound.play("click");
          if (window.MiniArcadeHaptics) MiniArcadeHaptics.pulse("tap");
        }
      } else if (msg.type === "welcome" || msg.type === "state") {
        if (typeof msg.player === "number") mySeat = msg.player;
        if (typeof msg.mySeat === "number") mySeat = msg.mySeat;
        state = msg;
        if (msg.match) { srvFrame = msg.match; srvAt = performance.now(); }
        renderHud();
        syncLoop();
      } else if (msg.type === "error") {
        notice(msg.text, true);
      } else if (msg.type === "system") {
        addFeed(msg.text);
      } else if (msg.type === "dissolved") {
        notice("房间已解散，正在返回首页…", true);
        setTimeout(() => location.replace("index.html"), 1200);
      } else if (msg.type === "cheer" && window.MiniArcadeCheer) {
        MiniArcadeCheer.onMessage(msg);
      } else if (msg.type === "cheerPrompt" && window.MiniArcadeCheer) {
        MiniArcadeCheer.onPrompt(msg);
      }
    });

    drawFrame();
    document.addEventListener("visibilitychange", syncLoop);
    window.addEventListener("pagehide", stopLoop);
  }

  el("hkCreatePub").addEventListener("click", () => createRoom(false));
  el("hkCreatePriv").addEventListener("click", () => createRoom(true));
  el("hkJoinBtn").addEventListener("click", () => {
    const code = el("hkJoinInput").value.trim();
    if (!/^\d{6}$/.test(code)) { el("hkLobbyMsg").textContent = "请输入 6 位数字房间号"; return; }
    location.href = "hockey.html?room=" + encodeURIComponent(code);
  });
  el("hkAddBotBtn").addEventListener("click", () => send({ type: "addBot", level: "normal" }));
  el("hkStartBtn").addEventListener("click", () => send({ type: "start" }));
  el("hkRematchBtn").addEventListener("click", () => send({ type: "rematch" }));
  el("hkCopyBtn").addEventListener("click", () => {
    navigator.clipboard?.writeText(location.href).catch(() => {});
    notice("已复制房间邀请链接：" + roomId, false);
  });
  el("hkLeaveBtn").addEventListener("click", () => {
    send({ type: "leave" });
    setTimeout(() => location.href = "index.html", 200);
  });

  ensureLogin().then(async (ok) => {
    if (!ok) return;
    try { window.__hkRules = await import("/hockey-core.js?v=20261212k"); } catch (e) { /* 降级本地常量 */ }
    if (/^\d{6}$/.test(roomId)) connectRoom();
  });
})();
