/* ============================================================
 * xiaohongshu.js —— 小红书适配器
 *
 * 主路径：hook /api/sns/web/v1/feed（POST，页面自己带 x-s 签名，我们只被动读响应）
 *   data.items[].video.media.stream.h264[].master_url
 *   data.items[].video.media.stream.h265[].master_url
 * 兜底：页面内嵌 __INITIAL_STATE__ + <video> DOM
 *
 * 小红书视频多为 h264 无水印直链（sns-video*.xhscdn.com），
 * 少数是图片笔记（note-card），图片走通用图集扫描。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /\/api\/sns\/web\/v1\/feed/i,
    /\/api\/sns\/web\/v1\/note\/[\w-]+/i,
    /\/api\/sns\/web\/v2\/feed/i,
    /edith\.xiaohongshu\.com\/api\/sns/i
  ];
  var HOST_RE = /(xhscdn\.com|xhslink\.com|xiaohongshu\.com)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  /** video.media.stream 的某个编码组 → variants */
  function streamGroup(stream, codec) {
    var out = [];
    if (!Array.isArray(stream)) return out;
    for (var i = 0; i < stream.length; i++) {
      var s = stream[i] || {};
      var url = s.master_url || s.masterUrl || s.url;
      if (typeof url !== 'string' || !/^https?:/i.test(url)) continue;
      var v = Model.mkVariant(url, {
        source: 'xhs.api',
        quality: s.quality || s.gear || codec || '',
        width: s.width || null,
        height: s.height || null,
        bitrate: s.bitrate || null,
        hasAudio: true,
        hasWatermark: false,
        backupUrls: [s.backup_url_1, s.backup_url_2].filter(function (x) { return typeof x === 'string'; })
      });
      if (v) out.push(v);
    }
    return out;
  }

  /** 单条笔记 → MediaItem（视频笔记） */
  function parseNote(item) {
    if (!item || typeof item !== 'object') return null;
    var nc = item.note_card || {};
    var video = nc.video || item.video;
    if (!video) return null;
    var media = video.media || {};
    var stream = media.stream || {};

    var variants = streamGroup(stream.h264, 'h264').concat(streamGroup(stream.h265, 'h265'));
    if (!variants.length) {
      var urls = U.findMediaUrls(media, { hostRe: HOST_RE, limit: 10 });
      urls.forEach(function (u) {
        var v = Model.mkVariant(u, { source: 'xhs.api', hasAudio: true, hasWatermark: false });
        if (v) variants.push(v);
      });
    }
    if (!variants.length) return null;

    var author = '';
    var u = nc.user || item.user || {};
    author = u.nickname || u.nickName || '';
    var id = item.id || nc.note_id || '';
    var cover = '';
    var covers = nc.cover && (nc.cover.url_default || nc.cover.url_pre) || {};
    if (typeof covers === 'string') cover = covers;
    else cover = covers.url || '';

    return Model.mkItem({
      site: 'xiaohongshu',
      videoId: id,
      title: nc.display_title || nc.title || '',
      author: author,
      cover: cover,
      pageUrl: id ? 'https://www.xiaohongshu.com/explore/' + id : '',
      duration: video.duration || 0,
      variants: variants,
      confidence: 100
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var d = json.data || json;
    var items = (d && d.items) || [];
    if (!Array.isArray(items)) items = [];
    // 单条详情：data.note || data.note_detail
    if (d && (d.note || d.note_detail)) items = items.concat([d.note || d.note_detail]).filter(Boolean);
    var out = [];
    for (var i = 0; i < items.length; i++) {
      var it = parseNote(items[i]);
      if (it) out.push(it);
    }
    return out;
  }

  function scanInline() {
    var out = [];
    try {
      var roots = [];
      ['__INITIAL_STATE__', '__INITIAL_DATA__', 'initialState'].forEach(function (k) {
        if (root[k] && typeof root[k] === 'object') roots.push(root[k]);
      });
      roots.forEach(function (r) {
        var urls = U.findMediaUrls(r, { hostRe: HOST_RE, limit: 20 });
        if (!urls.length) return;
        var variants = urls.map(function (u) {
          return Model.mkVariant(u, { source: 'xhs.dom', hasAudio: true, hasWatermark: false });
        }).filter(Boolean);
        var item = Model.mkItem({
          site: 'xiaohongshu', videoId: '',
          title: (root.document && root.document.title) || '小红书视频',
          author: '', cover: '',
          pageUrl: (root.location && root.location.href) || '',
          duration: 0, variants: variants, confidence: 60
        });
        if (item) out.push(item);
      });
    } catch (e) { U.err('xhs.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.xiaohongshu = {
    matchApi: matchApi,
    parse: parse,
    parseNote: parseNote,
    streamGroup: streamGroup,
    scan: scan,
    scanInline: scanInline
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
