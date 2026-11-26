/* ============================================================
 * muxer.js —— SW 侧的媒体合流执行（DASH / HLS）
 *
 * 依赖：
 *   - src/sw/vendor/mp4box.all.min.js（importScripts 载入，classic worker 全局 MP4Box）
 *   - src/shared/mux.js（纯逻辑：m3u8 解析 / base64）
 *
 * 为什么在 SW 做：
 *   MAIN world 的 fetch 受页面 CSP connect-src 限制（抖音实测 Failed to fetch），
 *   SW 的 fetch 不受页面 CSP 约束，且 B站/X 的视频 CDN 允许跨域。
 *
 * 输出：合并后的 ArrayBuffer → 交给 downloader 用 data URL 下载。
 * ⚠️ data URL 有大小上限；超限的兜底策略在 downloader 里（分别下两条轨）。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Mux = VSD.mux || {};
  var M = VSD.M || {};

  /** fetch 一个 URL → ArrayBuffer，带超时和状态检查 */
  function fetchBuffer(url, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (!done) { done = true; reject(new Error('FETCH_TIMEOUT')); }
      }, timeoutMs || 30000);
      fetch(url, { credentials: 'omit' }).then(function (res) {
        if (!res.ok) throw new Error('HTTP_' + res.status);
        return res.arrayBuffer();
      }).then(function (buf) {
        if (!done) { done = true; clearTimeout(timer); resolve(buf); }
      }).catch(function (e) {
        if (!done) { done = true; clearTimeout(timer); reject(e); }
      });
    });
  }

  /**
   * DASH 合流：video(m4s/fmp4) + audio(m4s) → 单个 mp4 ArrayBuffer
   *
   * mp4box 流程：
   *   file = MP4Box.createFile()
   *   file.onReady = info => { start() 收集 sample }
   *   appendBuffer(videoBuf) / appendBuffer(audioBuf) —— 每段的 fileStart=0
   *   file.flush() → onSamples 全部回调 → file.write() / getBuffer()
   *
   * 简化法（本项目采用）：不提取 sample 重封装，直接用 mp4box 的
   * appendBuffer + flush + getBuffer —— 它会把两条轨的 box 合并进同一个文件，
   * 播放器按 trackId 分别解码 video/audio。这是 DASH 合流最轻的路径。
   *
   * @param {string} videoUrl
   * @param {string} audioUrl
   * @returns {Promise<ArrayBuffer>}
   */
  function mergeDash(videoUrl, audioUrl) {
    if (!root.MP4Box || typeof root.MP4Box.createFile !== 'function') {
      return Promise.reject(new Error('MP4BOX_UNAVAILABLE'));
    }
    return Promise.all([
      fetchBuffer(videoUrl),
      fetchBuffer(audioUrl)
    ]).then(function (buffs) {
      return new Promise(function (resolve, reject) {
        try {
          // keepMdatData=true：否则 mdat 被丢弃，getBuffer() 拿不到媒体数据
          var file = root.MP4Box.createFile(true);
          var vb = buffs[0], ab = buffs[1];
          // mp4box 需要每个 buffer 带 fileStart 偏移属性
          try { vb.fileStart = 0; } catch (e) {}
          try { ab.fileStart = 0; } catch (e) {}
          file.appendBuffer(vb);
          file.appendBuffer(ab);
          file.flush();
          var out = file.getBuffer();
          if (!out || out.byteLength < 1024) throw new Error('MUX_EMPTY');
          resolve(out);
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  /**
   * HLS 串接：m3u8 → 展开分片 → 逐个 fetch → 按顺序拼接。
   * MPEG-TS 分片可以直接字节拼接（.ts），这是合法的 TS 流合并方式。
   * 若是 fMP4 分片（.m4s），需 init segment 前置 + 各段拼接。
   *
   * @param {string} m3u8Url
   * @returns {Promise<{buf:ArrayBuffer, ext:string}>}
   */
  function mergeHls(m3u8Url) {
    return fetchBuffer(m3u8Url).then(function (buf) {
      var text = '';
      try { text = new TextDecoder('utf-8').decode(buf); } catch (e) {
        text = String.fromCharCode.apply(null, new Uint8Array(buf));
      }
      var segs = Mux.parseM3u8(text, m3u8Url) || [];
      if (!segs.length) throw new Error('M3U8_NO_SEGMENTS');

      var initUrl = Mux.parseInitSegment(text, m3u8Url);
      var isFmp4 = /\.m4s(\?|$)/i.test(segs[0]) || !!initUrl;
      var urls = initUrl ? [initUrl].concat(segs) : segs;

      // 串行 fetch，限制并发避免打爆 CDN
      var results = [];
      function next(i) {
        if (i >= urls.length) return Promise.resolve();
        return fetchBuffer(urls[i]).then(function (b) {
          results.push(b);
          return next(i + 1);
        });
      }
      return next(0).then(function () {
        var merged = Mux.concatBuffers(results);
        return { buf: merged, ext: isFmp4 ? 'mp4' : 'ts' };
      });
    });
  }

  VSD.muxer = {
    fetchBuffer: fetchBuffer,
    mergeDash: mergeDash,
    mergeHls: mergeHls
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
