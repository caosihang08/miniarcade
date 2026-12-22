// 留言内容审核：分级处理，避免一刀切影响正常交流
//
//  1) 链接 / 联系方式 / 广告  → 直接拒绝（这类内容没有正常交流场景）
//  2) 明显不当的词汇          → 直接拒绝
//  3) 轻度粗俗词              → 打码后照常发布（不因一时口头语就发不出去）
//  4) 其余                    → 原样通过

const MAX_LEN = 120;

// 链接与短链
const LINK_PATTERNS = [
  /https?:\/\//i,
  /www\.[a-z0-9-]/i,
  /\b[a-z0-9-]+\.(com|cn|net|org|top|xyz|vip|cc|io|me|app|site|shop)\b/i,
  /\b(t\.cn|dwz\.cn|url\.cn|bit\.ly|suo\.im)\b/i
];

// 加联系方式
const CONTACT_PATTERNS = [
  /(加|➕|\+)\s*(微|v|V)?\s*(信|x|X)|微信|weixin|wechat/i,
  /\bqq\b|扣扣|企鹅号/i,
  /1[3-9]\d{9}/,          // 手机号
  /\b\d{7,12}\b/          // 长串数字（QQ 号等）
];

// 广告与引流
const AD_WORDS = [
  "代练", "代打", "刷单", "刷分", "兼职", "日结", "招人", "招募",
  "免费领取", "优惠券", "低价出", "出售账号", "收购账号", "账号交易",
  "引流", "私聊我", "点我主页", "看我主页", "加群", "进群", "扫码"
];

// 明显不当（出现即拒绝）
// 说明：这里只放明确不适合公开留言的内容，政治敏感词请按需自行补充，
//       不要往这里塞普通口语，否则会误伤正常交流。
const BLOCK_WORDS = [
  "裸聊", "约炮", "一夜情", "招嫖", "卖淫", "色情", "成人片",
  "赌博", "博彩", "六合彩", "洗钱", "毒品", "冰毒"
];

// 轻度粗俗（打码后放行）
const MILD_WORDS = [
  "他妈的", "他妈", "妈的", "傻逼", "傻b", "煞笔", "沙比", "卧槽", "我靠",
  "尼玛", "你妈", "智障", "脑残", "废物", "辣鸡", "垃圾玩意", "滚蛋", "闭嘴"
];

function normalize(raw) {
  return String(raw || "")
    // 去掉零宽字符、软连字符、双向控制符与变体选择符，防止用不可见字符绕过关键词
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f]/g, "")
    // 全角空格与连续空白归一
    .replace(/\u3000/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// 只用于匹配：NFKC 把全角字母数字与标点折成半角（ｈｔｔｐｓ → https、１３８ → 138），
// 堵住"全角绕过关键词"。输出仍用原文，避免把中文全角标点（，！？）改成半角。
function foldForMatch(text) {
  return text.normalize("NFKC").toLowerCase();
}

// 打码用的模式：ASCII 字符同时匹配半角与全角形式（傻b / 傻ｂ / 傻B 都要能打码）
function flexPattern(word) {
  return [...word].map((ch) => {
    const code = ch.codePointAt(0);
    if (code >= 0x21 && code <= 0x7e) {
      return `[${escapeReg(ch)}${escapeReg(String.fromCharCode(code + 0xfee0))}]`;
    }
    return escapeReg(ch);
  }).join("");
}

function maskWord(word) {
  const chars = [...word];
  if (chars.length <= 1) return "*";
  return chars[0] + "*".repeat(chars.length - 1);
}

/**
 * 审核一条留言
 * @returns {{ok: true, text: string, masked: boolean} | {ok: false, reason: string}}
 */
export function screenMessage(raw) {
  const text = normalize(raw);

  if (!text) return { ok: false, reason: "写点什么再发吧" };
  if ([...text].length > MAX_LEN) return { ok: false, reason: `留言最多 ${MAX_LEN} 字` };

  const folded = foldForMatch(text);
  const compact = folded.replace(/\s+/g, "");
  if (LINK_PATTERNS.some((re) => re.test(folded))) {
    return { ok: false, reason: "留言里不能带链接或网址" };
  }
  // 放行明确标注「UID 10xxxxxx」的站内玩家编号，其余长串数字仍拦截
  const contactView = folded.replace(/\buid\s*[:：]?\s*1\d{7}\b/gi, "");
  if (CONTACT_PATTERNS.some((re) => re.test(contactView))) {
    return { ok: false, reason: "留言里不能留联系方式" };
  }
  if (AD_WORDS.some((w) => compact.includes(w.toLowerCase()))) {
    return { ok: false, reason: "请不要发布广告或推广内容" };
  }
  if (BLOCK_WORDS.some((w) => compact.includes(w))) {
    return { ok: false, reason: "这条内容不太合适，换个说法吧" };
  }

  // 轻度粗俗：打码但不拦截
  let cleaned = text;
  let masked = false;
  for (const w of MILD_WORDS) {
    if (!folded.includes(w)) continue;
    const next = cleaned.replace(new RegExp(flexPattern(w), "gi"), maskWord(w));
    if (next !== cleaned) masked = true;
    cleaned = next;
  }

  return { ok: true, text: cleaned, masked };
}

function escapeReg(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function screenPublicProfileText(raw) {
  const text = normalize(raw);
  if (!text) return { ok: true, text: "" };
  const folded = foldForMatch(text);
  const compact = folded.replace(/\s+/g, "");
  if (LINK_PATTERNS.some((re) => re.test(folded))) {
    return { ok: false, reason: "公开资料里不能包含链接或网址" };
  }
  if (AD_WORDS.some((w) => compact.includes(w.toLowerCase()))) {
    return { ok: false, reason: "公开资料里不能包含广告推广内容" };
  }
  if (BLOCK_WORDS.some((w) => compact.includes(w))) {
    return { ok: false, reason: "该内容不适合作为公开资料，请修改后再试" };
  }
  return { ok: true, text };
}

export const MESSAGE_MAX_LEN = MAX_LEN;
