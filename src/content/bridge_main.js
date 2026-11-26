/* ============================================================
 * bridge_main.js —— MAIN world 侧的跨 world 通信桥
 *
 * 关键点：CustomEvent 的 detail 如果传对象，跨 world 会被安全包装，
 * 导致属性读取得到 undefined 或抛错。所以统一 JSON.stringify 成字符串。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var CH = VSD.BRIDGE_EVENT || '__VSD_BRIDGE__';

  function dispatch(dir, type, payload) {
    try {
      var msg;
      try { msg = JSON.stringify({ dir: dir, type: type, payload: payload }); }
      catch (e) { return; }   // 循环引用等，直接丢弃，绝不影响页面
      root.document.dispatchEvent(new CustomEvent(CH, { detail: msg }));
    } catch (e) {}
  }

  /** up: MAIN → ISOLATED */
  VSD.emit = function (type, payload) { dispatch('up', type, payload); };

  /** down: MAIN → ISOLATED（方向标记，实际分发目标相同，靠 dir 过滤） */
  VSD.emitDown = function (type, payload) { dispatch('down', type, payload); };

  /**
   * 监听指定方向的消息
   * @param {'up'|'down'} dir
   * @param {function(type:string, payload:object)} fn
   */
  VSD.on = function (dir, fn) {
    root.document.addEventListener(CH, function (e) {
      if (typeof e.detail !== 'string') return;
      var m;
      try { m = JSON.parse(e.detail); } catch (err) { return; }
      if (!m || m.dir !== dir) return;
      try { fn(m.type, m.payload); } catch (err2) {}
    });
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
