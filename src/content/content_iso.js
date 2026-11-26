/* ============================================================
 * content_iso.js —— ISOLATED world 入口（content_scripts 数组最后一个）
 * 装配：桥监听 → merge → 上报 SW；SW 下行指令 → 桥 → MAIN；浮层 UI
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};
  var Model = VSD.model || {};

  /* ---------- 通用嗅探开关（仅对"其它网站"生效，抖音/快手始终启用） ---------- */
  var _site = (VSD.registry ? VSD.registry.siteOf(root.location.href) : 'generic') || 'generic';
  var _genericOk = (_site !== 'generic');   // 平台站点恒为 true；通用站点等异步判定

  function _applyGenericGate() {
    if (_site !== 'generic') return;         // 平台站点不需要读设置
    try {
      if (!root.chrome || !root.chrome.storage) { _genericOk = true; return; }
      var area = (root.chrome.storage.session || root.chrome.storage.local);
      area.get('vsd_settings', function (r) {
        void root.chrome.runtime.lastError;
        var s = (r && r.vsd_settings) || {};
        // genericEnabled 默认 true，仅显式 false 才关闭
        _genericOk = (s.genericEnabled !== false);
      });
    } catch (e) { _genericOk = true; }
  }
  _applyGenericGate();

  var port = null;
  var pingTimer = null;
  var site = 'generic';
  var lastHref = '';
  var diag = {
    errors: [],
    hooksInstalled: false,
    apiHits: 0,
    scanHits: 0,
    apiMiss: 0,
    lastApiMissUrl: '',
    lastApiMissKeys: null,
    /**
     * 接口命中日志：每条 = 命中的 API 路径 + 解析出几条 + 响应顶层字段。
     * 排查"页面上明明有几十条却抓到 0"时，一眼看出是
     *   ① hook 压根没匹配到这个接口（日志里没有它）→ 补 API_PATTERNS
     *   ② 匹配到了但解析 0 条（ok:false + keys）→ 改 parse 字段路径
     */
    apiLog: [],
    fallbackCount: 0,
    lastFallbackReason: ''
  };

  /* ---------- 环境自检（写进 DOM，主世界可见，便于排查） ---------- */
  try {
    root.document.documentElement.setAttribute('data-vsd-iso',
      'chrome=' + (typeof chrome) +
      ',runtime=' + (typeof (typeof chrome !== 'undefined' && chrome.runtime)) +
      ',connect=' + (typeof (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.connect)) +
      ',storage=' + (typeof (typeof chrome !== 'undefined' && chrome.storage)));
  } catch (e) {}

  /* ---------- 与 SW 的长连接 ---------- */
  function connect() {
    try {
      port = chrome.runtime.connect({ name: 'vsd' });
    } catch (e) {
      setTimeout(connect, 2000);
      return;
    }

    port.onDisconnect.addListener(function () {
      port = null;
      setTimeout(connect, 2000);
    });

    port.onMessage.addListener(onSwMessage);

    // 握手
    send({ type: M.HELLO, site: site, url: root.location.href });
  }

  function send(msg) {
    try {
      if (port) port.postMessage(msg);
      else chrome.runtime.sendMessage(msg, function () { void chrome.runtime.lastError; });
    } catch (e) {}
  }

  /* ---------- 保活：仅在有活动任务时开启 ---------- */
  function setActive(on) {
    if (on && !pingTimer) {
      pingTimer = setInterval(function () {
        try { if (port) port.postMessage({ type: M.PING }); } catch (e) {}
      }, 25000);
    } else if (!on && pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  /* ---------- 桥：收 MAIN world 的上行消息 ---------- */
  /** 记录接口命中（同路径去重，只留最新结果；最多 25 条，避免诊断 JSON 膨胀） */
  function noteApi(url, ok, n, keys) {
    try {
      var p = String(url || '').split('?')[0].replace(/^https?:\/\/[^/]+/i, '');
      if (!p) return;
      for (var i = 0; i < diag.apiLog.length; i++) {
        if (diag.apiLog[i].p === p) {
          diag.apiLog[i].ok = ok;
          diag.apiLog[i].n = n;
          if (keys && keys.length) diag.apiLog[i].keys = keys.slice(0, 12);
          return;
        }
      }
      if (diag.apiLog.length >= 25) diag.apiLog.shift();
      var rec = { p: p, ok: ok, n: n };
      if (keys && keys.length) rec.keys = keys.slice(0, 12);
      diag.apiLog.push(rec);
    } catch (e) {}
  }

  VSD.on('up', function (type, payload) {
    try {
      if (!_genericOk) return;   // 通用嗅探关闭时，丢弃来自 MAIN 的扫描结果
      if (type === M.SCANNED) {
        var items = (payload && payload.items) || [];
        if (!items.length) {
          // 接口拦到了但解析不出来：记下 URL 和响应顶层字段，诊断导出时一眼看出原因
          if (payload && payload.reason === 'api-miss') {
            diag.apiMiss++;
            diag.lastApiMissUrl = payload.apiUrl || '';
            diag.lastApiMissKeys = payload.apiKeys || [];
            noteApi(payload.apiUrl, false, 0, payload.apiKeys);
          }
          return;
        }
        if (payload.reason === 'api') {
          diag.apiHits++;
          noteApi(payload.apiUrl, true, payload.apiCount || items.length, null);
        } else diag.scanHits++;

        var changed = VSD.merge.upsert(items);
        if (!changed.length) return;

        send({ type: M.MEDIA_UPSERT, items: changed.map(Model.slim).filter(Boolean) });
        updateOverlayItem();
        VSD.overlay.refresh();
      } else if (type === M.PROBE_RESULT) {
        // MAIN 的预检结果 → SW
        send({ type: M.PROBE_RESULT, reqId: payload && payload.reqId, result: payload && payload.result });
      } else if (type === M.BLOB_PROGRESS) {
        send({ type: M.DL_PROGRESS, itemId: payload.itemId, loaded: payload.loaded, total: payload.total, mode: 'blob' });
        if (payload.total > 0) VSD.overlay.setProgress(Math.round(payload.loaded / payload.total * 100));
      } else if (type === M.BLOB_DONE) {
        setActive(false);
        VSD.overlay.setProgress(null);
        VSD.overlay.setState(payload.ok ? 'ok' : 'err');
        send({
          type: M.DL_RESULT,
          itemId: payload.itemId,
          ok: !!payload.ok,
          reason: payload.reason || '',
          mode: 'blob'
        });
      } else if (type === M.ROUTE_CHANGED) {
        onRouteChange();
      }
    } catch (e) {
      diag.errors.push('bridge_up: ' + ((e && e.message) || e));
    }
  });

  /* ---------- ISOLATED world 直取下载（Referer 敏感站点专用） ----------
   * B站等 CDN 直链绑定页面 Referer/Cookie：SW 主路 403，
   * MAIN world 的 fetch 被页面 CSP connect-src 拦（真机实测 CORS_OR_CSP_BLOCKED）。
   * ISOLATED world 的 fetch 不受页面 CSP 限制、Referer 仍是页面 URL（真机实测 200 18.8MB）。
   * 因此在 ISOLATED 里 fetch→blob→a[download]，直接落盘。
   */
  function isRefererBound(url) {
    return /(mcdn\.bilivideo\.cn|bilivideo\.com|bilibili\.com|mountaintoys\.cn)/i.test(String(url || ''));
  }

  function isoBlobDownload(url, filename, itemId) {
    setActive(true);
    send({ type: M.DL_PROGRESS, itemId: itemId, loaded: 0, total: 0, mode: 'blob' });
    // Instagram CDN 实测：无 Range 头只返回 56~92 字节的 sidx 索引段（DASH 分段流），
    // 带 Range: bytes=0- 才吐全量字节
    var headers = /(cdninstagram\.com|fbcdn\.net|tiktokcdn\.com|webapp-prime\.tiktok)/i.test(String(url)) ? { 'Range': 'bytes=0-' } : undefined;
    root.fetch(url, { credentials: 'include', headers: headers }).then(function (res) {
      if (!res.ok) throw new Error('HTTP_' + res.status);
      // 关键防护：CDN 拒绝时返回的是 HTML 错误页（403/登录墙），
      // 以前直接当视频存成 .mp4，用户双击打不开。这里直接判失败。
      var ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
      if (/^text\/html/i.test(ct)) throw new Error('GOT_HTML_PAGE');
      return res.blob().then(function (blob) {
        if (!blob || blob.size < 2048) throw new Error('TOO_SMALL:' + (blob && blob.size));
        var safe = String(filename || ('video_' + Date.now() + '.mp4')).replace(/[\\/]/g, '_');
        var a = root.document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = safe;
        a.style.display = 'none';
        root.document.body.appendChild(a);
        a.click();
        setTimeout(function () { try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) {} }, 60000);
        setActive(false);
        VSD.overlay.setProgress(null);
        VSD.overlay.setState('ok');
        send({ type: M.DL_RESULT, itemId: itemId, ok: true, reason: 'ISO_BLOB_OK', mode: 'blob' });
      });
    }).catch(function (e) {
      var reason = (e && e.name === 'TypeError') ? 'CORS_OR_CSP_BLOCKED' : ('EXCEPTION:' + ((e && e.message) || e));
      U.err('isoBlobDownload 失败', reason);
      setActive(false);
      VSD.overlay.setState('err');
      send({ type: M.DL_RESULT, itemId: itemId, ok: false, reason: reason, mode: 'blob' });
    });
  }

  /** SW 已 fetch 到完整字节（data URL），这里用 a[download] 锚点落盘。
   *  为什么不让 SW 直接 chrome.downloads：360 下载管理器会截断直链/data URL 下载
   *  （实测 2.89MB→1.39MB），而 a[download] 锚点点击不截断（B站 18.8MB 验证过）。 */
  function saveSwBlob(msg) {
    setActive(true);
    try {
      var safe = String(msg.filename || ('video_' + Date.now() + '.mp4')).replace(/[\\/]/g, '_');
      var a = root.document.createElement('a');
      a.href = msg.dataUrl;
      a.download = safe;
      a.style.display = 'none';
      root.document.body.appendChild(a);
      a.click();
      setTimeout(function () { try { a.remove(); } catch (e) {} }, 60000);
      setActive(false);
      VSD.overlay.setProgress(null);
      VSD.overlay.setState('ok');
      send({ type: M.DL_RESULT, itemId: msg.itemId, ok: true, reason: 'SW_BLOB_OK', mode: 'blob' });
    } catch (e) {
      setActive(false);
      VSD.overlay.setState('err');
      send({ type: M.DL_RESULT, itemId: msg.itemId, ok: false, reason: 'SW_BLOB_ERR:' + ((e && e.message) || e), mode: 'blob' });
    }
  }

  /* ---------- SW 下行指令 ---------- */
  function onSwMessage(msg) {
    try {
      if (!msg || !msg.type) return;

      if (msg.type === M.SW_BLOB) {
        saveSwBlob(msg);
        return;
      }

      if (msg.type === M.FALLBACK) {
        // Referer 敏感站点（B站）：在 ISOLATED world 直接 fetch 落盘，
        // 不再转给 MAIN（会被页面 CSP connect-src 拦）
        if (isRefererBound(msg.url)) { isoBlobDownload(msg.url, msg.filename, msg.itemId); return; }
        // 主路下载失败 → 转给 MAIN world 走 blob 兜路
        diag.fallbackCount++;
        diag.lastFallbackReason = msg.reason || '';
        setActive(true);
        VSD.emitDown(M.DO_BLOB_DOWNLOAD, {
          url: msg.url,
          filename: msg.filename,
          itemId: msg.itemId
        });
      } else if (msg.type === M.PROBE_URL) {
        // SW 预检直链 → 转给 MAIN world
        VSD.emitDown(M.PROBE_URL, { url: msg.url, reqId: msg.reqId });
      } else if (msg.type === M.SCAN_NOW) {
        VSD.emitDown(M.SCAN_NOW, {});
        VSD.overlay.refresh();
      } else if (msg.type === M.DL_RESULT) {
        setActive(false);
        VSD.overlay.setProgress(null);
        VSD.overlay.setState(msg.ok ? 'ok' : 'err');
      } else if (msg.type === M.DL_PROGRESS) {
        if (msg.total > 0) VSD.overlay.setProgress(Math.round(msg.loaded / msg.total * 100));
      }
    } catch (e) {
      diag.errors.push('sw_msg: ' + ((e && e.message) || e));
    }
  }

  /* ---------- 路由变化：清空重建 ---------- */
  function onRouteChange() {
    try {
      VSD.merge.clearAll();
      send({ type: M.MEDIA_REMOVE, ids: 'ALL' });
      VSD.emitDown(M.SCAN_NOW, {});
      setTimeout(function () { VSD.overlay.refresh(); }, 300);
    } catch (e) {}
  }

  /* ---------- 浮层按钮 ---------- */
  function isUsableItem(it) {
    if (!it || it.blocked) return false;
    if (it.kind === 'image') return !!(it.images && it.images.length);
    return !!(it.variants && it.variants.length);
  }

  /** 当前页面正在看的作品 id（/note/<id>、/video/<id>、?modal_id=<id>） */
  function pageTargetId() {
    try {
      var href = root.location.href || '';
      var path = root.location.pathname || '';
      var m = /\/(?:note|video)\/(\d+)/.exec(path) || /[?&]modal_id=(\d+)/.exec(href);
      return m ? m[1] : '';
    } catch (e) { return ''; }
  }

  function pickOverlayItem() {
    var items = VSD.merge.getAll();
    if (!items.length) return null;
    var usable = items.filter(isUsableItem);
    if (!usable.length) return items[0];
    // 必须优先选"当前页面正在看的作品"：
    // 详情页会混进作者整个作品列表（30+ 条），按发现时间取第一条会点到别的作品，
    // 表现就是"点了角落的下载按钮没反应"（其实去下了一条不相干的视频）。
    var want = pageTargetId();
    if (want) {
      for (var i = 0; i < usable.length; i++) {
        if (String(usable[i].videoId || '') === want) return usable[i];
      }
    }
    return usable[0];
  }

  function updateOverlayItem() {
    VSD.overlay.setItem(pickOverlayItem());
  }

  function onOverlayDownload(item) {
    if (!item) return;
    if (item.kind === 'image') {
      if (!item.images || !item.images.length) return;
      setActive(true);
      // 不传 imageIndex = 整组图片一起下
      send({ type: M.DOWNLOAD, itemId: item.id, imageIndex: null });
      return;
    }
    if (!item.variants || !item.variants.length) return;
    setActive(true);
    send({
      type: M.DOWNLOAD,
      itemId: item.id,
      variantIndex: item.bestIndex
    });
  }

  function onOverlayPlay(item) {
    if (!item) return;
    // 图文：没有视频可放，打开第一张图看大图
    if (item.kind === 'image') {
      var first = (item.images || [])[0];
      if (first && first.url) {
        try { root.open(first.url, '_blank'); } catch (e) {}
      }
      return;
    }
    var v = Model.variantOf(item, item.bestIndex);
    if (!v) return;
    VSD.playerModal.open(v.url, {
      title: (item.title || item.author || '预览'),
      downloadUrl: v.url
    });
  }

  /* ---------- 启动 ---------- */
  function boot() {
    if (!_genericOk) return;   // 通用嗅探关闭：不初始化浮层 / 不连接 SW
    site = VSD.registry.siteOf(root.location.href);
    lastHref = root.location.href;

    connect();

    VSD.overlay.init({
      onDownload: onOverlayDownload,
      onPlay: onOverlayPlay
    });

    // DOM 增删（SPA 切视频、播放器挂载）—— 300ms 节流
    var refreshThrottled = U.throttle(function () {
      VSD.overlay.refresh();
      updateOverlayItem();
    }, 300);

    var mo = new MutationObserver(refreshThrottled);
    mo.observe(root.document.body || root.document.documentElement, {
      childList: true, subtree: true
    });

    // URL 轮询兜底（覆盖 hash 变化、302 落地等 MutationObserver 抓不到的场景）
    setInterval(function () {
      if (root.location.href !== lastHref) {
        lastHref = root.location.href;
        onRouteChange();
      }
    }, 500);

    root.addEventListener('popstate', onRouteChange);

    // 诊断信息：每 10s 上报一次（含错误堆栈），供 popup 导出
    setInterval(function () {
      send({
        type: M.DIAG,
        diag: {
          site: site,
          url: root.location.href,
          ua: (root.navigator && root.navigator.userAgent) || '',
          apiHits: diag.apiHits,
          scanHits: diag.scanHits,
          apiMiss: diag.apiMiss,
          lastApiMissUrl: diag.lastApiMissUrl,
          lastApiMissKeys: diag.lastApiMissKeys,
          apiLog: diag.apiLog,
          fallbackCount: diag.fallbackCount,
          lastFallbackReason: diag.lastFallbackReason,
          itemCount: VSD.merge._map.size,
          errors: diag.errors.slice(-20)
        }
      });
    }, 10000);
  }

  // 暴露给 popup 的指令入口（popup 用 tabs.sendMessage）
  chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
    try {
      if (!_genericOk) return;   // 通用嗅探关闭：不响应页面外指令
      if (msg && msg.type === M.SW_BLOB) {
        saveSwBlob(msg);
        reply && reply({ ok: true });
      } else if (msg && msg.type === M.FALLBACK) {
        // 主路下载失败后的兜路指令（可能经 port 或 sendMessage 到达）
        diag.fallbackCount++;
        diag.lastFallbackReason = msg.reason || '';
        if (isRefererBound(msg.url)) {
          // Referer 敏感站点：ISOLATED world 直接 fetch 落盘
          isoBlobDownload(msg.url, msg.filename, msg.itemId);
        } else {
          setActive(true);
          VSD.emitDown(M.DO_BLOB_DOWNLOAD, {
            url: msg.url,
            filename: msg.filename,
            itemId: msg.itemId
          });
        }
        reply && reply({ ok: true });
      } else if (msg && msg.type === M.PROBE_URL) {
        // 无 Port 时 SW 会走 sendMessage 把预检请求送进来
        VSD.emitDown(M.PROBE_URL, { url: msg.url, reqId: msg.reqId });
        reply && reply({ ok: true });
      } else if (msg && msg.type === M.SCAN_NOW) {
        VSD.emitDown(M.SCAN_NOW, {});
        VSD.overlay.refresh();
        reply && reply({ ok: true });
      } else if (msg && msg.type === M.PLAY) {
        var it = VSD.merge.get(msg.itemId);
        if (it) {
          if (it.kind === 'image') {
            var im = (it.images || [])[msg.imageIndex != null ? msg.imageIndex : 0];
            if (im && im.url) { try { root.open(im.url, '_blank'); } catch (e) {} }
          } else {
            var vv = Model.variantOf(it, msg.variantIndex);
            if (vv) VSD.playerModal.open(vv.url, { title: it.title || it.author || '预览', downloadUrl: vv.url });
          }
        }
        reply && reply({ ok: true });
      } else if (msg && msg.type === 'VSD_PING_DIAG') {
        reply && reply({
          ok: true,
          diag: {
            site: site,
            url: root.location.href,
            apiHits: diag.apiHits,
            scanHits: diag.scanHits,
            apiMiss: diag.apiMiss,
            lastApiMissUrl: diag.lastApiMissUrl,
            lastApiMissKeys: diag.lastApiMissKeys,
            apiLog: diag.apiLog,
            fallbackCount: diag.fallbackCount,
            lastFallbackReason: diag.lastFallbackReason,
            itemCount: VSD.merge._map.size,
            // 前 3 条的标题 + 首个直链：排查"下到的文件打不开"时，
            // 一眼看出拿到的是不是 CDN 真链（而不是页面 URL / blob / 图片）
            firstItems: (function () {
              try {
                var arr = [];
                VSD.merge.getAll().forEach(function (it) {
                  if (arr.length >= 3) return;
                  var v = (it.variants || [])[0] || {};
                  arr.push({
                    t: String(it.title || '').slice(0, 28),
                    k: it.kind,
                    n: (it.variants || []).length,
                    u: String(v.url || '').slice(0, 130)
                  });
                });
                return arr;
              } catch (e) { return []; }
            })(),
            items: VSD.merge.getAll().map(Model.slim),
            errors: diag.errors.slice(-20)
          }
        });
        return true;
      }
    } catch (e) {}
  });

  if (root.document.readyState === 'loading') {
    root.document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  U.log('ISOLATED world 已就绪');
})(typeof globalThis !== 'undefined' ? globalThis : this);
