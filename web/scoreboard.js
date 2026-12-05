// UNO 综合评分结算表：牌桌页与个人主页共用的展示组件
// 只用 DOM API 拼装，昵称等服务端数据一律 textContent，避免注入
const MiniArcadeScoreboard = {
  parse(raw) {
    try {
      const v = JSON.parse(raw || "[]");
      return Array.isArray(v) ? v : [];
    } catch (e) { return []; }
  },

  signed(n) {
    const v = Number(n) || 0;
    return (v > 0 ? "+" : "") + v;
  },

  percent(x) {
    return Math.round((Number(x) || 0) * 100) + "%";
  },

  findMine(list, uid) {
    if (!uid) return null;
    return list.find((r) => String(r.uid || "") === String(uid)) || null;
  },

  // opts: { mySeat, myUid, title }
  render(rowsEl, summaryEl, list, opts = {}) {
    if (!rowsEl) return;
    const rows = Array.isArray(list) ? [...list].sort((a, b) => (a.rank || 0) - (b.rank || 0)) : [];
    rowsEl.textContent = "";

    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "score-empty";
      empty.textContent = "这局没有结算记录";
      rowsEl.appendChild(empty);
      return;
    }

    const mine = (opts.mySeat && rows.find((r) => r.seat === opts.mySeat))
      || MiniArcadeScoreboard.findMine(rows, opts.myUid) || null;

    if (summaryEl) {
      const winner = rows.find((r) => r.rank === 1);
      summaryEl.textContent = `${opts.title || "本局"} · ${rows.length} 人局 · 冠军 ${winner ? winner.name : "—"}`
        + (mine ? ` · 你第 ${mine.rank} 名 · 积分 ${MiniArcadeScoreboard.signed(mine.delta)}` : "");
    }

    for (const r of rows) {
      const isMe = !!mine && (r.seat === mine.seat || String(r.uid || "") === String(mine.uid || ""));
      const row = document.createElement("div");
      row.className = "score-row" + (isMe ? " is-me" : "") + (r.rank === 1 ? " is-winner" : "");

      const rank = document.createElement("span");
      rank.className = "score-rank";
      rank.textContent = "#" + (r.rank || "-");

      const main = document.createElement("div");
      main.className = "score-main";
      const nameLine = document.createElement("div");
      nameLine.className = "score-name";
      nameLine.textContent = r.name || "玩家";
      if (isMe) {
        const me = document.createElement("span");
        me.className = "score-me";
        me.textContent = "你";
        nameLine.appendChild(me);
      }
      const line1 = document.createElement("div");
      line1.className = "score-metrics";
      line1.textContent = `剩 ${r.cardsLeft ?? 0} 张 · 手牌分 ${r.handValue ?? 0} · 淘汰 ${r.outlasted ?? 0} 人`
        + ` · 出牌 ${r.plays ?? 0} · 主动摸牌 ${r.draws ?? 0}`;
      const line2 = document.createElement("div");
      line2.className = "score-dims";
      line2.textContent = `压制 ${MiniArcadeScoreboard.percent(r.pressure)}`
        + ` · 效率 ${MiniArcadeScoreboard.percent(r.efficiency)}`
        + ` · 纪律 ${MiniArcadeScoreboard.percent(r.discipline)}`
        + ` · 命中 ${r.pressured ?? 0} 人 / ${r.pressureCards ?? 0} 张`
        + ` · 被罚摸 ${r.forcedCards ?? 0} 张`;
      main.append(nameLine, line1, line2);

      const deltaBox = document.createElement("div");
      deltaBox.className = "score-delta";
      const delta = document.createElement("b");
      const d = Number(r.delta) || 0;
      delta.className = d >= 0 ? "score-plus" : "score-minus";
      delta.textContent = MiniArcadeScoreboard.signed(d);
      const after = document.createElement("span");
      // 人机没有账号：只展示这一局的表现分，不产生实际加减分
      after.textContent = r.isBot
        ? "表现分 · 不计分"
        : `${r.ratingAfter ?? r.ratingBefore ?? 1000} 分`;
      deltaBox.append(delta, after);
      if (r.capped) {
        const cap = document.createElement("span");
        cap.className = "score-cap";
        cap.textContent = "今日人机加分已达上限";
        deltaBox.appendChild(cap);
      }

      row.append(rank, main, deltaBox);
      rowsEl.appendChild(row);
    }
  }
};

// 顶层 const 不会成为 window 属性，显式挂载供其他脚本检测
window.MiniArcadeScoreboard = MiniArcadeScoreboard;
