/* ============================================================
 * popup.js —— 列表渲染与下载指令
 * MV3 扩展页面 CSP 禁止内联脚本，全部走外链 + addEventListener
 * ============================================================ */
(function () {
  'use strict';

  var M = {
    GET_STATE: 'VSD_GET_STATE',
    DOWNLOAD: 'VSD_DOWNLOAD',
    DOWNLOAD_BATCH: 'VSD_DOWNLOAD_BATCH',
    OPEN_FOLDER: 'VSD_OPEN_FOLDER',
    SET_SETTINGS: 'VSD_SET_SETTINGS',
    RESCAN: 'VSD_SCAN_NOW',
    PLAY: 'VSD_PLAY',
    EXPORT_DIAG: 'VSD_EXPORT_DIAG',
    PARSE_URL: 'VSD_PARSE_URL'
  };

  var tabId = null;
  var state = { items: [], settings: {}, diag: null, perms: {}, env: {} };
  var checked = {};        // itemId → bool
  var variantSel = {};     // itemId → variantIndex（用户手动改过的才存）

  /* ---------- 图标（全部内联 SVG） ----------
   * 不要用 ⤓ / ⚠️ / 🎞 这类字符或 emoji：360 缺对应字体时 fallback 字形会被画到
   * 按钮外面（实测 ⤓ 落在按钮下方 8px），用户点字符命中空白 → 看起来「点了没反应」。 */
  var ICON = {
    download: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"/></svg>',
    play: '<svg class="ico" viewBox="0 0 24 24"><path d="M8 5v14l11-7L8 5z"/></svg>',
    film: '<svg class="ico" viewBox="0 0 24 24"><path d="M4 4h16v16H4V4zm2 2v2h2V6H6zm10 0v2h2V6h-2zM6 16v2h2v-2H6zm10 0v2h2v-2h-2zM10 6v12h4V6h-4z"/></svg>',
    image: '<svg class="ico" viewBox="0 0 24 24"><path d="M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v10.2l3.7-3.7 2.6 2.6L15 11l4 4V6H5zm3 1.4a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z"/></svg>'
  };

  /* ---------- DOM ---------- */
  var $ = function (id) { return document.getElementById(id); };
  var listEl = $('list'), emptyEl = $('empty'), toolbarEl = $('toolbar');
  var statText = $('statText'), statusText = $('statusText'), pageUrlEl = $('pageUrl');
  var envWarn = $('envWarn');
  var verTag = $('verTag');
  // 把 manifest 里的版本号显示到顶栏，确认已刷新到最新版本
  try { if (verTag) verTag.textContent = 'v' + chrome.runtime.getManifest().version; } catch (e) {}

  /* ---------- 与 SW 通信 ---------- */
  function send(msg) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage(msg, function (res) {
        void chrome.runtime.lastError;
        resolve(res || { ok: false, reason: 'NO_RESPONSE' });
      });
    });
  }

  function sendToTab(msg) {
    return new Promise(function (resolve) {
      if (tabId == null) return resolve({ ok: false, reason: 'NO_TAB' });
      chrome.tabs.sendMessage(tabId, msg, function (res) {
        void chrome.runtime.lastError;
        resolve(res || { ok: false, reason: 'NO_CONTENT' });
      });
    });
  }

  /* ---------- 启动 ---------- */
  async function boot() {
    // activeTab 权限：点扩展图标时授予当前 tab 访问权，不弹警告
    var tabs = await new Promise(function (r) {
      chrome.tabs.query({ active: true, currentWindow: true }, function (t) { r(t || []); });
    });
    var tab = tabs[0];
    if (tab && tab.id != null) {
      tabId = tab.id;
      try { pageUrlEl.textContent = new URL(tab.url).hostname; pageUrlEl.title = tab.url; } catch (e) {}
    }

    await refresh();
    bindEvents();
  }

  async function refresh() {
    var res = await send({ type: M.GET_STATE, tabId: tabId });
    if (!res.ok) {
      statText.textContent = '无法连接后台：' + (res.reason || '');
      return;
    }
    state = res;
    checkEnv();
    render();
  }

  /* ---------- 环境检查 ---------- */
  function checkEnv() {
    var warns = [];
    var env = state.env || {};
    if (env.chromium && env.chromium < 111) {
      warns.push('注意：浏览器内核 Chromium ' + env.chromium + ' 过老（需 ≥ 111），部分功能不可用');
    }
    if (!env.hasSession) {
      warns.push('注意：chrome.storage.session 不可用，已降级到 local 存储');
    }
    if (warns.length) {
      envWarn.style.display = '';
      envWarn.textContent = warns.join('；');
    } else {
      envWarn.style.display = 'none';
    }
  }

  /* ---------- 渲染 ---------- */
  function isImageItem(it) { return it && it.kind === 'image'; }

  function filteredItems() {
    var fNoWm = $('filterNoWm').checked;
    var fAudio = $('filterAudio').checked;
    return state.items.filter(function (it) {
      if (it.blocked) return false;   // 风控占位项不进列表

      if (isImageItem(it)) {
        var imgs = it.images || [];
        if (!imgs.length) return false;
        if (fAudio) return false;     // 图文没有音轨，勾了「仅含音轨」就不显示
        if (fNoWm && !imgs.some(function (im) { return im.hasWatermark === false; })) return false;
        return true;
      }

      var vs = usableVariants(it);
      if (!vs.length) return false;
      if (fNoWm && !vs.some(function (v) { return v.hasWatermark === false; })) return false;
      if (fAudio && !vs.some(function (v) { return v.hasAudio !== false; })) return false;
      return true;
    });
  }

  function usableVariants(it) {
    return (it.variants || []).filter(function (v) { return v.usable !== false; });
  }

  function render() {
    var items = filteredItems();
    listEl.innerHTML = '';

    var total = state.items.filter(function (i) { return !i.blocked; }).length;
    var blockedItem = state.items.find(function (i) { return i.blocked; });

    if (blockedItem && !total) {
      statText.textContent = '提示：' + blockedItem.blocked;
    } else {
      statText.textContent = '检测到 ' + total + ' 个 · 可下载 ' + items.length + ' 个';
    }

    if (!items.length) {
      emptyEl.style.display = '';
      toolbarEl.style.display = 'none';
      return;
    }
    emptyEl.style.display = 'none';
    toolbarEl.style.display = '';

    // 通用嗅探开关同步当前设置
    try { $('filterGen').checked = !!(state.settings && state.settings.genericEnabled); } catch (e) {}

    items.forEach(function (it) {
      listEl.appendChild(renderCard(it));
    });
    updateBatchBtn();
  }

  function renderCard(it) {
    if (isImageItem(it)) return renderImageCard(it);

    var card = document.createElement('div');
    card.className = 'card';

    // 勾选
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!checked[it.id];
    cb.onchange = function () {
      checked[it.id] = cb.checked;
      updateBatchBtn();
    };
    card.appendChild(cb);

    // 封面（no-referrer 必须，否则防盗链 403）
    if (it.cover) {
      var img = document.createElement('img');
      img.className = 'cover';
      img.referrerPolicy = 'no-referrer';
      img.src = it.cover;
      img.onerror = function () {
        var d = document.createElement('div');
        d.className = 'cover-fallback';
        d.innerHTML = ICON.film;
        img.replaceWith(d);
      };
      card.appendChild(img);
    } else {
      var ph = document.createElement('div');
      ph.className = 'cover-fallback';
      ph.innerHTML = ICON.film;
      card.appendChild(ph);
    }

    // 信息区
    var info = document.createElement('div');
    info.className = 'info';

    var title = document.createElement('div');
    title.className = 'title';
    title.textContent = it.title || '(无标题)';
    title.title = it.title || '';
    info.appendChild(title);

    var meta = document.createElement('div');
    meta.className = 'meta';
    var dur = fmtDur(it.duration);
    meta.textContent = [it.author, dur].filter(Boolean).join(' · ');
    var srcTag = document.createElement('span');
    var bestSrc = bestVariant(it) ? bestVariant(it).source : '';
    srcTag.className = 'src-tag' + (/API/.test(srcLabel(bestSrc)) ? '' : ' low');
    srcTag.textContent = srcLabel(bestSrc);
    meta.appendChild(srcTag);
    info.appendChild(meta);

    // 档位选择
    var row2 = document.createElement('div');
    row2.className = 'row2';
    var sel = document.createElement('select');
    sel.className = 'variant-select';
    var vs = usableVariants(it);
    var curIdx = variantSel[it.id] != null ? variantSel[it.id] : it.bestIndex;

    vs.forEach(function (v) {
      var realIdx = it.variants.indexOf(v);
      var opt = document.createElement('option');
      opt.value = realIdx;
      opt.textContent = describeVariant(v);
      if (v.hasAudio === false) opt.textContent = '无音轨 · ' + opt.textContent;
      if (v.expiresAt && v.expiresAt < Date.now()) opt.textContent += '（已过期）';
      sel.appendChild(opt);
    });
    sel.value = String(curIdx);
    if (sel.selectedIndex < 0 && sel.options.length) sel.selectedIndex = 0;
    if (bestVariant(it) && bestVariant(it).hasAudio === false) sel.classList.add('warn');
    sel.onchange = function () {
      variantSel[it.id] = parseInt(sel.value, 10);
    };
    row2.appendChild(sel);

    // 下载 / 播放
    var btnDl = mkMini(ICON.download, '下载', 'dl', function () {
      downloadOne(it, parseInt(sel.value, 10));
    });
    row2.appendChild(btnDl);

    var btnPlay = mkMini(ICON.play, '播放查看', '', function () {
      sendToTab({ type: M.PLAY, itemId: it.id, variantIndex: parseInt(sel.value, 10) });
    });
    row2.appendChild(btnPlay);

    info.appendChild(row2);
    card.appendChild(info);
    return card;
  }

  /* ---------- 图文卡片（图片作品） ---------- */
  function renderImageCard(it) {
    var imgs = it.images || [];
    var card = document.createElement('div');
    card.className = 'card';

    // 勾选
    var cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!checked[it.id];
    cb.onchange = function () {
      checked[it.id] = cb.checked;
      updateBatchBtn();
    };
    card.appendChild(cb);

    // 封面 = 第 1 张图；点击封面直接下第 1 张
    var coverUrl = it.cover || (imgs[0] && imgs[0].url) || '';
    var coverWrap = document.createElement('div');
    coverWrap.className = 'cover-wrap';
    if (coverUrl) {
      var img = document.createElement('img');
      img.className = 'cover';
      img.referrerPolicy = 'no-referrer';
      img.src = coverUrl;
      img.title = '点击下载第 1 张';
      img.onclick = function () { downloadOne(it, null, 0); };
      img.onerror = function () {
        var d = document.createElement('div');
        d.className = 'cover-fallback';
        d.innerHTML = ICON.image;
        img.replaceWith(d);
      };
      coverWrap.appendChild(img);
      var badge = document.createElement('span');
      badge.className = 'img-badge';
      badge.textContent = imgs.length + ' 图';
      coverWrap.appendChild(badge);
    } else {
      var ph = document.createElement('div');
      ph.className = 'cover-fallback';
      ph.innerHTML = ICON.image;
      coverWrap.appendChild(ph);
    }
    card.appendChild(coverWrap);

    // 信息区
    var info = document.createElement('div');
    info.className = 'info';

    var title = document.createElement('div');
    title.className = 'title';
    title.textContent = it.title || '(无标题)';
    title.title = it.title || '';
    info.appendChild(title);

    var meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [it.author, '图文 ' + imgs.length + ' 张'].filter(Boolean).join(' · ');
    var srcTag = document.createElement('span');
    var firstSrc = (imgs[0] && imgs[0].source) || '';
    srcTag.className = 'src-tag' + (/API/.test(srcLabel(firstSrc)) ? '' : ' low');
    srcTag.textContent = srcLabel(firstSrc);
    meta.appendChild(srcTag);
    info.appendChild(meta);

    // 操作：下载全部 + 预览第 1 张
    var row2 = document.createElement('div');
    row2.className = 'row2';

    var btnAll = document.createElement('button');
    btnAll.className = 'mini-btn img-all';
    btnAll.innerHTML = ICON.download + '<span>下载全部（' + imgs.length + '）</span>';
    btnAll.title = '下载这组图文的全部图片';
    btnAll.onclick = function () { downloadOne(it, null, null); };
    row2.appendChild(btnAll);

    var btnPlay = mkMini(ICON.play, '预览第 1 张', '', function () {
      sendToTab({ type: M.PLAY, itemId: it.id, imageIndex: 0 });
    });
    row2.appendChild(btnPlay);

    info.appendChild(row2);
    card.appendChild(info);
    return card;
  }

  function mkMini(html, title, cls, onClick) {
    var b = document.createElement('button');
    b.className = 'mini-btn ' + cls;
    b.innerHTML = html;
    b.title = title;
    b.onclick = onClick;
    return b;
  }

  function bestVariant(it) {
    if (!it.variants || !it.variants.length) return null;
    var idx = it.bestIndex != null ? it.bestIndex : 0;
    return it.variants[idx] || it.variants[0];
  }

  function describeVariant(v) {
    var parts = [v.quality || '默认'];
    parts.push(v.hasAudio === false ? '无声音' : '有音轨');
    if (v.hasWatermark === true) parts.push('带水印');
    else if (v.hasWatermark === false) parts.push('无水印');
    else parts.push('水印未知');
    if (v.size) {
      var mb = (v.size / 1048576).toFixed(1);
      if (parseFloat(mb) > 0.1) parts.push(mb + 'MB');
    }
    if (v.expiresAt && v.expiresAt > Date.now()) {
      var min = Math.round((v.expiresAt - Date.now()) / 60000);
      if (min < 30) parts.push('剩' + min + '分钟');
    }
    return parts.join(' · ');
  }

  function srcLabel(src) {
    var map = {
      'douyin.download_addr': 'API', 'douyin.logo_addr': 'API',
      'douyin.play_addr': 'API', 'douyin.bit_rate': 'API',
      'douyin.player': '播放器',
      'douyin.origin_image': 'API原图', 'douyin.display_image': 'API展示图',
      'douyin.image_download': 'API', 'douyin.image': 'API',
      'douyin.owner_watermark': 'API水印', 'douyin.user_watermark': 'API水印',
      'douyin.dom_image': '页面图片',
      'ks.photoUrl': 'API', 'ks.manifest': 'API',
      'weibo.api': 'API', 'weibo.stream_hd': 'API', 'weibo.state': '页面数据', 'weibo.dom': '页面',
      'xhs.api': 'API', 'xhs.dom': '页面',
      'zhihu.api': 'API', 'zhihu.state': '页面数据', 'zhihu.dom': '页面',
      'xigua.api': 'API', 'xigua.state': '页面数据',
      'bili.api': 'API', 'bili.dash': 'API分流', 'bili.state': '页面数据',
      'twitter.api': 'API', 'tiktok.api': 'API',
      'performance': '性能条目', 'dom': 'DOM'
    };
    return map[src] || '未知';
  }

  function fmtDur(ms) {
    if (!ms || ms <= 0) return '';
    var s = Math.round(ms / 1000);
    var m = Math.floor(s / 60), sec = s % 60;
    return m + ':' + (sec < 10 ? '0' + sec : sec);
  }

  /* ---------- 下载 ---------- */
  /**
   * 下载防重复提交。
   * 为什么需要：360 自带下载管理器接管后会先把字节写成 UUID.tmp，
   * 约 1~2 分钟后才改名到目标目录（实测抖音 2.89MB 文件 90 秒才出现）。
   * 期间界面上没有任何反馈，用户以为没生效就反复点 —— 结果同一个文件
   * 提交多次，下载管理器里堆一串重复任务，反而更慢。
   */
  var lastSubmit = {};   // key → 提交时间戳
  var DEDUP_MS = 8000;

  function downloadOne(it, variantIndex, imageIndex) {
    var key = String(it.id) + '#' + (imageIndex == null ? '-' : imageIndex);
    var now = Date.now();
    if (lastSubmit[key] && now - lastSubmit[key] < DEDUP_MS) {
      setStatus('刚提交过，360 下载约需 1~2 分钟，先去看下载文件夹；2 分钟后仍没有就刷新页面重试', false);
      return;
    }
    lastSubmit[key] = now;

    var msg = { type: M.DOWNLOAD, tabId: tabId, itemId: it.id };
    if (imageIndex != null) msg.imageIndex = imageIndex;
    if (variantIndex != null) msg.variantIndex = variantIndex;
    send(msg).then(function (res) {
      if (!res.ok) { delete lastSubmit[key]; return setStatus('失败: ' + (res.reason || ''), false); }
      if (isImageItem(it) && imageIndex == null) {
        // 明确报出落盘格式 —— 用户要的是 jpg，给个可见的确认
        var wantJpg = !(state.settings && state.settings.imgJpeg === false);
        setStatus('已提交 ' + ((it.images || []).length) + ' 张' +
          (wantJpg ? '（转 JPG）' : '（原始格式 webp）') + '，逐张提交中，全部落盘约 2~3 分钟', true);
      } else {
        setStatus('已提交下载，落盘约需 1~2 分钟（360 下载管理器有延迟）', true);
      }
    });
  }

  function updateBatchBtn() {
    var n = Object.keys(checked).filter(function (k) { return checked[k]; }).length;
    $('btnBatch').innerHTML = ICON.download + '<span>下载所选（' + n + '）</span>';
    $('btnBatch').disabled = n === 0;
  }

  /* ---------- 事件 ---------- */
  function bindEvents() {
    $('btnRescan').onclick = doRescan;
    $('btnRescan2').onclick = doRescan;
    $('filterNoWm').onchange = render;
    $('filterAudio').onchange = render;

    // 图片保存格式。
    // 原来是个 checkbox「图片转 JPG」，默认已勾上 —— 用户想"开启"时去点它，
    // 反而把默认开着的东西关掉了（用户实测：7 张里 5 张是 webp）。
    // 换成下拉框，当前状态直接写在脸上，不存在"点一下开/关"的歧义。
    var fmtSel = $('imgFormat');
    if (fmtSel) {
      fmtSel.value = (state.settings && state.settings.imgJpeg === false) ? 'orig' : 'jpg';
      fmtSel.onchange = function () {
        var on = fmtSel.value === 'jpg';
        send({ type: M.SET_SETTINGS, settings: { imgJpeg: on } }).then(function (res) {
          setStatus(res.ok ? ('图片将' + (on ? '转成 JPG' : '保持原始格式(webp)') + '下载') : '设置失败', res.ok);
        });
      };
    }

    $('filterGen').onchange = function () {
      var on = $('filterGen').checked;
      send({ type: M.SET_SETTINGS, settings: { genericEnabled: on } }).then(function (res) {
        setStatus(res.ok ? ('其它网站嗅探已' + (on ? '开启' : '关闭')) : '设置失败', res.ok);
      });
    };

    // 粘贴分享链接 → 打开视频页 → 抓到后自动下载
    $('btnParse').onclick = doParse;
    // textarea：Enter 换行，Ctrl/Cmd+Enter 提交（批量粘贴时不能一按回车就跳走）
    $('linkInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doParse(); }
    });
    // 输入框随内容自动增高（1 行 → 最多 5 行，之后内部滚动）
    var linkEl = $('linkInput');
    if (linkEl) {
      linkEl.addEventListener('input', function () { autoGrowLink(linkEl); });
      autoGrowLink(linkEl);
    }

    $('btnAll').onclick = function () {
      filteredItems().forEach(function (it) { checked[it.id] = true; });
      render();
    };
    $('btnNone').onclick = function () {
      filteredItems().forEach(function (it) { checked[it.id] = !checked[it.id]; });
      render();
    };

    $('btnBatch').onclick = async function () {
      var items = filteredItems().filter(function (it) { return checked[it.id]; });
      if (!items.length) return;
      if (items.length > 20) {
        setStatus('单次最多 20 个，已截取前 20 个', false);
        items = items.slice(0, 20);
      }

      var mode = $('batchQuality').value;
      var picks = items.map(function (it) {
        // 图文：没有档位，交给 SW 整组下载
        if (isImageItem(it)) return { itemId: it.id };

        var vs = usableVariants(it);
        var pick = null;
        if (mode === 'best') {
          pick = it.bestIndex;
        } else if (mode === 'nowm') {
          var noWm = vs.filter(function (v) { return v.hasWatermark === false; });
          pick = (noWm[0] ? it.variants.indexOf(noWm[0]) : it.bestIndex);
        } else {   // highest：按高度排
          var sorted = vs.slice().sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
          pick = (sorted[0] ? it.variants.indexOf(sorted[0]) : it.bestIndex);
        }
        return { itemId: it.id, variantIndex: pick };
      });

      setStatus('批量下载中…');
      var res = await send({ type: M.DOWNLOAD_BATCH, tabId: tabId, picks: picks });
      if (res.ok) setStatus('已开始，共 ' + res.total + ' 个（串行下载）', true);
      else setStatus('批量失败: ' + (res.reason || ''), false);
    };

    $('btnFolder').onclick = function () {
      send({ type: M.OPEN_FOLDER });
    };

    $('btnDiag').onclick = async function () {
      setStatus('正在收集诊断…');
      // 先向 content 要一次实时快照
      var contentSnap = await sendToTab({ type: 'VSD_PING_DIAG' });
      var res = await send({ type: M.EXPORT_DIAG, tabId: tabId });
      if (!res.ok) return setStatus('诊断导出失败', false);

      var data = res.diag || {};
      data.contentSnapshot = contentSnap && contentSnap.diag ? contentSnap.diag : { note: 'content script 无响应' };
      data.exportedAt = new Date().toISOString();

      var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'vsd-diag-' + Date.now() + '.json';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 5000);
      setStatus('诊断已导出，请把 JSON 文件发给开发者', true);
    };
  }

  function doRescan() {
    setStatus('重新扫描中…');
    sendToTab({ type: M.RESCAN }).then(function (r) {
      setTimeout(refresh, 800);
      if (!r.ok && r.reason === 'NO_CONTENT') {
        setStatus('页面脚本未响应，请刷新页面后重试', false);
      }
    });
  }

  /** 输入框高度跟随行数（上限由 CSS max-height 控制） */
  function autoGrowLink(el) {
    try {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 112) + 'px';
    } catch (e) {}
  }

  /** 从文本里抽出所有 http(s) 链接（支持一次贴多行/多种分隔符） */
  function extractUrls(text) {
    var arr = String(text || '').match(/https?:\/\/[^\s，,；;、"'<>]+/g) || [];
    var seen = {}, out = [];
    arr.forEach(function (u) {
      u = u.replace(/[)\]】。.]+$/, '');   // 去掉句末标点/右括号
      if (u && /^https?:\/\//i.test(u) && !seen[u]) { seen[u] = 1; out.push(u); }
    });
    return out;
  }

  async function doParse() {
    var el = $('linkInput');
    var text = String(el.value || '').trim();
    if (!text) return setStatus('先粘贴分享链接', false);

    var urls = extractUrls(text);

    // 没有任何完整 URL → 当分享口令处理（抖音/快手那种带文字的）
    if (!urls.length) {
      setStatus('解析中…');
      var r0 = await send({ type: M.PARSE_URL, text: text });
      if (r0.ok) {
        el.value = ''; autoGrowLink(el);
        setStatus('已打开视频页，抓到视频后自动开始下载', true);
        setTimeout(function () { window.close(); }, 600);
      } else {
        setStatus('解析失败: ' + (r0.reason || '未知'), false);
      }
      return;
    }

    // 单条：保持原有体验（打开页面后关掉 popup，用户直接看新标签）
    if (urls.length === 1) {
      setStatus('解析中…');
      var res = await send({ type: M.PARSE_URL, text: urls[0] });
      if (res.ok) {
        el.value = ''; autoGrowLink(el);
        setStatus('已打开视频页，抓到视频后自动开始下载', true);
        setTimeout(function () { window.close(); }, 600);
      } else {
        setStatus('解析失败: ' + (res.reason || '未知'), false);
      }
      return;
    }

    // 批量：一次交给 SW 串行开页（popup 关掉也不影响）
    setStatus('批量提交 ' + urls.length + ' 条…');
    var r = await send({ type: M.PARSE_URL, urls: urls });
    if (r && r.ok) {
      el.value = ''; autoGrowLink(el);
      setStatus('已提交 ' + urls.length + ' 条，逐页抓取后自动下载', true);
      setTimeout(function () { window.close(); }, 1200);
    } else {
      setStatus('批量解析失败: ' + ((r && r.reason) || '未知'), false);
    }
  }

  function setStatus(text, ok) {
    statusText.textContent = text;
    statusText.className = 'status' + (ok === true ? ' ok' : ok === false ? ' err' : '');
    if (text && ok !== undefined) {
      setTimeout(function () {
        if (statusText.textContent === text) statusText.textContent = '';
      }, 4000);
    }
  }

  boot();
})();
