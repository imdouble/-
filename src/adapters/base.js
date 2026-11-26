/* ============================================================
 * base.js —— 通用兜底层
 * 扫描 performance 资源条目 + DOM video 元素，抓 mp4/webm 直链
 * 不做 m3u8 分片合并，只标记
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.SITE;
  var Model = VSD.model || {};

  /**
   * 当前页面的真实站点。
   * ⚠️ 绝不能一律写 generic：下载器按 item.site 决定走哪条下载链路
   * （Instagram/B站必须走页面上下文 fetch，否则 chrome.downloads 不带 Referer，
   *   CDN 直接返回 403 错误页 —— 用户拿到的就是 1KB 的假 mp4）。
   */
  function pageSite() {
    try {
      if (VSD.registry && VSD.registry.siteOf) {
        return VSD.registry.siteOf((root.location && root.location.href) || '');
      }
    } catch (e) {}
    return M.GENERIC;
  }

  /** performance 条目过滤：扩展名命中 或 CDN host 命中 */
  function isCandidateEntry(name) {
    if (!name || Model.isPseudoUrl(name)) return false;
    if (!/^https?:\/\//i.test(name)) return false;
    return Model.looksLikeMedia(name);
  }

  /** 扫描 performance 里已加载的媒体资源 */
  function scanPerformance() {
    var out = [];
    try {
      if (!root.performance || !root.performance.getEntriesByType) return out;
      var entries = root.performance.getEntriesByType('resource') || [];
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (!isCandidateEntry(e.name)) continue;
        out.push(Model.mkVariant(e.name, {
          source: 'performance',
          // 坑：跨源资源没有 Timing-Allow-Origin 时 transferSize/encodedBodySize 全为 0，
          // 所以绝不能用 size===0 过滤有效条目，这里只当提示值
          size: (e.encodedBodySize || e.decodedBodySize || e.transferSize || 0) || null,
          hasAudio: null
        }));
      }
    } catch (err) { U.err('base.scanPerformance', err); }
    return out.filter(Boolean);
  }

  /** 扫描 DOM 里的 video / source 元素 */
  function scanDom() {
    var out = [];
    try {
      if (!root.document) return out;
      var videos = root.document.querySelectorAll('video') || [];
      for (var i = 0; i < videos.length; i++) {
        var v = videos[i];
        var src = v.currentSrc || v.src || '';

        // MSE 分片流（srcObject）拿不到直链
        if (!src && v.srcObject) {
          out.push(Model.mkVariant('', {
            source: 'dom', isMSE: true, hasAudio: null,
            width: v.videoWidth || null, height: v.videoHeight || null
          }));
          continue;
        }
        if (!src || Model.isPseudoUrl(src)) continue;

        out.push(Model.mkVariant(src, {
          source: 'dom',
          width: v.videoWidth || null,
          height: v.videoHeight || null,
          duration: v.duration || null,
          hasAudio: null
        }));

        // <video> 内的 <source>
        var sources = v.querySelectorAll('source') || [];
        for (var j = 0; j < sources.length; j++) {
          var s = sources[j];
          if (!s.src || Model.isPseudoUrl(s.src)) continue;
          out.push(Model.mkVariant(s.src, {
            source: 'dom',
            isHls: /mpegurl|m3u8/i.test(s.type || '') || Model.isHls(s.src),
            hasAudio: null
          }));
        }
      }
    } catch (err) { U.err('base.scanDom', err); }
    return out.filter(Boolean);
  }

  /**
   * 通用层扫描入口（兜底，合并成单条）
   * @returns {Array} MediaItem[]（所有 video 合并成一条）
   */
  function scan() {
    var variants = scanPerformance().concat(scanDom());
    if (!variants.length) return [];

    // 按 keyOf 去重
    var seen = {}, uniq = [];
    for (var i = 0; i < variants.length; i++) {
      var v = variants[i];
      var k = v._key || (v.url || 'mse:' + i);
      if (seen[k]) continue;
      seen[k] = true;
      uniq.push(v);
    }

    var title = '';
    try { title = (root.document && root.document.title) || ''; } catch (e) {}
    title = String(title).replace(/\s*[-|–—]\s*(抖音|快手).*$/, '').trim() || '网页视频';

    var item = Model.mkItem({
      site: pageSite(),
      videoId: '',
      title: title,
      author: '',
      cover: '',
      pageUrl: (root.location && root.location.href) || '',
      duration: 0,
      variants: uniq,
      confidence: 40
    });

    return item ? [item] : [];
  }

  /**
   * 通用站点（其它网站）专用扫描：每个 <video> 单独成一条，便于逐条下载。
   * 与 scan() 的区别：逐视频拆分，而不是把所有视频压进同一条。
   * 对 <video> 的 src / <source> 信任直链（视频元素本身就是视频，无需再卡扩展名/CDN）。
   * @returns {Array} MediaItem[]
   */
  function scanGeneric() {
    var out = [];
    try {
      if (!root.document) return out;
      var videos = root.document.querySelectorAll('video') || [];

      for (var i = 0; i < videos.length; i++) {
        var v = videos[i];
        var src = v.currentSrc || v.src || '';

        // MSE / srcObject：拿不到直链，跳过（真·流媒体无法抓取，已在别处标记）
        if (!src && v.srcObject) continue;
        if (!src || Model.isPseudoUrl(src)) continue;

        var variants = [];
        variants.push(Model.mkVariant(src, {
          source: 'dom',
          width: v.videoWidth || null,
          height: v.videoHeight || null,
          duration: v.duration || null,
          hasAudio: null
        }));

        var sources = v.querySelectorAll('source') || [];
        for (var j = 0; j < sources.length; j++) {
          var s = sources[j];
          if (!s.src || Model.isPseudoUrl(s.src)) continue;
          variants.push(Model.mkVariant(s.src, {
            source: 'dom',
            isHls: /mpegurl|m3u8/i.test(s.type || '') || Model.isHls(s.src),
            hasAudio: null
          }));
        }
        variants = variants.filter(Boolean);
        if (!variants.length) continue;

        // 去重
        var seen = {}, uniq = [];
        for (var k = 0; k < variants.length; k++) {
          var vk = variants[k]._key;
          if (seen[vk]) continue;
          seen[vk] = true;
          uniq.push(variants[k]);
        }

        var title = '';
        try { title = (root.document && root.document.title) || ''; } catch (e) {}
        title = String(title).replace(/\s*[-|–—]\s*(抖音|快手).*$/, '').trim() || '网页视频';
        if (videos.length > 1) title = title + ' #' + (i + 1);

        // 视频时长：DOM 给的是秒，转毫秒
        var durMs = (v.duration && isFinite(v.duration) && v.duration > 0) ? Math.round(v.duration * 1000) : 0;

        var item = Model.mkItem({
          site: pageSite(),
          videoId: Model.keyOf(src),
          title: title,
          author: '',
          cover: '',
          pageUrl: (root.location && root.location.href) || '',
          duration: durMs,
          variants: uniq,
          confidence: 60
        });
        if (item) out.push(item);
      }

      // 兜底：页面没有 <video> 元素，但 performance 里明确命中媒体直链（极少数情况）
      if (!out.length) {
        var perf = scanPerformance();
        if (perf.length) {
          out.push(Model.mkItem({
            site: pageSite(),
            videoId: '',
            title: '网页视频',
            author: '',
            cover: '',
            pageUrl: (root.location && root.location.href) || '',
            duration: 0,
            variants: perf,
            confidence: 40
          }));
        }
      }
    } catch (err) { U.err('base.scanGeneric', err); }
    return out;
  }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.base = {
    scan: scan,
    scanGeneric: scanGeneric,
    scanPerformance: scanPerformance,
    scanDom: scanDom,
    matchApi: function () { return false; },  // 通用层不监听 API
    parse: function () { return []; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
