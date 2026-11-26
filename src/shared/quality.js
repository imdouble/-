/* ============================================================
 * quality.js —— 清晰度归一与档位打分
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};

  /** 把各种清晰度描述归一成标签：1080p / 720p / 原画 ... */
  function normalize(raw, height) {
    // 1) 中文/英文画质词最优先（'原画' 是合并流的标识，不能被像素高度覆盖）
    var s = String(raw == null ? '' : raw);
    if (/原画|超清|origin|original/i.test(s)) return '原画';
    if (/高清|high/i.test(s)) return '高清';
    if (/标清|standard/i.test(s)) return '标清';
    if (/流畅|smooth|low/i.test(s)) return '流畅';

    // 2) 高度数值可靠
    var h = parseInt(height, 10);
    if (isFinite(h) && h > 0) return h + 'p';

    // 3) 字符串里找数字
    var m = /(\d{3,4})\s*[pP]/.exec(s) || /\b(\d{3,4})\b/.exec(s);
    if (m) {
      var n = parseInt(m[1], 10);
      if (n >= 144 && n <= 4320) return n + 'p';
    }

    return s ? s.slice(0, 12) : '默认';
  }

  /** 标签 → 用于排序的数值高度 */
  function heightOf(label, fallbackHeight) {
    var m = /^(\d{3,4})p$/.exec(String(label || ''));
    if (m) return parseInt(m[1], 10);
    if (/原画|origin/i.test(String(label))) return 2160;
    if (/高清|high/i.test(String(label))) return 720;
    if (isFinite(fallbackHeight) && fallbackHeight > 0) return fallbackHeight;
    return 0;
  }

  /**
   * 档位打分。分数越高越优先。
   * 硬需求：有音轨（DASH 纯视频流下下来没声音，必须降权）
   */
  function score(v) {
    if (!v || v.usable === false) return -Infinity;

    var s = 0;
    // 有音轨是硬需求，权重压过一切
    s += v.hasAudio === false ? -2000 : 1000;

    // 水印：无水印 +400，有水印 -200，未知 0
    s += v.hasWatermark === false ? 400 : (v.hasWatermark === true ? -200 : 0);

    // 清晰度
    s += heightOf(v.quality, v.height);

    // 码率微调（上限 200，避免盖过清晰度）
    s += Math.min((v.bitrate || 0) / 10000, 200);

    // 同源合并流优先（download_addr 是合并好的，最稳）
    if (/^douyin\.download_addr/.test(v.source || '')) s += 50;

    // 已过期直接淘汰
    if (v.expiresAt && v.expiresAt < Date.now()) return -Infinity;

    return s;
  }

  /** 给 MediaItem 计算 bestIndex（打分最高的 usable 档位下标） */
  function pickBest(variants) {
    if (!variants || !variants.length) return -1;
    var best = -1, bestScore = -Infinity;
    for (var i = 0; i < variants.length; i++) {
      var sc = score(variants[i]);
      if (sc > bestScore) { bestScore = sc; best = i; }
    }
    return bestScore === -Infinity ? -1 : best;
  }

  /** 档位在 UI 上的短描述：1080p · 无水印 · 有音轨 */
  function describe(v) {
    if (!v) return '';
    var parts = [];
    parts.push(v.quality || '默认');
    if (v.hasAudio === false) parts.push('无声音');
    else parts.push('有音轨');
    if (v.hasWatermark === true) parts.push('带水印');
    else if (v.hasWatermark === false) parts.push('无水印');
    else parts.push('水印未知');
    if (v.size) {
      var sz = (U.fmtSize && U.fmtSize(v.size)) || '';
      if (sz) parts.push(sz);
    }
    return parts.join(' · ');
  }

  VSD.quality = {
    normalize: normalize,
    heightOf: heightOf,
    score: score,
    pickBest: pickBest,
    describe: describe
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
