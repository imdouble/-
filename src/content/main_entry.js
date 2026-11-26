/* ============================================================
 * main_entry.js —— MAIN world 入口（content_scripts 数组最后一个）
 * 装配 hooks / scan / download，并监听来自 ISOLATED 的下行指令
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};

  if (!VSD.registry) {
    U.err('main_entry: registry 未加载，检查 manifest 的 js 顺序');
    return;
  }

  /* ---------- 安装 ---------- */
  try { if (VSD.hooks) VSD.hooks.install(); } catch (e) { U.err('hooks.install', e); }
  try { if (VSD.scan) VSD.scan.start(); } catch (e) { U.err('scan.start', e); }

  /* ---------- 监听来自 ISOLATED 的下行指令 ---------- */
  VSD.on('down', function (type, payload) {
    try {
      if (type === M.DO_BLOB_DOWNLOAD) {
        if (!VSD.blobDownload) return;
        VSD.blobDownload(payload.url, payload.filename, payload.itemId);
      } else if (type === M.PROBE_URL) {
        // 预检直链（<video>/<img> 探测，不受 CORS 限制）→ 结果回给 ISOLATED → SW
        if (!VSD.probeMediaUrl) return;
        var reqId = payload && payload.reqId;
        Promise.resolve(VSD.probeMediaUrl(payload.url)).then(function (res) {
          VSD.emit(M.PROBE_RESULT, { reqId: reqId, result: res });
        }).catch(function (e) {
          VSD.emit(M.PROBE_RESULT, { reqId: reqId, result: { ok: false, unknown: true, reason: 'PROBE_EXC' } });
        });
      } else if (type === M.SCAN_NOW) {
        // 必须 reset 而不是 runOnce：
        // 路由变化（弹层开合等）时 ISOLATED 会清空归并表并要求重扫，
        // 但 runOnce 会被主扫描的"内容签名去重"挡住（内容没变就不发），
        // 结果归并表清空后再也填不回来 —— 用户看到列表永远空白。
        if (VSD.scan) {
          if (VSD.scan.reset) VSD.scan.reset();
          else VSD.scan.runOnce();
        }
      }
    } catch (e) {
      U.err('main_entry 下行指令处理异常', e);
    }
  });

  /* ---------- 调试接口（供 Console 排查用） ---------- */
  VSD.debug = {
    dump: function () {
      var site = VSD.registry.siteOf(root.location.href);
      var items = VSD.registry.scanPage(site) || [];
      U.log('当前站点:', site, '扫描结果:', items);
      return items;
    },
    site: function () { return VSD.registry.siteOf(root.location.href); }
  };

  U.log('MAIN world 已就绪', VSD.registry.siteOf(root.location.href));
})(typeof globalThis !== 'undefined' ? globalThis : this);
