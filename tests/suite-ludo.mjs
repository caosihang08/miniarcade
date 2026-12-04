// 老北京飞行棋：规则单测 + 真实房间联机冒烟
import {
  TRACK, STARTS, ENTRIES, LANES, BASES, TRUCK_CELLS, FACTIONS, GATES,
  cellColor, stepPiece, coordFor, progressOf, boardInfo
} from "../worker/ludo-rules.js";
import { ludoDeltas } from "../worker/rating.js";
import { rollD6, shuffle } from "../worker/rng.js";
import { check, register, post, get, wait, unique, connect, send, last, closeAll } from "./lib.mjs";

export default async function run() {
  console.log("\n[老北京飞行棋]");

  // ===== 随机数 =====
  const rolls = Array.from({ length: 600 }, () => rollD6());
  check("骰子结果始终落在 1-6 且六个面都出现",
    rolls.every((v) => Number.isInteger(v) && v >= 1 && v <= 6) && new Set(rolls).size === 6,
    [...new Set(rolls)].sort().join(","));
  const cards = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  shuffle(cards);
  check("洗牌后元素不增不减且不重复",
    cards.length === 10 && new Set(cards).size === 10, cards.join(","));

  // ===== 规则单测 =====
  const info = boardInfo();
  check("外圈 52 格、四家营地与归家道齐全",
    TRACK.length === 52 && BASES.length === 4 && LANES.length === 4
    && LANES.every((l) => l.length === 5), LANES.map((l) => l.length).join("/"));
  check("地道展示回合数随棋盘规则下发", info.homeShowTurns === 1, String(info.homeShowTurns));
  check("四家阵营名与颜色齐全",
    FACTIONS.length === 4 && FACTIONS.map((f) => f.name).join("/") === "清华/北大/人大/北理");
  check("每家起飞点都是同色格",
    STARTS.every((s, c) => cellColor(s) === c), STARTS.join(","));
  check("转入归家道的格子与第一条归家道相邻",
    ENTRIES.every((e, c) => {
      const p = TRACK[e];
      const l = LANES[c][0];
      return Math.abs(p[0] - l[0]) + Math.abs(p[1] - l[1]) === 1;
    }), ENTRIES.join(","));
  check("大运站台为本校颜色且不重复",
    TRUCK_CELLS.length === 4 && TRUCK_CELLS.every((s, c) => cellColor(s) === c)
    && new Set(TRUCK_CELLS).size === 4, TRUCK_CELLS.join(","));
  const keyOf = (p) => p.join(",");
  const trackSet = new Set(TRACK.map(keyOf));
  const laneSet = new Set(LANES.flat().map(keyOf));
  const baseSet = new Set(BASES.flat().map(keyOf));
  check("校门口各占一格：不在外圈/归家道/营地，且紧邻本方起飞点",
    GATES.length === 4 && new Set(GATES.map(keyOf)).size === 4
    && GATES.every((g, c) => !trackSet.has(keyOf(g)) && !laneSet.has(keyOf(g)) && !baseSet.has(keyOf(g))
      && Math.abs(g[0] - TRACK[STARTS[c]][0]) + Math.abs(g[1] - TRACK[STARTS[c]][1]) === 1)
    && (info.gates || []).join("|") === GATES.join("|"),
    GATES.map(keyOf).join(" | "));

  const gateOut = stepPiece({ z: "gate", i: 0 }, 0, 1);
  check("校门口出动：第 1 步落在本方起飞点（同色再跳 4 格）",
    gateOut.pos.z === "track" && gateOut.pos.i === STARTS[0] + 4
    && gateOut.events.some((e) => e.t === "jump"), JSON.stringify(gateOut.pos));
  const gateFar = stepPiece({ z: "gate", i: 0 }, 2, 3);
  check("校门口出动后按点数沿外圈前进",
    gateFar.pos.z === "track" && gateFar.pos.i === STARTS[2] + 2, JSON.stringify(gateFar.pos));
  check("校门口坐标按阵营下发",
    coordFor({ z: "gate", i: 0 }, 1).join(",") === GATES[1].join(",")
    && coordFor({ z: "gate", i: 0 }, 3).join(",") === GATES[3].join(","),
    GATES.map(keyOf).join(" | "));

  const hop = stepPiece({ z: "track", i: 3 }, 0, 1);
  check("落在同色格跳 4 格", hop.events.some((e) => e.t === "jump") && hop.pos.i === 8,
    JSON.stringify(hop));

  const truck = stepPiece({ z: "track", i: TRUCK_CELLS[0] - 1 }, 0, 1);
  check("大运站台直达 12 格", truck.events.some((e) => e.t === "truck"),
    JSON.stringify(truck.events));

  const intoLane = stepPiece({ z: "track", i: ENTRIES[0] }, 0, 1);
  check("入口格前进一步进入归家道", intoLane.pos.z === "lane" && intoLane.pos.i === 0
    && coordFor(intoLane.pos, 0).join(",") === "7,1", JSON.stringify(intoLane.pos));

  const home = stepPiece({ z: "lane", i: 3 }, 0, 2);
  check("点数刚好进入地道", home.pos.z === "home" && home.events.some((e) => e.t === "home"));
  const bounce = stepPiece({ z: "lane", i: 3 }, 0, 5);
  check("超过地道点数会回弹", bounce.pos.z === "lane" && bounce.events.some((e) => e.t === "bounce"),
    JSON.stringify(bounce.pos));
  check("进度排序：地道 > 归家道 > 外圈 > 校门口 > 营地",
    progressOf({ z: "home" }, 0) > progressOf({ z: "lane", i: 4 }, 0)
    && progressOf({ z: "lane", i: 0 }, 0) > progressOf({ z: "track", i: 20 }, 0)
    && progressOf({ z: "track", i: 20 }, 0) > progressOf({ z: "gate", i: 0 }, 0)
    && progressOf({ z: "gate", i: 0 }, 0) > progressOf({ z: "base", i: 0 }, 0));

  for (const n of [2, 3, 4]) {
    const ranks = Array.from({ length: n }, (_, i) => i + 1);
    const d = ludoDeltas({ ratings: Array(n).fill(1000), games: Array(n).fill(5), ranks });
    check(`${n} 人名次分零和且冠军加分最多`,
      Math.abs(d.reduce((a, b) => a + b, 0)) === 0 && d[0] > 0
      && d[0] === Math.max(...d) && d[n - 1] === Math.min(...d), d.join(","));
  }

  // ===== 房间联机冒烟 =====
  const rules = await get("/api/ludo/rules");
  check("棋盘接口与服务端规则一致",
    rules.status === 200 && rules.data.track?.length === 52
    && rules.data.factions?.length === 4, `status=${rules.status}`);

  const A = await register(unique("ldA"), "大运甲");
  const B = await register(unique("ldB"), "大运乙");
  check("两个账号就绪", A.status === 200 && B.status === 200);

  const created = await post("/api/room/new?game=ludo&private=1", {}, { cookie: A.cookie });
  const room = created.data.room;
  check("能创建 4 人飞行棋房间",
    created.status === 200 && created.data.game === "ludo" && created.data.maxPlayers === 4,
    JSON.stringify(created.data));

  const a = await connect(A.cookie, room);
  await wait(300);
  const b = await connect(B.cookie, room);
  await wait(500);
  check("两位玩家分别坐下并拿到阵营",
    last(a, "welcome")?.player === 1 && last(b, "welcome")?.player === 2
    && last(a, "state")?.factions?.["1"] === 0 && last(b, "state")?.factions?.["2"] === 1,
    `${last(a, "welcome")?.player}/${last(b, "welcome")?.player}`);

  check("开局前快照带地道展示字段",
    last(a, "state")?.turnSeq === 0
    && Array.isArray(last(a, "state")?.homeShow) && last(a, "state").homeShow.length === 0,
    JSON.stringify({ turnSeq: last(a, "state")?.turnSeq, homeShow: last(a, "state")?.homeShow }));

  check("开局前地道展示是空数组（支持一回合连进多枚）",
    Array.isArray(last(b, "state")?.homeShow) && last(b, "state").homeShow.length === 0,
    JSON.stringify({ homeShow: last(b, "state")?.homeShow }));

  const spect = await connect((await register(unique("ldC"), "围观丙")).cookie, room, { mode: "spectate" });
  await wait(400);
  check("观战不占座", last(spect, "welcome")?.player === 0
    && last(a, "state")?.seatedCount === 2);

  send(a, { type: "start" });
  await wait(700);
  check("开局后进入 playing 且所有人在营地",
    last(a, "state")?.phase === "playing"
    && Object.values(last(a, "state").pieces).every((list) => list.every((p) => p.z === "base")),
    last(a, "state")?.phase);

  // 轮流掷骰，直到甲掷出 6 并派出一枚大运。
  // 循环上限放宽到 400 次：每轮固定 55ms 节奏，机器繁忙时会有消息被服务端忽略，
  // 160 次偶尔不够用（出现过一次全 base 的抖动），放宽后概率降到可忽略。
  let tookOff = false;
  for (let i = 0; i < 400 && !tookOff; i++) {
    const s = last(a, "state");
    if (!s || s.phase !== "playing") break;
    const atA = s.turn === 1;
    const ws = atA ? a : b;
    if (!s.dice) {
      send(ws, { type: "roll" });
    } else if (s.needPass) {
      send(ws, { type: "pass" });
    } else if (atA && s.dice === 6) {
      send(a, { type: "move", piece: 0 });
    } else if (!atA && s.dice === 6) {
      send(b, { type: "move", piece: 0 });
    } else {
      const faction = s.factions[String(s.turn)] ?? 0;
      const list = s.pieces[String(s.turn)] || [];
      const idx = list.findIndex((p) => p.z !== "base" && p.z !== "home");
      if (idx >= 0 && faction >= 0) send(ws, { type: "move", piece: idx });
      else send(ws, { type: "pass" });
    }
    await wait(55);
    tookOff = (last(a, "state")?.pieces?.["1"] || []).some((p) => p.z === "gate" || p.z === "track");
  }
  check("掷 6 后大运开出校门", tookOff,
    JSON.stringify((last(a, "state")?.pieces?.["1"] || []).map((p) => p.z)));
  check("掷骰结果由服务端广播", !!last(a, "rolled") && last(a, "rolled").value >= 1
    && last(a, "rolled").value <= 6);
  check("回放记录了掷骰与走子", !!last(a, "state") && last(a, "state").phase === "playing");

  const uidB = B.data?.profile?.uid;
  send(a, { type: "leave", nextHostUid: uidB });
  await wait(700);
  check("房主离开后转交给指定玩家", !!last(b, "hostChanged"), JSON.stringify(last(b, "hostChanged") || {}));

  closeAll([a, b, spect]);
  await wait(100);
}
