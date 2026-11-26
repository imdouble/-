/* ============================================================
 * player_modal.js —— ISOLATED world：页面内浮层播放器
 *
 * 为什么用页面内播放器而不是新标签页：
 *   处于页面 origin 下，Referer 和 CORS 天然合法，成功率最高。
 *   新标签页（扩展/空白 origin）打开直链容易被防盗链拦截，
 *   而且浏览器可能把它当成下载而不是播放。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});

  var CSS = [
    '.vsd-modal{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.86);',
    'display:flex;flex-direction:column;align-items:center;justify-content:center;',
    'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif;color:#fff;}',
    '.vsd-modal video{max-width:92vw;max-height:78vh;background:#000;border-radius:8px;outline:none;}',
    '.vsd-modal .bar{margin-top:14px;display:flex;gap:12px;align-items:center;}',
    '.vsd-modal .bar a,.vsd-modal .bar button{color:#fff;background:rgba(255,255,255,.14);',
    'border:0;border-radius:6px;padding:8px 16px;cursor:pointer;font-size:13px;text-decoration:none;}',
    '.vsd-modal .bar a:hover,.vsd-modal .bar button:hover{background:rgba(255,255,255,.26);}',
    '.vsd-modal .title{max-width:80vw;margin-bottom:10px;opacity:.85;font-size:13px;',
    'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.vsd-modal .tip{margin-top:10px;opacity:.6;font-size:12px;}'
  ].join('\n');

  var el = null;

  function close() {
    if (el && el.parentNode) el.parentNode.removeChild(el);
    el = null;
    root.removeEventListener('keydown', onKey);
  }

  function onKey(e) {
    if (e.key === 'Escape') close();
  }

  /**
   * @param {string} url 视频直链
   * @param {object} opt {title, downloadUrl, filename}
   */
  function open(url, opt) {
    opt = opt || {};
    if (!url) return;
    close();

    el = root.document.createElement('div');
    el.className = 'vsd-modal';

    var style = root.document.createElement('style');
    style.textContent = CSS;

    var title = root.document.createElement('div');
    title.className = 'title';
    title.textContent = opt.title || '预览';

    var v = root.document.createElement('video');
    v.src = url;
    v.controls = true;
    v.autoplay = true;
    v.playsInline = true;
    v.style.maxWidth = '92vw';

    var bar = root.document.createElement('div');
    bar.className = 'bar';

    var btnClose = root.document.createElement('button');
    btnClose.textContent = '关闭 (Esc)';
    btnClose.onclick = close;

    bar.appendChild(btnClose);

    // 「在新标签页打开」作为备选（可能被防盗链，但有时有用）
    var aNew = root.document.createElement('a');
    aNew.textContent = '新标签页打开';
    aNew.href = url;
    aNew.target = '_blank';
    aNew.rel = 'noreferrer';
    bar.appendChild(aNew);

    if (opt.downloadUrl) {
      var aDl = root.document.createElement('a');
      aDl.textContent = '下载';
      aDl.href = opt.downloadUrl;
      aDl.target = '_blank';
      bar.appendChild(aDl);
    }

    var tip = root.document.createElement('div');
    tip.className = 'tip';
    tip.textContent = '无法播放通常是直链带防盗链，可尝试用下载按钮走浏览器下载';

    var wrap = root.document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;align-items:center;';
    wrap.appendChild(title);
    wrap.appendChild(v);
    wrap.appendChild(bar);
    wrap.appendChild(tip);

    el.appendChild(style);
    el.appendChild(wrap);
    el.addEventListener('click', function (e) {
      if (e.target === el) close();   // 点遮罩关闭
    });

    root.document.documentElement.appendChild(el);
    root.addEventListener('keydown', onKey);

    // 播放失败时给出提示
    v.addEventListener('error', function () {
      tip.textContent = '播放失败：直链可能已过期或受防盗链限制，请刷新页面重新抓取';
    });
  }

  VSD.playerModal = { open: open, close: close };
})(typeof globalThis !== 'undefined' ? globalThis : this);
