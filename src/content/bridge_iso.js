/* ============================================================
 * bridge_iso.js —— ISOLATED world 侧的跨 world 通信桥
 * 与 bridge_main.js 对称实现（两个 world 的 window 是隔离的，各挂一份）
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var CH = VSD.BRIDGE_EVENT || '__VSD_BRIDGE__';

  // 诊断：ISOLATED world 的脚本有没有被浏览器执行到（不依赖任何其它模块）
  try {
    console.log('[VSD-ISO] bridge_iso 已执行, 已有模块=' + Object.keys(VSD).sort().join(','));
  } catch (e) {}

  function dispatch(dir, type, payload) {
    try {
      var msg;
      try { msg = JSON.stringify({ dir: dir, type: type, payload: payload }); }
      catch (e) { return; }
      root.document.dispatchEvent(new CustomEvent(CH, { detail: msg }));
    } catch (e) {}
  }

  /** down: ISOLATED → MAIN */
  VSD.emitDown = function (type, payload) { dispatch('down', type, payload); };

  /** up: 兼容命名，ISOLATED 一般不主动 up，保留以防双向扩展 */
  VSD.emit = function (type, payload) { dispatch('up', type, payload); };

  /**
   * @param {'up'|'down'} dir 'up' = 收 MAIN 来的消息；'down' = 收自己下发的回执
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
