/* ============================================================
 * douyin.js —— 抖音适配器
 *
 * 抖音详情页服务端现在直接返回风控 JS（jsvmprt / byted_acrawler），
 * HTML 里没有视频数据，所以「解析页面内嵌 JSON」这条路已失效。
 * 只走：hook fetch/XHR 拦截 API 响应 + 播放器/performance/DOM 兜底。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  /* ---------- 需要监听的接口 ---------- */
  var API_PATTERNS = [
    // 喜欢 / 收藏（v0.2.4 补：列表数据从这里进，之前完全没覆盖 → 下载不了）
    /\/aweme\/v1\/web\/aweme\/favorite\//i,
    /\/aweme\/v1\/web\/aweme\/listcollection\//i,
    /\/aweme\/v1\/web\/aweme\/collect(ion)?\//i,
    /\/aweme\/v1\/web\/aweme\/mix\//i,
    // 作品列表 / 详情 / 相关
    /\/aweme\/v1\/web\/aweme\/detail\//i,
    /\/aweme\/v1\/web\/aweme\/post\//i,
    /\/aweme\/v1\/web\/aweme\/related\//i,
    // 推荐流 / 搜索 / 通用数据接口
    /\/aweme\/v1\/web\/(tab\/)?feed\//i,              // 精选页/推荐流（经典路径）
    /**
     * 推荐流的端点命名抖音改过好几版：module/feed、recommend/feed、feed/v2…
     * 只写 tab/feed 会漏掉一部分，表现就是用户"推荐页有些视频抓不到"
     * （漏掉的那些只能靠 DOM 兜底，而 DOM 同时只有一个 <video>）。
     */
    /\/aweme\/v1\/web\/[^?]*feed/i,
    /\/aweme\/v1\/web\/general\//i,                   // 综合搜索 general 系列
    /\/aweme\/v1\/web\/search\//i,                    // 视频/用户搜索 search 系列
    /\/aweme\/v1\/web\/(jingxuan|discover|chart)\//i, // 精选/发现/榜单页
    /\/aweme\/v1\/web\/[^?]*search/i,                 // 宽兜底：任何 search 端点（改版频繁）
    /\/aweme\/v1\/web\/im\/share\//i,
    /\/aweme\/v1\/web\/[^?]*detail/i,                 // 图文/笔记等其它 detail 端点
    /\/aweme\/v1\/web\/(note|image)\//i,              // 图文专用端点（如存在）
    // 宽兜底：任何 aweme/xxx/list 类接口（收藏/喜欢接口名抖音改版频繁）
    /\/aweme\/v1\/web\/aweme\/[^?]*list/i
  ];

  /**
   * 本次页面是否已经通过 API 拿到过**图集作品**（kind=image）。
   * 只有"已经拿到图集"时才跳过 DOM 兜底，避免重复。
   *
   * ⚠️ 不能用"拿到任意作品"来判断。实测：个人主页 / 弹层页面会命中
   * `/aweme/v1/web/aweme/post/`（作者作品列表）并解析出一大批**视频**项，
   * 但用户正在看的那个图集并不在这个列表里 —— 此时若抑制 DOM 兜底，
   * 就什么都抓不到（这正是 v0.1.9 在个人页弹层上失败的原因）。
   */
  var apiImageSeen = false;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) {
      if (API_PATTERNS[i].test(u)) return true;
    }
    return false;
  }

  /* ---------- DASH 无声流判定 ---------- */

  /**
   * bit_rate 里的可能是 DASH 分流（纯视频，无音轨）—— 下下来没声音。
   * @param {object} br 单个 bit_rate 项
   * @param {Array} allBitRates 同组全部项
   */
  function detectVideoOnlyDash(br, allBitRates) {
    try {
      var url = (br && br.play_addr && br.play_addr.url_list && br.play_addr.url_list[0]) || '';

      // 1) 显式格式标记
      if (br.format === 'dash' || br.play_api_format === 'dash' || br.is_dash === 1) return true;

      // 2) URL query 里的 mime 标记（抖音 DASH 常见 mime_type=video_mp4 / audio_mpeg）
      if (/[?&]mime_type=(video|audio)_/i.test(url)) return true;

      // 3) 路径/参数特征
      if (/\/dash\//i.test(url) || /[?&]dash=1/i.test(url)) return true;

      // 4) 同组存在独立音频轨 → 本条是纯视频分流
      var groupHasAudio = (allBitRates || []).some(function (x) {
        var uu = (x && x.play_addr && x.play_addr.url_list && x.play_addr.url_list[0]) || '';
        return x.format === 'audio' || /[?&]mime_type=audio_/i.test(uu);
      });
      if (groupHasAudio) return true;

      return false;
    } catch (e) {
      return false;
    }
  }

  /* ---------- 图文作品解析 ---------- */

  /** 只接受字符串数组 */
  function strList(v) {
    if (!Array.isArray(v)) return [];
    return v.filter(function (u) { return typeof u === 'string' && u; });
  }

  /** 按点路径取值并断言为字符串数组（任一层缺失返回 []） */
  function digUrlList(obj, path) {
    var cur = obj;
    var parts = String(path).split('.');
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return [];
      cur = cur[parts[i]];
    }
    return strList(cur);
  }

  /**
   * 单个 images[i] 对象 → ImageAsset
   *
   * ⚠️ 水印优先级（真机对比过，别再改回去）：
   *   origin_image / display_image  —— 原图，无水印，最优先
   *   url_list                      —— 实测是 tplv-dy-aweme-images，2160×3240 无水印原图
   *   download_url_list             —— 实测是 tplv-dy-water-v2，1440×2160 **带用户抖音号水印**，
   *                                    之前误标 wm:false 且排在 url_list 前面，
   *                                    导致用户下到的图右下角有 duanShen 水印
   *   owner/user_watermark_image    —— 明确水印版，仅兜底
   *
   * 除了按字段名，还要按 URL 特征二次过滤（tplv-dy-water），因为同一字段里
   * 也可能混着水印版。
   */
  function isWaterUrl(u) {
    return /tplv-dy-water|watermark|\/_water\b/i.test(String(u || ''));
  }

  function pickImage(imgObj) {
    if (!imgObj || typeof imgObj !== 'object') return null;

    // 1) 对象型字段（最干净的原图）
    var objCandidates = [
      { list: digUrlList(imgObj, 'origin_image.url_list'),  source: 'douyin.origin_image' },
      { list: digUrlList(imgObj, 'display_image.url_list'), source: 'douyin.display_image' }
    ];
    for (var i = 0; i < objCandidates.length; i++) {
      var c = objCandidates[i];
      if (!c.list.length) continue;
      var clean = c.list.filter(function (u) { return !isWaterUrl(u); });
      var im = Model.mkImageFromList(clean.length ? clean : c.list, {
        source: c.source,
        hasWatermark: clean.length ? false : true,
        width: imgObj.width || null,
        height: imgObj.height || null
      });
      if (im) return im;
    }

    // 2) 扁平数组字段：无水印的 url_list 必须排在带水印的 download_url_list 之前
    var urlList = strList(imgObj.url_list);
    var dlList = strList(imgObj.download_url_list);
    var urlClean = urlList.filter(function (u) { return !isWaterUrl(u); });
    var urlWater = urlList.filter(function (u) { return isWaterUrl(u); });
    // 旧版接口 url_list 末位才是原图 → 无水印组反序
    urlClean.reverse();
    var flat = urlClean.concat(urlWater).concat(dlList);
    if (flat.length) {
      return Model.mkImageFromList(flat, {
        source: urlClean.length ? 'douyin.image' : 'douyin.image_download',
        hasWatermark: urlClean.length ? false : true,
        width: imgObj.width || null,
        height: imgObj.height || null
      });
    }

    // 3) 明确的水印字段（兜底）
    var wmList = digUrlList(imgObj, 'owner_watermark_image.url_list')
      .concat(digUrlList(imgObj, 'user_watermark_image.url_list'));
    if (wmList.length) {
      return Model.mkImageFromList(wmList, {
        source: 'douyin.owner_watermark',
        hasWatermark: true,
        width: imgObj.width || null,
        height: imgObj.height || null
      });
    }
    return null;
  }

  /** 图文图片数组：新版在 image_post_info.images，旧版在顶层 images */
  function imageArrayOf(a) {
    if (a.image_post_info && Array.isArray(a.image_post_info.images) && a.image_post_info.images.length) {
      return a.image_post_info.images;
    }
    if (Array.isArray(a.images) && a.images.length) return a.images;
    return [];
  }

  /** 图文作品 → MediaItem（kind:'image'），没有可用图片时返回 null */
  function parseImagePost(a) {
    var raw = imageArrayOf(a);
    if (!raw.length) return null;

    var images = [];
    var seen = {};
    for (var i = 0; i < raw.length; i++) {
      var im = pickImage(raw[i]);
      if (!im) continue;
      if (seen[im._key]) continue;      // 同图重复出现（多组 url 指向同资源）时去重
      seen[im._key] = true;
      images.push(im);
    }
    if (!images.length) return null;

    var author = '';
    if (a.author) author = a.author.nickname || a.author.short_id || a.author.uid || '';

    var pageUrl = a.share_url ||
      (a.aweme_id ? 'https://www.douyin.com/note/' + a.aweme_id : '');

    return Model.mkItem({
      kind: 'image',
      site: 'douyin',
      videoId: a.aweme_id || '',
      title: a.desc || a.item_title || '',
      author: author,
      cover: images[0].url,
      pageUrl: pageUrl,
      duration: 0,
      images: images,
      confidence: 100
    });
  }

  /* ---------- 单条 aweme 解析 ---------- */

  function parseAweme(a) {
    if (!a || typeof a !== 'object') return null;

    // 图文作品（aweme_type=68 / 带 image_post_info / 带 images[]）→ 走图片解析
    if (a.image_post_info || (Array.isArray(a.images) && a.images.length)) {
      return parseImagePost(a);
    }

    var video = a.video || {};
    var variants = [];
    var bitRates = Array.isArray(video.bit_rate) ? video.bit_rate : [];

    // 1) download_addr —— 最佳：合并好的无水印 MP4，含音轨
    var v1 = Model.mkVariantFromList(video.download_addr && video.download_addr.url_list, {
      source: 'douyin.download_addr',
      hasWatermark: false,
      hasAudio: true,
      width: video.width || null,
      height: video.height || null,
      quality: '原画'
    });
    if (v1) variants.push(v1);

    // 2) download_suffix_logo_addr —— 无用户水印（可能带尾板 logo）
    var v2 = Model.mkVariantFromList(video.download_suffix_logo_addr && video.download_suffix_logo_addr.url_list, {
      source: 'douyin.logo_addr',
      hasWatermark: false,
      hasAudio: true,
      width: video.width || null,
      height: video.height || null
    });
    if (v2) variants.push(v2);

    // 3) play_addr —— 主播放地址，通常带水印（playwm）
    var paUrls = (video.play_addr && video.play_addr.url_list) || [];
    var v3 = Model.mkVariantFromList(paUrls, {
      source: 'douyin.play_addr',
      hasAudio: true,
      width: video.width || null,
      height: video.height || null
    });
    if (v3) variants.push(v3);

    // 3b) 无水印兜底：精选页/推荐流的接口经常没有 download_addr（无水印字段），
    // 只有 playwm 播放地址。把 /playwm/ 换成 /play/ 是抖音 CDN 的无水印路径，
    // 打分会把这条排到带水印版前面。
    var hasPlaywm = paUrls.some(function (u) { return /\/playwm\//.test(String(u)); });
    if (hasPlaywm) {
      var nowmUrls = paUrls.map(function (u) {
        return String(u).replace('/playwm/', '/play/');
      });
      var v3b = Model.mkVariantFromList(nowmUrls, {
        source: 'douyin.play_nowm',
        hasWatermark: false,
        hasAudio: true,
        width: video.width || null,
        height: video.height || null
      });
      if (v3b) variants.push(v3b);
    }

    // 4) bit_rate 多码率 —— 可能是 DASH 纯视频流
    for (var i = 0; i < bitRates.length; i++) {
      var br = bitRates[i];
      if (!br || !br.play_addr || !br.play_addr.url_list) continue;
      var isDash = detectVideoOnlyDash(br, bitRates);
      var vb = Model.mkVariantFromList(br.play_addr.url_list, {
        source: 'douyin.bit_rate',
        hasAudio: isDash ? false : true,
        isDash: isDash,
        bitrate: br.bitrate || null,
        width: br.width || null,
        height: br.height || null,
        frameRate: br.frame_rate || null,
        quality: br.gear_name || br.quality_type || (br.height ? br.height + 'p' : '')
      });
      if (vb) variants.push(vb);
    }

    if (!variants.length) return null;

    // 时长：抖音 detail 接口是毫秒；个别字段是秒（<100 的只可能是秒）
    var dur = a.duration || video.duration || 0;
    if (dur > 0 && dur < 100) dur = dur * 1000;

    var author = '';
    if (a.author) {
      author = a.author.nickname || a.author.short_id || a.author.uid || '';
    }

    return Model.mkItem({
      site: 'douyin',
      videoId: a.aweme_id || '',
      title: a.desc || a.item_title || '',
      author: author,
      cover: pickCover(video),
      pageUrl: shareUrl(a),
      duration: dur,
      variants: variants,
      confidence: 100
    });
  }

  function pickCover(video) {
    var c = video.origin_cover || video.cover || video.dynamic_cover || video.ai_dynamic_cover;
    if (c && Array.isArray(c.url_list) && c.url_list.length) return c.url_list[0];
    return '';
  }

  function shareUrl(a) {
    if (a.share_url) return a.share_url;
    if (a.aweme_id) return 'https://www.douyin.com/video/' + a.aweme_id;
    return '';
  }

  /* ---------- 响应解析入口 ---------- */

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];

    var list = [];

    // 详情页：data.aweme_detail（单条）
    if (json.aweme_detail) list.push(json.aweme_detail);

    // 列表页 / feed / 相关推荐 / 个人主页
    if (Array.isArray(json.aweme_list)) {
      list = list.concat(json.aweme_list);
    }

    // 搜索结果：data.data[].aweme_info
    if (Array.isArray(json.data)) {
      for (var i = 0; i < json.data.length; i++) {
        if (json.data[i] && json.data[i].aweme_info) list.push(json.data[i].aweme_info);
        else if (json.data[i] && json.data[i].aweme_id) list.push(json.data[i]);
      }
    }

    // 风控 / 未登录
    if (!list.length && json.status_code && json.status_code !== 0) {
      return [{
        id: 'douyin:blocked',
        site: 'douyin',
        videoId: '',
        title: '',
        author: '',
        cover: '',
        pageUrl: '',
        duration: 0,
        variants: [],
        bestIndex: -1,
        discoveredAt: Date.now(),
        confidence: 0,
        blocked: 'status_code=' + json.status_code + (json.status_msg ? ' ' + json.status_msg : '')
      }];
    }

    var items = [];
    for (var k = 0; k < list.length; k++) {
      var it = parseAweme(list[k]);
      if (it) items.push(it);
    }
    // 解析出图集才标记（见 apiImageSeen 注释）；解析不出时 DOM 兜底还有机会
    if (items.some(function (x) { return x && x.kind === 'image'; })) apiImageSeen = true;
    return items;
  }

  /* ---------- 兜底扫描：播放器实例 ---------- */

  /**
   * 抖音用 xgplayer。实例可能挂在全局变量 window.player，
   * 或 DOM 元素上（el.player / el.__vue__）。
   * 命中即返回，拿不到就返回空（performance + DOM 兜底在 base 层）。
   */
  function scanPlayer() {
    var out = [];
    try {
      var candidates = [];
      if (root.player) candidates.push(root.player);
      if (root.__player) candidates.push(root.__player);

      var els = (root.document && root.document.querySelectorAll('.xgplayer, [class*="xgplayer"]')) || [];
      for (var i = 0; i < els.length && candidates.length < 12; i++) {
        var el = els[i];
        if (el.player) candidates.push(el.player);
        if (el.__vue__ && el.__vue__.player) candidates.push(el.__vue__.player);
      }

      for (var j = 0; j < candidates.length; j++) {
        var p = candidates[j];
        var cfg = (p && p.config) || {};
        var url = cfg.downloadUrl || cfg.videoUrl || cfg.url;
        if (!url || typeof url !== 'string' || Model.isPseudoUrl(url)) continue;

        var v = Model.mkVariant(url, {
          source: 'douyin.player',
          hasAudio: true,
          quality: cfg.definition || ''
        });
        if (v) out.push(v);
      }
    } catch (e) { U.err('douyin.scanPlayer', e); }

    if (!out.length) return [];

    var item = Model.mkItem({
      site: 'douyin',
      videoId: '',
      title: (root.document && root.document.title) || '抖音视频',
      author: '',
      cover: '',
      pageUrl: (root.location && root.location.href) || '',
      duration: 0,
      variants: out,
      confidence: 70
    });
    return item ? [item] : [];
  }

  /* ---------- 图集（图文）页兜底扫描 ---------- */

  var RE_IMG_HOST = /(douyinpic\.com|byteimg\.com|pstatp\.com)/i;
  var RE_AVATAR = /(aweme-avatar|avatar)/i;
  var RE_SMALL_DIM = /(?:^|[^\d])(\d{2,3})x(\d{2,3})(?:[^\d]|$)/;
  var GAL_MIN = 250;   // 弹层里大图的判定门槛（px），用来排掉个人页作品网格的封面

  /** 从 /note/<id> 或 ?modal_id=<id> 里抠出作品 id（与 API 版本同 id，便于归并） */
  function noteIdFromUrl() {
    try {
      var href = (root.location && root.location.href) || '';
      var p = (root.location && root.location.pathname) || '';
      var m = /\/note\/(\d+)/.exec(p) || /[?&]modal_id=(\d+)/.exec(href);
      return m ? m[1] : '';
    } catch (e) { return ''; }
  }

  /** 页面上有没有"正在展示的大视频"——有就说明这是视频作品，别把封面当图集抓 */
  function hasPrimaryVideo() {
    try {
      var vids = root.document.querySelectorAll('video') || [];
      for (var i = 0; i < vids.length; i++) {
        var r = vids[i].getBoundingClientRect ? vids[i].getBoundingClientRect() : null;
        if (r && r.width >= GAL_MIN && r.height >= GAL_MIN) return true;
      }
    } catch (e) {}
    return false;
  }

  function imgSrcOf(el) {
    try {
      return el.currentSrc || el.src ||
        (el.getAttribute && (el.getAttribute('data-src') || el.getAttribute('data-origin-src'))) || '';
    } catch (e) { return ''; }
  }

  /**
   * 图集兜底：只在"API 一条都没解析出来"时跑，直接扫页面上正在展示的大图。
   *
   * 为什么不能只认 /note/ ：
   *   实测（用户诊断导出）双击图文常常是在个人主页/喜欢页里点开弹层，
   *   URL 形如 /user/self?...&modal_id=<id>&showTab=like，pathname 根本不是 /note/。
   *   这种页面数据是 SSR 在 HTML 里的，点弹层不再发 XHR，API hook 天然打不到，
   *   只能靠 DOM 兜底。所以判定条件放宽成「/note/ 或 带 modal_id」。
   */
  function scanGallery() {
    var out = [];
    try {
      if (apiImageSeen) return [];            // API 已经拿到图集，别重复
      if (!root.document) return [];

      var href = (root.location && root.location.href) || '';
      var path = (root.location && root.location.pathname) || '';
      if (!/\/note\//.test(path) && !/[?&]modal_id=/.test(href)) return [];
      // 注意：这里**不能**因为"页面上有大视频"就直接 return ——
      // 弹层/信息流页几乎总有视频在播。是否属于视频作品交给下面的选择策略判断。

      var imgs = root.document.querySelectorAll('img') || [];
      var seen = {};
      var pool = [];
      for (var i = 0; i < imgs.length; i++) {
        var el = imgs[i];
        var src = imgSrcOf(el);
        if (!src || !/^https?:\/\//i.test(src)) continue;
        if (!RE_IMG_HOST.test(src)) continue;          // 只认字节图床
        if (RE_AVATAR.test(src)) continue;             // 头像
        var md = RE_SMALL_DIM.exec(src.split('?')[0]);
        if (md && parseInt(md[1], 10) < 200 && parseInt(md[2], 10) < 200) continue;   // 缩略图

        var r = null;
        try { r = el.getBoundingClientRect ? el.getBoundingClientRect() : null; } catch (e2) {}
        var big = !!(r && r.width >= GAL_MIN && r.height >= GAL_MIN);
        var mark = /tplv-dy-aweme-images/.test(src);   // 图集专用变换标记（实测最可靠的特征）
        if (!big && !mark) continue;                   // 网格封面 / emoji 贴图：既不大也没标记 → 排掉

        var im = Model.mkImage(src, {
          source: 'douyin.dom_image',
          hasWatermark: null,
          width: el.naturalWidth || (r ? Math.round(r.width) : null),
          height: el.naturalHeight || (r ? Math.round(r.height) : null)
        });
        if (!im) continue;
        if (seen[im._key]) continue;
        seen[im._key] = true;
        pool.push({ im: im, big: big, mark: mark, order: i });
      }

      // 选择策略，顺序即优先级：
      //   1) 有图集标记的 → 直接用。图集图一定是 tplv-dy-aweme-images；
      //      这条不看"页面上有没有大视频"，因为弹层/信息流页几乎总有视频在播，
      //      用视频来否决会把真正的图集也否决掉。
      //   2) 没有标记但有"屏幕大图"，且页面上确实没有大视频 → 用大图（兜变换标记改名）
      //   3) 有大视频又没图集标记 → 判定是视频作品，不拿封面充数
      var marked = pool.filter(function (x) { return x.mark; });
      var use;
      if (marked.length) {
        use = marked;
      } else if (!hasPrimaryVideo()) {
        use = pool.filter(function (x) { return x.big; });
      } else {
        use = [];
      }
      use.sort(function (a, b) { return a.order - b.order; });
      out = use.map(function (x) { return x.im; }).slice(0, 60);
    } catch (e) { U.err('douyin.scanGallery', e); }
    if (!out.length) return [];

    var title = '';
    try { title = (root.document && root.document.title) || ''; } catch (e) {}
    title = String(title).replace(/\s*[-|–—]\s*抖音.*$/, '').trim() || '抖音图文';

    var item = Model.mkItem({
      kind: 'image',
      site: 'douyin',
      videoId: noteIdFromUrl(),
      title: title,
      author: '',
      cover: out[0].url,
      pageUrl: (root.location && root.location.href) || '',
      duration: 0,
      images: out,
      confidence: 60
    });
    return item ? [item] : [];
  }

  /** 兜底扫描入口（registry.scanPage 会再叠加 base 层） */
  function scan() {
    return scanPlayer().concat(scanGallery());
  }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.douyin = {
    matchApi: matchApi,
    parse: parse,
    parseAweme: parseAweme,
    parseImagePost: parseImagePost,
    pickImage: pickImage,
    scan: scan,
    scanPlayer: scanPlayer,
    scanGallery: scanGallery,
    setApiImageSeen: function (v) { apiImageSeen = !!v; },
    detectVideoOnlyDash: detectVideoOnlyDash
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
