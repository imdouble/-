/* ============================================================
 * iso_shim.js —— ISOLATED world 的最小依赖垫片
 *
 * 为什么要有这个文件：
 *   1. hook 必须在 MAIN world（要拿到页面真实的 fetch），
 *      但 chrome.runtime 只在 ISOLATED world 可用 —— 两边都不能少
 *   2. 360 浏览器（23.1.1253.64 / Chromium 132）有个坑：
 *      两组 content_script 里【同路径】的 js 会被去重，
 *      导致 ISOLATED 组里 src/shared/*.js 全部被跳过，VSD 是空的
 *
 * 所以 ISOLATED 组不再加载 shared/adapters，改由本文件提供
 * 它真正需要的那几个接口（M 常量 / keyOf / slim / 打分 / siteOf）。
 * 文件名与路径都和 MAIN 组不同，绕开 360 的去重。
 *
 * ⚠️ 维护提醒：改 shared/protocol.js / shared/quality.js / shared/model.js 时，
 *    必须同步这里的对应实现。两侧一旦不一致，ISOLATED 侧就会把新字段裁掉 ——
 *    已踩过坑：图文作品的 kind / images 被这里的旧 slim() 丢掉，
 *    结果 SW 和 popup 收到的图文项变成"没有图片的普通视频项"。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});

  /* ---------- 消息常量（与 shared/protocol.js 保持一致） ---------- */
  VSD.M = VSD.M || {
    HELLO: 'VSD_HELLO',
    MEDIA_UPSERT: 'VSD_MEDIA_UPSERT',
    MEDIA_REMOVE: 'VSD_MEDIA_REMOVE',
    PING: 'VSD_PING',
    DL_PROGRESS: 'VSD_DL_PROGRESS',
    DL_RESULT: 'VSD_DL_RESULT',
    BLOCKED: 'VSD_BLOCKED',
    DIAG: 'VSD_DIAG',
    GET_STATE: 'VSD_GET_STATE',
    DOWNLOAD: 'VSD_DOWNLOAD',
    DOWNLOAD_BATCH: 'VSD_DOWNLOAD_BATCH',
    OPEN_FOLDER: 'VSD_OPEN_FOLDER',
    SET_SETTINGS: 'VSD_SET_SETTINGS',
    RESCAN: 'VSD_SCAN_NOW',
    PLAY: 'VSD_PLAY',
    EXPORT_DIAG: 'VSD_EXPORT_DIAG',
    SCAN_NOW: 'VSD_SCAN_NOW',
    FALLBACK: 'VSD_DOWNLOAD_FALLBACK',
    ROUTE_CHANGED: 'VSD_ROUTE_CHANGED',
    PROBE_URL: 'VSD_PROBE_URL',
    PROBE_RESULT: 'VSD_PROBE_RESULT',
    SW_BLOB: 'VSD_SW_BLOB',
    API_JSON: 'VSD_API_JSON',
    SCANNED: 'VSD_SCANNED',
    DO_BLOB_DOWNLOAD: 'VSD_DO_BLOB_DOWNLOAD',
    BLOB_PROGRESS: 'VSD_BLOB_PROGRESS',
    BLOB_DONE: 'VSD_BLOB_DONE'
  };

  VSD.SITE = VSD.SITE || {
    DOUYIN: 'douyin', KUAISHOU: 'kuaishou',
    WEIBO: 'weibo', XIAOHONGSU: 'xiaohongshu', ZHIHU: 'zhihu',
    XIGUA: 'xigua', BILIBILI: 'bilibili', TWITTER: 'twitter', TIKTOK: 'tiktok',
    INSTAGRAM: 'instagram',
    GENERIC: 'generic'
  };
  VSD.SITE_LABEL = VSD.SITE_LABEL || {
    douyin: '抖音', kuaishou: '快手', weibo: '微博', xiaohongshu: '小红书',
    zhihu: '知乎', xigua: '西瓜视频', bilibili: '哔哩哔哩', twitter: 'X',
    tiktok: 'TikTok', instagram: 'Instagram', generic: '网页视频'
  };
  VSD.SOURCE_LABEL = VSD.SOURCE_LABEL || {};
  VSD.BRIDGE_EVENT = VSD.BRIDGE_EVENT || '__VSD_BRIDGE__';

  /* ---------- 工具 ---------- */
  var DEBUG = false;
  try {
    DEBUG = !!(chrome && chrome.runtime && chrome.runtime.getManifest &&
      /(^|,)debug(,|$)/.test(String((chrome.runtime.getManifest() || {}).short_name || '')));
  } catch (e) {}

  VSD.util = VSD.util || {
    log: function () { if (DEBUG) console.log.apply(console, arguments); },
    warn: function () { if (DEBUG) console.warn.apply(console, arguments); },
    err: function () { if (DEBUG) console.error.apply(console, arguments); },
    uuid: function () {
      return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    },
    throttle: function (fn, ms) {
      var last = 0, timer = null;
      return function () {
        var now = Date.now(), args = arguments, self = this;
        if (now - last >= ms) { last = now; return fn.apply(self, args); }
        clearTimeout(timer);
        timer = setTimeout(function () { last = Date.now(); fn.apply(self, args); }, ms - (now - last));
      };
    }
  };

  /* ---------- model 最小实现 ---------- */
  VSD.model = VSD.model || {
    /** 同一直链每次签名参数都不同，用 origin+pathname 去重 */
    keyOf: function (url) {
      try {
        var u = new URL(url, root.location ? root.location.href : 'https://x/');
        return u.origin + u.pathname;
      } catch (e) {
        return String(url || '').split('?')[0].split('#')[0];
      }
    },
    /** 取指定档位（越界回退到 bestIndex） */
    variantOf: function (item, index) {
      if (!item || !item.variants || !item.variants.length) return null;
      var i = (index == null || index < 0 || index >= item.variants.length)
        ? item.bestIndex : index;
      return item.variants[i] || null;
    },
    /** 上报前裁剪掉内部字段 */
    slim: function (item) {
      if (!item) return null;
      return {
        id: item.id,
        kind: item.kind || 'video',      // 必须带：图文项的 kind='image'
        site: item.site, videoId: item.videoId,
        title: item.title, author: item.author, cover: item.cover,
        pageUrl: item.pageUrl, duration: item.duration,
        blocked: item.blocked, discoveredAt: item.discoveredAt,
        confidence: item.confidence, bestIndex: item.bestIndex,
        expired: !!item.expired,
        variants: (item.variants || []).map(function (v) {
          return {
            url: v.url, backupUrls: v.backupUrls, quality: v.quality,
            width: v.width, height: v.height, bitrate: v.bitrate,
            hasAudio: v.hasAudio, isDash: v.isDash,
            hasWatermark: v.hasWatermark, source: v.source,
            format: v.format, size: v.size, expiresAt: v.expiresAt,
            isHls: v.isHls, isMSE: v.isMSE, usable: v.usable,
            dashRole: v.dashRole, dashAudioUrl: v.dashAudioUrl
          };
        }),
        // 图文作品：必须带 images，否则 SW/popup 拿到的是空壳
        images: (item.images || []).map(function (im) {
          return {
            url: im.url, backupUrls: im.backupUrls, width: im.width, height: im.height,
            hasWatermark: im.hasWatermark, source: im.source,
            format: im.format, ext: im.ext, size: im.size, expiresAt: im.expiresAt
          };
        })
      };
    }
  };

  /* ---------- 打分（与 shared/quality.js 规则一致） ---------- */
  VSD.quality = VSD.quality || {
    heightOf: function (label, fb) {
      var m = /^(\d{3,4})p$/.exec(String(label || ''));
      if (m) return parseInt(m[1], 10);
      if (/原画|origin/i.test(String(label))) return 2160;
      if (isFinite(fb) && fb > 0) return fb;
      return 0;
    },
    score: function (v) {
      if (!v || v.usable === false) return -Infinity;
      var s = 0;
      s += v.hasAudio === false ? -2000 : 1000;
      s += v.hasWatermark === false ? 400 : (v.hasWatermark === true ? -200 : 0);
      s += VSD.quality.heightOf(v.quality, v.height);
      s += Math.min((v.bitrate || 0) / 10000, 200);
      if (/^douyin\.download_addr/.test(v.source || '')) s += 50;
      if (v.expiresAt && v.expiresAt < Date.now()) return -Infinity;
      return s;
    },
    pickBest: function (variants) {
      if (!variants || !variants.length) return -1;
      var best = -1, bs = -Infinity;
      for (var i = 0; i < variants.length; i++) {
        var sc = VSD.quality.score(variants[i]);
        if (sc > bs) { bs = sc; best = i; }
      }
      return bs === -Infinity ? -1 : best;
    }
  };

  /* ---------- 站点识别 ---------- */
  VSD.registry = VSD.registry || {
    siteOf: function (url) {
      var h = '';
      try {
        h = new URL(url || (root.location && root.location.href) || '').hostname;
      } catch (e) { return 'generic'; }
      if (/(^|\.)(douyin|iesdouyin)\.com$/i.test(h)) return 'douyin';
      if (/(^|\.)tiktok\.com$/i.test(h)) return 'tiktok';
      if (/(^|\.)(kuaishou\.com|kuaishou\.cn|gifshow\.com)$/i.test(h)) return 'kuaishou';
      if (/(^|\.)(weibo\.com|weibo\.cn|sina\.com\.cn)$/i.test(h)) return 'weibo';
      if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/i.test(h)) return 'xiaohongshu';
      if (/(^|\.)(zhihu\.com|zhimg\.com)$/i.test(h)) return 'zhihu';
      if (/(^|\.)(ixigua\.com|toutiao\.com|snssdk\.com)$/i.test(h)) return 'xigua';
      if (/(^|\.)(bilibili\.com|bili\.com|bilivideo\.com|hdslb\.com)$/i.test(h)) return 'bilibili';
      if (/(^|\.)(twitter\.com|x\.com|twimg\.com)$/i.test(h)) return 'twitter';
      return 'generic';
    }
  };

  try {
    console.log('[VSD-ISO] iso_shim 就绪, 模块=' + Object.keys(VSD).sort().join(','));
  } catch (e) {}
})(typeof globalThis !== 'undefined' ? globalThis : this);
