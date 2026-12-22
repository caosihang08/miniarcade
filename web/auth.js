// ===== 登录 / 注册 / 找回密码 =====
const tabs = document.querySelectorAll(".auth-tab");
const forms = {
  login: document.getElementById("loginForm"),
  register: document.getElementById("registerForm"),
  recover: document.getElementById("recoverForm")
};
const authMsg = document.getElementById("authMsg");
const authCard = document.querySelector(".auth-card");
const welcomeBox = document.getElementById("welcomeBox");
const uidValueEl = document.getElementById("uidValue");
const recoveryCodeEl = document.getElementById("recoveryCode");
const copyUidBtn = document.getElementById("copyUidBtn");
const copyRecoveryBtn = document.getElementById("copyRecoveryBtn");
const continueBtn = document.getElementById("continueBtn");
let pendingUid = "";

// 支持 ?next=xxx 指定登录后去哪；只接受站内路径，避免被当成开放重定向钓鱼
function safeNext(raw) {
  const v = String(raw || "").trim();
  if (!v) return "index.html";
  // 拒绝协议相对（//evil.com）与任何带协议的形式（http:、javascript:、data:）
  if (v.startsWith("//") || v.startsWith("\\") || /^[a-z][a-z0-9+.-]*:/i.test(v)) return "index.html";
  return v;
}
const params = new URLSearchParams(location.search);
const nextUrl = safeNext(params.get("next"));
const upgradeMode = params.get("mode") === "upgrade";
const guestBox = document.getElementById("guestBox");
const guestBtn = document.getElementById("guestBtn");
let isUpgradingGuest = false;

if (guestBtn && /[?&]room=/.test(nextUrl)) {
  guestBtn.textContent = "免注册 · 1 秒直接进房";
}

function enterUpgradeMode(user) {
  isUpgradingGuest = true;
  const titleEl = document.querySelector(".auth-title");
  const subEl = document.querySelector(".auth-sub");
  if (titleEl) titleEl.textContent = "升级为正式账号";
  if (subEl) subEl.textContent = "保留当前试玩战绩与 UID，换设备也不会丢";
  tabs.forEach(t => {
    const isReg = t.dataset.tab === "register";
    t.classList.toggle("active", isReg);
    t.classList.toggle("hidden", !isReg);
    t.setAttribute("aria-selected", isReg ? "true" : "false");
    t.tabIndex = isReg ? 0 : -1;
  });
  Object.entries(forms).forEach(([k, f]) => f.classList.toggle("hidden", k !== "register"));
  const submitBtn = forms.register && forms.register.querySelector(".auth-submit");
  if (submitBtn) submitBtn.textContent = "保存战绩并升级账号";
  const nameInput = document.getElementById("regDisplayName");
  if (nameInput && user && user.displayName && !nameInput.value) nameInput.value = user.displayName;
  if (guestBox) guestBox.classList.add("hidden");
}

// 已登录则直接进入（游客访问 ?mode=upgrade 时留在升级流程）
(async function checkAlreadyLoggedIn() {
  try {
    const res = await fetch("/api/me");
    const data = await res.json();
    if (data.user) {
      if (upgradeMode && data.user.isGuest) enterUpgradeMode(data.user);
      else location.replace(nextUrl);
    }
  } catch (e) { /* 忽略 */ }
})();

if (guestBtn) {
  guestBtn.addEventListener("click", async () => {
    guestBtn.disabled = true;
    showOk("正在创建临时试玩身份…");
    const { ok, data } = await post("/api/auth/guest", {});
    if (!ok) {
      guestBtn.disabled = false;
      return showError(data.error || "试玩入口暂时不可用，请重试");
    }
    location.href = nextUrl;
  });
}

// 页签切换
function activateTab(tab) {
  tabs.forEach(t => {
    const on = t === tab;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.tabIndex = on ? 0 : -1;
  });
  Object.entries(forms).forEach(([k, f]) => f.classList.toggle("hidden", k !== tab.dataset.tab));
  authMsg.textContent = "";
}
tabs.forEach(tab => {
  tab.addEventListener("click", () => activateTab(tab));
});
const authTabsBar = document.querySelector(".auth-tabs");
if (authTabsBar && window.MiniArcadeA11y && MiniArcadeA11y.bindTablist) {
  MiniArcadeA11y.bindTablist(authTabsBar, activateTab);
}

function showError(text) {
  authMsg.textContent = text;
  authMsg.className = "auth-msg auth-msg-error";
}
function showOk(text) {
  authMsg.textContent = text;
  authMsg.className = "auth-msg auth-msg-ok";
}

async function post(path, body) {
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  } catch (e) {
    return { ok: false, data: { error: "网络异常，请检查网络后重试" } };
  }
}

// 注册成功：UID + 恢复码（都只显示一次）
function showWelcome(uid, code) {
  authCard.classList.add("hidden");
  welcomeBox.classList.remove("hidden");
  pendingUid = uid || "";
  uidValueEl.textContent = uid ? "#" + uid : "—";
  recoveryCodeEl.textContent = code;

  // 只有注册才有 UID；重置密码只换恢复码
  document.querySelector(".uid-card").classList.toggle("hidden", !uid);

  copyUidBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(uid);
      copyUidBtn.textContent = "已复制 ✓";
      setTimeout(() => { copyUidBtn.textContent = "复制 UID"; }, 1500);
    } catch (e) { /* 忽略 */ }
  };
  copyRecoveryBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      copyRecoveryBtn.textContent = "已复制 ✓";
      setTimeout(() => { copyRecoveryBtn.textContent = "复制恢复码"; }, 1500);
    } catch (e) { /* 忽略 */ }
  };
  continueBtn.onclick = () => location.href = nextUrl;
}

// 兼容旧的调用名
function showRecovery(code, uid) { showWelcome(uid, code); }

// 登录
forms.login.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = forms.login.querySelector(".auth-submit");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  showOk("正在登录…");
  try {
    const { ok, data } = await post("/api/login", {
      username: document.getElementById("loginUsername").value.trim(),
      password: document.getElementById("loginPassword").value
    });
    if (!ok) { showError(data.error || "登录失败"); return; }
    location.href = nextUrl;
  } finally {
    if (btn) btn.disabled = false;
  }
});

// 注册 / 游客转正
forms.register.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = forms.register.querySelector(".auth-submit");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  showOk(isUpgradingGuest ? "正在保存战绩并升级账号…" : "正在创建账号…");
  try {
    const endpoint = isUpgradingGuest ? "/api/auth/upgrade" : "/api/register";
    const { ok, data } = await post(endpoint, {
      username: document.getElementById("regUsername").value.trim(),
      displayName: document.getElementById("regDisplayName").value.trim(),
      password: document.getElementById("regPassword").value
    });
    if (!ok) { showError(data.error || (isUpgradingGuest ? "升级失败" : "注册失败")); return; }
    showWelcome(data.uid, data.recoveryCode);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// 找回密码
forms.recover.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = forms.recover.querySelector(".auth-submit");
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  showOk("正在验证…");
  try {
    const { ok, data } = await post("/api/recover", {
      username: document.getElementById("recUsername").value.trim(),
      recoveryCode: document.getElementById("recCode").value.trim(),
      newPassword: document.getElementById("recPassword").value
    });
    if (!ok) { showError(data.error || "重置失败"); return; }
    showWelcome(null, data.recoveryCode);
  } finally {
    if (btn) btn.disabled = false;
  }
});
