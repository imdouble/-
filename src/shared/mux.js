/* ============================================================
 * mux.js —— 合流的纯逻辑部分（三处上下文通用，可单测）
 *
 * 只放不依赖 DOM/fetch 的纯函数：
 *   - parseM3u8：解析 m3u8，展开分片 URL
 *   - pickDashTracks：从 dash 轨里挑最优 video/audio
 *   - bufToBase64 / bufToDataUrl：ArrayBuffer 转 data URL（SW 无 createObjectURL）
 *
 * 真正的 fetch + mp4box 合流在 sw/muxer.js（依赖浏览器 API）。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var Mux = {};

  /**
   * 解析 m3u8 文本，返回分片 URL 列表（绝对化）。
   * 支持：EXT-X-STREAM-INF 变体（取第一个/最高带宽）、普通 media playlist、相对路径。
   * @param {string} text m3u8 文本
   * @param {string} baseUrl m3u8 自身的 URL（用于相对路径解析）
   * @returns {string[]}
   */
  Mux.parseM3u8 = function (text, baseUrl) {
    var lines = String(text || '').split(/\r?\n/).map(function (s) { return s.trim(); });
    if (!lines.some(function (l) { return /^#EXTM3U/.test(l); })) return [];

    function abs(u) {
      try { return new URL(u, baseUrl).href; } catch (e) { return u; }
    }

    // 1) master playlist：含 EXT-X-STREAM-INF —— 选带宽最高的变体 URL
    var variants = [];
    for (var i = 0; i < lines.length; i++) {
      var m = /^#EXT-X-STREAM-INF:.*BANDWIDTH=(\d+)/i.exec(lines[i]);
      if (m) {
        var next = '';
        for (var j = i + 1; j < lines.length; j++) {
          if (lines[j] && lines[j][0] !== '#') { next = lines[j]; break; }
        }
        if (next) variants.push({ bw: parseInt(m[1], 10), url: abs(next) });
      }
    }
    if (variants.length) {
      variants.sort(function (a, b) { return b.bw - a.bw; });
      return [variants[0].url];   // 交给下一轮 parse 展开
    }

    // 2) media playlist：#EXTINF 后跟分片 URL（可能是相对路径）
    var segs = [];
    for (var k = 0; k < lines.length; k++) {
      var l = lines[k];
      if (!l || l[0] === '#') continue;
      // 跳过纯参数行
      if (/^[^?#]+\.(mp4|m4s|ts)(\?|$)/i.test(l) || !/\./.test(l) || /\?/.test(l)) {
        segs.push(abs(l));
      }
    }
    return segs;
  };

  /** 从 #EXT-X-MAP:URI="init.mp4" 取初始化段 URL */
  Mux.parseInitSegment = function (text, baseUrl) {
    var m = /#EXT-X-MAP:.*URI="([^"]+)"/i.exec(String(text || ''));
    if (!m) return '';
    try { return new URL(m[1], baseUrl).href; } catch (e) { return m[1]; }
  };

  /** ArrayBuffer → base64（分块，避免 apply 栈溢出） */
  Mux.bufToBase64 = function (buf) {
    var bytes = new Uint8Array(buf);
    var chunk = 0x8000, s = '';
    for (var i = 0; i < bytes.length; i += chunk) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(s);
  };

  /** ArrayBuffer → data URL */
  Mux.bufToDataUrl = function (buf, mime) {
    return 'data:' + (mime || 'video/mp4') + ';base64,' + Mux.bufToBase64(buf);
  };

  /** 拼接多个 ArrayBuffer 为一个 */
  Mux.concatBuffers = function (bufs) {
    var total = 0, i;
    for (i = 0; i < bufs.length; i++) total += bufs[i].byteLength;
    var out = new Uint8Array(total), off = 0;
    for (i = 0; i < bufs.length; i++) {
      out.set(new Uint8Array(bufs[i]), off);
      off += bufs[i].byteLength;
    }
    return out.buffer;
  };

  VSD.mux = Mux;
})(typeof globalThis !== 'undefined' ? globalThis : this);
