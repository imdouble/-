/* ============================================================
 * watermark.js —— 水印判定
 *
 * 关键：正则不能写宽。
 * tplv-dy-aweme-images / tplv-dy-cropcenter / tplv-dy-obj 都是「无水印」的，
 * 只有 tplv-dy-water* / dy-water 才是水印版。写成 /tplv-/ 或 /water/ 会全判错。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});

  // 命中 = 确定带水印
  var WM_YES = [
    'tplv-dy-water',      // 抖音水印图床前缀（唯一可靠特征）
    'dy-water',
    'owner_watermark',
    'watermark_image',
    'watermark=1',
    'playwm',             // 抖音带水印播放地址（/playwm/ → /play/ 是无水印）
    '/wm/',
    '_wm.'
  ];

  // 命中 = 确定无水印（有把握才写进来）
  var WM_NO = [
    'download_addr',      // 由字段来源保证，见 model.js
    'tplv-dy-aweme-images',
    'tplv-dy-cropcenter',
    'tplv-dy-obj',
    'watermark=0'
  ];

  var RE_YES = new RegExp(WM_YES.map(esc).join('|'), 'i');
  var RE_NO = new RegExp(WM_NO.map(esc).join('|'), 'i');

  function esc(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * @returns {boolean|null} true=带水印 / false=无水印 / null=未知
   */
  function detectWatermark(url) {
    if (!url) return null;
    var u = String(url);
    // 先判「确定无水印」，再判「确定有水印」——顺序不能反
    if (RE_NO.test(u)) return false;
    if (RE_YES.test(u)) return true;
    return null;
  }

  /** 抖音：把带水印的 playwm 地址尝试转成无水印的 play 地址（仅作提示，不保证有效） */
  function tryStripDouyinWatermark(url) {
    if (!url) return url;
    return String(url).replace('/playwm/', '/play/');
  }

  VSD.wm = {
    detect: detectWatermark,
    stripDouyin: tryStripDouyinWatermark
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
