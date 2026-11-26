/* ============================================================
 * kuaishou.js —— 快手适配器
 *
 * 主路径：监听 POST /graphql，operationName = visionVideoDetail
 *   - 无水印直链：data.visionVideoDetail.photo.photoUrl
 *   - 多码率：photo.manifest.adaptationSet[].representation[].url
 *
 * ⚠️ mainPhoto / photo.playUrls 是【直播】字段，用在短视频上会拿到空的或错的 URL，别用。
 *
 * graphql 依赖 did cookie，缺失会返回空数据 + 滑块。
 * 本扩展只被动监听页面自己的响应，从不主动发 POST，所以不会触发风控。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    // graphql 太宽泛：X/Twitter 的 /i/api/graphql/ 也会命中，会被误当快手解析。
    // 排除已知的其它平台域名即可（本地测试站的 graphql 仍按快手处理）。
    var h = U.hostOf(u);
    if (/(twitter\.com|x\.com|twimg\.com|douyin\.com|bilibili\.com|xiaohongshu\.com|zhihu\.com)/i.test(h)) return false;
    if (/graphql/i.test(u)) return true;
    /**
     * 快手 PC 站大量数据走 REST，不是 graphql：
     *   /rest/wd/feed/profile   首页推荐流（用户截图那页）
     *   /rest/wd/photo/info     作品详情
     *   /rest/wd/photo/list     用户作品列表
     *   /rest/wd/search/photo   搜索
     * 之前只匹配 graphql → 这些页面 API 一条都不读，只剩 DOM 兜底抓到一个。
     */
    if (/kuaishou\.com$/i.test(h) && /\/rest\/(wd|n)\//i.test(u)) return true;
    return false;
  }

  /** 从请求体或响应体里取 operationName */
  function getOperationName(requestBody, json) {
    if (requestBody) {
      try {
        var b = typeof requestBody === 'string' ? JSON.parse(requestBody) : requestBody;
        if (b && b.operationName) return b.operationName;
      } catch (e) {}
    }
    if (json && json.data && typeof json.data === 'object') {
      var keys = Object.keys(json.data);
      if (keys.length === 1) return keys[0];
    }
    return '';
  }

  function parsePhoto(p) {
    if (!p || typeof p !== 'object') return null;

    var variants = [];

    // 1) photoUrl —— 合并好的无水印直链（优先）
    var v1 = Model.mkVariant(p.photoUrl, {
      source: 'ks.photoUrl',
      hasWatermark: false,
      hasAudio: true,
      quality: '原画',
      width: p.width || null,
      height: p.height || null
    });
    if (v1) variants.push(v1);

    // 2) manifest 多码率
    var sets = (p.manifest && p.manifest.adaptationSet) || [];
    var hasSeparateAudioSet = sets.some(function (s) {
      return /^audio\//i.test(s.mimeType || '');
    });

    for (var i = 0; i < sets.length; i++) {
      var s = sets[i] || {};
      var mime = s.mimeType || '';
      var reps = s.representation || [];
      if (!reps.length) continue;

      // 只看视频轨（或用 URL 兜底判断，防止 mimeType 缺失）
      var firstUrl = reps[0] && reps[0].url;
      if (!/^video\//i.test(mime) && !/\.(mp4|webm)(\?|$)/i.test(String(firstUrl || ''))) {
        // 音频轨单独存在时跳过（MVP 不做音视频合并）
        if (/^audio\//i.test(mime)) continue;
        if (!/\.(mp4|webm)(\?|$)/i.test(String(firstUrl || ''))) continue;
      }

      for (var j = 0; j < reps.length; j++) {
        var r = reps[j] || {};
        if (!r.url) continue;
        var v = Model.mkVariant(r.url, {
          source: 'ks.manifest',
          width: r.width || null,
          height: r.height || null,
          bitrate: r.bitrate || null,
          frameRate: r.frameRate || null,
          quality: r.qualityType || r.qualityLabel || (r.height ? r.height + 'p' : ''),
          // 存在独立音频 adaptationSet → 本条是纯视频轨
          hasAudio: hasSeparateAudioSet ? false : true,
          isDash: hasSeparateAudioSet,
          hasWatermark: false,
          backupUrls: Array.isArray(r.backupUrl) ? r.backupUrl.slice(0, 3) : []
        });
        if (v) variants.push(v);
      }
    }

    if (!variants.length) return null;

    // 时长：快手多为毫秒
    var dur = p.duration || p.realDuration || 0;
    if (dur > 0 && dur < 100) dur = dur * 1000;

    var author = '';
    if (p.author && typeof p.author === 'object') author = p.author.name || p.author.userName || '';
    if (!author) author = p.userName || p.ownerName || '';

    var cover = p.coverUrl || '';
    if (!cover && Array.isArray(p.coverUrls) && p.coverUrls.length) {
      cover = p.coverUrls[0].url || p.coverUrls[0] || '';
    }

    return Model.mkItem({
      site: 'kuaishou',
      videoId: p.id || p.photoId || '',
      title: p.caption || p.description || '',
      author: author,
      cover: cover,
      pageUrl: (root.location && root.location.href) || '',
      duration: dur,
      variants: variants,
      confidence: 100
    });
  }

  /**
   * 从各种响应结构里收集 photo 列表项。
   * 快手 REST / graphql 的列表容器命名不统一，见过的：
   *   data.list[].photo        —— 首页推荐流、搜索
   *   data.feeds[].photo       —— 关注流
   *   data.photoList[]         —— 用户作品列表（可能直接是 photo）
   *   data.picList[] / data.items[]
   * 每一项可能是 photo 本身，也可能包一层 {photo, author, tags}。
   */
  function collectPhotos(json) {
    var d = (json && json.data && typeof json.data === 'object' && !Array.isArray(json.data))
      ? json.data : json;
    var out = [];
    if (!d || typeof d !== 'object') return out;

    ['list', 'feeds', 'photoList', 'picList', 'items', 'works'].forEach(function (k) {
      var arr = d[k];
      if (!Array.isArray(arr)) return;
      arr.forEach(function (x) {
        if (!x || typeof x !== 'object') return;
        var p = x.photo || x.photoView || x.work || x;
        if (!p || typeof p !== 'object') return;
        // 必须有播放地址才算作品（过滤广告/用户卡片等）
        if (!p.photoUrl && !(p.manifest && p.manifest.adaptationSet)) return;
        out.push({ photo: p, wrap: x });
      });
    });
    return out;
  }

  function parse(url, json, requestBody) {
    if (!json || typeof json !== 'object') return [];

    // 风控：did 缺失 / 滑块
    if (json.errors && json.errors.length) {
      var msg = (json.errors[0] && (json.errors[0].message || json.errors[0].code)) || '未知';
      return [{
        id: 'kuaishou:blocked',
        site: 'kuaishou', videoId: '', title: '', author: '', cover: '', pageUrl: '',
        duration: 0, variants: [], bestIndex: -1,
        discoveredAt: Date.now(), confidence: 0,
        blocked: 'graphql_error: ' + msg
      }];
    }

    // 1) 详情：graphql visionVideoDetail
    var d = json.data && json.data.visionVideoDetail;
    if (d) {
      // did 缺失时 data 存在但 photo 为空
      if (!d.photo) {
        return [{
          id: 'kuaishou:blocked',
          site: 'kuaishou', videoId: '', title: '', author: '', cover: '', pageUrl: '',
          duration: 0, variants: [], bestIndex: -1,
          discoveredAt: Date.now(), confidence: 0,
          blocked: 'photo_empty: 可能是 did cookie 缺失触发风控，请在页面正常播放一次后重试'
        }];
      }
      var item = parsePhoto(d.photo);
      return item ? [item] : [];
    }

    /**
     * 2) 列表：REST（/rest/wd/feed/*）或非 visionVideoDetail 的 graphql。
     * 之前这里直接 `if (op && op !== 'visionVideoDetail') return []`，
     * 把首页推荐流/搜索/用户主页全挡在外面 → 用户只看到 DOM 兜底的 1 条。
     */
    var photos = collectPhotos(json);
    if (!photos.length) return [];

    var out = [];
    photos.forEach(function (x) {
      var it = parsePhoto(x.photo);
      if (!it) return;
      var w = x.wrap || {};
      if (!it.author && w.author) it.author = w.author.name || w.author.userName || '';
      if (!it.title && w.caption) it.title = w.caption;
      out.push(it);
    });
    return out;
  }

  /* ---------- 兜底：页面内嵌状态 ---------- */

  /**
   * 快手是 Apollo GraphQL，SSR 状态常挂在 window.__APOLLO_STATE__ / window.INIT_STATE。
   * 这属于「不确定能不能拿到」的兜底，所以用受限深度搜索找 photoUrl，
   * 有就用，没有就算（performance + DOM 兜底在 base 层，够用）。
   */
  function scanInline() {
    var out = [];
    try {
      var roots = [];
      ['__APOLLO_STATE__', 'INIT_STATE', 'apolloState', '__INITIAL_STATE__'].forEach(function (k) {
        if (root[k] && typeof root[k] === 'object') roots.push(root[k]);
      });
      if (!roots.length) return [];

      var budget = 3000;   // 节点预算，防止大对象卡死
      var found = {};

      function walk(node, depth) {
        if (depth > 6 || budget <= 0 || !node || typeof node !== 'object') return;
        budget--;
        if (Array.isArray(node)) {
          for (var i = 0; i < node.length && budget > 0; i++) walk(node[i], depth + 1);
          return;
        }
        if (typeof node.photoUrl === 'string' && node.photoUrl && !found[node.photoUrl]) {
          found[node.photoUrl] = node;
          return;   // 找到了就不再往里钻
        }
        var keys = Object.keys(node);
        for (var j = 0; j < keys.length && budget > 0; j++) {
          var v = node[keys[j]];
          if (v && typeof v === 'object') walk(v, depth + 1);
        }
      }

      roots.forEach(function (r) { walk(r, 0); });

      Object.keys(found).forEach(function (u) {
        var item = parsePhoto(found[u]);
        if (item) out.push(item);
      });
    } catch (e) { U.err('kuaishou.scanInline', e); }

    return out;
  }

  function scan() {
    return scanInline();
  }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.kuaishou = {
    matchApi: matchApi,
    parse: parse,
    parsePhoto: parsePhoto,
    scan: scan,
    scanInline: scanInline,
    getOperationName: getOperationName
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
