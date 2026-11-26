/* ============================================================
 * main_download.js —— MAIN world：兜路 blob 下载
 *
 * 为什么必须在 MAIN world：
 *   在页面 origin 下发起 fetch，Referer 和 Origin 天然正确，
 *   CORS 依赖 CDN 是否返回 ACAO —— 这是 chrome.downloads 主路失败（403）时的保底方案。
 *   ISOLATED world 的 fetch 行为在不同 Chrome 版本有差异，不够稳。
 *
 * 限制：blob 存在内存，Chrome 历史上限约 600MB，这里卡在 550MB。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};

  var MAX_BYTES = 550 * 1024 * 1024;

  function reportProgress(itemId, loaded, total) {
    try { VSD.emit(M.BLOB_PROGRESS, { itemId: itemId, loaded: loaded, total: total }); } catch (e) {}
  }

  function reportDone(itemId, ok, reason) {
    try { VSD.emit(M.BLOB_DONE, { itemId: itemId, ok: ok, reason: reason || '' }); } catch (e) {}
  }

  /**
   * @param {string} url 直链
   * @param {string} filename 文件名（不能有路径分隔符，a[download] 不支持子目录）
   * @param {string} itemId
   */
  async function blobDownload(url, filename, itemId) {
    try {
      var res = await root.fetch(url, { credentials: 'include', mode: 'cors' });
      if (!res.ok) {
        reportDone(itemId, false, 'HTTP_' + res.status);
        return { ok: false, reason: 'HTTP_' + res.status };
      }

      var total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
      if (total > MAX_BYTES) {
        reportDone(itemId, false, 'TOO_LARGE');
        return { ok: false, reason: 'TOO_LARGE' };
      }

      var chunks = [];
      var loaded = 0;
      var lastTick = 0;

      if (res.body && res.body.getReader) {
        var reader = res.body.getReader();
        for (;;) {
          var r = await reader.read();
          if (r.done) break;
          if (r.value) {
            chunks.push(r.value);
            loaded += r.value.length;
          }
          // 累计字节超限才中止（content-length 可能缺失或不准）
          if (loaded > MAX_BYTES) { reader.cancel(); reportDone(itemId, false, 'TOO_LARGE'); return { ok: false, reason: 'TOO_LARGE' }; }
          var now = Date.now();
          if (now - lastTick > 200) { lastTick = now; reportProgress(itemId, loaded, total); }
        }
      } else {
        // 老内核没有 ReadableStream，退化为一次性 blob
        var b = await res.blob();
        chunks.push(b);
        loaded = b.size;
      }

      reportProgress(itemId, loaded, loaded);

      var type = res.headers.get('content-type') || 'video/mp4';
      var blob = new Blob(chunks, { type: type.split(';')[0] });

      // a[download] 不支持子目录，路径分隔符必须展平
      var safeName = String(filename || ('video_' + Date.now() + '.mp4')).replace(/[\\/]/g, '_');

      var a = root.document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = safeName;
      a.style.display = 'none';
      root.document.body.appendChild(a);
      a.click();

      setTimeout(function () {
        try { URL.revokeObjectURL(a.href); a.remove(); } catch (e) {}
      }, 60000);

      reportDone(itemId, true, 'BLOB_OK');
      return { ok: true, reason: 'BLOB_OK' };
    } catch (e) {
      // 最常见：CORS 被拦（CDN 没返回 ACAO）或 CSP connect-src 限制
      var reason = (e && e.name === 'TypeError') ? 'CORS_OR_CSP_BLOCKED' : ('EXCEPTION:' + ((e && e.message) || e));
      U.err('blobDownload 失败', reason);
      reportDone(itemId, false, reason);
      return { ok: false, reason: reason };
    }
  }

  /**
   * 预检直链是否还有效。
   *
   * 为什么不用 fetch：douyinvod / kwaicdn 不返回 CORS 头，页面里 fetch 一律
   * "Failed to fetch"（真机实测）。媒体元素加载跨域资源不受 CORS 限制，
   * 用 <video preload="metadata"> / <img> 探一下就知道链接死没死。
   *
   * 结果三态：ok（能用） / ok:false+unknown（探测不了，别拦着下载） / ok:false（确定失效）
   */
  function probeMediaUrl(url, timeoutMs) {
    return new Promise(function (resolve) {
      var isImg = /\.(jpe?g|png|webp|heic|gif|avif|bmp)([?#]|$)/i.test(String(url).split('?')[0]);
      var el = isImg ? new root.Image() : root.document.createElement('video');
      var done = false;
      function finish(res) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { el.onloadedmetadata = el.onerror = null; el.removeAttribute('src'); } catch (e) {}
        resolve(res);
      }
      var timer = setTimeout(function () {
        finish({ ok: false, unknown: true, reason: 'PROBE_TIMEOUT' });
      }, timeoutMs || 6000);

      if (isImg) {
        el.onload = function () { finish({ ok: true, width: el.naturalWidth, height: el.naturalHeight }); };
        el.onerror = function () { finish({ ok: false, reason: 'LOAD_ERROR' }); };
      } else {
        el.onloadedmetadata = function () { finish({ ok: true, duration: el.duration }); };
        el.onerror = function () { finish({ ok: false, reason: 'LOAD_ERROR' }); };
        el.preload = 'metadata';
        el.muted = true;
      }
      el.src = url;
    });
  }

  VSD.blobDownload = blobDownload;
  VSD.probeMediaUrl = probeMediaUrl;
})(typeof globalThis !== 'undefined' ? globalThis : this);
