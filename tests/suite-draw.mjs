// 你画我猜：阶段 E（前端）+ 阶段 F（验证）端到端套件
// 真实 wrangler dev + 真实 WS：建房 → 3 人入座 → 房主开局 → 画者作画（笔画事件广播）→ 猜者猜对 → 结算落库；
// 另含：非法输入与越权操作、观战者只读、超时推进（alarm）、回合回放数据、前端静态证明（无 XSS / 前端拿不到答案）。
import fs from "node:fs";
import vm from "node:vm";
import { check, register, post, get, connect, last, send, wait, closeAll, unique, waitFor, BASE } from "./lib.mjs";
import * as R from "../worker/draw-rules.js";

const read = (p) => fs.readFileSync(p, "utf8");
const noop = () => {};

// 最小 Canvas 桩：只验证画板模块的坐标归一化、事件重放与清空，不做像素比对
function stubCanvas() {
  const ctx = {
    save: noop, restore: noop, beginPath: noop, moveTo: noop, lineTo: noop,
    stroke: noop, fill: noop, arc: noop, clearRect: noop,
    lineWidth: 0, lineCap: "", lineJoin: "", strokeStyle: "", fillStyle: "",
    globalCompositeOperation: "source-over"
  };
  return {
    width: 800, height: 600,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    addEventListener: noop, removeEventListener: noop, setPointerCapture: noop,
    _ctx: ctx
  };
}

