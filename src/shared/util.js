/* ============================================================
 * util.js —— 通用工具
 * 三种上下文通用：MAIN world / ISOLATED world / Service Worker
 * 通过 globalThis 挂载命名空间，不用 ES Module（MV3 content script 不支持）
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});

  var U = {};

  /* ---------- 节流 / 防抖 ---------- */
  U.throttle = function (fn, wait) {
    var last = 0, timer = null, lastArgs = null;
    return function () {
      lastArgs = arguments;
      var now = Date.now();
      var remain = wait - (now - last);
      if (remain <= 0) {
        if (timer) { clearTimeout(timer); timer = null; }
        last = now;
        fn.apply(null, lastArgs);
      } else if (!timer) {
        timer = setTimeout(function () {
          timer = null;
          last = Date.now();
          fn.apply(null, lastArgs);
        }, remain);
      }
    };
  };

  U.debounce = function (fn, wait) {
    var timer = null;
    return function () {
      var args = arguments;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; fn.apply(null, args); }, wait);
    };
  };

  /* ---------- 字符串 / 格式化 ---------- */
  U.uuid = function () {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  };

  /** 毫秒 → mm:ss 或 hh:mm:ss */
  U.fmtDuration = function (ms) {
    if (!ms || ms <= 0) return '未知';
    var s = Math.round(ms / 1000);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return h > 0 ? h + ':' + pad(m) + ':' + pad(sec) : m + ':' + pad(sec);
  };

  /** 字节 → 人类可读。size 为 0/null 时返回空串（跨源资源拿不到大小是常态） */
  U.fmtSize = function (n) {
    if (!n || n <= 0) return '';
    var units = ['B', 'KB', 'MB', 'GB'];
    var i = Math.floor(Math.log(n) / Math.log(1024));
    i = Math.min(i, units.length - 1);
    return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + units[i];
  };

  /** 剩余有效期 → 人类可读 */
  U.fmtExpire = function (ms) {
    var d = ms - Date.now();
    if (d <= 0) return '已过期';
    var m = Math.floor(d / 60000);
    if (m < 60) return '剩 ' + m + ' 分钟';
    var h = Math.floor(m / 60);
    if (h < 24) return '剩 ' + h + ' 小时';
    return '剩 ' + Math.floor(h / 24) + ' 天';
  };

  /** 日期 → YYYY-MM-DD（本地时区，不用 toISOString 避免 UTC 偏移） */
  U.fmtDate = function (d) {
    d = d || new Date();
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  };

  /** 去除 emoji（设置项，默认不启用） */
  U.stripEmoji = function (s) {
    return String(s == null ? '' : s).replace(
      /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/gu,
      ''
    );
  };

  /**
   * 从分享文案里抠出第一条链接。
   * 输入长这样："0.00 03/30 Dus:/ :5pm U@Y.Mw 享受片刻的安静... https://v.douyin.com/xxx/ 复制此链接，打开Dou音搜索"
   * 兼容没写协议头的 v.douyin.com/xxx（自动补 https://）。
   */
  var RE_URL_IN_TEXT = /https?:\/\/[^\s"'<>，。、！？；：（）【】《》“”‘’]+/i;
  var RE_BARE_SHORT = /((?:v\.|www\.|m\.)?(?:douyin\.com|iesdouyin\.com|kuaishou\.com|kuaishou\.cn|gifshow\.com|weibo\.com|weibo\.cn|xiaohongshu\.com|xhslink\.com|zhihu\.com|ixigua\.com|toutiao\.com|bilibili\.com|b23\.tv|twitter\.com|x\.com|tiktok\.com|vm\.tiktok\.com)\/[^\s"'<>，。、！？；：（）【】《》“”‘’]+)/i;
  U.extractShareUrl = function (text) {
    var s = String(text || '');
    var m = RE_URL_IN_TEXT.exec(s);
    if (m) return m[0].replace(/[),.;!]+$/, '');
    m = RE_BARE_SHORT.exec(s);
    return m ? ('https://' + m[1].replace(/[),.;!]+$/, '')) : '';
  };

  /**
   * 从 URL 取扩展名（不含 query）。
   * ⚠️ 白名单制：只认视频格式。返回 '' 表示"无媒体扩展名"（CDN 直链常态），
   * 调用方应回退到默认 'mp4'，而不是把 .js/.png 之类的当扩展名用
   * （否则会下载出 2026-09-07_标题_默认_https.js 这种垃圾文件）。
   */
  var MEDIA_EXT = /^(mp4|webm|m4v|mov|flv|mkv|m3u8)$/;
  U.extOf = function (url) {
    try {
      var m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(String(url).split('?')[0].split('#')[0]);
      var e = m ? m[1].toLowerCase() : '';
      return MEDIA_EXT.test(e) ? e : '';
    } catch (e2) { return ''; }
  };

  /**
   * 从 URL 取图片扩展名（不含 query）。
   * 同样白名单制，返回 '' 表示"没有可识别的图片扩展名"（抖音图床常见，调用方回退 'jpg'）。
   */
  var IMG_EXT = /^(jpe?g|png|webp|heic|heif|gif|avif|bmp)$/;
  U.imgExtOf = function (url) {
    try {
      var m = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(String(url).split('?')[0].split('#')[0]);
      var e = m ? m[1].toLowerCase() : '';
      if (e === 'jpe') e = 'jpeg';
      return IMG_EXT.test(e) ? e : '';
    } catch (e2) { return ''; }
  };

  /**
   * 这张图是否需要转码成 JPG。
   * 判据用 imgExtOf（和决定输出后缀用的是同一套），保证「需要转 ⇔ 不改后缀就是非 jpg」一致。
   * 只看 path 不看 query：抖音图集的签名覆盖整条路径，把 .webp 改成 .jpg 一定 403，
   * 所以只能靠扩展里转码，不能靠改 URL。
   */
  U.needsJpegConvert = function (url) {
    var e = U.imgExtOf(url);
    return e === 'webp' || e === 'heic' || e === 'heif' || e === 'avif';
  };

  /* ---------- 安全访问 ---------- */
  /** 深度取属性，任一层缺失返回 fallback，永不抛错 */
  U.get = function (obj, path, fallback) {
    try {
      var cur = obj;
      var parts = String(path).split('.');
      for (var i = 0; i < parts.length; i++) {
        if (cur == null) return fallback;
        cur = cur[parts[i]];
      }
      return cur == null ? fallback : cur;
    } catch (e) { return fallback; }
  };

  /** 安全 JSON 解析 */
  U.safeJson = function (s) {
    try { return JSON.parse(s); } catch (e) { return null; }
  };

  /** 日志：统一前缀，带级别。debug 级别受 VSD.config.debug 控制 */
  U.log = function () {
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[VSD]');
    try { console.log.apply(console, args); } catch (e) {}
  };
  U.warn = function () {
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[VSD][warn]');
    try { console.warn.apply(console, args); } catch (e) {}
  };
  U.err = function () {
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[VSD][error]');
    try { console.error.apply(console, args); } catch (e) {}
  };

  /* ---------- URL ---------- */
  /** 从 URL query 里取参数（首参数前没有 &，正则必须兼容） */
  U.queryParam = function (url, key) {
    try {
      var q = String(url).split('?')[1];
      if (!q) return null;
      var m = new RegExp('(?:^|[?&])' + key + '=([^&#]*)').exec(q);
      return m ? decodeURIComponent(m[1]) : null;
    } catch (e) { return null; }
  };

  /**
   * 解析直链有效期（毫秒时间戳）
   * 抖音/快手 CDN 常见 x-expires / expire / expire_at / oss-expires
   * 秒级（10 位）与毫秒级（13 位）都要兼容
   */
  U.parseExpiry = function (url) {
    var keys = ['x-expires', 'expire', 'expire_at', 'oss-expires', 'expires', 'deadline'];
    for (var i = 0; i < keys.length; i++) {
      var v = U.queryParam(url, keys[i]);
      if (!v) continue;
      var n = parseInt(v, 10);
      if (!isFinite(n) || n <= 0) continue;
      // 10 位 = 秒（约至 2286 年），13 位 = 毫秒
      if (n < 1e12) n = n * 1000;
      // 合理性检查：不能早于 2020 年，不能晚于 2100 年
      if (n > 1577808000000 && n < 4102444800000) return n;
    }
    return null;
  };

  U.hostOf = function (url) {
    try { return new URL(url, root.location ? root.location.href : 'https://x/').hostname; }
    catch (e) { return ''; }
  };

  /**
   * 从任意 JSON 里递归挖出疑似媒体直链（各平台适配器的通用兜底）。
   * 字段路径会随平台改版而变，但"直链本身的 URL 特征"稳定 —— 用这个兜底能抗改版。
   * 只收明确的 mp4/webm/m3u8 或带媒体 CDN 特征的 URL，绝不收脚本/图片/页面。
   * @param {*} node 任意 JSON 节点
   * @param {object} opt {limit, depth, hostRe}
   * @returns {string[]} 去重后的 URL 列表
   */
  U.findMediaUrls = function (node, opt) {
    opt = opt || {};
    var limit = opt.limit || 30;
    var maxDepth = opt.depth || 12;   // 8 太浅：抖音/Ins 等深层 JSON 会挖不到直链
    var hostRe = opt.hostRe || null;
    var found = [];
    var seen = {};
    var budget = 6000;   // 节点预算，防止超大 JSON 卡死页面

    function candidate(s) {
      if (typeof s !== 'string' || s.length < 12) return false;
      if (!/^https?:\/\//i.test(s)) return false;
      var path = s.split('?')[0].split('#')[0];
      if (/\.(js|mjs|css|html?|json|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|mp3|m4a|pdf)(?:[?#]|$)/i.test(path)) return false;
      // m4s = B站 DASH 音/视频轨分片，必须算媒体（否则 B站兜底一条都挖不到）
      if (/\.(mp4|webm|m4v|mov|flv|mkv|m3u8|m4s)(?:[?#]|$)/i.test(s)) return !!(hostRe ? hostRe.test(s) : true);
      // 无扩展名时：必须有显式 CDN host 白名单，避免误抓
      return !!(hostRe && hostRe.test(s) && /\/video\//i.test(s));
    }

    function walk(n, depth) {
      if (found.length >= limit || budget <= 0 || depth > maxDepth) return;
      if (!n || typeof n !== 'object') {
        if (candidate(n)) { if (!seen[n]) { seen[n] = 1; found.push(n); } }
        return;
      }
      budget--;
      if (Array.isArray(n)) {
        for (var i = 0; i < n.length && budget > 0; i++) walk(n[i], depth + 1);
        return;
      }
      var keys = Object.keys(n);
      for (var j = 0; j < keys.length && budget > 0; j++) {
        var v = n[keys[j]];
        if (typeof v === 'string') {
          if (candidate(v) && !seen[v]) { seen[v] = 1; found.push(v); }
        } else if (v && typeof v === 'object') {
          walk(v, depth + 1);
        }
      }
    }
    walk(node, 0);
    return found;
  };

  VSD.util = U;
})(typeof globalThis !== 'undefined' ? globalThis : this);
