// 触屏设备的二次确认落子工具
// 手机/平板上手指容易点错：第一次点显示预览，第二次点同一格才真正落子
// 桌面鼠标不需要这层确认，保持单击直接落子

// (pointer: coarse) 表示主要输入是手指；桌面鼠标为 fine
const IS_COARSE_POINTER = (() => {
  try {
    return window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
  } catch (e) {
    return "ontouchstart" in window;
  }
})();

function sameCell(a, b) {
  return !!a && !!b && a.row === b.row && a.col === b.col;
}
