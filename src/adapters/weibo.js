/* ============================================================
 * weibo.js —— 微博适配器
 *
 * 主路径：hook 页面自身的 statuses/show 等接口，取
 *   page_info.media_info.stream_url_hd / stream_url / mp4_* / playback_list
 * 兜底：页面内嵌 JSON + <video> DOM（base 层再叠一层）
 *
 * 微博视频 CDN（us.sinaimg.cn / vp*.sinaimg.cn / tvax*.sinaimg.cn）直链
 * 带 Referer 校验时，主路 chrome.downloads 能下；失败由 SW 兜路处理。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /ajax\/statuses\/(show|showLongText|userTimeline)/i,
    /statuses\/(show|showLongText|userTimeline|home_timeline)/i,
    /ajax\/statuses\/repost/i,
    /container\/get_index/i,
    /api\/container\/get_index/i
  ];
  var HOST_RE = /(sinaimg\.cn|sina\.com\.cn|weibo\.com|weibocdn)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  /** 从 media_info 里取所有可用直链，按画质优先排序 */
  function streamsOf(mi) {
    var out = [];
    if (!mi || typeof mi !== 'object') return out;

    function add(url, source, quality, wm) {
      var v = Model.mkVariant(url, {
        source: source,
        quality: quality || '',
        hasWatermark: wm != null ? wm : null,
        hasAudio: true,
        width: mi.width || null,
        height: mi.height || null
      });
      if (v) out.push(v);
    }

    // 显式高清字段优先
    var named = [
      ['stream_url_hd', 'weibo.stream_hd', '高清'],
      ['stream_url', 'weibo.stream', '标清'],
      ['mp4_720p_mp4', 'weibo.mp4_720', '720p'],
      ['mp4_hd_url', 'weibo.mp4_hd', '高清'],
      ['mp4_sd_url', 'weibo.mp4_sd', '标清'],
      ['hevc_stream_url_hd', 'weibo.hevc_hd', '高清']
    ];
    for (var i = 0; i < named.length; i++) {
      var u = mi[named[i][0]];
      if (typeof u === 'string' && /^https?:/i.test(u)) add(u, named[i][1], named[i][2]);
    }

    // playback_list（新版）：[{url, quality_desc, bitrate}]
    var pl = mi.playback_list || (mi.media_info && mi.media_info.playback_list) || [];
    if (Array.isArray(pl)) {
      for (var j = 0; j < pl.length; j++) {
        var p = pl[j];
        if (!p) continue;
        var pu = typeof p === 'string' ? p : (p.url || p.playback_url || p.master_url);
        if (typeof pu === 'string' && /^https?:/i.test(pu)) {
          add(pu, 'weibo.playback', (p.quality_desc || p.quality || p.label || ''));
        }
      }
    }
    return out;
  }

  /** 单条微博 → MediaItem */
  function parseStatus(st) {
    if (!st || typeof st !== 'object') return null;
    var pi = st.page_info || st.retweeted_status && st.retweeted_status.page_info;
    if (!pi) return null;
    var mi = pi.media_info || (pi.page_pic && pi.page_pic.media_info);
    if (!mi && pi.object_title) return null;

    var variants = streamsOf(mi);
    if (!variants.length) {
      // 兜底：从 page_info 里递归挖直链
      var urls = U.findMediaUrls(pi, { hostRe: HOST_RE, limit: 12 });
      for (var k = 0; k < urls.length; k++) {
        var v = Model.mkVariant(urls[k], { source: 'weibo.api', hasAudio: true });
        if (v) variants.push(v);
      }
    }
    if (!variants.length) return null;

    var author = '';
    if (st.user) author = st.user.screen_name || st.user.name || '';
    var id = String(st.idstr || st.id || pi.object_id || '');
    var cover = (mi && (mi.page_pic || mi.cover_url)) || (pi.page_pic && pi.page_pic.url) || '';

    return Model.mkItem({
      site: 'weibo',
      videoId: id,
      title: st.text_raw || st.text || pi.object_title || '',
      author: author,
      cover: typeof cover === 'string' ? cover : '',
      pageUrl: id ? 'https://weibo.com/' + (st.user && st.user.idstr ? st.user.idstr + '/' : '') + id : '',
      duration: (mi && (mi.duration || mi.video_duration)) || 0,
      variants: variants,
      confidence: 100
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var list = [];
    // /ajax/statuses/show → 顶层就是 status；home_timeline → statuses[]
    if (json.page_info || json.user) list.push(json);
    if (Array.isArray(json.statuses)) list = list.concat(json.statuses);
    if (json.data) {
      if (json.data.page_info) list.push(json.data);
      if (Array.isArray(json.data.statuses)) list = list.concat(json.data.statuses);
      if (Array.isArray(json.data.list)) list = list.concat(json.data.list);
    }
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var it = parseStatus(list[i]);
      if (it) out.push(it);
    }
    return out;
  }

  /* ---------- 兜底：页面内嵌状态 ---------- */
  function scanInline() {
    var out = [];
    try {
      var roots = [];
      ['__INITIAL_STATE__', '__INITIAL_DATA__', '$renderData', 'INITIAL_STATE'].forEach(function (k) {
        if (root[k] && typeof root[k] === 'object') roots.push(root[k]);
      });
      if (!roots.length) return [];
      var seenItem = {};
      roots.forEach(function (r) {
        var urls = U.findMediaUrls(r, { hostRe: HOST_RE, limit: 20 });
        if (!urls.length) return;
        var variants = urls.map(function (u) {
          return Model.mkVariant(u, { source: 'weibo.state', hasAudio: true });
        }).filter(Boolean);
        if (!variants.length) return;
        var item = Model.mkItem({
          site: 'weibo',
          videoId: '',
          title: (root.document && root.document.title) || '微博视频',
          author: '', cover: '',
          pageUrl: (root.location && root.location.href) || '',
          duration: 0, variants: variants, confidence: 60
        });
        if (item && !seenItem[item.id]) { seenItem[item.id] = 1; out.push(item); }
      });
    } catch (e) { U.err('weibo.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.weibo = {
    matchApi: matchApi,
    parse: parse,
    parseStatus: parseStatus,
    streamsOf: streamsOf,
    scan: scan,
    scanInline: scanInline
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
