/* ============================================================
 * tiktok.js —— TikTok 适配器（国际版抖音，与抖音同源）
 *
 * TikTok web 端 API 与抖音 aweme 结构基本一致：
 *   /aweme/v1/web/aweme/detail/  → aweme_detail
 *   /aweme/v1/web/aweme/post/    → aweme_list
 * 直接复用 VSD.adapters.douyin 的 parseAweme / parseImagePost，
 * 只把 site 标签换成 tiktok（下载子目录分开）。
 *
 * ⚠️ 若抖音适配器尚未加载，本适配器降级为简单的字段解析。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /\/aweme\/v1\/web\/aweme\/detail/i,
    /\/aweme\/v1\/web\/aweme\/post/i,
    /\/aweme\/v1\/web\/general\/feed/i,
    /\/aweme\/v1\/web\/feed/i,
    /tiktok\.com\/api\/post/i,
    /**
     * TikTok web 真实接口（与抖音不是一套，之前只按抖音规则写 → 首页推荐流
     * 一条都匹配不上，popup 里只剩 performance 兜底抓到的一个假项，
     * 标题还是页面标题 "TikTok - Make Your Day"）：
     *   /api/recommend/item_list/   首页推荐流
     *   /api/post/item_list/        用户作品列表
     *   /api/item/detail/           作品详情
     *   /api/search/item/full/      搜索
     */
    /\/api\/(recommend|post|item|search|related)\/item/i,
    /\/api\/item\/detail/i,
    /\/api\/(recommend|post|search|related|user)\//i
  ];
  var HOST_RE = /(tiktokcdn|tiktokv|byteimg|musicalcdn|tik\.tok|webapp-prime\.tiktok)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  /**
   * 从视频对象里收集所有可用直链。
   * 抖音是下划线（download_addr.url_list / play_addr.url_list），
   * TikTok 是驼峰（downloadAddr / playAddr，值是字符串或 {UrlList}），
   * 还有多码率 bitrateInfo[].PlayAddr.UrlList。三套都要兼容。
   */
  function pickVideoUrls(video) {
    if (!video || typeof video !== 'object') return [];
    var urls = [];

    function pushOne(v) {
      if (typeof v === 'string' && /^https?:/i.test(v)) urls.push(v);
      else if (v && Array.isArray(v.url_list)) urls = urls.concat(v.url_list);
      else if (v && Array.isArray(v.UrlList)) urls = urls.concat(v.UrlList);
    }

    // 抖音格式
    pushOne(video.download_addr);
    pushOne(video.play_addr);
    // TikTok 驼峰格式
    pushOne(video.downloadAddr);
    pushOne(video.playAddr);
    // 多码率（TikTok 的 bitrateInfo 里通常是无水印源）
    var brs = video.bitrateInfo || video.bit_rate;
    if (Array.isArray(brs)) {
      brs.forEach(function (b) {
        if (b) pushOne(b.PlayAddr || b.play_addr);
      });
    }

    var seen = {}, out = [];
    urls.forEach(function (u) {
      if (typeof u === 'string' && /^https?:/i.test(u) && !seen[u]) { seen[u] = 1; out.push(u); }
    });
    return out;
  }

  /**
   * TikTok 图文（Photo mode）。
   * 字段是驼峰 imagePost.images[].imageURL.urlList，抖音那套（image_post_info
   * + 下划线）解析不出来 —— 推荐流里这类作品之前直接被跳过，也是"有些抓不到"的原因。
   */
  function parseImagePost(a) {
    var ip = a.imagePost || a.image_post_info;
    if (!ip || typeof ip !== 'object') return null;
    var arr = ip.images || ip.imagePostInfo && ip.imagePostInfo.images || [];
    if (!Array.isArray(arr) || !arr.length) return null;

    var imgs = [];
    arr.forEach(function (im) {
      if (!im || typeof im !== 'object') return;
      var urls = [];
      if (im.imageURL && Array.isArray(im.imageURL.urlList)) urls = urls.concat(im.imageURL.urlList);
      if (im.imageURL && Array.isArray(im.imageURL.url_list)) urls = urls.concat(im.imageURL.url_list);
      if (im.display_image && Array.isArray(im.display_image.url_list)) urls = urls.concat(im.display_image.url_list);
      if (typeof im.imageURL === 'string') urls.push(im.imageURL);
      urls = urls.filter(function (u) { return typeof u === 'string' && /^https?:/i.test(u); });
      if (!urls.length) return;
      var mi = Model.mkImage(urls[0], {
        source: 'tiktok.image',
        hasWatermark: false,
        width: im.imageWidth || null,
        height: im.imageHeight || null,
        backupUrls: urls.slice(1)
      });
      if (mi) imgs.push(mi);
    });
    if (!imgs.length) return null;

    var au = a.author || {};
    return Model.mkItem({
      kind: 'image',
      site: 'tiktok',
      videoId: String(a.id || a.aweme_id || ''),
      title: a.desc || a.title || '',
      author: au.nickname || au.uniqueId || au.unique_id || '',
      cover: imgs[0].url,
      pageUrl: a.share_url || '',
      duration: 0,
      images: imgs,
      confidence: 95
    });
  }

  /** 复用抖音解析，再把 site/videoId 归一到 tiktok */
  function reuse(a) {
    if (!a || typeof a !== 'object') return null;

    // TikTok 图文优先（抖音解析器认不出驼峰 imagePost）
    if (a.imagePost || a.image_post_info) {
      var ipItem = parseImagePost(a);
      if (ipItem) return ipItem;
    }

    var dy = VSD.adapters && VSD.adapters.douyin;
    var it = null;
    if (dy && dy.parseAweme) it = dy.parseAweme(a);
    if (it) { it.site = 'tiktok'; return it; }

    // 降级：抖音适配器解析不出（TikTok 驼峰字段）时的最小解析
    var video = (a && a.video) || {};
    var variants = [];
    var urls = pickVideoUrls(video);
    if (!urls.length) urls = U.findMediaUrls(video, { hostRe: HOST_RE, limit: 8 });
    urls.forEach(function (u) {
      var v = Model.mkVariant(u, { source: 'tiktok.api', hasAudio: true, hasWatermark: null });
      if (v) variants.push(v);
    });
    if (!variants.length) return null;
    var author = a.author || {};
    return Model.mkItem({
      site: 'tiktok',
      videoId: String(a.aweme_id || a.id || ''),
      title: a.desc || a.title || '',
      author: author.nickname || author.uniqueId || author.unique_id || '',
      cover: (video.origin_cover && video.origin_cover.url_list && video.origin_cover.url_list[0]) ||
             (video.originCover && video.originCover.url_list && video.originCover.url_list[0]) ||
             video.cover || '',
      pageUrl: a.share_url || (a.author && a.author.uniqueId ? 'https://www.tiktok.com/@' + a.author.uniqueId + '/video/' + (a.id || '') : ''),
      duration: a.duration || (video.duration) || 0,
      variants: variants, confidence: 90
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var list = [];
    // 抖音格式
    if (json.aweme_detail) list.push(json.aweme_detail);
    if (Array.isArray(json.aweme_list)) list = list.concat(json.aweme_list);
    if (Array.isArray(json.data)) {
      json.data.forEach(function (x) {
        if (x && x.aweme_info) list.push(x.aweme_info);
        else if (x && (x.aweme_id || x.id)) list.push(x);
      });
    }
    // TikTok 格式：itemList[]（推荐流/用户作品/搜索）、itemInfo.itemStruct（详情）
    if (Array.isArray(json.itemList)) list = list.concat(json.itemList);
    if (Array.isArray(json.item_list)) list = list.concat(json.item_list);
    if (json.itemInfo && json.itemInfo.itemStruct) list.push(json.itemInfo.itemStruct);

    // 有些接口把条目再包一层 { itemStruct: {...} }，拆开
    list = list.map(function (x) {
      if (x && typeof x === 'object' && x.itemStruct && typeof x.itemStruct === 'object') return x.itemStruct;
      return x;
    });

    var out = [];
    list.forEach(function (a) {
      var it = reuse(a);
      if (it) out.push(it);
    });
    return out;
  }

  /**
   * 页面内嵌数据扫描。
   * TikTok 详情页（/@user/video/<id>）**不发 XHR 拿作品数据**，而是 SSR 直接
   * 把 JSON 塞在 <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"> 里，
   * 所以 fetch/XHR hook 永远抓不到 —— 这就是用户看到"性能条目"假项、
   * 点下载没反应的原因。旧版页面还有 window.SIGI_STATE.ItemModule。
   */
  function scanInline() {
    var out = [];
    var ssrData = null;      // 递归兜底要用，必须提到外层作用域
    try {
      var doc = root.document;
      if (doc) {
        var el = doc.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
        if (el && el.textContent) {
          try {
            var data = JSON.parse(el.textContent);
            ssrData = data;
            var scope = (data && data.__DEFAULT_SCOPE__) || {};
            // 详情页：webapp.video-detail.itemInfo.itemStruct
            Object.keys(scope).forEach(function (k) {
              var s = scope[k];
              if (!s || typeof s !== 'object') return;
              if (s.itemInfo && s.itemInfo.itemStruct) {
                var it = reuse(s.itemInfo.itemStruct);
                if (it) out.push(it);
              }
              if (Array.isArray(s.itemList)) {
                s.itemList.forEach(function (x) {
                  var i2 = reuse(x);
                  if (i2) out.push(i2);
                });
              }
            });
          } catch (e) {}
        }
      }
      // 旧版：window.SIGI_STATE.ItemModule = { id: itemStruct }
      var sigi = root.SIGI_STATE;
      if (sigi && sigi.ItemModule && typeof sigi.ItemModule === 'object') {
        Object.keys(sigi.ItemModule).forEach(function (id) {
          var it = reuse(sigi.ItemModule[id]);
          if (it) out.push(it);
        });
      }

      /**
       * 递归兜底：TikTok 的 SSR 结构改过几次（webapp.video-detail /
       * webapp.reflow.video.detail / itemList 位置都在变），只按固定路径取
       * 容易全空 —— 用户换台电脑就看到"性能条目"兜底项。
       * 这里直接深挖任何带 video.playAddr/downloadAddr 或 imagePost 的对象。
       */
      if (!out.length) {
        var seenId = {};
        (function deep(node, depth) {
          if (!node || typeof node !== 'object' || depth > 18 || out.length > 40) return;
          if (Array.isArray(node)) {
            for (var i = 0; i < node.length; i++) deep(node[i], depth + 1);
            return;
          }
          var vid = node.id || node.aweme_id;
          var hasVideo = node.video && typeof node.video === 'object' &&
            (node.video.playAddr || node.video.downloadAddr || node.video.play_addr || node.video.download_addr);
          var hasPhoto = node.imagePost && node.imagePost.images;
          if (vid && (hasVideo || hasPhoto) && !seenId[vid]) {
            seenId[vid] = 1;
            var it2 = reuse(node);
            if (it2) out.push(it2);
          }
          var ks = Object.keys(node);
          for (var j = 0; j < ks.length; j++) {
            var v = node[ks[j]];
            if (v && typeof v === 'object') deep(v, depth + 1);
          }
        })(ssrData || root.__UNIVERSAL_DATA_FOR_REHYDRATION__ || null, 0);
      }
    } catch (e) { U.err('tiktok.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }   // API hook + SSR 内嵌数据 + base DOM 兜底

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.tiktok = {
    matchApi: matchApi, parse: parse, reuse: reuse, scan: scan,
    scanInline: scanInline, pickVideoUrls: pickVideoUrls
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
