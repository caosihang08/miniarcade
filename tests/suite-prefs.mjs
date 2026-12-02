// 个人偏好同步：设置与新手指引进度跟着账号走
import { check, register, get, put, unique } from "./lib.mjs";

export default async function run() {
  console.log("\n[个人设置同步]");

  const A = await register(unique("pfA"), "设置甲");
  const B = await register(unique("pfB"), "设置乙");
  check("两个账号就绪", A.status === 200 && B.status === 200);

  const anon = await get("/api/prefs");
  check("未登录返回 loggedIn=false，不报 401", anon.status === 200 && anon.data.loggedIn === false,
    `status=${anon.status}`);

  const empty = await get("/api/prefs", { cookie: A.cookie });
  check("新账号还没有偏好记录",
    empty.status === 200 && empty.data.loggedIn === true && empty.data.updatedAt === 0,
    JSON.stringify(empty.data).slice(0, 80));

  const settings = {
    sound: false, volume: 35, motion: "reduced", tapConfirm: false,
    guide: true, guideAuto: "off"
  };
  const guide = {
    site: { seen: true, at: 1 },
    gomoku: { seen: true, at: 2 },
    hints: { "uno:w4": 1 }
  };
  const saved = await put("/api/prefs", { settings, guide }, { cookie: A.cookie });
  check("可以保存设置与引导进度",
    saved.status === 200 && saved.data.ok === true && saved.data.updatedAt > 0,
    `status=${saved.status}`);

  const loaded = await get("/api/prefs", { cookie: A.cookie });
  check("换设备能读回同一份设置",
    loaded.data.settings.sound === false && loaded.data.settings.volume === 35
    && loaded.data.settings.motion === "reduced",
    JSON.stringify(loaded.data.settings));
  check("引导进度也随账号保存",
    loaded.data.guide.site.seen === true && loaded.data.guide.hints["uno:w4"] === 1,
    JSON.stringify(loaded.data.guide).slice(0, 80));

  const other = await get("/api/prefs", { cookie: B.cookie });
  check("不同账号之间互相隔离",
    other.data.updatedAt === 0 && other.data.settings === null,
    JSON.stringify(other.data).slice(0, 80));

  const partial = await put("/api/prefs", { settings: { ...settings, volume: 80 } }, { cookie: A.cookie });
  check("只传设置时保留原有引导进度",
    partial.status === 200 && partial.data.settings.volume === 80
    && partial.data.guide.site.seen === true,
    JSON.stringify(partial.data).slice(0, 100));

  const anonPut = await put("/api/prefs", { settings: {} });
  check("未登录不能保存偏好", anonPut.status === 401, String(anonPut.status));

  const bad1 = await put("/api/prefs", { settings: [1, 2] }, { cookie: A.cookie });
  const bad2 = await put("/api/prefs", { settings: { a: { b: { c: { d: 1 } } } } }, { cookie: A.cookie });
  const bad3 = await put("/api/prefs", { settings: { "bad key": 1 } }, { cookie: A.cookie });
  check("非法结构被拒", bad1.status === 400 && bad2.status === 400 && bad3.status === 400,
    `${bad1.status}/${bad2.status}/${bad3.status}`);

  const long = await put("/api/prefs", { settings: { x: "a".repeat(300) } }, { cookie: A.cookie });
  check("超长字段被拒", long.status === 400, String(long.status));
}
