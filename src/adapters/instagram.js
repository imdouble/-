/* ============================================================
 * instagram.js —— Instagram 适配器
 *
 * Instagram web（含 Reels）三条数据来源，全都要接：
 *   1) GraphQL：/graphql/query/、/api/graphql（POST）
 *   2) 页面内嵌 JSON：<script type="application/json" data-sjs>
 *      以及旧版 window.__additionalDataLoaded
 *   3) DOM <video src>：Reels 用的是真实 mp4（不是 blob/MSE），可直接拿
 *
 * 字段（Ins 命名与抖音完全不同，别套用）：
 *   video_url / video_versions[].url   视频直链（多档）
 *   image_versions2.candidates[].url   图片候选（按宽高选最大）
 *   caption.text / edge_media_to_caption.edges[0].node.text   文案
 *   user.username / owner.username     作者
 *   code / shortcode                   短码 → 页面地址
 *
 * CDN：*.cdninstagram.com / *.fbcdn.net（模型层的 RE_CDN 已加）
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Model = VSD.model || {};

  var API_PATTERNS = [
    /instagram\.com\/graphql/i,
    /instagram\.com\/api\/graphql/i,
    /instagram\.com\/api\/v1\/(media|feed|clips)/i,
    /instagram\.com\/api\/v1\/users\/[^/]+\/(info|reels_media)/i
  ];
  var HOST_RE = /(cdninstagram\.com|fbcdn\.net)/i;

  function matchApi(url) {
    if (!url) return false;
    var u = String(url);
    var h = U.hostOf ? U.hostOf(u) : '';
    if (!/instagram\.com$/i.test(h)) return false;
    for (var i = 0; i < API_PATTERNS.length; i++) if (API_PATTERNS[i].test(u)) return true;
    return false;
  }

  /* ---------- 递归收集媒体对象（抗改版：不写死字段路径） ---------- */

  function collectMedia(json) {
    var out = [];
    var seen = {};
    var budget = 8000;

    function keyOfMedia(m) {
      return String(m.pk || m.id || m.code || m.shortcode ||
        (m.video_url ? String(m.video_url).slice(0, 80) : '') ||
        (m.display_url ? String(m.display_url).slice(0, 80) : ''));
    }

    function push(m) {
      var k = keyOfMedia(m);
      if (!k || seen[k]) return;
      seen[k] = 1;
      out.push(m);
    }

    function walk(n, depth) {
      if (!n || typeof n !== 'object' || depth > 20 || budget <= 0) return;
      if (Array.isArray(n)) {
        for (var i = 0; i < n.length && budget > 0; i++) walk(n[i], depth + 1);
        return;
      }
      budget--;

      var hasVideo = (typeof n.video_url === 'string' && /^https?:/i.test(n.video_url)) ||
                     (Array.isArray(n.video_versions) && n.video_versions.length);
      var hasImage = (typeof n.display_url === 'string' && /^https?:/i.test(n.display_url)) ||
                     (n.image_versions2 && Array.isArray(n.image_versions2.candidates) && n.image_versions2.candidates.length);
      if (hasVideo || hasImage) push(n);

      var keys = Object.keys(n);
      for (var j = 0; j < keys.length && budget > 0; j++) {
        var v = n[keys[j]];
        if (v && typeof v === 'object') walk(v, depth + 1);
      }
    }

    walk(json, 0);
    return out;
  }

  function captionOf(m) {
    if (m.caption && typeof m.caption === 'object' && m.caption.text) return String(m.caption.text);
    if (typeof m.caption === 'string') return m.caption;
    var edges = m.edge_media_to_caption && m.edge_media_to_caption.edges;
    if (Array.isArray(edges) && edges[0] && edges[0].node && edges[0].node.text) return String(edges[0].node.text);
    return m.title || '';
  }

  function authorOf(m) {
    if (m.user && (m.user.username || m.user.full_name)) return m.user.username || m.user.full_name;
    if (m.owner && (m.owner.username || m.owner.full_name)) return m.owner.username || m.owner.full_name;
    return '';
  }

  function codeOf(m) {
    return String(m.code || m.shortcode || (m.node && m.node.code) || '');
  }

  /** 单个媒体对象 → MediaItem（视频或图文） */
  function parseMedia(m) {
    if (!m || typeof m !== 'object') return null;
    var code = codeOf(m);
    var title = captionOf(m);
    var author = authorOf(m);

    // ---- 视频 ----
    var variants = [];
    var seenUrl = {};

    function addVideo(url, opt) {
      if (typeof url !== 'string' || !/^https?:/i.test(url) || seenUrl[url]) return;
      seenUrl[url] = 1;
      var v = Model.mkVariant(url, opt || {});
      if (v) variants.push(v);
    }

    if (typeof m.video_url === 'string') {
      addVideo(m.video_url, { source: 'ins.video_url', hasAudio: true, hasWatermark: null });
    }
    if (Array.isArray(m.video_versions)) {
      m.video_versions.forEach(function (v) {
        if (!v || !v.url) return;
        addVideo(v.url, {
          source: 'ins.video_versions',
          hasAudio: true,
          hasWatermark: null,
          width: v.width || null,
          height: v.height || null,
          quality: v.height ? (v.height + 'p') : ''
        });
      });
    }

    if (variants.length) {
      // 选分辨率最高的那档作为封面候选
      var best = variants.slice().sort(function (a, b) {
        return (b.height || 0) - (a.height || 0);
      })[0];
      var cover = m.display_url || (m.image_versions2 && m.image_versions2.candidates &&
        m.image_versions2.candidates[0] && m.image_versions2.candidates[0].url) || '';
      return Model.mkItem({
        site: 'instagram',
        videoId: code || String(m.pk || m.id || ''),
        title: title,
        author: author,
        cover: cover,
        pageUrl: code ? ('https://www.instagram.com/reel/' + code + '/') : '',
        duration: m.video_duration ? Math.round(m.video_duration * 1000) : 0,
        variants: variants,
        confidence: 95
      });
    }

    // ---- 图文 ----
    var imgs = [];
    var cands = (m.image_versions2 && m.image_versions2.candidates) || [];
    if (Array.isArray(cands) && cands.length) {
      // 按面积从大到小（Ins 给多档，第一档常常不是最大）
      cands.slice().sort(function (a, b) {
        return (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0);
      }).forEach(function (c) {
        if (!c || !c.url) return;
        var im = Model.mkImage(c.url, {
          source: 'ins.image_versions2',
          hasWatermark: false,
          width: c.width || null,
          height: c.height || null
        });
        if (im) imgs.push(im);
      });
    } else if (typeof m.display_url === 'string' && /^https?:/i.test(m.display_url)) {
      var im2 = Model.mkImage(m.display_url, { source: 'ins.display_url', hasWatermark: false });
      if (im2) imgs.push(im2);
    }

    // 轮播（sidecar）：carousel_media[] 里每项各自有图/视频
    if (Array.isArray(m.carousel_media) && m.carousel_media.length) {
      m.carousel_media.forEach(function (c) {
        if (!c) return;
        var cc = (c.image_versions2 && c.image_versions2.candidates) || [];
        if (cc.length) {
          var bestC = cc.slice().sort(function (a, b) {
            return (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0);
          })[0];
          if (bestC && bestC.url) {
            var im3 = Model.mkImage(bestC.url, {
              source: 'ins.carousel', hasWatermark: false,
              width: bestC.width || null, height: bestC.height || null
            });
            if (im3) imgs.push(im3);
          }
        }
      });
    }

    if (!imgs.length) return null;
    return Model.mkItem({
      kind: 'image',
      site: 'instagram',
      videoId: code || String(m.pk || m.id || ''),
      title: title,
      author: author,
      cover: imgs[0].url,
      pageUrl: code ? ('https://www.instagram.com/p/' + code + '/') : '',
      duration: 0,
      images: imgs,
      confidence: 95
    });
  }

  function parse(url, json) {
    if (!json || typeof json !== 'object') return [];
    var list = collectMedia(json);
    var out = [];
    list.forEach(function (m) {
      var it = parseMedia(m);
      if (it) out.push(it);
    });
    return out;
  }

  /* ---------- 页面内嵌数据 + DOM 兜底 ---------- */

  function scanInline() {
    var out = [];
    try {
      var doc = root.document;
      if (doc) {
        // 1) <script type="application/json" data-sjs> —— Ins 新版把 SSR 数据塞这里
        var scripts = doc.querySelectorAll('script[type="application/json"]');
        for (var i = 0; i < scripts.length && i < 30; i++) {
          var t = scripts[i].textContent || '';
          if (t.length < 40 || t.indexOf('video_url') < 0 && t.indexOf('video_versions') < 0 && t.indexOf('image_versions2') < 0) continue;
          try {
            var json = JSON.parse(t);
            parse('', json).forEach(function (x) { if (x) out.push(x); });
          } catch (e) {}
        }
      }

      // 2) 旧版全局数据
      if (root.__additionalDataLoaded && typeof root.__additionalDataLoaded === 'object') {
        parse('', root.__additionalDataLoaded).forEach(function (x) { if (x) out.push(x); });
      }

      // 3) DOM <video>：Reels 用真实 mp4，直接可下
      if (doc) {
        var vids = doc.querySelectorAll('video');
        for (var k = 0; k < vids.length && k < 12; k++) {
          var src = vids[k].currentSrc || vids[k].src || '';
          if (!/^https?:/i.test(src)) continue;
          if (out.some(function (x) {
            return (x.variants || []).some(function (v) { return v.url === src; });
          })) continue;
          var v = Model.mkVariant(src, { source: 'ins.dom', hasAudio: true, hasWatermark: null });
          if (!v) continue;
          var code = '';
          try {
            var mm = String(root.location.pathname).match(/^\/(?:reel|reels|p|tv)\/([^\/?#]+)/);
            if (mm) code = mm[1];
          } catch (e) {}
          out.push(Model.mkItem({
            site: 'instagram',
            videoId: code,
            title: (doc.title || '').replace(/\s*[•|]\s*Instagram\s*$/i, '').trim(),
            author: '',
            cover: '',
            pageUrl: (root.location && root.location.href) || '',
            duration: 0,
            variants: [v],
            confidence: 60
          }));
        }
      }
    } catch (e) { U.err('instagram.scanInline', e); }
    return out;
  }

  function scan() { return scanInline(); }

  VSD.adapters = VSD.adapters || {};
  VSD.adapters.instagram = {
    matchApi: matchApi, parse: parse, scan: scan, scanInline: scanInline,
    parseMedia: parseMedia, collectMedia: collectMedia
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
