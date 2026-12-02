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
  return { texts: QUICK_TEXTS, emojis: EMOJIS, minIntervalMs: SAY_MIN_INTERVAL_MS };
}
