/* ============================================================
 * model.js —— 数据模型工厂与纯函数
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Q = VSD.quality || {};
  var WM = VSD.wm || {};

  /* ---------- 媒体类型判定 ---------- */

  var RE_MEDIA = /\.(mp4|webm|m4v|mov|flv|mkv|m3u8)(\?|#|$)/i;
  /**
   * 只认【专有视频 CDN】。
   * 教训：这里之前放进了 alicdn/bdstatic/byteimg/snssdk/`video/tos` 路径这类
   * 宽泛模式 —— 字节跳动的通用资源域（p-pc-webof.bytegoofy.com 之类）上
   * 播放器脚本也走 `video/tos` 路径，结果用户下到了 .js 文件。
   * 无媒体扩展名又不在这些专有域上的 URL，一律不收。
   */
  var RE_CDN = /(douyinvod|kwaicdn|ksyungsl|kwimgs|yximgs|amemv|tiktokv|tiktokcdn|webapp-prime\.tiktok|kscdn|cdninstagram|fbcdn)/i;
  /**
   * 已知 API 短链 / 通用资源域 —— 整个 host 拒，哪怕路径像视频。
   * gdfp.gifshow.com 是快手短链跳转接口，返回 JSON
   * p-pc-webof.bytegoofy.com / byteimg.com 是字节通用资源域，挂着播放器脚本
   * lf-douyin-pc-web.douyinstatic.com 是抖音 web 前端静态资源域，里面有
   *   /obj/douyin-pc-web/uuu_265.mp4 这个性能探针假视频 —— performance 扫描
   *   会把它当成作品抓进来，标题套账号名，排第一，用户点了下到探针文件。
   *   真视频在 *.douyinvod.com，与此域不同，排除不误伤。
   */
  var RE_NOT_MEDIA_HOST = /(?:^|\.)(gdfp\.gifshow\.com|bytegoofy\.com|byteimg\.com|douyinstatic\.com)$/i;
  /**
   * 明确不是视频的扩展名。
   * RE_CDN 里 alicdn/bdstatic/qiniu 是通用 CDN，上面 js/css/图片什么都有，
   * 只靠 host 命中会把网页脚本当视频 —— 用户就下到 _https.js 这种垃圾文件。
   */
  var RE_NOT_MEDIA = /\.(js|mjs|cjs|css|html?|xhtml|json|xml|txt|text|php|asp|aspx|jsp|cgi|png|jpe?g|gif|webp|svg|ico|bmp|avif|heic|woff2?|ttf|eot|otf|mp3|m4a|aac|wav|flac|ogg|opus|pdf|docx?|xlsx?|pptx?|zip|rar|7z|exe|apk)(?:[?#]|$)/i;
  var RE_HLS = /\.m3u8(\?|#|$)/i;

  /** 是不是 blob: / data: 这类拿不到真实地址的伪 URL */
  function isPseudoUrl(url) {
    return /^(blob|data|javascript|about):/i.test(String(url || ''));
  }

  /** 是不是 HLS 分片流（按需求不合并，标记不支持） */
  function isHls(url) {
    return RE_HLS.test(String(url || ''));
  }

  /** 是否值得当媒体直链处理 */
  function looksLikeMedia(url) {
    if (!url || isPseudoUrl(url)) return false;
    var u = String(url);
    if (!/^https?:\/\//i.test(u)) return false;
    var path = u.split('?')[0].split('#')[0];
    if (RE_NOT_MEDIA.test(path)) return false;   // 防误抓网页脚本/图片
    try { if (RE_NOT_MEDIA_HOST.test(new URL(u).hostname)) return false; } catch (e) {}
    return RE_MEDIA.test(u) || RE_CDN.test(u);
  }

  /* ---------- 去重主键 ---------- */

  /**
   * 同一直链每次签名/过期参数都不同，但 origin+pathname 相同 → 用这个去重
   * 解析失败时退化为去掉 query 的原始串
   */
  function keyOf(url) {
    try {
      var u = new URL(url, root.location ? root.location.href : 'https://x/');
      return u.origin + u.pathname;
    } catch (e) {
      return String(url || '').split('?')[0].split('#')[0];
    }
  }

  /* ---------- Variant 工厂 ---------- */

  /**
   * @param {string} url 直链（完整，含签名 query，禁止裁剪）
   * @param {object} opts
   * @returns {object|null} URL 非法返回 null
   */
  function mkVariant(url, opts) {
    opts = opts || {};
    if (!url || isPseudoUrl(url)) return null;
    if (!/^https?:\/\//i.test(url)) return null;
    // 第二道防线：即使从别的入口进来，也绝不放非媒体文件
    if (RE_NOT_MEDIA.test(String(url).split('?')[0].split('#')[0])) return null;
    try { if (RE_NOT_MEDIA_HOST.test(new URL(url).hostname)) return null; } catch (e) {}

    var hls = isHls(url);
    var mse = !!opts.isMSE;
    var hasAudio = opts.hasAudio;
    // 没显式给定时，合并流默认有音轨，HLS/MSE 未知
    if (hasAudio == null) hasAudio = !(hls || mse) ? true : null;

    var wm = opts.hasWatermark;
    if (wm == null) wm = WM.detect ? WM.detect(url) : null;

    var quality = Q.normalize ? Q.normalize(opts.quality, opts.height) : (opts.quality || '默认');

    return {
      url: url,
      backupUrls: Array.isArray(opts.backupUrls) ? opts.backupUrls.slice(0, 5) : [],
      quality: quality,
      width: opts.width || null,
      height: opts.height || null,
      bitrate: opts.bitrate || null,
      frameRate: opts.frameRate || null,
      hasAudio: hasAudio,
      isDash: !!opts.isDash,
      hasWatermark: wm,
      source: opts.source || 'unknown',
      format: (U.extOf && U.extOf(url)) || (hls ? 'm3u8' : 'mp4'),
      size: opts.size || null,
      expiresAt: opts.expiresAt != null ? opts.expiresAt : (U.parseExpiry ? U.parseExpiry(url) : null),
      isHls: hls,
      isMSE: mse,
      // DASH 分流角色（B站）：video 轨带 dashAudioUrl，下载时 SW 合流
      dashRole: opts.dashRole || '',
      dashAudioUrl: opts.dashAudioUrl || '',
      // HLS 需要分片合并（明确不做），MSE 拿不到直链 → 都不可用
      usable: !(hls || mse),
      _key: keyOf(url)
    };
  }

  /** 重复主逻辑的提取：检查 host 是否在黑名单 */
  function isNotMediaHost(u) {
    try { return RE_NOT_MEDIA_HOST.test(new URL(u).hostname); } catch (e) { return false; }
  }

  /**
   * 从 url_list 数组建一条 Variant（取第一条为主 URL，其余作备份）
   * 会按 CDN host 偏好排序，把中转地址排后面
   */
  function mkVariantFromList(urlList, opts) {
    if (!Array.isArray(urlList) || !urlList.length) return null;
    opts = opts || {};

    var usable = urlList.filter(function (u) {
      return u && !isPseudoUrl(u) && /^https?:\/\//i.test(u) &&
        !RE_NOT_MEDIA.test(String(u).split('?')[0].split('#')[0]) &&
        !isNotMediaHost(u);
    });
    if (!usable.length) return null;

    // 偏好：直连 VOD 域名优先；api.amemv.com/aweme/v1/play/ 是中转（302），排最后
    usable.sort(function (a, b) {
      return prefScore(b) - prefScore(a);
    });

    function prefScore(u) {
      var s = 0;
      if (/douyinvod|video\/tos|kwaicdn|ixigua/i.test(u)) s += 10;
      if (/api\.amemv\.com\/aweme\/v1\/play\//i.test(u)) s -= 10;
      if (WM.detect && WM.detect(u) === false) s += 5;
      if (WM.detect && WM.detect(u) === true) s -= 5;
      return s;
    }

    return mkVariant(usable[0], Object.assign({}, opts, { backupUrls: usable.slice(1) }));
  }

  /* ---------- Image 工厂（图文作品） ---------- */

  /**
   * @param {string} url 图片直链
   * @param {object} opts
   * @returns {object|null}
   *
   * ⚠️ 与 mkVariant 的关键区别：图片绝不能被 RE_NOT_MEDIA / RE_NOT_MEDIA_HOST 拦。
   * 抖音图床（*.douyinpic.com / *.byteimg.com）命中 host 黑名单，.jpeg/.webp 命中
   * 扩展名黑名单 —— 那两个黑名单是给「视频直链」防误抓网页脚本用的，对图片不适用。
   * 图片 URL 来自 API 的 images[] 数组，本身就是权威图片列表，只校验协议即可。
   */
  function mkImage(url, opts) {
    opts = opts || {};
    if (!url || isPseudoUrl(url)) return null;
    if (!/^https?:\/\//i.test(String(url))) return null;

    var wm = opts.hasWatermark;
    if (wm == null) wm = WM.detect ? WM.detect(url) : null;

    var ext = String(opts.ext || (U.imgExtOf ? U.imgExtOf(url) : '') || 'jpg').toLowerCase();
    if (!/^[a-z0-9]{2,5}$/.test(ext)) ext = 'jpg';

    return {
      url: url,
      backupUrls: Array.isArray(opts.backupUrls) ? opts.backupUrls.slice(0, 5) : [],
      width: opts.width || null,
      height: opts.height || null,
      hasWatermark: wm,
      source: opts.source || 'image',
      format: ext,
      ext: ext,
      size: opts.size || null,
      expiresAt: opts.expiresAt != null ? opts.expiresAt : (U.parseExpiry ? U.parseExpiry(url) : null),
      _key: keyOf(url)
    };
  }

  /**
   * 从 url_list 建一张 Image（取第一条为主 URL，其余作备份）
   * @param {Array<string>} urlList
   * @param {object} opts { lastBest:true 时取最后一条为主（旧版接口 url_list 末位是无水印原图） }
   */
  function mkImageFromList(urlList, opts) {
    opts = opts || {};
    if (!Array.isArray(urlList) || !urlList.length) return null;
    var usable = urlList.filter(function (u) {
      return u && !isPseudoUrl(u) && /^https?:\/\//i.test(String(u));
    });
    if (!usable.length) return null;
    if (opts.lastBest) usable.reverse();
    return mkImage(usable[0], Object.assign({}, opts, { backupUrls: usable.slice(1) }));
  }

  /* ---------- MediaItem 工厂 ---------- */

  /**
   * @param {object} o
   * @returns {object|null} 既没有可用 variant 也没有可用 image 时返回 null
   */
  function mkItem(o) {
    o = o || {};
    var variants = (o.variants || []).filter(Boolean);
    var images = (o.images || []).filter(Boolean);
    if (!variants.length && !images.length) return null;

    var kind = o.kind || ((images.length && !variants.length) ? 'image' : 'video');

    var id = o.site + ':' + (o.videoId || (variants[0] && variants[0]._key) ||
      (images[0] && images[0]._key) || U.uuid());

    var item = {
      id: id,
      kind: kind,
      site: o.site || 'generic',
      videoId: o.videoId || '',
      title: (o.title || '').toString().trim(),
      author: (o.author || '').toString().trim(),
      cover: o.cover || (images[0] && images[0].url) || '',
      pageUrl: o.pageUrl || '',
      duration: o.duration || 0,
      variants: variants,
      images: images,
      bestIndex: -1,
      discoveredAt: Date.now(),
      confidence: o.confidence || 0,
      blocked: o.blocked || null
    };

    if (kind === 'image') {
      // 图文没有"档位"概念，bestIndex 恒为 0
      item.bestIndex = 0;
      item.expired = false;
      return item;
    }

    item.bestIndex = Q.pickBest ? Q.pickBest(variants) : 0;
    if (item.bestIndex < 0) {
      // 全部不可用（比如只有 HLS）→ 仍保留，让 UI 能提示原因
      item.bestIndex = 0;
      item.expired = true;
    }
    return item;
  }

  /** 取当前选中的档位（越界则回退 bestIndex） */
  function variantOf(item, index) {
    if (!item || !item.variants || !item.variants.length) return null;
    var i = (index == null || index < 0 || index >= item.variants.length)
      ? item.bestIndex
      : index;
    return item.variants[i] || null;
  }

  /** 序列化裁剪：上报给 SW 时去掉内部字段，减小体积 */
  function slim(item) {
    if (!item) return null;
    return {
      id: item.id,
      kind: item.kind || 'video',
      site: item.site,
      videoId: item.videoId,
      title: item.title,
      author: item.author,
      cover: item.cover,
      pageUrl: item.pageUrl,
      duration: item.duration,
      blocked: item.blocked,
      discoveredAt: item.discoveredAt,
      confidence: item.confidence,
      bestIndex: item.bestIndex,
      expired: !!item.expired,
      variants: (item.variants || []).map(function (v) {
        return {
          url: v.url,
          backupUrls: v.backupUrls,
          quality: v.quality,
          width: v.width,
          height: v.height,
          bitrate: v.bitrate,
          hasAudio: v.hasAudio,
          isDash: v.isDash,
          hasWatermark: v.hasWatermark,
          source: v.source,
          format: v.format,
          size: v.size,
          expiresAt: v.expiresAt,
          isHls: v.isHls,
          isMSE: v.isMSE,
          usable: v.usable,
          dashRole: v.dashRole,
          dashAudioUrl: v.dashAudioUrl
        };
      }),
      images: (item.images || []).map(function (im) {
        return {
          url: im.url,
          backupUrls: im.backupUrls,
          width: im.width,
          height: im.height,
          hasWatermark: im.hasWatermark,
          source: im.source,
          format: im.format,
          ext: im.ext,
          size: im.size,
          expiresAt: im.expiresAt
        };
      })
    };
  }

  /**
   * 粘贴链接自动下载：从 items 里挑目标作品。
   * wantId 非空时只认 videoId 等于它的那条（分享链接已解析出作品 id）；
   * 为空才退回"第一条可用的"（旧行为）。
   * @returns {object|null}
   */
  function pickAutoTarget(items, wantId) {
    var list = items || [];
    for (var i = 0; i < list.length; i++) {
      var it = list[i];
      if (!it || it.blocked) continue;
      var usable = (it.kind === 'image')
        ? !!((it.images || []).length)
        : (it.variants || []).some(function (v) { return v && v.usable !== false; });
      if (!usable) continue;
      if (wantId && String(it.videoId || '') !== String(wantId)) continue;
      return it;
    }
    return null;
  }

  VSD.model = {
    isPseudoUrl: isPseudoUrl,
    isHls: isHls,
    looksLikeMedia: looksLikeMedia,
    keyOf: keyOf,
    mkVariant: mkVariant,
    mkVariantFromList: mkVariantFromList,
    mkImage: mkImage,
    mkImageFromList: mkImageFromList,
    mkItem: mkItem,
    variantOf: variantOf,
    pickAutoTarget: pickAutoTarget,
    slim: slim
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
