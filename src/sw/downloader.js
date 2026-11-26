/* ============================================================
 * downloader.js —— 下载链路（主路 + 兜路）
 *
 * 主路：chrome.downloads.download
 *   坑：不能自定义 Referer（headers 限制为 XHR 允许的头，Referer 是禁用头）
 *   坑：某些 403 会「成功完成」但落一个 0 字节或几 KB 的 HTML 错误页
 *
 * 兜路：发给 content script → MAIN world 里 fetch→blob→a[download]
 *   在页面 origin 下发起，Referer 和 CORS 天然合法
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};

  var inflight = new Map();     // downloadId → rec
  var pendingMeta = new Map();  // downloadId → {site,author,title,quality,id,ext}
  var pendingByUrl = new Map(); // url → 同一份 meta（onDeterminingFilename 可能在拿到 id 前触发）
  var blobInflight = new Map();   // itemId → rec（blob 兜路失败时换下一个候选节点用）
  var MAX_TRIES = 3;

  /* ---------- 文件名 ---------- */
  function buildFilename(item, variant, settings) {
    try {
      var ext = (variant && variant.format) || 'mp4';
      if (ext === 'm3u8') ext = 'mp4';   // m3u8 实际上不会走到这里（usable=false）
      return VSD.filename.build({
        site: item.site,
        author: item.author,
        title: item.title,
        date: U.fmtDate ? U.fmtDate() : '',
        quality: (variant && variant.quality) || '默认',
        id: pickItemId(item),
        ext: ext,
        dirDepth: settings.dirDepth,
        stripEmoji: settings.stripEmoji
      });
    } catch (e) {
      U.err('buildFilename', e);
      return null;
    }
  }

  /* ---------- 图片（图文作品） ---------- */

  var MAX_IMAGES_PER_ITEM = 50;   // 抖音图文上限约 35 张，留点余量

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  /** 多图时文件名带 _01 _02 序号，单图不加 */
  function imageIdPart(item, idx, total) {
    var base = item.videoId || (item.id || '').split(':')[1] || '';
    if (total <= 1) return base;
    return (base ? base + '_' : 'img') + pad2(idx + 1);
  }

  function buildImageFilename(item, img, idx, total, settings, extOverride) {
    try {
      var ext = extOverride || (img && (img.format || img.ext)) || 'jpg';
      return VSD.filename.build({
        site: item.site,
        author: item.author,
        title: item.title,
        date: U.fmtDate ? U.fmtDate() : '',
        quality: (img && img.height) ? (img.height + 'p') : '原图',
        id: imageIdPart(item, idx, total),
        ext: ext,
        dirDepth: settings.dirDepth,
        stripEmoji: settings.stripEmoji
      });
    } catch (e) {
      U.err('buildImageFilename', e);
      return null;
    }
  }

  /* ---------- 图片转 JPEG ---------- */
  /**
   * 抖音图集只给 webp，用户要 jpg。而且签名覆盖整条路径 ——
   * 实测把 URL 里的 .webp 改成 .jpeg 直接 403，URL 换格式这条路走不通，
   * 只能在扩展上下文里转码。
   *
   * 为什么不在页面里转：抖音页面的 CSP 限死了 connect-src，页面里 fetch 图片是
   * Failed to fetch；而扩展上下文（SW/popup）fetch 只要 CDN 给 ACAO 就行 ——
   * douyinpic 返回的是 `access-control-allow-origin: *`，实测能读到字节。
   * 实测 554KB webp → 1.34MB jpeg，OffscreenCanvas 在扩展上下文里可用。
   *
   * SW 里没有 URL.createObjectURL / FileReader，所以走 data URL 下载（实测可行）。
   *
   * 判据用 `U.needsJpegConvert`（= imgExtOf ∈ webp/heic/heif/avif），
   * 和决定输出后缀的 ext 同源，保证「不转 ⇔ 已经是 jpg」不会错配。
   */

  /** 图片格式决策的统计（进诊断 JSON，排查"为什么这张还是 webp"用） */
  var imgStats = { jpegTry: 0, jpegOk: 0, jpegFail: 0, origDirect: 0 };
  var lastJpegErr = '';
  function imgStat(k) { imgStats[k] = (imgStats[k] || 0) + 1; }
  function imgStatsSnapshot() {
    return {
      jpegTry: imgStats.jpegTry,
      jpegOk: imgStats.jpegOk,
      jpegFail: imgStats.jpegFail,
      origDirect: imgStats.origDirect,   // 本来就是 jpg / 或设置选了原始格式
      lastJpegErr: lastJpegErr
    };
  }

  function needsJpeg(url) {
    return VSD.util && VSD.util.needsJpegConvert ? VSD.util.needsJpegConvert(url) : false;
  }

  function bufToBase64(buf) {
    var bytes = new Uint8Array(buf);
    var chunk = 0x8000, s = '';
    for (var i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(s);
  }

  /** @returns {Promise<string|null>} data:image/jpeg;base64,... ；null = 环境不支持 */
  function fetchAsJpeg(url) {
    return fetch(url, { credentials: 'omit' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP_' + res.status);
      return res.blob();
    }).then(function (blob) {
      if (/jpe?g/i.test(blob.type || '')) return blob;
      if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
      return createImageBitmap(blob).then(function (bmp) {
        var cv = new OffscreenCanvas(bmp.width, bmp.height);
        cv.getContext('2d').drawImage(bmp, 0, 0);
        return cv.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
      });
    }).then(function (jpg) {
      if (!jpg) return null;
      return jpg.arrayBuffer().then(function (buf) {
        return 'data:image/jpeg;base64,' + bufToBase64(buf);
      });
    });
  }

  /** 先转 jpg 再下；转换不可用/失败就退回按原格式下（但后缀必须改回去） */
  function jpegDownload(rec) {
    fetchAsJpeg(rec.url).then(function (dataUrl) {
      if (!dataUrl) {
        U.warn('转 jpg 不可用（环境不支持），按原格式下载');
        revertFormat(rec, 'NO_CANVAS');
        return;
      }
      rec.origUrl = rec.url;
      rec.url = dataUrl;
      rec.meta.ext = 'jpg';
      imgStat('jpegOk');
      startChromeDownload(rec);
    }).catch(function (e) {
      U.warn('转 jpg 失败，按原格式下载：' + ((e && e.message) || e));
      revertFormat(rec, (e && e.message) || 'CONVERT_FAILED');
    });
  }

  /**
   * 转码失败 → 退回原格式下载。
   * ⚠️ 必须把文件名后缀一起改回 webp：否则会落下一个「叫 .jpg 但其实是 webp」的
   * 假文件（用户实测遇到过）。
   */
  function revertFormat(rec, reason) {
    imgStat('jpegFail');
    lastJpegErr = String(reason || '').slice(0, 120);
    if (rec.rename && rec.origExt) rec.rename(rec.origExt);
    doDownload(rec);
  }

  /**
   * 下载图文里的单张图片
   * @param {object} opts {tabId, item, imageIndex, settings}
   */
  function startImageDownload(opts) {
    var tabId = opts.tabId;
    var item = opts.item || {};
    var settings = opts.settings || {};
    var images = item.images || [];

    if (!images.length) {
      notify(tabId, { type: M.DL_RESULT, itemId: item.id, ok: false, reason: 'NO_IMAGE', mode: 'sw' });
      return { ok: false, reason: 'NO_IMAGE' };
    }

    var idx = opts.imageIndex;
    if (idx == null || idx < 0 || idx >= images.length) idx = 0;
    var img = images[idx];
    if (!img || !img.url) {
      notify(tabId, { type: M.DL_RESULT, itemId: item.id, ok: false, reason: 'NO_IMAGE_URL', mode: 'sw' });
      return { ok: false, reason: 'NO_IMAGE_URL' };
    }

    var quality = img.height ? (img.height + 'p') : '原图';
    var ext = img.format || img.ext || 'jpg';
    var wantJpeg = !!settings.imgJpeg && needsJpeg(img.url);
    var outExt = wantJpeg ? 'jpg' : ext;
    var meta = {
      site: item.site,
      author: item.author,
      title: item.title,
      quality: quality,
      id: imageIdPart(item, idx, images.length),
      ext: outExt,
      dirDepth: settings.dirDepth,
      stripEmoji: settings.stripEmoji
    };

    var rec = {
      tabId: tabId,
      itemId: item.id,
      site: item.site,
      quality: quality,
      url: img.url,
      filename: buildImageFilename(item, img, idx, images.length, settings, outExt),
      meta: meta,
      queue: (img.backupUrls || []).slice(),
      tries: 0,
      noRescan: !!opts.noRescan,
      // 转码失败要退回原格式时用：把文件名后缀改回去，别落个"假 .jpg"
      origExt: ext,
      rename: function (e) {
        rec.filename = buildImageFilename(item, img, idx, images.length, settings, e);
        if (rec.meta) rec.meta.ext = e;
      }
    };

    if (wantJpeg) { imgStat('jpegTry'); jpegDownload(rec); }   // 抖音图集只有 webp，转成 jpg 再下
    else { imgStat('origDirect'); doDownload(rec); }
    return { ok: true };
  }

  /** 整组图片串行下载（首张立即，之后逐张提交）。
   *  间隔从 600~1100ms 拉长到 1200~2000ms：360 下载管理器同时接十几个任务会卡，
   *  实测用户点"下载全部（17）"后文件迟迟不落盘，多半是并发把它压住了。 */
  function downloadAllImages(tabId, item, settings, noRescan) {
    var n = Math.min(((item && item.images) || []).length, MAX_IMAGES_PER_ITEM);
    if (!n) {
      notify(tabId, { type: M.DL_RESULT, itemId: item && item.id, ok: false, reason: 'NO_IMAGE', mode: 'sw' });
      return { ok: false, reason: 'NO_IMAGE' };
    }
    var i = 0;
    (function next() {
      if (i >= n) return;
      startImageDownload({ tabId: tabId, item: item, imageIndex: i, settings: settings, noRescan: noRescan });
      i++;
      if (i < n) setTimeout(next, 1200 + Math.floor(Math.random() * 800));
    })();
    return { ok: true, total: n };
  }

  /**
   * 取用于文件名的作品 id。
   * 坑：item.id 形如 "bilibili:https://cdn/xxx.m4s" 时，直接 split(':')[1]
   * 会得到字符串 "https"，文件名变成 xxx_480p_https.mp4（真机踩过）。
   * 这里遇到 URL 就提取 BV 号 / 路径末段。
   */
  function pickItemId(item) {
    try {
      if (item && item.videoId) return String(item.videoId);
      var raw = String((item && item.id) || '');
      var rest = raw.indexOf(':') >= 0 ? raw.slice(raw.indexOf(':') + 1) : raw;
      if (/^https?:\/\//i.test(rest)) {
        var m = rest.match(/(BV[0-9A-Za-z]{8,12})/);
        if (m) return m[1];
        var seg = rest.split('?')[0].split('#')[0].split('/').filter(Boolean).pop() || '';
        return seg.replace(/[^\w.-]/g, '').slice(0, 32);
      }
      return rest;
    } catch (e) { return ''; }
  }

  /* ---------- 主路 ---------- */
  function startDownload(opts) {
    var tabId = opts.tabId;
    var item = opts.item;

    // 图文作品：指定 index 下单张，否则整组
    if (item && item.kind === 'image') {
      if (opts.imageIndex != null) return startImageDownload(opts);
      return downloadAllImages(tabId, item, opts.settings || {}, !!opts.noRescan);
    }

    var index = opts.variantIndex;
    var variant = (item.variants || [])[index] || (item.variants || [])[item.bestIndex];
    if (!variant || !variant.url) {
      notify(tabId, { type: M.DL_RESULT, itemId: item.id, ok: false, reason: 'NO_VARIANT', mode: 'sw' });
      return { ok: false, reason: 'NO_VARIANT' };
    }

    var settings = opts.settings || {};
    var filename = buildFilename(item, variant, settings);
    var meta = {
      site: item.site,
      author: item.author,
      title: item.title,
      quality: variant.quality,
      id: pickItemId(item),
      ext: (variant.format === 'm3u8' ? 'mp4' : variant.format) || 'mp4',
      dirDepth: settings.dirDepth,
      stripEmoji: settings.stripEmoji
    };

    // 候选 URL 池：当前档位的备份 + 同清晰度的其它变体（B站多次 playurl
    // 会对同一个文件返回不同 CDN 节点，好节点失败要能自动换）。
    var queue = (variant.backupUrls || []).slice();
    if (variant.dashRole !== 'audio') {
      (item.variants || []).forEach(function (v) {
        if (v === variant || !v || v.dashRole === 'audio' || !v.url) return;
        if (v.quality !== variant.quality) return;   // 只换节点，不降清晰度
        if (queue.indexOf(v.url) < 0) queue.push(v.url);
        (v.backupUrls || []).forEach(function (b) {
          if (typeof b === 'string' && queue.indexOf(b) < 0) queue.push(b);
        });
      });
    }

    var rec = {
      tabId: tabId,
      itemId: item.id,
      site: item.site,
      quality: variant.quality,
      url: variant.url,
      filename: filename,
      meta: meta,
      queue: queue,
      tries: 0,
      noRescan: !!opts.noRescan
    };

    /* DASH（B站）音频候选：同 item 下所有音频轨，每条再带自己的备份地址。
     * 为什么需要多条：B站音频主 CDN 常是 PCDN（*.edge.mountaintoys.cn /
     * mcdn.bilivideo.cn），这类节点经常不返回 ACAO，ISOLATED fetch 拿不到字节；
     * 不同码率的音频走不同节点，备份多为 upos-*.bilivideo.com。
     * 一条失败要能自动换下一条，否则用户只得到无声视频。 */
    if (variant.dashRole === 'video') {
      var cands = [];
      (item.variants || []).forEach(function (v) {
        if (v.dashRole !== 'audio' || !v.url) return;
        if (cands.indexOf(v.url) < 0) cands.push(v.url);
        (v.backupUrls || []).forEach(function (b) {
          if (typeof b === 'string' && cands.indexOf(b) < 0) cands.push(b);
        });
      });
      if (!cands.length && variant.dashAudioUrl && cands.indexOf(variant.dashAudioUrl) < 0) {
        cands.push(variant.dashAudioUrl);
      }
      rec.audioCandidates = cands;
    }

    /* ---------- 合流 / 分流分支 ---------- */
    // DASH（B站）：video.m4s + audio.m4s 是两个独立 fMP4，字节级合流会产出
    // 无法播放的坏文件；mp4box 的 sample 重封装在无真机验证时风险更高。
    // 诚实降级：分别下载两条轨，用户可用播放器/ffmpeg 合并，至少内容拿得到。
    if (variant.dashRole === 'video' &&
        (variant.dashAudioUrl || (rec.audioCandidates && rec.audioCandidates.length))) {
      U.warn('检测到 DASH 分流，分别下载视频轨与音轨');
      fallbackSeparateTracks(rec, variant);
      return { ok: true };
    }
    // HLS：TS 分片可按字节拼接，可靠 → 走合流下载
    if (variant.isHls) {
      startMuxDownload(rec, variant);
      return { ok: true };
    }

    doDownload(rec);
    return { ok: true };
  }

  /* ---------- 合流下载 ---------- */
  /**
   * data URL 大小上限（bytes）。超过则降级为分别下载两条轨，避免
   * chrome.downloads 因超长 data URL 失败或把 SW 内存撑爆。
   * 360 的下载管理器对 data URL 支持有限，这里取保守值 80MB。
   */
  var MAX_MUX_BYTES = 80 * 1024 * 1024;

  function startMuxDownload(rec, variant) {
    var task = (VSD.muxer && VSD.muxer.mergeHls)
      ? VSD.muxer.mergeHls(variant.url)
      : Promise.reject(new Error('MUXER_UNAVAILABLE'));

    notify(rec.tabId, { type: M.DL_PROGRESS, itemId: rec.itemId, loaded: 0, total: 0, mode: 'mux' });

    Promise.resolve(task).then(function (result) {
      var buf = result && result.buf;
      var ext = result && result.ext ? result.ext : 'mp4';
      if (!buf || buf.byteLength < 1024) throw new Error('MUX_EMPTY');

      if (buf.byteLength > MAX_MUX_BYTES) {
        throw new Error('MUX_TOO_LARGE');
      }

      // ArrayBuffer → data URL → chrome.downloads
      var dataUrl = (VSD.mux && VSD.mux.bufToDataUrl)
        ? VSD.mux.bufToDataUrl(buf, ext === 'ts' ? 'video/mp2t' : 'video/mp4')
        : null;
      if (!dataUrl) throw new Error('DATA_URL_UNAVAILABLE');

      // 改后缀：HLS-TS 落 .ts，其余 .mp4
      rec.meta.ext = ext;
      if (rec.meta) {
        rec.filename = VSD.filename.build({
          site: rec.meta.site, author: rec.meta.author, title: rec.meta.title,
          date: U.fmtDate ? U.fmtDate() : '', quality: rec.meta.quality,
          id: rec.meta.id, ext: ext, dirDepth: rec.meta.dirDepth, stripEmoji: rec.meta.stripEmoji
        });
      }
      rec.url = dataUrl;
      startChromeDownload(rec);
    }).catch(function (e) {
      var reason = 'MUX_FAILED:' + ((e && e.message) || e);
      U.warn('HLS 合流失败:', reason);
      finish(rec, false, reason, 'mux');
    });
  }

  /** 合流不可用 → 分别下 video / audio 两个文件（用户可用播放器或 ffmpeg 自行合并） */
  function fallbackSeparateTracks(rec, variant) {
    // 音频候选：优先用 startDownload 收集的同 item 全部音频轨，退化为单条 dashAudioUrl
    var cands = (rec.audioCandidates && rec.audioCandidates.length)
      ? rec.audioCandidates.slice()
      : (variant.dashAudioUrl ? [variant.dashAudioUrl] : []);
    var audioUrl = cands.length ? cands.shift() : '';
    // 视频轨：走普通下载（无音）
    rec.meta.ext = 'mp4';
    doDownload(rec);
    if (!audioUrl) {
      U.warn('DASH 视频轨没有音频地址，只能下无声视频');
      return;
    }
    // 音频轨：另起一条下载
    try {
      var audioFilename = VSD.filename.build({
        site: rec.meta.site, author: rec.meta.author, title: (rec.meta.title || '') + '_audio',
        date: U.fmtDate ? U.fmtDate() : '', quality: '音轨',
        id: rec.meta.id + '_audio', ext: 'm4a',
        dirDepth: rec.meta.dirDepth, stripEmoji: rec.meta.stripEmoji
      });
      var audioRec = {
        tabId: rec.tabId, itemId: rec.itemId + ':audio', site: rec.site,
        quality: '音轨', url: audioUrl, filename: audioFilename,
        meta: Object.assign({}, rec.meta, { ext: 'm4a' }),
        queue: cands,          // 主 CDN 拿不到就换下一条（不同码率/不同节点）
        tries: 0, noRescan: true
      };
      // 音频轨同样绑定 Referer（bilivideo.cn），主路 403 → 直接走 ISOLATED blob 兜路
      if (needsPageContext(audioRec.site, audioUrl)) {
        fallback(audioRec, 'REFERER_BOUND_AUDIO');
      } else {
        requestProbe(audioRec.tabId, audioUrl).then(function (res) {
          if (!res || res.ok || res.unknown) startChromeDownload(audioRec);
        });
      }
      notify(rec.tabId, { type: M.DL_RESULT, itemId: rec.itemId, ok: true, reason: 'MUX_FALLBACK_SPLIT', mode: 'mux' });
    } catch (e) {
      U.warn('音轨下载派发失败', e);
    }
  }

  /* ---------- 预检：直链是否还活着 ---------- */
  /**
   * 抖音/快手 CDN 的直链带短签名，页面放一会儿就过期。
   * 过期了再下只会得到几百字节的错误页 —— 用户实测：点三次下载图标才出 mp4。
   *
   * 预检走页面里的媒体元素（<video>/<img> 加载跨域资源不受 CORS 限制，
   * 而 SW 里 fetch 会被 CORS 拦，真机实测过）。三态：
   *   ok:true        能用，照常下载
   *   ok:false+unknown 探测不了（超时/CSP），不拦，照常下载
   *   ok:false       确定失效 → 依次换备份档，全失效就重扫页面自动重下
   */
  var probeSeq = 0;
  var probePending = new Map();   // reqId → resolve

  function requestProbe(tabId, url) {
    return new Promise(function (resolve) {
      if (tabId == null) return resolve({ ok: false, unknown: true, reason: 'NO_TAB' });
      var reqId = 'p' + (++probeSeq);
      probePending.set(reqId, resolve);
      setTimeout(function () {
        if (probePending.has(reqId)) {
          probePending.delete(reqId);
          resolve({ ok: false, unknown: true, reason: 'PROBE_TIMEOUT' });
        }
      }, 7000);
      notify(tabId, { type: M.PROBE_URL, url: url, reqId: reqId });
    });
  }

  function onProbeResult(reqId, result) {
    var fn = probePending.get(reqId);
    if (!fn) return;
    probePending.delete(reqId);
    fn(result || { ok: false, unknown: true, reason: 'EMPTY' });
  }

  /**
   * 这些站点的 CDN 直链绑定了页面 Referer/Cookie：SW 主路 fetch 一律 403，
   * 但页面上下文 fetch 正常（真机实测 B站 mcdn 403 vs 200 18.8MB）。
   * 必须直接走 blob 兜路（MAIN world，Referer 天然正确）。
   */
  function needsPageContext(site, url) {
    /**
     * 除抖音外，全部优先走页面上下文 fetch（自动带页面 Referer + Cookie）。
     * 为什么全平台都要：各平台 CDN（抖音/快手/微博/小红书/知乎/西瓜/X/B站/
     * Ins/TikTok）普遍对"扩展发起、无 Referer"的请求返回 403 错误页，
     * 用户下到的就是一个几百字节的 HTML。（Ins/TikTok/B站 已实测确认）
     * 抖音除外：它的 douyinvod 走 SW fetch 拿全字节更稳（已验证）。
     * 拿不到字节时 onBlobDone 会回退 chrome.downloads，不会比以前更差。
     */
    if (canSwFetch(url)) return false;   // 抖音 CDN 交给 SW fetch
    return true;
  }

  function doDownload(rec) {
    // Referer 敏感站点：跳过主路（必 403 假成功），直接走页面上下文 blob 兜路
    if (needsPageContext(rec.site, rec.url)) {
      U.log('站点需页面上下文，直走 blob 兜路:', rec.site);
      fallback(rec, 'REFERER_BOUND');
      return;
    }
    // 抖音 douyinvod：主路直链会被 360 下载管理器掐断成 31KB 空壳，
    // 改走 SW fetch 拿全字节 → data URL 下载（扩展上下文 fetch 实测 200 完整 mp4）
    if (canSwFetch(rec.url)) {
      U.log('douyinvod 直链，走 SW fetch 完整字节路:', rec.itemId);
      swFetchDownload(rec);
      return;
    }
    requestProbe(rec.tabId, rec.url).then(function (res) {
      if (!res || res.ok || res.unknown) { startChromeDownload(rec); return; }
      U.warn('直链已失效，换备份档 / 重扫', rec.itemId);
      tryNextOrRescan(rec, (rec.queue || []).slice());
    });
  }

  function tryNextOrRescan(rec, queue) {
    if (queue.length) {
      rec.url = queue.shift();
      if (needsPageContext(rec.site, rec.url)) { fallback(rec, 'REFERER_BOUND'); return; }
      if (canSwFetch(rec.url)) { swFetchDownload(rec); return; }
      requestProbe(rec.tabId, rec.url).then(function (res) {
        if (!res || res.ok || res.unknown) { startChromeDownload(rec); return; }
        tryNextOrRescan(rec, queue);
      });
      return;
    }
    if (rec.noRescan) {
      finish(rec, false, 'URL_EXPIRED', 'sw');
      return;
    }
    // 所有档位都失效 → 重扫当前页拿新签名，扫到后自动重下同一条
    U.warn('所有档位都失效，重扫页面后自动重下', rec.itemId);
    notify(rec.tabId, { type: M.DL_RESULT, itemId: rec.itemId, ok: false, reason: 'URL_EXPIRED_RESCANNING', mode: 'sw' });
    VSD.store.setPendingRetry(rec.tabId, rec.itemId, 0).then(function () {
      if (VSD.sendToTab) VSD.sendToTab(rec.tabId, { type: M.SCAN_NOW });
      else chrome.tabs.sendMessage(rec.tabId, { type: M.SCAN_NOW }, function () { void chrome.runtime.lastError; });
    });
  }

  /**
   * SW 里 fetch 直链 → 完整字节 → data URL → chrome.downloads 落盘。
   * 为什么需要：360 下载管理器会接管 chrome.downloads 的**直链**下载，
   * 实测把 2.89MB 的抖音 mp4 掐断成 31KB 前缀（假成功，播不了）。
   * 扩展上下文 fetch（credentials:omit）实测能一次拿全字节 + ftyp 头，
   * 而 360 对 data URL 下载不掐断（图片转 JPG 的 data URL 已验证真落盘）。
   * 仅用于「扩展上下文能 fetch 到完整字节」的站点（抖音 douyinvod 等）。
   */
  var SW_FETCH_MAX = 60 * 1024 * 1024;   // 超过 60MB 不用 data URL（base64 膨胀 + 内存）
  function swFetchDownload(rec) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { try { ctl && ctl.abort(); } catch (e) {} }, 45000);
    var init = { credentials: 'omit' };
    // Instagram CDN 实测：无 Range 只返回 sidx 索引段（几十字节），必须带 Range 拿全量
    if (/(cdninstagram\.com|fbcdn\.net)/i.test(String(rec.url || ''))) init.headers = { 'Range': 'bytes=0-' };
    if (ctl) init.signal = ctl.signal;
    fetch(rec.url, init).then(function (res) {
      if (!res.ok) throw new Error('HTTP_' + res.status);
      return res.arrayBuffer();
    }).then(function (buf) {
      clearTimeout(timer);
      if (!buf || buf.byteLength < 32 * 1024) throw new Error('TOO_SMALL_' + (buf ? buf.byteLength : 0));
      if (buf.byteLength > SW_FETCH_MAX) throw new Error('TOO_BIG_' + buf.byteLength);
      // 校验是完整 mp4：前 4 字节后应是 'ftyp'
      var h = new Uint8Array(buf.slice(0, 12));
      var isMp4 = h[4] === 0x66 && h[5] === 0x74 && h[6] === 0x79 && h[7] === 0x70; // 'ftyp'
      var mime = isMp4 ? 'video/mp4' : 'application/octet-stream';
      var dataUrl = 'data:' + mime + ';base64,' + bufToBase64(buf);
      U.log('SW fetch 完整字节，交 ISOLATED 锚点落盘:', buf.byteLength, rec.itemId);
      // 关键：不能再用 chrome.downloads —— 360 下载管理器会把它截断（实测 2.89MB→1.39MB）。
      // 交给 content_iso 用 a[download] 锚点点击落盘（B站 18.8MB 已验证此路不截断）。
      var sent = false;
      try {
        if (VSD.sendToTab) {
          sent = VSD.sendToTab(rec.tabId, {
            type: M.SW_BLOB, dataUrl: dataUrl,
            filename: rec.filename, itemId: rec.itemId
          });
        }
      } catch (e) { U.warn('SW_BLOB 下发失败:', e && e.message); }
      if (sent) {
        notify(rec.tabId, { type: M.DL_PROGRESS, itemId: rec.itemId, loaded: buf.byteLength, total: buf.byteLength, mode: 'blob' });
        return;   // 结果由 content_iso 的 DL_RESULT 回报（锚点点击无法直接确认落盘，但字节已完整拿到）
      }
      // 没有 content 通道 → 退回 data URL 的 chrome.downloads（可能被截断，但至少能下）
      U.warn('无 content 通道，退回 data URL 下载');
      var opts = { url: dataUrl, conflictAction: 'uniquify', saveAs: false };
      if (rec.filename) opts.filename = rec.filename;
      chrome.downloads.download(opts, function (downloadId) {
        if (chrome.runtime.lastError || downloadId == null) {
          var reason = (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'SW_FETCH_DL_FAILED';
          U.warn('SW fetch data URL 下载失败，回退主路:', reason);
          startChromeDownload(rec);
          return;
        }
        rec.swFetched = true;
        inflight.set(downloadId, rec);
        notify(rec.tabId, { type: M.DL_RESULT, itemId: rec.itemId, ok: true, reason: 'SW_FETCH_OK', mode: 'sw' });
      });
    }).catch(function (e) {
      clearTimeout(timer);
      var reason = (e && e.name === 'AbortError') ? 'SW_FETCH_TIMEOUT' : ('SW_FETCH_ERR:' + ((e && e.message) || e));
      U.warn('SW fetch 失败:', reason);
      // Instagram 等平台：退回 chrome.downloads 只会落一个 1KB 的错误页，
      // 不如直接报失败，让用户看到真实原因。
      if (rec.noChromeFallback) { finish(rec, false, reason, 'sw'); return; }
      startChromeDownload(rec);
    });
  }

  /** 扩展上下文（无 Referer）能 fetch 到完整字节的直链 → 走 SW fetch 路，绕开 360 截断 */
  function canSwFetch(url) {
    // 只抖音：扩展上下文 fetch 不受页面 CSP/CORS 限制，能拿全字节。
    // B站不能走 SW fetch：CDN 不认无 Referer 的请求（实测 403/321B），
    // DNR 补 Referer 在 360 里注册不上（dynamic rules 恒为空），已放弃。
    return /douyinvod\.com/i.test(String(url || ''));
  }

  function startChromeDownload(rec) {
    // data URL（转 jpg 后的）可以到几 MB，别拿它当 Map 的 key
    if (rec.url.length < 1500) pendingByUrl.set(rec.url, rec.meta);

    var opts = {
      url: rec.url,
      conflictAction: 'uniquify',
      saveAs: false
    };
    if (rec.filename) opts.filename = rec.filename;

    try {
      chrome.downloads.download(opts, function (downloadId) {
        if (chrome.runtime.lastError || downloadId == null) {
          var reason = (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'DOWNLOAD_API_FAILED';
          U.warn('主路启动失败，切兜路:', reason);
          fallback(rec, reason);
          return;
        }
        pendingMeta.set(downloadId, rec.meta);
        inflight.set(downloadId, rec);
        notify(rec.tabId, { type: M.DL_PROGRESS, itemId: rec.itemId, loaded: 0, total: 0, mode: 'sw' });
      });
    } catch (e) {
      fallback(rec, 'EXCEPTION:' + ((e && e.message) || e));
    }
  }

  /* ---------- 状态机 ---------- */
  function onChanged(delta) {
    var rec = inflight.get(delta.id);
    if (!rec) return;

    if (delta.state && delta.state.current === 'complete') {
      // SW fetch data URL 路已拿全字节并报过成功，忽略 onChanged 的重复判定
      if (rec.swFetched) {
        inflight.delete(delta.id);
        pendingMeta.delete(delta.id);
        return;
      }
      chrome.downloads.search({ id: delta.id }, function (items) {
        var it = items && items[0];
        // 假成功：0 字节，或很小且 mime 是文本（403 错误页）
        var bad = !it
          || it.fileSize === 0
          || (it.fileSize < 2048 && /html|xml|json|text/i.test(it.mime || ''));
        // 360 下载管理器掐断：视频 only 头几十 KB（空壳 mp4，播不了）。
        // 只对抖音系 + video mime + <100KB 判坏，避免误伤正常短视频/GIF。
        if (!bad && rec.site === 'douyin' && /video/i.test((it && it.mime) || '') && it.fileSize < 100 * 1024) {
          U.warn('疑似 360 掐断的空壳视频，判为失败:', it.fileSize);
          bad = true;
        }

        if (bad) {
          chrome.downloads.erase({ id: delta.id }, function () {
            void chrome.runtime.lastError;
          });
          retryOrFallback(delta.id, rec, 'EMPTY_OR_ERROR_PAGE');
          return;
        }
        inflight.delete(delta.id);
        pendingMeta.delete(delta.id);
        finish(rec, true, 'SW_OK', 'sw');
      });
      return;
    }

    if (delta.state && delta.state.current === 'interrupted') {
      chrome.downloads.search({ id: delta.id }, function (items) {
        var it = items && items[0];
        var err = (it && it.error) || 'UNKNOWN';
        if (err === 'USER_CANCELED') {
          inflight.delete(delta.id);
          finish(rec, false, 'USER_CANCELED', 'sw');
          return;
        }
        chrome.downloads.erase({ id: delta.id }, function () { void chrome.runtime.lastError; });
        retryOrFallback(delta.id, rec, err);
      });
    }
  }

  function retryOrFallback(id, rec, reason) {
    inflight.delete(id);
    pendingMeta.delete(id);

    if (rec.tries < MAX_TRIES && rec.queue.length) {
      var next = rec.queue.shift();
      rec.tries++;
      rec.url = next;
      // 文件名沿用第一次生成的（同一视频不同 CDN 备份）
      U.log('主路重试 #' + rec.tries, reason);
      doDownload(rec);
      return;
    }

    fallback(rec, reason);
  }

  /* ---------- 兜路：转给 MAIN world ---------- */
  function fallback(rec, reason) {
    U.warn('切换兜路:', reason);

    var flat = null;
    try {
      flat = VSD.filename.flat(Object.assign({}, rec.meta, {
        date: U.fmtDate ? U.fmtDate() : ''
      }));
    } catch (e) {}

    var ok = false;
    try {
      if (rec.itemId) blobInflight.set(rec.itemId, rec);
      if (VSD.sendToTab) {
        VSD.sendToTab(rec.tabId, {
          type: M.FALLBACK,
          url: rec.url,
          filename: flat || 'video_' + Date.now() + '.mp4',
          itemId: rec.itemId,
          reason: reason
        });
        ok = true;
      } else {
        chrome.tabs.sendMessage(rec.tabId, {
          type: M.FALLBACK,
          url: rec.url,
          filename: flat || 'video_' + Date.now() + '.mp4',
          itemId: rec.itemId,
          reason: reason
        }, function () { void chrome.runtime.lastError; });
        ok = true;
      }
    } catch (e) {
      U.err('兜路派发失败', e);
    }

    if (!ok) {
      finish(rec, false, 'FALLBACK_DISPATCH_FAILED:' + reason, 'sw');
    }
    // 成功派发时不 finish —— 等 MAIN world 回 BLOB_DONE
  }

  function finish(rec, ok, reason, mode) {
    VSD.store.logDownload({
      itemId: rec.itemId, site: rec.site, quality: rec.quality,
      mode: mode, ok: ok, reason: reason, tries: rec.tries, url: rec.url
    });
    notify(rec.tabId, { type: M.DL_RESULT, itemId: rec.itemId, ok: ok, reason: reason, mode: mode });
  }

  /** 兜路结果由 content script 转报回来 */
  function onBlobDone(tabId, payload) {
    var reason = payload.reason || '';
    VSD.store.logDownload({
      itemId: payload.itemId, site: '', quality: '',
      mode: 'blob', ok: !!payload.ok, reason: reason, tries: 0, url: ''
    });

    // blob 兜路失败 → 换下一个候选节点重试。
    // B站 playurl 随机给节点：普通 CDN 带 ACAO 能 fetch，PCDN（mcdn:8082 /
    // mountaintoys:4483）不带 ACAO 必 Failed to fetch。不换节点就永远下不到。
    if (!payload.ok) {
      var r = blobInflight.get(payload.itemId);
      if (r && r.queue && r.queue.length) {
        blobInflight.delete(payload.itemId);
        U.warn('blob 兜路失败，换下一个候选:', reason, '剩余', r.queue.length);
        tryNextOrRescan(r, r.queue);
        return;
      }
      /**
       * Instagram：ISOLATED fetch 被 CDN 的 CORS 挡死（用户下到 1KB 错误页）。
       * 换扩展上下文 SW fetch —— 有 host_permissions，不受 CORS 约束，
       * 内部还会校验 mp4 的 ftyp 头和最小字节数，拿不到真文件就报错，
       * 不会再往磁盘写垃圾。
       */
      if (r && r.site === 'instagram') {
        blobInflight.delete(payload.itemId);
        r.noChromeFallback = true;
        U.warn('Instagram ISO blob 失败，改走 SW fetch:', reason);
        swFetchDownload(r);
        return;
      }
      // 通用回退：页面上下文拿不到字节（CDN 不返 ACAO 且 DNR 不可用，如 360）
      // → 退回扩展下载。不带 Referer 可能 403，但总比直接失败多一次机会。
      if (r && !r.noChromeFallback) {
        blobInflight.delete(payload.itemId);
        U.warn('ISO blob 失败，回退 chrome.downloads:', reason);
        startChromeDownload(r);
        return;
      }
    }
    blobInflight.delete(payload.itemId);

    notify(tabId, {
      type: M.DL_RESULT, itemId: payload.itemId,
      ok: !!payload.ok, reason: reason, mode: 'blob'
    });
  }

  function notify(tabId, msg) {
    try {
      if (VSD.sendToTab) { VSD.sendToTab(tabId, msg); return; }
      chrome.tabs.sendMessage(tabId, msg, function () { void chrome.runtime.lastError; });
    } catch (e) {}
  }

  /* ---------- onDeterminingFilename：文件名统一收口 ---------- */
  function onDeterminingFilename(item, suggest) {
    try {
      var meta = pendingMeta.get(item.id) || pendingByUrl.get(item.url);
      if (!meta) return suggest();

      var ext = (U.extOf && U.extOf(item.url)) || meta.ext || 'mp4';
      if (!/^[a-z0-9]{2,5}$/i.test(ext)) ext = meta.ext || 'mp4';

      var fn = VSD.filename.build({
        site: meta.site,
        author: meta.author,
        title: meta.title,
        date: U.fmtDate ? U.fmtDate() : '',
        quality: meta.quality,
        id: meta.id,
        ext: ext,
        dirDepth: meta.dirDepth,
        stripEmoji: meta.stripEmoji
      });
      suggest({ filename: fn });
    } catch (e) {
      // 异常必须 suggest()，否则下载永久卡在「等待文件名」
      U.err('onDeterminingFilename', e);
      try { suggest(); } catch (e2) {}
    }
  }

  /* ---------- 批量：串行下发，避免频控 ---------- */
  var batchState = { running: false, i: 0, total: 0 };
  var BATCH_JOB_CAP = 120;   // 展开成"原子下载任务"后的总上限（图文一张算一个）

  function batch(tabId, picks, itemsById, settings, onTick) {
    if (batchState.running) return { ok: false, reason: 'BUSY' };
    var list = picks.slice(0, 20);

    // 展开为原子任务：视频 = 1 个任务；图文 = 每张图 1 个任务
    var jobs = [];
    list.forEach(function (p) {
      var item = itemsById[p.itemId];
      if (!item) return;
      if (item.kind === 'image') {
        var n = Math.min((item.images || []).length, MAX_IMAGES_PER_ITEM);
        for (var i = 0; i < n; i++) jobs.push({ item: item, imageIndex: i });
      } else {
        jobs.push({ item: item, variantIndex: p.variantIndex });
      }
    });
    if (jobs.length > BATCH_JOB_CAP) jobs = jobs.slice(0, BATCH_JOB_CAP);
    if (!jobs.length) return { ok: false, reason: 'NOTHING_TO_DO' };

    batchState = { running: true, i: 0, total: jobs.length };

    (function next() {
      if (batchState.i >= jobs.length) {
        batchState.running = false;
        onTick && onTick({ done: true, i: batchState.i, total: batchState.total });
        return;
      }
      var j = jobs[batchState.i];
      if (j.imageIndex != null) {
        startImageDownload({ tabId: tabId, item: j.item, imageIndex: j.imageIndex, settings: settings });
      } else {
        startDownload({ tabId: tabId, item: j.item, variantIndex: j.variantIndex, settings: settings });
      }
      batchState.i++;
      onTick && onTick({ done: false, i: batchState.i, total: batchState.total });
      // 800~1500ms 随机间隔
      setTimeout(next, 800 + Math.floor(Math.random() * 700));
    })();

    return { ok: true, total: jobs.length };
  }

  VSD.downloader = {
    startDownload: startDownload,
    startImageDownload: startImageDownload,
    downloadAllImages: downloadAllImages,
    onChanged: onChanged,
    onDeterminingFilename: onDeterminingFilename,
    onBlobDone: onBlobDone,
    onProbeResult: onProbeResult,
    imgStats: imgStatsSnapshot,
    batch: batch,
    buildFilename: buildFilename,
    buildImageFilename: buildImageFilename,
    // 暴露下载路径判定，供 tools/test.js 做回归（Ins/B站 必须走页面上下文，
    // 走 chrome.downloads 会拿到 403 HTML → 1KB 假 mp4）
    needsPageContext: needsPageContext,
    canSwFetch: canSwFetch,
    pickItemId: pickItemId,
    inflight: inflight
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
