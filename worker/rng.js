// 服务端随机数：骰子与洗牌都走 crypto，避免 Math.random 的模偏差与可预测性。
// 用拒绝采样把 32 位随机数均匀映射到 [0, max)，不会因为取模而偏向小数字。

export function randomInt(max) {
  const n = Math.floor(Number(max));
  if (!(n > 0)) return 0;
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  let v = 0;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % n;
}

// 原地 Fisher-Yates 洗牌
export function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// 六面骰：1–6
export function rollD6() {
  return randomInt(6) + 1;
}
