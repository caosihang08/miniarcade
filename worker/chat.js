// 局内快捷发言白名单：只允许预设内容，避免自由输入带来的审核负担
// 文案风格参考常见竞技游戏：有胜负语气，但不粗俗

export const QUICK_TEXTS = [
  // 友好
  { id: "gg", text: "GG，打得不错", tone: "friendly" },
  { id: "gl", text: "好运", tone: "friendly" },
  { id: "nice", text: "这步妙啊", tone: "friendly" },
  { id: "thanks", text: "承让", tone: "friendly" },
  { id: "again", text: "再来一局？", tone: "friendly" },
  { id: "oops", text: "手滑了", tone: "friendly" },
  { id: "respect", text: "好局，佩服", tone: "friendly" },
  // 中性
  { id: "think", text: "让我想想", tone: "neutral" },
  { id: "slow", text: "不着急，慢慢来", tone: "neutral" },
  { id: "your", text: "轮到你咯", tone: "neutral" },
  { id: "watch", text: "看好了", tone: "neutral" },
  // 带点嘲讽但不粗俗
  { id: "close", text: "就差一点", tone: "taunt" },
  { id: "steady", text: "这局稳了", tone: "taunt" },
  { id: "lucky", text: "运气不错嘛", tone: "taunt" },
  { id: "ez", text: "ez", tone: "taunt" },
  { id: "next", text: "下一局见", tone: "taunt" }
];

// 表情：参考皇室战争的表达方式，用系统 emoji 代替受版权保护的贴图
export const EMOJIS = [
  "😂", "😭", "😎", "🤔", "😱", "👏",
  "🙄", "😴", "🔥", "💀", "🤝", "🎉",
  "💪", "🫡", "😅", "🫠"
];

const TEXT_MAP = new Map(QUICK_TEXTS.map((t) => [t.id, t]));
const EMOJI_SET = new Set(EMOJIS);

// 每次发言的最小间隔与每分钟上限，防止刷屏
export const SAY_MIN_INTERVAL_MS = 1500;
export const SAY_MAX_PER_MIN = 12;

// ===== T4 观战应援：预设应援语池（全部白名单，不开放自由文本）=====
// 观战者点大事件应援按钮时只能从这里选；观战者用现有快捷语面板时仍走 resolveSay 的白名单。
export const CHEER_TEXTS = [
  { id: "c_nice", text: "好棋！", tone: "friendly" },
  { id: "c_great", text: "太强了", tone: "friendly" },
  { id: "c_666", text: "666", tone: "friendly" },
  { id: "c_clap", text: "鼓掌", tone: "friendly" },
  { id: "c_go", text: "冲鸭", tone: "friendly" },
  { id: "c_steady", text: "稳住，能赢", tone: "neutral" },
  { id: "c_lucky", text: "这运气可以", tone: "taunt" },
  { id: "c_ouch", text: "心疼一秒钟", tone: "taunt" }
];

// 大事件 → 应援语池（事件源是 T0 的事件类型；key 与 game_events.event_type 一致）
export const CHEER_POOLS = {
  capture: ["c_great", "c_666", "c_ouch", "c_clap"],       // 飞行棋：吃子
  home: ["c_go", "c_clap", "c_great", "c_666"],            // 飞行棋：进地道
  four: ["c_ouch", "c_lucky", "c_666", "c_steady"],        // UNO：+4
  five: ["c_great", "c_666", "c_clap", "c_nice"],          // 五子棋：五连
  go_capture: ["c_nice", "c_great", "c_666", "c_clap"],    // 围棋：提子
  check: ["c_nice", "c_steady", "c_666", "c_ouch"],        // 象棋：将军
  mate: ["c_great", "c_666", "c_clap", "c_go"],            // 象棋：将死
  guessed: ["c_nice", "c_great", "c_666", "c_clap"],       // 你画我猜：有人猜对
  tetris_clear: ["c_nice", "c_666", "c_clap", "c_go"],     // 俄罗斯方块：消行
  tetris_pc: ["c_great", "c_666", "c_clap", "c_nice"],     // 俄罗斯方块：全消
  tetris_ko: ["c_great", "c_666", "c_go", "c_clap"],       // 俄罗斯方块：KO
  doudizhu_bomb: ["c_great", "c_666", "c_clap", "c_ouch"], // 斗地主：炸弹
  doudizhu_rocket: ["c_great", "c_666", "c_go", "c_clap"], // 斗地主：王炸
  doudizhu_win: ["c_great", "c_clap", "c_666", "c_nice"],   // 斗地主：获胜
  snake_gold: ["c_666", "c_great", "c_lucky", "c_clap"],   // 贪吃蛇：金食
  snake_dead: ["c_ouch", "c_steady", "c_clap", "c_go"],    // 贪吃蛇：出局
  snake_win: ["c_great", "c_666", "c_go", "c_clap"]        // 贪吃蛇：吃鸡
};

