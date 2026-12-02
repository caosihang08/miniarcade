// ===== 个人主页 =====
const el = (id) => document.getElementById(id);
let cooldown = { allowed: true, nextAt: 0, remainMs: 0 };
let profile = null;
let timer = null;

async function loadProfile() {
  try {
    const res = await fetch("/api/profile");
    if (res.status === 401) {
      location.replace("auth.html?next=" + encodeURIComponent("profile.html"));
      return;
    }
    const data = await res.json();
    profile = data.profile;
    cooldown = data.cooldown || cooldown;
    render();
    startTimer();
  } catch (e) {
    el("displayName").textContent = "加载失败，请刷新重试";
  }
}

function render() {
  const p = profile;
  el("displayName").textContent = p.displayName;
  el("avatarLetter").textContent = p.displayName.slice(0, 1) || "玩";
  // 用 UID 生成稳定的头像配色，同一个号永远是同一个颜色
  const hue = (parseInt(String(p.uid).replace(/\D/g, ""), 10) || 0) % 360;
  el("avatar").style.background = `linear-gradient(145deg, hsl(${hue},62%,55%), hsl(${(hue + 55) % 360},62%,38%))`;

  el("uidValue").textContent = p.uid;
  el("username").textContent = p.username;
  el("motto").textContent = p.motto || "这个人很神秘，还没有写下宣言";
  el("createdAt").textContent = p.createdAt
    ? new Date(p.createdAt).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })
    : "—";

  const wins = p.wins || 0, losses = p.losses || 0, draws = p.draws || 0;
  const total = wins + losses + draws;
  const rate = total > 0 ? Math.round(wins / total * 100) : null;

  el("wins").textContent = wins;
  el("losses").textContent = losses;
  el("draws").textContent = draws;
  el("winRate").textContent = rate === null ? "—" : rate + "%";
  el("totalGames").textContent = total > 0 ? `共 ${total} 场对局` : "还没有对局记录";
  el("rateFill").style.width = (rate || 0) + "%";
}

// 昵称冷却倒计时
function startTimer() {
  clearInterval(timer);
  const tick = () => {
    if (!cooldown || cooldown.allowed) {
      el("cooldownHint").textContent = "昵称现在可以修改";
      el("cooldownHint").className = "cooldown-hint ready";
      clearInterval(timer);
      return;
    }
    const ms = cooldown.nextAt - Date.now();
    if (ms <= 0) {
      cooldown.allowed = true;
      el("cooldownHint").textContent = "昵称现在可以修改";
      el("cooldownHint").className = "cooldown-hint ready";
      clearInterval(timer);
      return;
    }
    const min = Math.floor(ms / 60000);
    const sec = Math.floor(ms % 60000 / 1000);
    el("cooldownHint").textContent = `昵称冷却中：${min} 分 ${String(sec).padStart(2, "0")} 秒后可再次修改`;
    el("cooldownHint").className = "cooldown-hint waiting";
  };
  tick();
  if (!cooldown.allowed) timer = setInterval(tick, 1000);
}

// 打开编辑面板
el("editBtn").addEventListener("click", () => {
  el("editName").value = profile.displayName;
  el("editMotto").value = profile.motto || "";
  el("editMsg").textContent = "";
  el("nameHint").textContent = cooldown.allowed
    ? "昵称每 30 分钟可修改一次，现在可以修改"
    : "昵称冷却中，本次只能修改宣言";
  el("editName").disabled = !cooldown.allowed;
  el("editPanel").classList.remove("hidden");
});

el("cancelEditBtn").addEventListener("click", () => {
  el("editPanel").classList.add("hidden");
});

// 保存资料
el("saveEditBtn").addEventListener("click", async () => {
  const payload = { motto: el("editMotto").value };
  if (cooldown.allowed) {
    const name = el("editName").value.trim();
    if (name && name !== profile.displayName) payload.displayName = name;
  }
  el("saveEditBtn").disabled = true;
  try {
    const res = await fetch("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await res.json();

    // 两个字段独立处理：一个失败另一个仍可能已保存
    if (!res.ok && data.nameError && data.mottoError) {
      el("editMsg").textContent = data.error || "保存失败";
      el("editMsg").className = "auth-msg auth-msg-error";
      return;
    }

    await loadProfile();

    if (data.nameError) {
      // 昵称没改成，但宣言可能已保存：留在面板提示，不关闭
      el("editMsg").textContent = data.nameError + "（宣言已保存）";
      el("editMsg").className = "auth-msg auth-msg-error";
      if (data.cooldown) {
        cooldown = data.cooldown;
        startTimer();
      }
      return;
    }

    el("editPanel").classList.add("hidden");
    // 昵称确实改动了才进入冷却
    if (data.nameChanged) {
      cooldown = { allowed: false, nextAt: Date.now() + 30 * 60 * 1000 };
      startTimer();
    }
  } catch (e) {
    el("editMsg").textContent = "网络错误，请重试";
    el("editMsg").className = "auth-msg auth-msg-error";
  } finally {
    el("saveEditBtn").disabled = false;
  }
});

// 复制 UID
el("copyUidBtn").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(String(profile.uid));
    el("copyUidBtn").textContent = "已复制 ✓";
    setTimeout(() => { el("copyUidBtn").textContent = "复制"; }, 1500);
  } catch (e) { /* 忽略 */ }
});

loadProfile();
