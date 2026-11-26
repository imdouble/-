/* ============================================================
 * main_scan.js —— MAIN world：定时兜底扫描
 *
 * API hook 是事件驱动（实时），这层是兜底：
 * 页面已经加载完、或 hook 没命中时，靠扫描播放器实例 / performance / DOM 拿到直链。
 * 结果经桥上报，ISOLATED 的 merge 会幂等去重，所以重复扫不会污染数据。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};
  var Model = VSD.model || {};
  var Registry = VSD.registry;

  var timer = null;
  var runs = 0;
  var lastSig = '';

  // 前 10 次密集扫（页面刚加载），之后降频
  var FAST_INTERVAL = 1500;
  var SLOW_INTERVAL = 10000;
  var FAST_TIMES = 10;

  function runOnce() {
    try {
      if (!Registry) return;
      var site = Registry.siteOf((root.location && root.location.href) || '');
      var items = Registry.scanPage(site) || [];
      if (!items.length) return;

      var slim = items.map(Model.slim).filter(Boolean);
      if (!slim.length) return;

      // 简单签名去重：内容没变就不重复上报
      var sig = slim.map(function (it) {
        var urls = (it.variants || []).map(function (v) { return v.url; })
          .concat((it.images || []).map(function (im) { return im.url; }));
        return it.id + '|' + urls.join(',');
      }).join(';');
      if (sig === lastSig) return;
      lastSig = sig;

      VSD.emit(M.SCANNED, { items: slim, reason: 'scan' });
    } catch (e) {
      U.err('main_scan.runOnce', e);
    }
  }

  function start() {
    if (timer) return;
    runs = 0;
    // 首次延迟一点，等页面脚本初始化出播放器实例
    setTimeout(function () {
      runOnce();
      timer = setInterval(function () {
        runs++;
        runOnce();
        // 到次数后降频：重建定时器
        if (runs === FAST_TIMES) {
          clearInterval(timer);
          timer = setInterval(runOnce, SLOW_INTERVAL);
        }
      }, FAST_INTERVAL);
    }, 800);
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  /** 路由变化后调用：重置签名与频次，重新密集扫一轮 */
  function reset() {
    lastSig = '';
    runs = 0;
    stop();
    start();
  }

  VSD.scan = {
    start: start,
    stop: stop,
    runOnce: runOnce,
    reset: reset
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
