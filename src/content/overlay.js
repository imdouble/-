/* ============================================================
 * overlay.js —— ISOLATED world：页面浮层按钮
 *
 * 用 Shadow DOM：抖音/快手页面 CSS 大量 !important 和哈希类名，
 * 普通元素必然被污染（或污染页面）。Shadow DOM 双向隔离，且不依赖外部 CSS 文件。
 * 图标用内联 SVG，不引外部资源。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};

  var SVG_DOWN = '<svg viewBox="0 0 24 24"><path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"/></svg>';
  var SVG_PLAY = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z"/></svg>';
  var SVG_OK = '<svg viewBox="0 0 24 24"><path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"/></svg>';

  var CSS = [
    ':host{all:initial}',
    '.vsd-box{display:flex;gap:6px;pointer-events:auto;user-select:none;-webkit-user-select:none;',
    'font:12px/1 -apple-system,BlinkMacSystemFont,"Microsoft YaHei",sans-serif;',
    'padding:4px;border-radius:10px;background:rgba(0,0,0,.35);backdrop-filter:blur(6px);}',
    '.vsd-btn{position:relative;width:34px;height:34px;border:0;border-radius:8px;cursor:pointer;',
    'background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;',
    'transition:transform .12s ease,background .12s ease;}',
    '.vsd-btn:hover{background:rgba(0,0,0,.85);transform:scale(1.08);}',
    '.vsd-btn:active{transform:scale(.94);}',
    '.vsd-btn svg{width:19px;height:19px;fill:#fff;}',
    '.vsd-btn[data-state=ok]{background:#1a9c4b;}',
    '.vsd-btn[data-state=err]{background:#c0392b;}',
    '.vsd-btn[disabled]{opacity:.6;cursor:default;}',
    '.vsd-ring{position:absolute;inset:-3px;pointer-events:none;}',
    '.vsd-ring circle{fill:none;stroke:#4da3ff;stroke-width:2.5;',
    'transform:rotate(-90deg);transform-origin:50% 50%;}'
  ].join('\n');

  var host = null;
  var sr = null;
  var boxEl = null;
  var btnDown = null;
  var btnPlay = null;
  var ringEl = null;
  var target = null;          // 当前绑定的 video 元素
  var currentItem = null;
  var handlers = { onDownload: null, onPlay: null };
  var ro = null;

  /* ---------- 找主播放器：可视面积最大的 video ---------- */
  function findPrimaryVideo() {
    try {
      var vids = Array.prototype.slice.call(root.document.querySelectorAll('video'));
      var visible = vids.filter(function (v) {
        var r = v.getBoundingClientRect();
        return r.width > 40 && r.height > 30;
      });
      if (!visible.length) return null;
      visible.sort(function (a, b) {
        var ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        return (rb.width * rb.height) - (ra.width * ra.height);
      });
      return visible[0];
    } catch (e) { return null; }
  }

  function ensureHost() {
    if (host && root.document.body && host.parentNode) return true;
    if (!root.document.body) return false;

    host = root.document.createElement('div');
    host.id = 'vsd-overlay-host';
    host.style.cssText = 'position:fixed;z-index:2147483000;pointer-events:none;margin:0;padding:0;border:0;left:0;top:0;';
    // 全屏时必须挂到全屏元素内部，否则被全屏层级盖住
    (root.document.fullscreenElement || root.document.body).appendChild(host);
    sr = host.attachShadow({ mode: 'open' });

    var style = root.document.createElement('style');
    style.textContent = CSS;

    boxEl = root.document.createElement('div');
    boxEl.className = 'vsd-box';
    boxEl.innerHTML =
      '<button class="vsd-btn" data-act="download" title="下载视频">' + SVG_DOWN + '<svg class="vsd-ring" viewBox="0 0 40 40" style="display:none"><circle cx="20" cy="20" r="18"/></svg></button>' +
      '<button class="vsd-btn" data-act="play" title="播放查看">' + SVG_PLAY + '</button>';

    sr.appendChild(style);
    sr.appendChild(boxEl);

    btnDown = boxEl.querySelector('[data-act=download]');
    btnPlay = boxEl.querySelector('[data-act=play]');
    ringEl = boxEl.querySelector('.vsd-ring');

    boxEl.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.vsd-btn') : null;
      if (!b) return;
      e.stopPropagation();
      e.preventDefault();
      var act = b.getAttribute('data-act');
      if (act === 'download' && handlers.onDownload) handlers.onDownload(currentItem);
      if (act === 'play' && handlers.onPlay) handlers.onPlay(currentItem);
    });

    return true;
  }

  /** 定位：position fixed + 视口坐标（不用 absolute，父容器 overflow/transform 会破坏定位） */
  function place() {
    if (!host || !target) return;
    try {
      var r = target.getBoundingClientRect();
      if (r.width < 20 || r.height < 20) { host.style.display = 'none'; return; }
      host.style.display = '';
      // 右上角内缩 16px；视频顶部被遮挡（如顶栏）时下移
      var x = Math.min(r.right - 90, root.innerWidth - 90);
      var y = Math.max(r.top + 12, 8);
      host.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';
    } catch (e) {}
  }

  function mount(videoEl) {
    if (!videoEl) return;
    try {
      if (!ensureHost()) return;
      if (target !== videoEl) {
        target = videoEl;
        if (ro) { try { ro.disconnect(); } catch (e) {} }
        if (root.ResizeObserver) {
          ro = new root.ResizeObserver(throttledPlace);
          ro.observe(videoEl);
        }
      }
      place();
    } catch (e) { U.err('overlay.mount', e); }
  }

  var throttledPlace = U.throttle ? U.throttle(place, 60) : place;

  function unmount() {
    if (host) { host.style.display = 'none'; }
  }

  /** 刷新：重新找主视频并挂载（MutationObserver / 路由变化时调用） */
  function refresh() {
    var v = findPrimaryVideo();
    if (!v) { unmount(); return; }
    mount(v);
  }

  function destroy() {
    if (ro) { try { ro.disconnect(); } catch (e) {} ro = null; }
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = null; sr = null; boxEl = null; target = null;
  }

  /** 下载进度环：0~100，null 隐藏 */
  function setProgress(pct) {
    if (!ringEl) return;
    try {
      if (pct == null) { ringEl.style.display = 'none'; return; }
      ringEl.style.display = '';
      var r = 18, c = 2 * Math.PI * r;
      var circle = ringEl.querySelector('circle');
      circle.setAttribute('stroke-dasharray', c);
      circle.setAttribute('stroke-dashoffset', c * (1 - Math.max(0, Math.min(100, pct)) / 100));
    } catch (e) {}
  }

  /** 按钮状态反馈：ok / err / null */
  function setState(state, ms) {
    if (!btnDown) return;
    try {
      if (!state) {
        btnDown.removeAttribute('data-state');
        btnDown.innerHTML = SVG_DOWN + '<svg class="vsd-ring" viewBox="0 0 40 40" style="display:none"><circle cx="20" cy="20" r="18"/></svg>';
        ringEl = boxEl.querySelector('.vsd-ring');
        return;
      }
      btnDown.setAttribute('data-state', state);
      btnDown.innerHTML = state === 'ok' ? SVG_OK : SVG_DOWN;
      ringEl = boxEl.querySelector('.vsd-ring');
      setTimeout(function () { setState(null); }, ms || 1600);
    } catch (e) {}
  }

  function init(opts) {
    handlers = opts || handlers;

    // 重新定位：滚动（捕获阶段，兼容内部滚动容器）、窗口尺寸、全屏切换
    root.addEventListener('scroll', throttledPlace, true);
    root.addEventListener('resize', throttledPlace);
    root.document.addEventListener('fullscreenchange', function () {
      // 全屏元素变了，host 要重新挂
      try {
        if (host && host.parentNode) host.parentNode.removeChild(host);
        host = null; sr = null; target = null;
        refresh();
      } catch (e) {}
    });

    refresh();
  }

  VSD.overlay = {
    init: init,
    refresh: refresh,
    mount: mount,
    unmount: unmount,
    destroy: destroy,
    place: place,
    setProgress: setProgress,
    setState: setState,
    setItem: function (item) { currentItem = item; },
    findPrimaryVideo: findPrimaryVideo
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
