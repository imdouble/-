/* ============================================================
 * zhihu.js —— 知乎适配器（视频回答 / 视频专栏）
 *
 * 主路径：hook /api/v4/videos/<id> 与 /api/v4/zvideos/<id>
 *   play_url / playback_url / video_urls[].url
 * 兜底：__NEXT_DATA__ / __INITIAL_STATE__ 页面内嵌 + <video> DOM
 *
 * 知乎视频直链常在 video-*.zhihucdn.com / vdq*.zhihu.com，
 * 多数需要 Referer，主路被 403 时 SW 会走 blob 兜路。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /\/api\/v4\/videos?\/[\w-]+/i,
    /\/api\/v4\/zvideos?\/[\w-]+/i,
    /\/api\/v4\/answers?\/[\w-]+/i,
    /\/api\/v4\/articles?\/[\w-]+/i,
    /api\.zhihu\.com\/videos/i
  ];
  var HOST_RE = /(zhihucdn|vdq\.zhihu|zhihu\.com)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  function variantsOf(v) {
    var out = [];
    if (!v || typeof v !== 'object') return out;
    var direct = v.play_url || v.playback_url || v.video_url || v.url;
    if (typeof direct === 'string' && /^https?:/i.test(direct)) {
      var d = Model.mkVariant(direct, {
        source: 'zhihu.api', hasAudio: true,
        width: v.width || null, height: v.height || null,
        quality: v.quality || ''
      });
      if (d) out.push(d);
    }
    var list = v.video_urls || v.play_urls || v.urls || [];
    if (Array.isArray(list)) {
      for (var i = 0; i < list.length; i++) {
        var item = list[i];
        var url = typeof item === 'string' ? item : (item && (item.url || item.play_url));
        if (typeof url !== 'string' || !/^https?:/i.test(url)) continue;
        var vv = Model.mkVariant(url, {
          source: 'zhihu.api', hasAudio: true,
          width: item.width || null, height: item.height || null,
          quality: item.quality || item.label || (item.height ? item.height + 'p' : '')
        });
        if (vv) out.push(vv);
      }
    }
    return out;
  }

  /** 从回答/文章对象里找视频（content 里可能嵌 video） */
  function parseEntity(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var video = obj.video || obj.zvideo || (obj.content && obj.content.video);
    var variants = variantsOf(video);
    if (!variants.length && video) {
      var urls = U.findMediaUrls(video, { hostRe: HOST_RE, limit: 10 });
      urls.forEach(function (u) {
        var v = Model.mkVariant(u, { source: 'zhihu.api', hasAudio: true });
        if (v) variants.push(v);
      });
    }
    if (!variants.length) return null;

    var author = '';
    if (obj.author) author = obj.author.name || obj.author.headline || '';
    return Model.mkItem({
      site: 'zhihu',
      videoId: String(obj.id || (video && video.id) || ''),
      title: obj.title || obj.question && obj.question.title || '',
      author: author,
      cover: (video && (video.cover || video.thumbnail)) || '',
      pageUrl: (obj.url || (obj.url_token ? 'https://www.zhihu.com/answer/' + obj.url_token : '')) || '',
      duration: (video && (video.duration || video.length)) || 0,
      variants: variants,
      confidence: 100
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var out = [];
    // 视频详情接口：顶层就是视频对象
    if (/\/videos?\/|\/zvideos?\//i.test(String(url))) {
      var v = json.video || json;
      var variants = variantsOf(v);
      if (!variants.length) {
        U.findMediaUrls(v, { hostRe: HOST_RE, limit: 12 }).forEach(function (u) {
          var vv = Model.mkVariant(u, { source: 'zhihu.api', hasAudio: true });
          if (vv) variants.push(vv);
        });
      }
      if (variants.length) {
        var item = Model.mkItem({
          site: 'zhihu',
          videoId: String(v.id || ''),
          title: v.title || '',
          author: (v.author && (v.author.name || v.author.headline)) || '',
          cover: v.cover || v.thumbnail || '',
          pageUrl: v.url || '',
          duration: v.duration || 0,
          variants: variants, confidence: 100
        });
        if (item) out.push(item);
      }
    }
    // 回答/文章：json 本身就是实体
    if (!out.length) {
      var it = parseEntity(json);
      if (it) out.push(it);
    }
    return out;
  }

  function scanInline() {
    var out = [];
    try {
      ['__NEXT_DATA__', '__INITIAL_STATE__'].forEach(function (k) {
        var el = root.document && root.document.getElementById && root.document.getElementById(k);
        var data = el && el.textContent ? U.safeJson(el.textContent) : root[k];
        if (!data || typeof data !== 'object') return;
        var urls = U.findMediaUrls(data, { hostRe: HOST_RE, limit: 20 });
        if (!urls.length) return;
        var variants = urls.map(function (u) {
          return Model.mkVariant(u, { source: 'zhihu.state', hasAudio: true });
        }).filter(Boolean);
        var item = Model.mkItem({
          site: 'zhihu', videoId: '',
          title: (root.document && root.document.title) || '知乎视频',
          author: '', cover: '',
          pageUrl: (root.location && root.location.href) || '',
          duration: 0, variants: variants, confidence: 55
        });
        if (item) out.push(item);
      });
    } catch (e) { U.err('zhihu.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.zhihu = {
    matchApi: matchApi, parse: parse, parseEntity: parseEntity,
    variantsOf: variantsOf, scan: scan, scanInline: scanInline
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