export default async function run() {
  console.log("\n[你画我猜 · 端到端]");

  // ===== 前端：画板模块能在最小浏览器桩里加载，并按归一化坐标重放笔画事件 =====
  {
    const win = { devicePixelRatio: 1, setTimeout, clearTimeout, console };
    win.window = win;
    const ctxVm = vm.createContext(win);
    let err = "";
    try { vm.runInContext(read("web/draw-board.js"), ctxVm, { filename: "draw-board.js" }); }
    catch (e) { err = String((e && e.message) || e); }
    const B = win.MiniArcadeDrawBoard;
    check("E：画板模块能在最小浏览器桩里加载并挂到 window",
      !err && !!B && typeof B.create === "function" && B.MAX_POINTS === 120, err);

    if (B) {
      const pts = B.normPoints([[0.1, 0.2], [2, -1], [NaN, 0.5], "x", { x: 0.5, y: 0.5 }]);
      check("E：坐标归一化到 0–1（越界被夹紧、非法点被丢弃）",
        JSON.stringify(pts) === JSON.stringify([[0.1, 0.2], [1, 0], [0.5, 0.5]]), JSON.stringify(pts));
      check("E：颜色只认 #rgb / #rrggbb（防注入），粗细夹在 1–40",
        B.normColor("#ff0000") === "#ff0000"
        && B.normColor("javascript:alert(1)") === B.DEFAULT_COLOR
        && B.normColor("<img src=x onerror=alert(1)>") === B.DEFAULT_COLOR
        && B.normWidth(999) === 40 && B.normWidth(-3) === B.DEFAULT_WIDTH);

      const sent = [];
      const canvas = stubCanvas();
      const board = B.create(canvas, { interactive: false, onStroke: (ev) => sent.push(ev) });
      check("E：create 返回画板 API（apply / replay / reset / clear / setTool / stats）",
        !!board && ["apply", "replay", "reset", "clear", "setTool", "stats", "resize", "setInteractive"]
          .every((k) => typeof board[k] === "function"));
      const ev1 = { op: "draw", points: [[0.1, 0.2], [0.3, 0.4]], color: "#ff0000", width: 6 };
      const ev2 = { op: "erase", points: [[0.5, 0.5]], width: 12 };
      const okApply = board.apply(ev1) && board.apply(ev2);
      check("E：apply 重放服务端笔画事件并记入事件日志",
        okApply && board.stats().events === 2 && board.stats().points === 3, JSON.stringify(board.stats()));
      check("E：非法事件被拒（未知 op / 空点列 / 非对象）",
        board.apply({ op: "hack", points: [[0.1, 0.1]] }) === false
        && board.apply({ op: "draw", points: [] }) === false
        && board.apply(null) === false
        && board.stats().events === 2);
      const n = board.replay([ev1, ev2, { op: "draw", points: [[0.7, 0.7]], color: "#00ff00", width: 2 }]);
      check("E：replay 整体重放服务端补发的快照（断线重连用）",
        n === 3 && board.stats().events === 3 && board.stats().points === 4, JSON.stringify(board.stats()));
      board.apply({ op: "clear" });
      check("E：收到 clear 事件时清空画板与事件日志", board.stats().events === 0);
      board.setTool({ mode: "erase", width: 30 });
      check("E：工具可切换（画笔 / 橡皮 / 颜色 / 粗细）",
        board.getTool().mode === "erase" && board.getTool().width === 30);
      board.clear();
      check("E：画者点「清空」会通过 onStroke 通知页面发 {op:clear}",
        sent.length === 1 && sent[0].op === "clear" && Array.isArray(sent[0].points) && sent[0].points.length === 0,
        JSON.stringify(sent));
    }
  }

  // ===== 前端静态证明：无 XSS、前端拿不到答案、剩余时间按服务端对齐 =====
  {
    const drawHtml = read("web/draw.html");
    const drawJs = read("web/draw.js");
    const boardSrc = read("web/draw-board.js");
    const replayHtml = read("web/replay.html");
    const replayJs = read("web/replay.js");

    check("E：页面与脚本里没有任何 innerHTML / insertAdjacentHTML / document.write（无 XSS 面）",
      !/innerHTML\s*=/.test(drawJs) && !/insertAdjacentHTML/.test(drawJs) && !/document\.write/.test(drawJs)
      && !/innerHTML\s*=/.test(boardSrc) && !/insertAdjacentHTML/.test(boardSrc) && !/document\.write/.test(boardSrc)
      && !/outerHTML\s*=/.test(drawJs) && !/outerHTML\s*=/.test(boardSrc));
    check("E：用户可见文本全部走 textContent（昵称 / 系统消息 / 提示 / 揭晓答案）",
      drawJs.includes("noticeEl.textContent") && drawJs.includes("guessHint.textContent")
      && drawJs.includes("drawerWordText.textContent") && drawJs.includes("playersBar.textContent")
      && drawJs.includes("scoreboardEl.textContent") && drawJs.includes("peopleList.textContent")
      && drawJs.includes("chatGrid.textContent") && drawJs.includes("colorRow.textContent"));
    check("E：猜词输入受限（maxlength=20 + 与服务端一致的字符集校验 + 本地最小间隔）",
      drawHtml.includes('maxlength="20"') && drawJs.includes("MAX_GUESS_LEN = 20")
      && drawJs.includes("GUESS_CLEAN_RE") && drawJs.includes("GUESS_MIN_INTERVAL_MS = 1200")
      && drawJs.includes("validateGuessLocal"));
    check("E：剩余时间按服务端 startedAt + roundDuration 与 serverNow 对齐（不靠本地倒计时）",
      drawJs.includes("serverOffset") && drawJs.includes("startedAt + roundDuration - serverNow()")
      && drawJs.includes('s.serverNow') && !/setInterval\(\(\) => \{\s*remaining\s*-=/.test(drawJs));
    check("E：前端不加载词库，也不从任何接口取答案（答案只来自 {type:word} 与回合结束揭晓）",
      !/src="draw-words/.test(drawHtml) && !/src="draw-words/.test(replayHtml)
      && !/draw-words\.js["']/.test(drawJs) && !/draw-words\.js["']/.test(boardSrc)
      && !/draw-words\.js["']/.test(replayJs)
      && !/MiniArcadeDrawWords/.test(drawJs) && !/MiniArcadeDrawWords/.test(boardSrc)
      && !/MiniArcadeDrawWords/.test(replayJs)
      && drawJs.includes('case "word"') && drawJs.includes("myWordRound"));
    check("E：回合回放按笔画事件流重演，且明确标注「回合回放」、不做 AI 评价",
      replayHtml.includes("drawReplay") && replayHtml.includes("回合回放")
      && replayJs.includes("buildDrawStates") && replayJs.includes("renderDraw")
      && replayJs.includes('data.game === "drawguess"')
      && replayJs.includes('if (gameType !== "drawguess") loadReview();'));
  }

  // ===== 真实服务器：3 人（1 画 2 猜）+ 1 观战走完整一局并结算落库 =====
  {
    const host = await register(unique("drawF"), "画者甲");
    const u1 = await register(unique("drawF1"), "猜者乙");
    const u2 = await register(unique("drawF2"), "猜者丙");
    const us = await register(unique("drawFs"), "观战丁");
    const created = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: host.cookie });
    check("F：建房成功（game=drawguess、6 人）",
      created.status === 200 && created.data.game === "drawguess" && created.data.maxPlayers === 6,
      JSON.stringify(created.data));
    const room = created.data.room;
    const wd = await connect(host.cookie, room);
    const w1 = await connect(u1.cookie, room);
    const w2 = await connect(u2.cookie, room);
    const wsp = await connect(us.cookie, room, { mode: "spectate" });
    const all = [wd, w1, w2, wsp];

    const replyOf = async (ws, payload) => {
      const before = ws.msgs.length;
      send(ws, payload);
      return waitFor(
        () => ws.msgs.slice(before).find((x) => x.type === "error" || x.type === "guessResult") || null,
        4000
      );
    };

    const seated = await waitFor(() => {
      const s = last(wd, "state");
      return s && s.seatedCount === 3 ? s : null;
    }, 10000);
    const specWelcome = await waitFor(() => last(wsp, "welcome") || null, 6000);
    check("F：3 人入座 + 第 4 人落观战席（player=0）",
      !!seated && !!specWelcome && specWelcome.player === 0,
      JSON.stringify({ seated: seated && seated.seatedCount, spec: specWelcome && specWelcome.player }));

    // 非房主不能开局
    const notHost = await replyOf(w1, { type: "start" });
    check("F：非房主开局被拒", !!notHost && /只有房主/.test(String(notHost.text)), JSON.stringify(notHost || {}));

    send(wd, { type: "start" });
    const playing = await waitFor(() => {
      const s = last(wd, "state");
      return s && s.phase === "playing" ? s : null;
    }, 8000);
    const wordMsg = await waitFor(() => last(wd, "word") || null, 5000);
    const word0 = wordMsg ? String(wordMsg.word || "") : "";
    check("F：房主开局 → 进入 playing，答案只单独发给画者",
      !!playing && !!word0 && wordMsg.round === 0
      && !w1.msgs.some((m) => m.type === "word") && !w2.msgs.some((m) => m.type === "word")
      && !wsp.msgs.some((m) => m.type === "word"),
      JSON.stringify(wordMsg || {}));
    check("F：state 广播不含答案，但带字数 / 分类提示与剩余时间",
      !!playing && playing.revealWord === "" && playing.word === undefined
      && JSON.stringify(playing).indexOf(word0) < 0
      && Number(playing.wordLen) === [...word0].length
      && String(playing.categoryLabel || playing.category || "") !== ""
      && playing.roundDuration === R.ROUND_DURATION_MS && playing.startedAt > 0
      && playing.remainingMs > 0 && Number(playing.serverNow) > 0,
      JSON.stringify(playing || {}));

    // 观战者只读：不能猜、不能画，但能收到笔画与状态
    const specGuess = await replyOf(wsp, { type: "guess", text: "苹果", round: 0 });
    check("F：观战者不能猜词", !!specGuess && /观战者不能猜词/.test(String(specGuess.text)), JSON.stringify(specGuess || {}));
    const specStroke = await replyOf(wsp, { type: "stroke", round: 0, seq: 1, op: "draw", points: [[0.1, 0.1]] });
    check("F：观战者不能作画", !!specStroke && /观战者不能作画/.test(String(specStroke.text)), JSON.stringify(specStroke || {}));

    // 画者作画：笔画事件广播（只转发事件，不转发画面）
    const strokes = [
      { seq: 1, op: "draw", points: [[0.1, 0.1], [0.2, 0.2]], color: "#ff0000", width: 6 },
      { seq: 2, op: "draw", points: [[0.3, 0.3], [0.4, 0.4], [0.5, 0.5]], color: "#00ff00", width: 3 },
      { seq: 3, op: "erase", points: [[0.6, 0.6]], width: 12 }
    ];
    for (const s of strokes) {
      send(wd, { type: "stroke", round: 0, ...s });
      await wait(140);
    }
    const shapeOf = (w) => JSON.stringify(w.msgs.filter((m) => m.type === "stroke")
      .map((m) => [m.seq, m.op, m.points, m.color, m.width]));
    check("F：画者作画 → 猜者与观战者收到的笔画事件逐字节一致（画板同步）",
      shapeOf(w1) === shapeOf(w2) && shapeOf(w2) === shapeOf(wsp)
      && w1.msgs.filter((m) => m.type === "stroke").length === 3,
      shapeOf(w1));
    check("F：画者不收到自己的笔画回显", wd.msgs.filter((m) => m.type === "stroke").length === 0);

    // 非法笔画：重复 seq / 越界坐标 / 非法 op / 非画者
    const badBefore = wd.msgs.length;
    send(wd, { type: "stroke", round: 0, seq: 2, op: "draw", points: [[0.9, 0.9]] });
    await wait(80);
    send(wd, { type: "stroke", round: 0, seq: 4, op: "draw", points: [[1.5, 0.2]] });
    await wait(80);
    send(wd, { type: "stroke", round: 0, seq: 5, op: "hack", points: [[0.1, 0.1]] });
    await wait(400);
    const badTexts = wd.msgs.slice(badBefore).filter((m) => m.type === "error").map((m) => String(m.text));
    check("F：非法笔画被拒（越界坐标 / 非法 op），重复 seq 静默丢弃",
      badTexts.some((t) => /坐标无效/.test(t)) && badTexts.some((t) => /类型无效/.test(t))
      && w1.msgs.filter((m) => m.type === "stroke").length === 3, badTexts.join(" | "));
    const guesserStroke = await replyOf(w1, { type: "stroke", round: 0, seq: 9, op: "draw", points: [[0.2, 0.2]] });
    check("F：猜者不能作画（越权笔画不广播）",
      !!guesserStroke && /只有本回合的画者/.test(String(guesserStroke.text))
      && !all.some((w) => w.msgs.some((m) => m.type === "stroke" && m.seq === 9)),
      JSON.stringify(guesserStroke || {}));
    const drawerGuess = await replyOf(wd, { type: "guess", text: "苹果", round: 0 });
    check("F：画者不能猜词", !!drawerGuess && /画者/.test(String(drawerGuess.text)), JSON.stringify(drawerGuess || {}));

    // 非法猜词输入（两个猜者连接轮流发，避开每连接最小间隔）
    const guessers = [w1, w2];
    let gi = 0;
    const tryGuess = async (payload) => {
      const ws = guessers[gi++ % 2];
      await wait(700);
      const m = await replyOf(ws, { type: "guess", round: 0, ...payload });
      return m;
    };
    const rejected = async (label, payload, re) => {
      const m = await tryGuess(payload);
      check(label, !!m && m.type === "error" && re.test(String(m.text)), JSON.stringify(m || {}));
    };
    await rejected("F：超过 20 字被拒", { text: "a".repeat(21) }, /最多 20 个字/);
    await rejected("F：标点 / 符号被拒", { text: "苹果！" }, /只能输入中文、英文或数字/);
    await rejected("F：注入样文本 <script>alert(1)</script> 被拒", { text: "<script>alert(1)</script>" }, /最多 20 个字|只能输入中文、英文或数字/);
    await rejected("F：注入样文本 <img onerror> 被拒", { text: "<img src=x onerror=alert(1)>" }, /最多 20 个字|只能输入中文、英文或数字/);
    await rejected("F：非字符串（数字）被拒", { text: 12345 }, /格式不对/);
    await rejected("F：空输入被拒", { text: "   " }, /请输入要猜的词/);
    await rejected("F：敏感词被拦截", { text: "裸聊" }, /不合适/);
    await rejected("F：回合号不匹配被拒", { round: 7, text: "苹果" }, /回合已更新/);

    // 猜错只回本人、不回显原文、不广播
    {
      await wait(1400);
      const counts = [wd, w1, wsp].map((w) => w.msgs.length);
      const m = await replyOf(w2, { type: "guess", round: 0, text: "zzzz" });
      const extra = [];
      [wd, w1, wsp].forEach((w, i) => {
        for (const x of w.msgs.slice(counts[i])) extra.push(`${x.type}:${JSON.stringify(x).slice(0, 80)}`);
      });
      check("F：猜错只回本人、不广播、不回显原文",
        !!m && m.type === "guessResult" && m.verdict === "wrong"
        && JSON.stringify(m).indexOf("zzzz") < 0 && extra.length === 0,
        `${JSON.stringify(m || {})} | ${extra.join(" | ")}`);
    }

    // 猜对 → 广播「某某猜对了」（不含答案原文）→ 回合结束揭晓
    {
      await wait(1400);
      send(w1, { type: "guess", text: word0, round: 0 });
      const guessed = await waitFor(() => [...w2.msgs].reverse().find((m) => m.type === "guessed") || null, 6000);
      check("F：猜对后广播「某某猜对了」（带座位 / 分数，不含答案原文）",
        !!guessed && guessed.seat === 2 && !!guessed.name && guessed.points > 0
        && JSON.stringify(guessed).indexOf(word0) < 0, JSON.stringify(guessed || {}));
      const roundEnd = await waitFor(() => [...w2.msgs].reverse().find((m) => m.type === "roundEnd") || null, 6000);
      check("F：猜对后回合结束并揭晓答案", !!roundEnd && roundEnd.word === word0 && roundEnd.reason === "guessed",
        JSON.stringify(roundEnd || {}));
      const idx = w2.msgs.findIndex((m) => m.type === "roundEnd");
      const earlyLeak = w2.msgs.slice(0, Math.max(0, idx)).filter((m) => JSON.stringify(m).includes(word0));
      check("F：回合结束前猜者与观战者从未收到答案",
        earlyLeak.length === 0 && !wsp.msgs.slice(0, Math.max(0, wsp.msgs.findIndex((m) => m.type === "roundEnd")))
          .some((m) => JSON.stringify(m).includes(word0)),
        JSON.stringify(earlyLeak.slice(0, 2)));
    }

    // 第 2、3 回合：轮流当画者，猜者换人；全部轮完 → 本局结束 + 结算
    const rounds = [[1, 2], [2, 3]];   // [回合号, 画者座位]
    for (const [r, seat] of rounds) {
      const start = await waitFor(
        () => [...wd.msgs].reverse().find((m) => m.type === "roundStart" && m.round === r) || null, 16000);
      check(`F：第 ${r + 1} 回合由服务端自动开始（画者 = ${seat} 号位）`,
        !!start && start.drawerSeat === seat && start.totalRounds === 3, JSON.stringify(start || {}));
      const drawerWs = seat === 2 ? w1 : w2;
      const guesserWs = seat === 2 ? w2 : wd;
      const wm = await waitFor(() => [...drawerWs.msgs].reverse().find((m) => m.type === "word" && m.round === r) || null, 6000);
      const word = wm ? String(wm.word || "") : "";
      check(`F：第 ${r + 1} 回合答案只发给新画者`,
        !!word && !guesserWs.msgs.some((m) => m.type === "word" && m.round === r)
        && !wsp.msgs.some((m) => m.type === "word"), JSON.stringify(wm || {}));
      send(drawerWs, { type: "stroke", round: r, seq: 1, op: "draw", points: [[0.2, 0.2], [0.3, 0.3]], color: "#0ea5e9", width: 5 });
      await wait(200);
      send(guesserWs, { type: "guess", text: word, round: r });
      const end = await waitFor(
        () => [...wd.msgs].reverse().find((m) => m.type === "roundEnd" && m.round === r) || null, 8000);
      check(`F：第 ${r + 1} 回合猜对并结算`, !!end && end.word === word && end.reason === "guessed",
        JSON.stringify(end || {}));
    }

    const result = await waitFor(() => last(wd, "result") || null, 16000);
    check("F：全部轮完 → 本局结束并广播 result（带 game_id 与得分）",
      !!result && result.rounds === 3 && !!result.gameId && typeof result.scores === "object",
      JSON.stringify(result || {}));
    check("F：观战者全程只读（收到笔画与状态，从未收到答案 / 猜词回执）",
      wsp.msgs.some((m) => m.type === "stroke") && wsp.msgs.some((m) => m.type === "state")
      && !wsp.msgs.some((m) => m.type === "word") && !wsp.msgs.some((m) => m.type === "guessResult"));

    await wait(1500);
    const lb = await get("/api/leaderboard?game=drawguess", { cookie: host.cookie });
    const names = Array.isArray(lb.data) ? lb.data.map((r) => r.name) : [];
    check("F：结算写入 game_stats（画猜战绩进排行榜）",
      lb.status === 200 && names.includes("画者甲") && names.includes("猜者乙") && names.includes("猜者丙"),
      JSON.stringify(lb.data || {}));

    const prof = await get("/api/profile", { cookie: host.cookie });
    const byGame = (prof.data && prof.data.profile && prof.data.profile.byGame) || {};
    check("F：个人主页战绩接口带 drawguess（byGame 分游戏战绩）",
      prof.status === 200 && Object.prototype.hasOwnProperty.call(byGame, "drawguess")
      && Number(byGame.drawguess.wins) + Number(byGame.drawguess.losses) >= 1,
      JSON.stringify(byGame));

    const gameId = result ? result.gameId : "";
    const ev = await get(`/api/game-events?game_id=${encodeURIComponent(gameId)}`, { cookie: host.cookie });
    const types = new Set(((ev.data && ev.data.events) || []).map((e) => e.event_type));
    check("F：T0 事件落库（round_start / guessed / round_end / win）",
      ["round_start", "guessed", "round_end", "win"].every((t) => types.has(t)), [...types].join(","));

    const game = await get("/api/game/" + encodeURIComponent(gameId), { cookie: host.cookie });
    const replay = (game.data && game.data.replay) || {};
    const r0 = Array.isArray(replay.rounds) ? replay.rounds[0] : null;
    check("F：games 落库并带回合回放数据（kind=draw_round_replay，回合 / 笔画 / 答案齐全）",
      game.status === 200 && game.data.game === "drawguess"
      && replay.kind === "draw_round_replay" && Array.isArray(replay.rounds) && replay.rounds.length === 3
      && !!r0 && r0.word === word0 && Array.isArray(r0.strokes) && r0.strokes.length === 3
      && r0.strokes.every((s) => Number(s.seq) > 0 && Array.isArray(s.points) && s.points.length > 0),
      JSON.stringify({ status: game.status, kind: replay.kind, rounds: (replay.rounds || []).length }));

    // 没有任何路径把用户自由文本广播出去（无 stored XSS 载体）
    {
      const forbidden = ["<script", "alert(1)", "onerror", "zzzz", "裸聊"];
      const leak = [];
      for (const w of all) {
        for (const m of w.msgs) {
          const s = JSON.stringify(m);
          for (const f of forbidden) if (s.includes(f)) leak.push(`${f}@${m.type}`);
        }
      }
      check("F：任何连接的任何消息里都没有用户提交的文本（无自由文本广播 / 无 XSS 载体）",
        leak.length === 0, leak.join(" | "));
    }

    closeAll(all);
    await wait(300);
  }

  // ===== 超时推进：回合到点由服务端 alarm 推进，不依赖任何客户端请求 =====
  {
    const p1 = await register(unique("drawFt"), "超时甲");
    const p2 = await register(unique("drawFt2"), "超时乙");
    const created = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: p1.cookie });
    const room = created.data.room;
    const wa = await connect(p1.cookie, room);
    const wb = await connect(p2.cookie, room);
    await waitFor(() => {
      const s = last(wb, "state");
      return s && s.seatedCount === 2 ? s : null;
    }, 8000);
    send(wa, { type: "start" });
    const rs = await waitFor(() => last(wb, "roundStart") || null, 8000);
    check("F：回合时长与开始时间由服务端下发（客户端据此算剩余）",
      !!rs && rs.roundDuration === R.ROUND_DURATION_MS && rs.startedAt > 0 && rs.drawerSeat === 1,
      JSON.stringify(rs || {}));
    const timedOut = await waitFor(() => last(wb, "roundEnd") || null, 70000);
    check("F：回合超时由服务端 alarm 推进（reason=timeout，揭晓答案）",
      !!timedOut && timedOut.reason === "timeout" && !!timedOut.word, JSON.stringify(timedOut || {}));
    const next = await waitFor(
      () => [...wb.msgs].reverse().find((m) => m.type === "roundStart" && m.round === 1) || null, 14000);
    check("F：超时回合结束后自动进入下一轮（换下一位画者）",
      !!next && next.drawerSeat === 2, JSON.stringify(next || {}));
    closeAll([wa, wb]);
    await wait(300);
  }

  // ===== 防作弊：词库文件（worker/draw-words.js）禁止任何 HTTP 访问（拿到词库 = 猜词作弊）=====
  {
    const indexSrc = read("worker/index.js");
    const wrangler = read("wrangler.jsonc");
    const atCheck = indexSrc.indexOf("if (isWordListPath(pathname))");
    check("防作弊：worker/index.js 在落到 env.ASSETS 之前拦截词库路径",
      indexSrc.includes("function isWordListPath") && atCheck > 0
      && atCheck < indexSrc.indexOf("return env.ASSETS.fetch(request)"), String(atCheck));
    check("防作弊：词库文件不在静态资源目录 web/ 里（只在 worker/，随 bundle 打包，从根上没有可下载的路径）",
      !fs.existsSync("web/draw-words.js") && fs.existsSync("worker/draw-words.js"), "");
    check("防作弊：wrangler.jsonc 仍用 run_worker_first 把词库路径先交给 Worker（纵深防御，不依赖边缘通配是否生效）",
      /"run_worker_first"\s*:\s*\[[^\]]*draw-words[^\]]*\]/.test(wrangler), "");
    check("防作弊：_headers 没给词库配 immutable 长缓存（该文件已不可公开取用）",
      !/\/draw-words\.js\r?\n\s+Cache-Control:[^\n]*immutable/.test(read("web/_headers")), "");

    const variants = [
      "/draw-words.js", "/draw-words.js?v=x", "/draw-words.js?v=20261206f",
      "//draw-words.js", "/./draw-words.js", "/draw-words.js/", "/foo/draw-words.js",
      "/draw-words.js%3Fv=1", "/%64raw-words.js", "/dr%61w-words.js", "/draw-words%2Ejs",
      "/%2564raw-words.js", "/DRAW-WORDS.JS", "/draw%2Dwords.js", "/draw-words%2ejs"
    ];
    // 常规写法必须直接 404（不经过任何跳转）
    const direct = ["/draw-words.js", "/draw-words.js?v=x", "//draw-words.js", "/./draw-words.js"];
    const leaks = [];
    for (const p of direct) {
      const res = await fetch(BASE + p, { redirect: "manual" });
      if (res.status !== 404 && res.status !== 403) leaks.push(`${p} → 状态码 ${res.status}（应直接 404）`);
    }
    // 全部变体：跟着跳转走到底（浏览器就是这么取的），最终必须 404/403 且响应体里没有词库
    for (const p of variants) {
      const res = await fetch(BASE + p, { redirect: "follow" });
      const body = await res.text();
      if (res.status !== 404 && res.status !== 403) leaks.push(`${p} → 最终状态码 ${res.status}`);
      else if (/MiniArcadeDrawWords|aliases|roots/.test(body)) leaks.push(`${p} → 响应体疑似词库（${body.length} 字节）`);
    }
    check("防作弊：词库文件的 15 种路径变体（查询串 / 双斜杠 / 点号段 / 百分号编码 / 大小写）最终一律 404 且不含词库内容",
      leaks.length === 0, leaks.join(" | "));

    // 拦截词库后游戏本身不受影响：建房 → 入座 → 房主开局 → 画者拿词 → 猜者猜对
    const a = await register(unique("drawW"), "词库甲");
    const b = await register(unique("drawW2"), "词库乙");
    const created = await post("/api/room/new?game=drawguess&private=1", {}, { cookie: a.cookie });
    const room = created.data.room;
    const wa = await connect(a.cookie, room);
    const wb = await connect(b.cookie, room);
    await waitFor(() => {
      const s = last(wb, "state");
      return s && s.seatedCount === 2 ? s : null;
    }, 8000);
    send(wa, { type: "start" });
    const wm = await waitFor(() => last(wa, "word") || null, 8000);
    const word = wm ? String(wm.word || "") : "";
    await wait(700);
    send(wb, { type: "guess", text: word, round: 0 });
    const end = await waitFor(() => last(wb, "roundEnd") || null, 8000);
    check("防作弊：拦截词库后游戏不受影响（建房 / 入座 / 房主开局 / 画者拿词 / 猜者猜对）",
      created.status === 200 && created.data.game === "drawguess" && !!word
      && !!end && end.word === word && end.reason === "guessed",
      JSON.stringify({ status: created.status, word, end }));
    closeAll([wa, wb]);
    await wait(300);
  }
}
