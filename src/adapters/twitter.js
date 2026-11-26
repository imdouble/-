/* ============================================================
 * twitter.js —— X / Twitter 适配器
 *
 * 主路径：hook GraphQL 响应（TweetDetail / HomeTimeline / UserTweets）
 *   extended_entities.media[].video_info.variants[]（选 bitrate 最高的 mp4）
 * 兜底：<video> DOM + performance（base 层）
 *
 * X 的视频直链在 video.twimg.com，通常无需 Referer，主路 chrome.downloads 可下。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /\/graphql\/[^\/]+\/(TweetDetail|HomeTimeline|UserTweets|HomeLatestTimeline)/i,
    /\/graphql\//i,
    /api\.twitter\.com\/1\.1\/statuses/i,
    /api\.x\.com\/2\/tweets/i
  ];
  var HOST_RE = /(twimg\.com|twitter\.com|x\.com)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    // graphql 是通用路径，必须限定 X/Twitter 域名，否则抢走快手的 graphql
    if (!/(twitter\.com|x\.com|twimg\.com)/i.test(U.hostOf(u))) return false;
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  /** video_info.variants[] → 单条最优 variant */
  function variantFromInfo(vi) {
    if (!vi || !Array.isArray(vi.variants)) return null;
    var best = null, bestBitrate = -1;
    vi.variants.forEach(function (v) {
      if (!v || v.content_type !== 'video/mp4') return;
      if (typeof v.url !== 'string' || !/^https?:/i.test(v.url)) return;
      var br = v.bitrate || 0;
      if (br > bestBitrate) { bestBitrate = br; best = v; }
    });
    if (!best) {
      // 有些只有 m3u8
      vi.variants.forEach(function (v) {
        if (best || !v) return;
        if (/\.m3u8/i.test(v.url || '') && /^https?:/i.test(v.url || '')) best = v;
      });
    }
    if (!best) return null;
    return Model.mkVariant(best.url, {
      source: 'twitter.api',
      quality: bestBitrate > 0 ? Math.round(bestBitrate / 1000) + 'kbps' : '',
      width: vi.aspect_ratio ? null : null,
      height: null,
      hasAudio: true
    });
  }

  /** 从 tweet 对象里递归找 media（legacies 结构层次较深） */
  function extractMedia(tweet) {
    var out = [];
    if (!tweet || typeof tweet !== 'object') return out;
    var results = tweet.tweet_results || tweet;
    var arr = [];

    function collect(node, depth) {
      if (!node || typeof node !== 'object' || depth > 12 || arr.length > 40) return;
      if (node.__typename === 'Tweet' && (node.legacy || node.core)) {
        arr.push(node);
        return;
      }
      if (node.extended_entities || node.video_info || (node.media && Array.isArray(node.media))) {
        arr.push(node);
      }
      var keys = Object.keys(node);
      for (var i = 0; i < keys.length; i++) {
        var v = node[keys[i]];
        if (v && typeof v === 'object') collect(v, depth + 1);
      }
    }
    collect(results, 0);

    var seen = {};
    arr.forEach(function (t) {
      var legacy = t.legacy || t;
      var ents = legacy.extended_entities || legacy.entities || {};
      var medias = ents.media || (t.media || []);
      (Array.isArray(medias) ? medias : []).forEach(function (m) {
        var vi = m.video_info || (m.extended_entities && m.extended_entities.video_info);
        var v = variantFromInfo(vi);
        if (!v && typeof m.video_info === 'object') {
          U.findMediaUrls(m.video_info, { hostRe: HOST_RE, limit: 4 }).forEach(function (u) {
            var vv = Model.mkVariant(u, { source: 'twitter.api', hasAudio: true });
            if (vv && !vv.isHls) out.push(vv);
          });
          return;
        }
        if (v && !seen[v._key]) { seen[v._key] = 1; out.push(v); }
      });
    });
    return out;
  }

  function parseTweet(tweet) {
    var variants = extractMedia(tweet);
    if (!variants.length) return null;
    var legacy = tweet.legacy || tweet;
    var user = legacy.user || {};
    var id = legacy.id_str || tweet.rest_id || '';
    return Model.mkItem({
      site: 'twitter',
      videoId: id,
      title: legacy.full_text || tweet.note_tweet && tweet.note_tweet.note_tweet_results &&
        tweet.note_tweet.note_tweet_results.result && tweet.note_tweet.note_tweet_results.result.text || '',
      author: user.screen_name || user.name || '',
      cover: (function () {
        var m = (legacy.entities && legacy.entities.media && legacy.entities.media[0]) ||
          (legacy.extended_entities && legacy.extended_entities.media && legacy.extended_entities.media[0]);
        return (m && (m.media_url_https || m.media_url)) || '';
      })(),
      pageUrl: id ? 'https://x.com/i/status/' + id : '',
      duration: 0,
      variants: variants,
      confidence: 100
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var out = [];
    var d = json.data || json;

    // 收集所有明确的 Tweet 节点（GraphQL 的 tweet_results 里 __typename=Tweet）
    var tweets = [];
    function findTweets(node, depth) {
      if (!node || typeof node !== 'object' || depth > 14 || tweets.length > 50) return;
      if ((node.__typename === 'Tweet' || (node.legacy && node.rest_id)) && node.legacy) {
        tweets.push({ node: node, legacy: node.legacy });
        return;
      }
      var keys = Object.keys(node);
      for (var i = 0; i < keys.length; i++) {
        var v = node[keys[i]];
        if (v && typeof v === 'object') findTweets(v, depth + 1);
      }
    }
    findTweets(d, 0);

    // 兜底：顶层就是一条 legacy（老接口 statuses/show）
    if (!tweets.length && d.legacy) tweets.push({ node: d, legacy: d.legacy });
    if (!tweets.length && (d.id_str || d.full_text)) tweets.push({ node: d, legacy: d });

    var seen = {};
    tweets.forEach(function (entry) {
      var variants = extractMedia(entry.node);
      if (!variants.length) return;
      var legacy = entry.legacy || {};
      var user = legacy.user || {};
      var id = legacy.id_str || entry.node.rest_id || '';
      var it = Model.mkItem({
        site: 'twitter',
        videoId: id,
        title: legacy.full_text || '',
        author: user.screen_name || user.name || '',
        cover: (function () {
          var m = (legacy.entities && legacy.entities.media && legacy.entities.media[0]) ||
            (legacy.extended_entities && legacy.extended_entities.media && legacy.extended_entities.media[0]);
          return (m && (m.media_url_https || m.media_url)) || '';
        })(),
        pageUrl: id ? 'https://x.com/i/status/' + id : '',
        duration: 0,
        variants: variants,
        confidence: 100
      });
      var key = it && it.id;
      if (it && key && !seen[key]) { seen[key] = 1; out.push(it); }
    });
    return out;
  }

  /**
   * X 的视频走 MSE（<video src="blob:">），DOM 拿不到直链。
   * 但播放时浏览器会请求 video.twimg.com 的 m3u8/mp4 分片，
   * performance 资源列表里有 URL —— 这是纯 SSR/无 API 场景下唯一的兜底。
   */
  function scanInline() {
    var out = [];
    try {
      var res = (root.performance && root.performance.getEntriesByType)
        ? root.performance.getEntriesByType('resource') : [];
      var urls = [], seen = {};
      for (var i = 0; i < res.length && urls.length < 8; i++) {
        var u = res[i] && res[i].name;
        if (typeof u !== 'string') continue;
        if (!/twimg\.com/i.test(u)) continue;
        if (!/\.(mp4|m3u8)(\?|$)/i.test(u) && !/\/vid\//i.test(u)) continue;
        if (seen[u]) continue;
        seen[u] = 1;
        urls.push(u);
      }
      if (!urls.length) return out;

      var variants = [];
      urls.forEach(function (x) {
        var v = Model.mkVariant(x, { source: 'tw.perf', hasAudio: true, hasWatermark: null });
        if (v) variants.push(v);
      });
      if (!variants.length) return out;

      var title = '';
      try { title = (root.document && root.document.title) || ''; } catch (e) {}
      title = String(title).replace(/\s*\/\s*X\s*$/i, '').trim();
      var m = String((root.location && root.location.pathname) || '').match(/\/status\/(\d+)/);

      var it = Model.mkItem({
        site: 'twitter',
        videoId: m ? m[1] : '',
        title: title,
        author: '',
        cover: '',
        pageUrl: (root.location && root.location.href) || '',
        duration: 0,
        variants: variants,
        confidence: 60
      });
      if (it) out.push(it);
    } catch (e) { U.err('twitter.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.twitter = {
    scanInline: scanInline,
    matchApi: matchApi, parse: parse, parseTweet: parseTweet,
    extractMedia: extractMedia, variantFromInfo: variantFromInfo, scan: scan
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
