// 页面自检：主脚本没跑起来时，把原因直接显示在页面上
// 用途：远程排查"页面卡在加载中"这类看不到控制台的问题
(function () {
  var BUILD = "20261211a";
  var errors = [];
  window.__bootAt = Date.now();

  // 捕获阶段监听：连 <script> 资源加载失败也能收到
  window.addEventListener("error", function (e) {
    if (e && e.target && (e.target.src || e.target.href)) {
      errors.push("资源加载失败：" + (e.target.src || e.target.href));
    } else if (e && e.message) {
      errors.push("脚本错误：" + e.message);
    }
  }, true);

  window.addEventListener("unhandledrejection", function (e) {
    var r = e && e.reason;
    errors.push("异步错误：" + (r && r.message ? r.message : String(r)));
  });

  function showPanel(lines) {
    if (document.getElementById("bootDiag")) return;
    var box = document.createElement("div");
    box.id = "bootDiag";
    box.setAttribute("style",
      "position:fixed;left:12px;right:12px;bottom:12px;z-index:9999;" +
      "background:#3b0d0d;border:1px solid #f85149;border-radius:12px;" +
      "padding:14px 16px;color:#ffd7d3;font:12px/1.65 system-ui,-apple-system,sans-serif;" +
      "white-space:pre-wrap;max-height:62vh;overflow:auto;text-align:left");
    var title = document.createElement("div");
    title.textContent = "页面自检：主脚本没有正常执行（版本 " + BUILD + "）";
    title.setAttribute("style", "font-weight:700;margin-bottom:8px;color:#ff7b72;font-size:13px");
    var body = document.createElement("div");
    body.textContent = lines.join("\n");
    box.appendChild(title);
    box.appendChild(body);
    document.body.appendChild(box);
  }

  setTimeout(function () {
    if (window.__pageReady) return; // 页面脚本已就绪，不打扰

    var lines = [];
    lines.push("地址：" + location.href);

    var tags = document.querySelectorAll("script[src]");
    for (var i = 0; i < tags.length; i++) lines.push("脚本：" + tags[i].src);

    if (errors.length) {
      lines.push("捕获到的错误：");
      for (var j = 0; j < errors.length; j++) lines.push("  · " + errors[j]);
    } else {
      lines.push("未捕获到脚本错误 → 主脚本可能根本没有下载或没有执行");
    }

    // 顺便探一下登录接口的真实返回，判断是"未登录"还是"请求失败"
    fetch("/api/me", { cache: "no-store" }).then(function (r) {
      return r.text().then(function (t) {
        lines.push("/api/me → HTTP " + r.status + "，内容：" + t.slice(0, 140));
        showPanel(lines);
      });
    }).catch(function (err) {
      lines.push("/api/me 请求失败：" + (err && err.message ? err.message : err));
      showPanel(lines);
    });
  }, 2500);
})();
