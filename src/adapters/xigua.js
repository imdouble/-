/* ============================================================
 * xigua.js —— 西瓜视频 / 今日头条适配器（字节系，与抖音同 CDN）
 *
 * 主路径：hook /api/player/videov2、/video/、/article/ 等接口
 *   data.video_list[].main_url / backup_url_1
 * 兜底：页面 SSR 的 window._RENDER_DATA / _SSR_DATA（URL-encoded JSON）+ <video> DOM
 *
 * 字节系 CDN（ixigua.com / tos / snssdk）与抖音一致，
 * 因此介质判定 RE_CDN 已覆盖，无需改 model.js。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /\/api\/player\/videov?2?/i,
    /\/api\/pc\/list\/feed/i,
    /\/api\/v2\/video\/detail/i,
    /ixigua\.com\/video\//i,
    /\/article\/video/i
  ];
  var HOST_RE = /(ixigua|snssdk|byteimg|tos-|amemv|bytecdn|bdxigua)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  function decodeMaybe(s) {
    if (typeof s !== 'string') return s;
    if (/%7B|%5B|%22/.test(s)) {
      try { return decodeURIComponent(s); } catch (e) {}
    }
    return s;
  }

  function parseRenderData(raw) {
    if (!raw) return null;
    var s = decodeMaybe(raw);
    if (typeof s !== 'string') return typeof s === 'object' ? s : null;
    try { return JSON.parse(s); } catch (e) { return U.safeJson(s); }
  }

  /** video_list 里的一条档位 */
  function parseVideoInfo(info) {
    if (!info || typeof info !== 'object') return null;
    var variants = [];
    var vlist = info.video_list || (info.video && info.video.video_list) || [];
    if (!Array.isArray(vlist)) vlist = [];
    for (var i = 0; i < vlist.length; i++) {
      var v = vlist[i] || {};
      var url = v.main_url || v.url || v.play_url;
      if (typeof url !== 'string' || !/^https?:/i.test(url)) continue;
      var backups = [v.backup_url_1, v.backup_url_2].filter(function (x) { return typeof x === 'string'; });
      var vv = Model.mkVariant(url, {
        source: 'xigua.api',
        quality: v.quality || v.label || (v.height ? v.height + 'p' : ''),
        width: v.width || null, height: v.height || null,
        bitrate: v.bitrate || null,
        hasAudio: true,
        backupUrls: backups
      });
      if (vv) variants.push(vv);
    }
    if (!variants.length) {
      U.findMediaUrls(info, { hostRe: HOST_RE, limit: 12 }).forEach(function (u) {
        var vv = Model.mkVariant(u, { source: 'xigua.api', hasAudio: true });
        if (vv) variants.push(vv);
      });
    }
    if (!variants.length) return null;

    var author = '';
    if (info.user) author = info.user.name || info.user.screen_name || '';
    return Model.mkItem({
      site: 'xigua',
      videoId: String(info.group_id || info.item_id || info.vid || info.id || ''),
      title: info.title || '',
      author: author,
      cover: info.cover || (info.video && info.video.cover) || '',
      pageUrl: (info.share_url || (info.group_id ? 'https://www.ixigua.com/' + info.group_id : '')) || '',
      duration: info.video_duration || info.duration || 0,
      variants: variants,
      confidence: 100
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var out = [];
    var d = json.data || json;
    var candidates = [d, d.video, d.video_info, d.item];
    if (Array.isArray(d.data)) candidates = candidates.concat(d.data);
    if (Array.isArray(d.list)) candidates = candidates.concat(d.list);
    var seen = {};
    candidates.forEach(function (c) {
      var it = parseVideoInfo(c);
      if (it && !seen[it.id]) { seen[it.id] = 1; out.push(it); }
    });
    return out;
  }

  function scanInline() {
    var out = [];
    try {
      ['_RENDER_DATA', '_SSR_DATA', 'RENDER_DATA'].forEach(function (k) {
        var data = parseRenderData(root[k]);
        if (!data || typeof data !== 'object') return;
        var urls = U.findMediaUrls(data, { hostRe: HOST_RE, limit: 20 });
        if (!urls.length) return;
        var variants = urls.map(function (u) {
          return Model.mkVariant(u, { source: 'xigua.state', hasAudio: true });
        }).filter(Boolean);
        var item = Model.mkItem({
          site: 'xigua', videoId: '',
          title: (root.document && root.document.title) || '西瓜视频',
          author: '', cover: '',
          pageUrl: (root.location && root.location.href) || '',
          duration: 0, variants: variants, confidence: 55
        });
        if (item) out.push(item);
      });
    } catch (e) { U.err('xigua.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.xigua = {
    matchApi: matchApi, parse: parse, parseVideoInfo: parseVideoInfo,
    parseRenderData: parseRenderData, scan: scan, scanInline: scanInline
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
