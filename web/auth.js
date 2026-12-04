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
const nextUrl = safeNext(new URLSearchParams(location.search).get("next"));

// 已登录则直接进入
(async function checkAlreadyLoggedIn() {
  try {
    const res = await fetch("/api/me");
    const data = await res.json();
    if (data.user) location.replace(nextUrl);
  } catch (e) { /* 忽略 */ }
})();

// 页签切换
tabs.forEach(tab => {
  tab.addEventListener("click", () => {
    tabs.forEach(t => t.classList.toggle("active", t === tab));
    Object.entries(forms).forEach(([k, f]) => f.classList.toggle("hidden", k !== tab.dataset.tab));
    authMsg.textContent = "";
  });
});

function showError(text) {
  authMsg.textContent = text;
  authMsg.className = "auth-msg auth-msg-error";
}
function showOk(text) {
  authMsg.textContent = text;
  authMsg.className = "auth-msg auth-msg-ok";
}

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, data };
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
  showOk("正在登录…");
  const { ok, data } = await post("/api/login", {
    username: document.getElementById("loginUsername").value.trim(),
    password: document.getElementById("loginPassword").value
  });
  if (!ok) return showError(data.error || "登录失败");
  location.href = nextUrl;
});

// 注册
forms.register.addEventListener("submit", async (e) => {
  e.preventDefault();
  showOk("正在创建账号…");
  const { ok, data } = await post("/api/register", {
    username: document.getElementById("regUsername").value.trim(),
    displayName: document.getElementById("regDisplayName").value.trim(),
    password: document.getElementById("regPassword").value
  });
  if (!ok) return showError(data.error || "注册失败");
  showWelcome(data.uid, data.recoveryCode);
});

// 找回密码
forms.recover.addEventListener("submit", async (e) => {
  e.preventDefault();
  showOk("正在验证…");
  const { ok, data } = await post("/api/recover", {
    username: document.getElementById("recUsername").value.trim(),
    recoveryCode: document.getElementById("recCode").value.trim(),
    newPassword: document.getElementById("recPassword").value
  });
  if (!ok) return showError(data.error || "重置失败");
  showWelcome(null, data.recoveryCode);
});
