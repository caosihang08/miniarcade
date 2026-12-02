// 账号与资料：注册、登录、会话、昵称冷却、UID 不可变
import { check, register, post, get, unique, wait } from "./lib.mjs";

export default async function run() {
  console.log("\n[账号与资料]");

  const u = unique("acc");
  const reg = await register(u, "测试甲");
  check("注册成功并返回 UID", reg.status === 200 && /^\d{8}$/.test(reg.data.uid || ""), JSON.stringify(reg.data).slice(0, 80));
  check("注册返回一次性恢复码", /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(reg.data.recoveryCode || ""));
  const cookie = reg.cookie;
  check("注册后自动登录（有会话 Cookie）", cookie.startsWith("ma_session="));

  const me = await get("/api/me", { cookie });
  check("/api/me 返回当前用户", me.status === 200 && me.data.user?.username === u);

  const bad = await post("/api/login", { username: u, password: "WrongPass123" });
  check("错误密码被拒（401）", bad.status === 401);

  const ok = await post("/api/login", { username: u, password: reg.password });
  check("正确密码可登录", ok.status === 200 && !!ok.cookie);

  const dup = await register(u, "重名");
  check("重复账号被拒（409）", dup.status === 409);

  const weak = await post("/api/register", { username: unique("wk"), displayName: "弱", password: "12345678" });
  check("弱密码被拒（400）", weak.status === 400);

  const short = await post("/api/register", { username: unique("sh"), displayName: "短", password: "1234567" });
  check("7 位密码被拒（400）", short.status === 400);

  // 资料与 UID
  const prof = await get("/api/profile", { cookie });
  check("资料接口返回 UID 与积分", prof.status === 200 && prof.data.profile?.uid === reg.data.uid && prof.data.profile?.rating === 1000,
    JSON.stringify(prof.data.profile || {}).slice(0, 100));

  const save = await post("/api/profile", { motto: "测试宣言" }, { cookie });
  check("可以保存个性宣言", save.status === 200);

  const afterMotto = await get("/api/profile", { cookie });
  check("宣言已落库", afterMotto.data.profile?.motto === "测试宣言");

  const nameOnce = await post("/api/profile", { displayName: "改名一次" }, { cookie });
  check("首次改名立即生效", nameOnce.status === 200 && nameOnce.data.nameChanged === true);

  const nameTwice = await post("/api/profile", { displayName: "改名两次" }, { cookie });
  check("30 分钟内再次改名被拒并说明原因",
    nameTwice.status === 200 && !!nameTwice.data.nameError && nameTwice.data.nameChanged === false,
    JSON.stringify(nameTwice.data));

  const renameWithMotto = await post("/api/profile", { displayName: "改名三次", motto: "新宣言" }, { cookie });
  const afterBoth = await get("/api/profile", { cookie });
  check("昵称冷却时宣言仍能单独保存",
    renameWithMotto.status === 200 && !!renameWithMotto.data.nameError && afterBoth.data.profile?.motto === "新宣言");

  // 未登录访问
  const noAuth = await get("/api/profile");
  check("未登录访问资料返回 401", noAuth.status === 401);

  // 登出
  const out = await post("/api/logout", {}, { cookie });
  check("登出成功", out.status === 200);
  const afterOut = await get("/api/me", { cookie });
  check("登出后会话失效", afterOut.data.user == null);
  await wait(50);
}
