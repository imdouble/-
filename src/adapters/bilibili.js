/* ============================================================
 * bilibili.js —— 哔哩哔哩适配器
 *
 * 主路径：hook /x/player/playurl（页面播放器自己发的请求）
 *   data.durl[].url          —— 合并流（mp4/flv，含音轨，优先）
 *   data.dash.video[] + audio[] —— DASH 分流（无合并流时）
 * 元数据：/x/web-interface/view（bvid/标题/作者/封面）
 * 兜底：window.__playinfo__ / __INITIAL_STATE__ + <video> DOM
 *
 * ⚠️ DASH 分流：video 轨 hasAudio=false，audio 轨 hasAudio=false。
 *    SW 的 downloader 会把同 item 的 video+audio 两档合并下载（见合流逻辑）。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /\/x\/player\/playurl/i,
    /\/x\/player\/v2\/playurl/i,
    /api\.bilibili\.com\/x\/player/i,
    // B站 2023 年后 view 接口改成 wbi 签名版：/x/web-interface/wbi/view
    // 旧的 /x/web-interface/view 仍然存在但前端已不再调用 —— 两个都要覆盖，
    // 否则拿不到标题/作者/封面，popup 里就是"(无标题)"
    /\/x\/web-interface\/(wbi\/)?view/i,
    /\/pgc\/player\/web\/playurl/i
  ];
  /**
   * 媒体域名白名单（只给 findMediaUrls 兜底用）。
   * ⚠️ 绝不能写裸的 `bilibili` 或 `biliapi`：
   *   __INITIAL_STATE__ 里有大量 www.bilibili.com/video/BVxxx 的**页面链接**，
   *   hostRe 一旦命中这些，就会被当成媒体直链抓成假 item（videoId=页面 URL，
   *   popup 里出现一条下不了的项，还会因 URL 含 "video/" 排到真作品前面）。
   */
  var HOST_RE = /(bilivideo|hdslb|\.mcdn\.|\.upos-|mountaintoys|akamaized)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  /**
   * PCDN 节点判定（不返回 ACAO，ISOLATED fetch 必失败）
   */
  function isPcdnUrl(u) {
    return /(?:\.mcdn\.|mcdn\.bilivideo|mountaintoys|:8082|:4483)/i.test(String(u || ''));
  }

  /**
   * CDN 优先级评分（越小越好）。真机实测结论：
   *   0  cn-*-ct-*.bilivideo.com  B站自建地域节点 —— 返回 ACAO，ISOLATED fetch 200
   *   1  其它 *.bilivideo.com     可能带 ACAO
   *   2  upos-*.bilivideo.com     对象存储镜像，实测不返回 ACAO
   *   3  PCDN（mcdn:8082 / mountaintoys:4483）—— 必然 Failed to fetch
   */
  function cdnScore(u) {
    var s = String(u || '');
    if (isPcdnUrl(s)) return 3;
    if (/^https?:\/\/upos-/i.test(s)) return 2;
    if (/\/\/[a-z0-9-]+\.bilivideo\.com/i.test(s)) {
      return /\bc[tn]-[a-z]+-ct-/i.test(s) ? 0 : 1;
    }
    return 1.5;
  }

  /** 把主地址+备份重排成「好节点优先」，返回 {url, backups} */
  function orderByCdn(primary, backups) {
    var all = [primary].concat(backups || []).filter(function (x) {
      return typeof x === 'string' && /^https?:/i.test(x);
    });
    if (!all.length) return { url: primary || '', backups: [] };
    // 去重后按评分稳定排序
    var seen = {};
    var uniq = [];
    all.forEach(function (u) { if (!seen[u]) { seen[u] = 1; uniq.push(u); } });
    uniq.sort(function (a, b) { return cdnScore(a) - cdnScore(b); });
    return { url: uniq[0], backups: uniq.slice(1) };
  }

  /** 把 dash 的 video/audio 轨拼成一条"带合流标记"的 item */
  function parseDash(dash, meta) {
    if (!dash || typeof dash !== 'object') return null;
    var videos = Array.isArray(dash.video) ? dash.video : [];
    var audios = Array.isArray(dash.audio) ? dash.audio : [];
    var variants = [];

    videos.forEach(function (v) {
      var raw = v.baseUrl || v.base_url || (v.backup_url && v.backup_url[0]) || (v.backupUrl && v.backupUrl[0]);
      if (typeof raw !== 'string' || !/^https?:/i.test(raw)) return;
      // B站字段可能是 backupUrl（驼峰）或 backup_url（下划线），两种都收
      var backups = (v.backupUrl || v.backup_url || []).filter(function (x) { return typeof x === 'string' && /^https?:/i.test(x); });
      // 关键：非 PCDN 优先（PCDN 无 CORS 头，ISOLATED fetch 必失败）
      var ordered = orderByCdn(raw, backups);
      variants.push(Model.mkVariant(ordered.url, {
        source: 'bili.dash',
        quality: v.quality + 'p' || '',
        width: v.width || null, height: v.height || null,
        bitrate: v.bandwidth || null,
        hasAudio: false,            // DASH 视频轨无音
        hasWatermark: false,
        backupUrls: ordered.backups,
        // 合流元数据：下载时 SW 会找同 id 的 audio 轨合并
        dashRole: 'video',
        dashAudioUrl: (audios[0] && (audios[0].baseUrl || audios[0].base_url)) || ''
      }));
    });

    // 纯音频轨也给一条（用户可能只要音频；打分会因 hasAudio=false 且无画面排低）
    audios.forEach(function (a) {
      var raw = a.baseUrl || a.base_url || (a.backup_url && a.backup_url[0]) || (a.backupUrl && a.backupUrl[0]);
      if (typeof raw !== 'string' || !/^https?:/i.test(raw)) return;
      // 关键：音频轨也必须带 backupUrls。主 CDN 是 PCDN 时不返回 ACAO，
      // ISOLATED fetch 拿不到字节；备份多为 upos-*.bilivideo.com，能返回 CORS 头。
      var abackups = (a.backupUrl || a.backup_url || []).filter(function (x) { return typeof x === 'string' && /^https?:/i.test(x); });
      var aordered = orderByCdn(raw, abackups);
      variants.push(Model.mkVariant(aordered.url, {
        source: 'bili.dash',
        quality: '音频',
        bitrate: a.bandwidth || null,
        hasAudio: false,
        dashRole: 'audio',
        backupUrls: aordered.backups
      }));
    });

    if (!variants.length) return null;
    return buildItem(variants, meta);
  }

  /**
   * 页面 DOM 兜底元数据。
   * 为什么需要：view(wbi) 和 playurl 是两个独立请求，返回顺序不保证；
   * 若 playurl 先到，lastMeta 还是空的，标题就会是空字符串。
   * DOM 里的标题/UP 主/封面在页面渲染后一定可读，用作双保险。
   */
  function pageMeta() {
    var out = {};
    try {
      var doc = root.document;
      if (!doc) return out;

      // bvid 必须拿到：download 用它生成文件名。拿不到时 downloader 会退化用
      // item.id.split(':')[1] —— 而 item.id 是 "bilibili:https://..." 时
      // 会取到字符串 "https"，文件名变成 xxx_480p_https.mp4（已踩）
      var href = String((root.location && root.location.href) || '');
      var mb = href.match(/\/video\/(BV[0-9A-Za-z]{8,12})/);
      if (mb) out.bvid = mb[1];
      if (!out.bvid) {
        var link = doc.querySelector('a[href*="/video/BV"]');
        if (link) {
          var mb2 = String(link.getAttribute('href') || '').match(/(BV[0-9A-Za-z]{8,12})/);
          if (mb2) out.bvid = mb2[1];
        }
      }

      var t = '';
      var h1 = doc.querySelector('h1.video-title, h1[title], .video-title, h1');
      if (h1) t = h1.getAttribute('title') || h1.textContent || '';
      if (!t) t = doc.title || '';
      t = String(t).replace(/\s*_哔哩哔哩_bilibili\s*$/i, '').trim();
      if (t) out.title = t;

      var up = doc.querySelector('.up-name, .up-info--name, .up-detail-top a, a.up-name');
      var author = up ? String(up.textContent || '').trim() : '';
      if (author) out.author = author;

      var og = doc.querySelector('meta[property="og:image"]');
      if (og) {
        var c = og.getAttribute('content') || '';
        if (/^https?:/i.test(c)) out.cover = c;
      }
    } catch (e) {}
    return out;
  }

  function buildItem(variants, meta) {
    meta = meta || {};
    // 元数据不全时用 DOM 兜底（接口时序不可控）
    if (!meta.title || !meta.author || !meta.cover || !meta.bvid) {
      var pm = pageMeta();
      if (!meta.title) meta.title = pm.title || '';
      if (!meta.author) meta.author = pm.author || '';
      if (!meta.cover) meta.cover = pm.cover || '';
      if (!meta.bvid) meta.bvid = pm.bvid || '';
    }
    return Model.mkItem({
      site: 'bilibili',
      videoId: String(meta.bvid || meta.aid || ''),
      title: meta.title || '',
      author: meta.author || '',
      cover: meta.cover || '',
      pageUrl: meta.bvid ? 'https://www.bilibili.com/video/' + meta.bvid : '',
      duration: meta.duration || 0,
      variants: variants,
      confidence: 100
    });
  }

  /** playurl 响应解析 */
  function parsePlayurl(json, meta) {
    if (!json || typeof json !== 'object') return [];
    var d = json.data || json;
    var out = [];

    // 1) durl —— 合并流，优先
    var durl = d.durl || (d.video && d.video.durl) || [];
    if (Array.isArray(durl) && durl.length) {
      var primary = durl[0];
      var url = primary.url || (primary.backup_url && primary.backup_url[0]);
      if (typeof url === 'string' && /^https?:/i.test(url)) {
        var v = Model.mkVariant(url, {
          source: 'bili.api',
          quality: (d.format && d.format.description) || '原画',
          width: d.video && d.video.width || null,
          height: d.video && d.video.height || null,
          hasAudio: true,
          hasWatermark: false,
          size: primary.size || null,
          backupUrls: (primary.backup_url || []).filter(function (x) { return /^https?:/i.test(x); })
        });
        if (v) {
          var it = buildItem([v], meta);
          if (it) out.push(it);
        }
      }
    }

    // 2) dash —— 分流
    if (!out.length && d.dash) {
      var dashItem = parseDash(d.dash, meta);
      if (dashItem) out.push(dashItem);
    }
    return out;
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var u = String(url);
    var meta = {};

    // view 接口：只记元数据，配合后续 playurl（元数据存模块级）
    if (/\/x\/web-interface\/view/i.test(u)) {
      var d = json.data || json;
      if (d) {
        lastMeta = {
          bvid: d.bvid, aid: d.aid,
          title: d.title,
          author: (d.owner && d.owner.name) || '',
          cover: d.pic || '',
          duration: d.duration || 0
        };
      }
      return [];
    }

    // playurl 接口：meta 从响应里带（有时带 bvid）或上次 view 缓存
    var pd = json.data || json;
    meta = {
      bvid: pd.bvid || lastMeta.bvid,
      aid: pd.aid || lastMeta.aid,
      title: lastMeta.title,
      author: lastMeta.author,
      cover: lastMeta.cover,
      duration: lastMeta.duration || 0
    };
    return parsePlayurl(json, meta);
  }

  var lastMeta = {};

  function scanInline() {
    var out = [];
    try {
      var candidates = [];
      if (root.__playinfo__ && typeof root.__playinfo__ === 'object') candidates.push(root.__playinfo__.data || root.__playinfo__);
      ['__INITIAL_STATE__', '__NEXT_DATA__'].forEach(function (k) {
        if (root[k] && typeof root[k] === 'object') candidates.push(root[k]);
      });
      candidates.forEach(function (d) {
        var items = parsePlayurl(d, lastMeta);
        items.forEach(function (it) { if (it) out.push(it); });
        if (!items.length) {
          var urls = U.findMediaUrls(d, { hostRe: HOST_RE, limit: 20 });
          if (urls.length) {
            var variants = urls.map(function (u2) {
              return Model.mkVariant(u2, { source: 'bili.state', hasAudio: true });
            }).filter(Boolean);
            var it = Model.mkItem({
              site: 'bilibili', videoId: String(lastMeta.bvid || ''),
              title: lastMeta.title || (root.document && root.document.title) || '哔哩哔哩',
              author: lastMeta.author || '', cover: lastMeta.cover || '',
              pageUrl: (root.location && root.location.href) || '',
              duration: lastMeta.duration || 0, variants: variants, confidence: 55
            });
            if (it) out.push(it);
          }
        }
      });
    } catch (e) { U.err('bili.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.bilibili = {
    matchApi: matchApi, parse: parse, parsePlayurl: parsePlayurl,
    parseDash: parseDash, scan: scan, scanInline: scanInline,
    setMeta: function (m) { lastMeta = m || {}; }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
