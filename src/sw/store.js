/* ============================================================
 * store.js —— 持久化封装
 *
 * SW 内存是易失的（30s 空闲就休眠），所以唯一可信状态放在 storage。
 * session storage 浏览器重启自动清空，正好适合存抓到的临时元数据。
 * 若 360 裁剪了 storage.session，降级到 local + 启动时清理。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};

  var hasSession = !!(chrome.storage && chrome.storage.session);
  var area = hasSession ? chrome.storage.session : chrome.storage.local;
  var areaName = hasSession ? 'session' : 'local';
  /**
   * 设置必须落在 persistent 区。
   * 之前和 items 共用 session（内存态）→ 360 一重启设置就没了，
   * 用户会看到"我明明设过，怎么又变回去了"。session 只放抓到的临时数据。
   */
  var cfgArea = chrome.storage.local;

  var KEY_ITEMS = 'vsd_items_';        // + tabId
  var KEY_DIAG = 'vsd_diag_';          // + tabId
  var KEY_SETTINGS = 'vsd_settings';
  var KEY_DL_LOG = 'vsd_dl_log';
  var KEY_LAST_TAB = 'vsd_last_tab';
  var KEY_PENDING_AUTO = 'vsd_pending_auto_';   // + tabId

  var DEFAULT_SETTINGS = {
    dirDepth: 2,          // 目录层级：1=只有站点，2=站点/作者
    stripEmoji: false,
    skipNoAudio: true,    // 跳过无声的 DASH 纯视频流
    preferNoWatermark: true,
    imgJpeg: true,        // 图片统一转 JPG（抖音图集只给 webp，用户要 jpg）
    genericEnabled: true  // 全站通用嗅探：抖音/快手之外的网页视频也能抓取
  };

  /* ---------- 底层读写 ---------- */
  function readFrom(a, key) {
    return new Promise(function (resolve) {
      try {
        a.get(key, function (res) {
          void chrome.runtime.lastError;
          resolve(res && res[key]);
        });
      } catch (e) { resolve(undefined); }
    });
  }

  function writeTo(a, key, value) {
    return new Promise(function (resolve) {
      try {
        var obj = {};
        obj[key] = value;
        a.set(obj, function () {
          void chrome.runtime.lastError;
          resolve(true);
        });
      } catch (e) { resolve(false); }
    });
  }

  function read(key) { return readFrom(area, key); }
  function write(key, value) { return writeTo(area, key, value); }
  function readCfg(key) { return readFrom(cfgArea, key); }
  function writeCfg(key, value) { return writeTo(cfgArea, key, value); }

  /* ---------- items（按 tabId 分桶，防抖写） ---------- */
  var pending = {};        // tabId → {items:Map, timer}
  var memory = {};         // tabId → Map<id, item>

  function bucket(tabId) {
    if (!memory[tabId]) memory[tabId] = new Map();
    return memory[tabId];
  }

  function flush(tabId) {
    if (pending[tabId]) { clearTimeout(pending[tabId]); pending[tabId] = null; }
    var m = memory[tabId];
    if (!m) return Promise.resolve();
    var arr = [];
    m.forEach(function (v) { arr.push(v); });
    return write(KEY_ITEMS + tabId, arr);
  }

  function scheduleFlush(tabId) {
    if (pending[tabId]) clearTimeout(pending[tabId]);
    pending[tabId] = setTimeout(function () {
      pending[tabId] = null;
      flush(tabId);
    }, 300);
  }

  /** 幂等合并写入 */
  function upsert(tabId, items) {
    var m = bucket(tabId);
    (items || []).forEach(function (it) {
      if (!it || !it.id) return;
      m.set(it.id, it);
    });
    scheduleFlush(tabId);
  }

  function getAll(tabId) {
    return read(KEY_ITEMS + tabId).then(function (arr) {
      var m = bucket(tabId);
      if (Array.isArray(arr)) {
        arr.forEach(function (it) { if (it && it.id) m.set(it.id, it); });
      }
      var out = [];
      m.forEach(function (v) { out.push(v); });
      return out.sort(function (a, b) { return (b.discoveredAt || 0) - (a.discoveredAt || 0); });
    });
  }

  function remove(tabId, ids) {
    var m = bucket(tabId);
    if (ids === 'ALL') m.clear();
    else (ids || []).forEach(function (id) { m.delete(id); });
    scheduleFlush(tabId);
  }

  function clearTab(tabId) {
    delete memory[tabId];
    try { area.remove(KEY_ITEMS + tabId, function () { void chrome.runtime.lastError; }); } catch (e) {}
  }

  /* ---------- 诊断 ---------- */
  function putDiag(tabId, diag) {
    return write(KEY_DIAG + tabId, diag);
  }

  function getDiag(tabId) {
    return read(KEY_DIAG + tabId);
  }

  /**
   * 兜底：不管 tab，直接取"最近抓到过数据"的那组。
   * 场景：popup 被浏览器当成活动 tab（headless / 某些窗口状态），
   * 或 activeTab 没生效时，按 tabId 查会得到空列表。
   */
  function getLatestItems() {
    return new Promise(function (resolve) {
      try {
        area.get(null, function (all) {
          void chrome.runtime.lastError;
          var best = [], bestTs = 0;
          Object.keys(all || {}).forEach(function (k) {
            if (k.indexOf(KEY_ITEMS) !== 0) return;
            var arr = all[k];
            if (!Array.isArray(arr) || !arr.length) return;
            var ts = 0;
            arr.forEach(function (i) { if ((i.discoveredAt || 0) > ts) ts = i.discoveredAt || 0; });
            if (ts > bestTs) { bestTs = ts; best = arr; }
          });
          resolve(best);
        });
      } catch (e) { resolve([]); }
    });
  }

  /* ---------- 最后活跃的 tab ---------- */
  /**
   * 必须持久化：SW 空闲 30s 就休眠，内存变量会丢。
   * popup 的 activeTab 拿不到当前 tab 时（未授权 / 扩展页面自身），靠它兜底。
   */
  function setLastTab(tabId) {
    lastTabCache = tabId;
    return write(KEY_LAST_TAB, tabId);
  }

  function getLastTab() {
    if (lastTabCache != null) return Promise.resolve(lastTabCache);
    return read(KEY_LAST_TAB).then(function (v) {
      lastTabCache = (v == null ? null : v);
      return lastTabCache;
    });
  }
  var lastTabCache = null;

  /* ---------- 粘贴链接解析：待自动下载标记 ---------- */
  /**
   * popup 粘贴分享链接 → 打开新标签 → 该标签抓到目标作品后自动下载。
   * 标记"取走即删"。targetId 是解析出来的作品 id（/note/<id> 或 /video/<id>），
   * 非空时只自动下那一条（详情页会混进作者其它作品，不能拿第一条充数）。
   */
  function setPendingAuto(tabId, targetId) {
    return write(KEY_PENDING_AUTO + tabId, { ts: Date.now(), targetId: targetId || '' });
  }

  function normPending(v) {
    if (v == null) return null;
    if (typeof v === 'number') return { ts: v, targetId: '' };
    return { ts: v.ts || 0, targetId: v.targetId || '' };
  }

  /** 只看不清除：目标还没抓到时保留标记，等下一批 MEDIA_UPSERT */
  function peekPendingAuto(tabId) {
    return read(KEY_PENDING_AUTO + tabId).then(normPending);
  }

  function takePendingAuto(tabId) {
    return read(KEY_PENDING_AUTO + tabId).then(function (v) {
      if (v == null) return null;
      try { area.remove(KEY_PENDING_AUTO + tabId, function () { void chrome.runtime.lastError; }); } catch (e) {}
      return normPending(v);
    });
  }

  /* ---------- 直链过期后的"重扫自动重下"标记 ---------- */
  var KEY_PENDING_RETRY = 'vsd_pending_retry_';   // + tabId → {itemId, attempt}

  function setPendingRetry(tabId, itemId, attempt) {
    return write(KEY_PENDING_RETRY + tabId, { itemId: itemId, attempt: attempt || 0 });
  }

  function takePendingRetry(tabId) {
    return read(KEY_PENDING_RETRY + tabId).then(function (v) {
      if (v == null) return null;
      try { area.remove(KEY_PENDING_RETRY + tabId, function () { void chrome.runtime.lastError; }); } catch (e) {}
      return v;
    });
  }

  /* ---------- 下载日志（环形，最多 50 条，供诊断导出） ---------- */
  function logDownload(rec) {
    return read(KEY_DL_LOG).then(function (arr) {
      arr = Array.isArray(arr) ? arr : [];
      // 只存必要的字段，别把整个 item 塞进去
      arr.push({
        t: Date.now(),
        itemId: rec.itemId,
        site: rec.site,
        quality: rec.quality,
        mode: rec.mode,
        ok: rec.ok,
        reason: rec.reason || '',
        tries: rec.tries || 0,
        url: String(rec.url || '').slice(0, 160)
      });
      if (arr.length > 50) arr = arr.slice(-50);
      return write(KEY_DL_LOG, arr);
    });
  }

  function getDownloadLog() {
    return read(KEY_DL_LOG).then(function (arr) { return Array.isArray(arr) ? arr : []; });
  }

  function clearDownloadLog() { return write(KEY_DL_LOG, []); }

  /* ---------- 设置 ---------- */
  function getSettings() {
    return readCfg(KEY_SETTINGS).then(function (s) {
      return Object.assign({}, DEFAULT_SETTINGS, s || {});
    });
  }

  function setSettings(patch) {
    return getSettings().then(function (cur) {
      var next = Object.assign({}, cur, patch || {});
      return writeCfg(KEY_SETTINGS, next).then(function () { return next; });
    });
  }

  VSD.store = {
    hasSession: hasSession,
    areaName: areaName,
    upsert: upsert,
    getAll: getAll,
    remove: remove,
    clearTab: clearTab,
    flush: flush,
    putDiag: putDiag,
    getDiag: getDiag,
    setLastTab: setLastTab,
    getLastTab: getLastTab,
    logDownload: logDownload,
    getDownloadLog: getDownloadLog,
    clearDownloadLog: clearDownloadLog,
    getSettings: getSettings,
    setSettings: setSettings,
    getLatestItems: getLatestItems,
    setPendingAuto: setPendingAuto,
    peekPendingAuto: peekPendingAuto,
    takePendingAuto: takePendingAuto,
    setPendingRetry: setPendingRetry,
    takePendingRetry: takePendingRetry,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