// 哪些大事件触发应援按钮：必须按游戏分流
// （五子棋的 `four` 是"冲四"威胁分类，UNO 的 `four` 才是"+4"，不能混用；
//   象棋的 `capture` 与飞行棋同名但只对 chess 生效；
//   画猜的 `guessed` 只对 drawguess 生效，且 `round_start` / `round_end` 不触发应援；
//   俄罗斯方块的 `tetris_clear` / `tetris_pc` / `tetris_ko` 只对 tetris 生效）
export const CHEER_TRIGGERS = {
  gomoku: { five: "五连" },
  go: { go_capture: "提子" },
  uno: { four: "+4" },
  ludo: { capture: "吃子", home: "进地道" },
  chess: { capture: "吃子", check: "将军", mate: "将死" },
  drawguess: { guessed: "猜对了" },
  tetris: { tetris_clear: "消行", tetris_pc: "全消", tetris_ko: "KO" },
  doudizhu: { doudizhu_bomb: "炸弹", doudizhu_rocket: "王炸", doudizhu_win: "获胜" },
  snake: { snake_gold: "金食", snake_dead: "出局", snake_win: "吃鸡" }
};

// 应援独立节流：与对局内发言（SAY_*）互不影响
export const CHEER_MIN_INTERVAL_MS = 1000;
export const CHEER_MAX_PER_MIN = 10;

const CHEER_MAP = new Map(CHEER_TEXTS.map((t) => [t.id, t]));

// 应援内容解析：先走现有 resolveSay 白名单（快捷语 + 表情），再认应援语池；其余一律拒绝
export function resolveCheer(msg) {
  if (!msg || typeof msg !== "object") return null;
  const base = resolveSay(msg);
  if (base) return base;
  if (msg.id) {
    const hit = CHEER_MAP.get(String(msg.id));
    return hit ? { kind: "text", text: hit.text, tone: hit.tone } : null;
  }
  return null;
}

// 某款游戏的某个 T0 事件是否触发应援；返回 { label, options:[{id,text}] } 或 null
export function cheerPromptFor(game, eventType) {
  const byGame = CHEER_TRIGGERS[String(game || "")];
  const label = byGame && byGame[String(eventType || "")];
  if (!label) return null;
  const options = (CHEER_POOLS[String(eventType)] || [])
    .map((id) => CHEER_MAP.get(id))
    .filter(Boolean)
    .map((t) => ({ id: t.id, text: t.text }));
  if (!options.length) return null;
  return { label, options };
}

export function resolveSay(msg) {
  if (msg.id) {
    const hit = TEXT_MAP.get(String(msg.id));
    return hit ? { kind: "text", text: hit.text, tone: hit.tone } : null;
  }
  if (msg.emoji) {
    const e = String(msg.emoji);
    return EMOJI_SET.has(e) ? { kind: "emoji", emoji: e } : null;
  }
  return null;
}

export function chatOptions() {
  return {
    texts: QUICK_TEXTS,
    emojis: EMOJIS,
    minIntervalMs: SAY_MIN_INTERVAL_MS,
    cheer: {
      texts: CHEER_TEXTS,
      pools: CHEER_POOLS,
      triggers: CHEER_TRIGGERS,
      minIntervalMs: CHEER_MIN_INTERVAL_MS,
      maxPerMin: CHEER_MAX_PER_MIN
    }
  };
}
