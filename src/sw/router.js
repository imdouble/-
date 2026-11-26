/* ============================================================
 * router.js —— 消息分发
 * 统一处理来自 popup（runtime.onMessage）和 content（Port）的消息
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var M = VSD.M || {};

  var Manifest = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest)
    ? chrome.runtime.getManifest()
    : { version: '0.0.0' };

  /** 环境信息：popup 与诊断导出都要用 */
  function envInfo() {
    var out = {
      extVersion: Manifest.version || '0.0.0',
      manifestVersion: Manifest.manifest_version || 3,
      ua: (root.navigator && root.navigator.userAgent) || '',
      storageArea: VSD.store ? VSD.store.areaName : 'unknown',
      hasSession: VSD.store ? VSD.store.hasSession : false,
      ts: Date.now()
    };
    // 内核版本从 UA 里扒（360 的 chrome://version 用户看不到，这里给个参考）
    var m = /Chrome\/(\d+)\./.exec(out.ua);
    out.chromium = m ? parseInt(m[1], 10) : null;
    return out;
  }

  function permsInfo() {
    return new Promise(function (resolve) {
      if (!chrome.permissions || !chrome.permissions.contains) {
        return resolve({ generic: false, error: 'permissions API 不可用' });
      }
      chrome.permissions.contains({ origins: ['http://*/*', 'https://*/*'] }, function (has) {
        void chrome.runtime.lastError;
        resolve({ generic: !!has });
      });
    });
  }

  /**
   * @param {object} msg
   * @param {object} ctx {tabId, reply}
   * @returns {boolean} 是否异步响应（决定是否 return true）
   */
  /**
   * 最后活跃的 tab。popup 若拿不到当前 tab（activeTab 未生效、headless、
   * 或浏览器差异），用这个兜底，否则列表会整个空白 —— 用户只会看到"未检测到视频"。
   */
  var lastTabId = null;

  /* ---------- 粘贴链接解析下载 ---------- */

  /** 从分享口令文本里提取链接（口令里混着中文和 emoji，只能这么抠） */
  function extractUrl(text) {
    var m = /https?:\/\/[^\s"'，。；、「」【】]+/i.exec(String(text || ''));
    return m ? m[0] : '';
  }

  /**
   * 泛化解析：任何 http(s) 平台链接都开标签页自动抓取（不再只认抖音/快手）。
   * 落地页 content script 抓到作品 → autoDownloadCheck 自动下载。
   *
   * 抖音短链特殊处理：把 v.douyin.com/xxx 解析成 www.douyin.com/video/<id>，
   * 并记下目标 id —— 因为详情页会混进作者整个作品列表，必须锁定用户点的那一条。
   * 其它平台（微博/B站/X/小红书…）落地页通常只有单条作品，直接开原链接即可。
   */
  function handleParseUrl(msg, reply) {
    /**
     * 批量模式：popup 一次贴多行，这里串行开标签页。
     * 为什么放 SW 而不是 popup 里循环：popup 一关 JS 就没了，批量会中断。
     * 间隔 1.2s 避免同时开一堆标签被平台限流；只有第一条抢焦点。
     */
    if (Array.isArray(msg.urls) && msg.urls.length > 1) {
      var list = msg.urls.filter(function (u) { return typeof u === 'string' && /^https?:\/\//i.test(u); });
      if (!list.length) return reply({ ok: false, reason: '没有有效链接' });

      var opened = 0;
      var idx = 0;
      var replied = false;
      var done = function (r) { if (replied) return; replied = true; reply(r); };

      (function next() {
        if (idx >= list.length) {
          done({ ok: true, total: list.length, opened: opened });
          return;
        }
        var i = idx++;
        try {
          chrome.tabs.create({ url: list[i], active: (i === 0) }, function (tab) {
            void chrome.runtime.lastError;
            var tid = tab && tab.id;
            if (tid != null) {
              opened++;
              if (VSD.store.setPendingAuto) {
                Promise.resolve(VSD.store.setPendingAuto(tid, '')).catch(function () {});
              }
            }
            if (idx < list.length) setTimeout(next, 1200);
            else done({ ok: true, total: list.length, opened: opened });
          });
        } catch (e) {
          if (idx < list.length) setTimeout(next, 300);
          else done({ ok: true, total: list.length, opened: opened });
        }
      })();
      return;
    }

    var raw = (VSD.util && VSD.util.extractShareUrl)
      ? VSD.util.extractShareUrl(msg.text) : extractUrl(msg.text);
    if (!raw) return reply({ ok: false, reason: '没找到链接，请确认粘贴的是分享口令或网址' });
    if (!/^https?:\/\//i.test(raw)) {
      return reply({ ok: false, reason: '只支持 http/https 链接' });
    }

    function openIt(target, targetId) {
      try {
        chrome.tabs.create({ url: target, active: true }, function (tab) {
          void chrome.runtime.lastError;
          var tid = tab && tab.id;
          if (tid != null && VSD.store.setPendingAuto) {
            Promise.resolve(VSD.store.setPendingAuto(tid, targetId || '')).then(function () {
              reply({ ok: true, tabId: tid, url: target });
            }, function () {
              reply({ ok: true, tabId: tid, url: target });
            });
          } else {
            reply({ ok: true, tabId: tid, url: target });
          }
        });
      } catch (e) {
        reply({ ok: false, reason: 'OPEN_FAILED:' + ((e && e.message) || e) });
      }
    }

    // 抖音/火山短链：SW fetch 跟随重定向拿最终 /video/<id> 或 /note/<id>
    var isDouyinShort = /v\.douyin\.com\/|v\.kuaishou\.com\//i.test(raw);
    if (!isDouyinShort || typeof fetch !== 'function') {
      openIt(raw, '');
      return;
    }

    fetch(raw, { redirect: 'follow', credentials: 'omit' }).then(function (r) {
      var finalUrl = (r && r.url) || raw;
      var m = /\/(note|video)\/(\d+)/.exec(finalUrl);
      if (m) {
        var base = /kuaishou/i.test(finalUrl) ? 'https://www.kuaishou.com/short-video/' : 'https://www.douyin.com/';
        return openIt(base + m[1] + '/' + m[2], m[2]);
      }
      openIt(finalUrl, '');
    }).catch(function () { openIt(raw, ''); });
  }

  /**
   * 粘贴链接打开的 tab：抓到目标作品后自动开始下载。
   * - 分享链接若解析出了作品 id（pending.targetId），只下那一条；
   *   详情页会混进作者其它作品，不能拿第一条充数。
   * - 目标还没抓到就保留标记，等下一批 MEDIA_UPSERT。
   * - 图文作品（kind=image）整组图片一起下。
   */
  function autoDownloadCheck(tabId, items) {
    if (!items || !items.length) return;
    VSD.store.peekPendingAuto(tabId).then(function (pending) {
      if (!pending) return;
      var picked = VSD.model.pickAutoTarget(items, pending.targetId);
      if (!picked) return;
      VSD.store.takePendingAuto(tabId).then(function () {
        VSD.store.getSettings().then(function (settings) {
          if (picked.kind === 'image') {
            VSD.downloader.downloadAllImages(tabId, picked, settings);
          } else {
            VSD.downloader.startDownload({
              tabId: tabId,
              item: picked,
              variantIndex: picked.bestIndex,
              settings: settings
            });
          }
        });
      });
    });
  }

  /**
   * 直链过期 → 已触发重扫 → 扫到新数据后自动把刚才那条重新下载。
   * takePendingRetry 取走即删；新列表里没有这条就不丢标记，等下一轮。
   */
  function retryPendingCheck(tabId, items) {
    if (!items || !items.length) return;
    VSD.store.takePendingRetry(tabId).then(function (p) {
      if (!p || !p.itemId) return;
      var it = null;
      for (var i = 0; i < items.length; i++) {
        if (items[i] && items[i].id === p.itemId) { it = items[i]; break; }
      }
      if (!it) { VSD.store.setPendingRetry(tabId, p.itemId, p.attempt); return; }

      var usable = (it.kind === 'image')
        ? !!((it.images || []).length)
        : (it.variants || []).some(function (v) { return v.usable !== false; });
      if (!usable) { VSD.store.setPendingRetry(tabId, p.itemId, p.attempt); return; }

      VSD.store.getSettings().then(function (settings) {
        VSD.downloader.startDownload({
          tabId: tabId,
          item: it,
          variantIndex: it.kind === 'image' ? null : it.bestIndex,
          imageIndex: null,
          settings: settings,
          noRescan: (p.attempt || 0) >= 1    // 最多自动重试一轮，避免死循环
        });
      });
    });
  }

  function handle(msg, ctx) {
    var tabId = ctx.tabId;
    if (tabId != null) {
      // 只在变化时落盘，避免每条消息都写 storage
      if (lastTabId !== tabId && VSD.store) VSD.store.setLastTab(tabId);
      lastTabId = tabId;
    }
    var reply = ctx.reply || function () {};

    switch (msg.type) {
      case M.HELLO:
        reply({ ok: true, env: envInfo() });
        return false;

      case M.MEDIA_UPSERT:
        VSD.store.upsert(tabId, msg.items || []);
        autoDownloadCheck(tabId, msg.items || []);
        retryPendingCheck(tabId, msg.items || []);
        reply({ ok: true });
        return false;

      case M.PROBE_RESULT:
        if (VSD.downloader && VSD.downloader.onProbeResult) {
          VSD.downloader.onProbeResult(msg.reqId, msg.result);
        }
        reply({ ok: true });
        return false;

      case M.PARSE_URL:
        handleParseUrl(msg, reply);
        return true;

      case M.MEDIA_REMOVE:
        VSD.store.remove(tabId, msg.ids);
        reply({ ok: true });
        return false;

      case M.PING:
        reply({ ok: true, pong: true });
        return false;

      case M.DIAG:
        VSD.store.putDiag(tabId, msg.diag || {});
        reply({ ok: true });
        return false;

      case M.DL_PROGRESS:
        // 透传给 content（浮层进度）由 content 自己上报，这里只记录
        reply({ ok: true });
        return false;

      case M.DL_RESULT:
        if (msg.mode === 'blob') VSD.downloader.onBlobDone(tabId, msg);
        reply({ ok: true });
        return false;

      /* ---------- popup ---------- */
      case M.GET_STATE: {
        // tab 解析顺序：popup 指定的 → 内存里最后活跃的 → 持久化里最后活跃的
        Promise.resolve(tabId != null ? tabId : lastTabId)
          .then(function (t) {
            return t != null ? t : VSD.store.getLastTab();
          })
          .then(function (t) {
            return VSD.store.getAll(t).then(function (items) {
              // 指定 tab 没数据（popup 被当成活动 tab 等）→ 退到"最近有数据的那组"
              if (items.length) return { items: items, tab: t };
              return VSD.store.getLatestItems().then(function (i2) {
                return { items: i2, tab: t };
              });
            });
          })
          .then(function (r) {
            return Promise.all([
              VSD.store.getSettings(),
              VSD.store.getDiag(r.tab),
              permsInfo()
            ]).then(function (x) {
              reply({
                ok: true,
                items: r.items,
                settings: x[0],
                // 带上 SW 侧的图片格式决策统计（jpegTry/Ok/Fail）——
                // 排查"为什么这张还是 webp"时一眼就能看出是没转、转了失败、还是设置关了
                diag: Object.assign({}, x[1] || {}, {
                  img: (VSD.downloader && VSD.downloader.imgStats) ? VSD.downloader.imgStats() : null
                }),
                perms: x[2],
                env: envInfo()
              });
            });
          })
          .catch(function (e) {
            U.err('GET_STATE', e);
            reply({ ok: false, reason: 'STATE_FAILED' });
          });
        return true;
      }

      case M.DOWNLOAD:
        VSD.store.getAll(tabId).then(function (items) {
          var item = findItem(items, msg.itemId);
          if (!item) return reply({ ok: false, reason: 'ITEM_NOT_FOUND' });
          return VSD.store.getSettings().then(function (settings) {
            var r = VSD.downloader.startDownload({
              tabId: tabId, item: item,
              variantIndex: msg.variantIndex,
              // 图文：不传 imageIndex = 整组下载
              imageIndex: (msg.imageIndex == null ? null : msg.imageIndex),
              settings: settings
            });
            reply({ ok: true, total: r && r.total });
          });
        });
        return true;

      case M.DOWNLOAD_BATCH:
        VSD.store.getAll(tabId).then(function (items) {
          var byId = {};
          items.forEach(function (it) { byId[it.id] = it; });
          return VSD.store.getSettings().then(function (settings) {
            var r = VSD.downloader.batch(tabId, msg.picks || [], byId, settings);
            reply(r);
          });
        });
        return true;

      case M.OPEN_FOLDER:
        try {
          if (chrome.downloads && chrome.downloads.showDefaultFolder) {
            chrome.downloads.showDefaultFolder();
            reply({ ok: true });
          } else {
            reply({ ok: false, reason: 'SHOW_DEFAULT_FOLDER_UNSUPPORTED' });
          }
        } catch (e) {
          reply({ ok: false, reason: 'EXCEPTION:' + ((e && e.message) || e) });
        }
        return false;

      case M.SET_SETTINGS:
        VSD.store.setSettings(msg.settings || {}).then(function (s) {
          reply({ ok: true, settings: s });
        });
        return true;

      case M.RESCAN:
        try {
          if (VSD.sendToTab) VSD.sendToTab(tabId, { type: M.SCAN_NOW });
          else chrome.tabs.sendMessage(tabId, { type: M.SCAN_NOW }, function () { void chrome.runtime.lastError; });
          reply({ ok: true });
        } catch (e) { reply({ ok: false }); }
        return false;

      case M.EXPORT_DIAG:
        Promise.all([
          VSD.store.getAll(tabId),
          VSD.store.getDiag(tabId),
          VSD.store.getDownloadLog(),
          VSD.store.getSettings(),
          permsInfo()
        ]).then(function (r) {
          reply({
            ok: true,
            diag: {
              env: envInfo(),
              perms: r[4],
              settings: r[3],
              contentDiag: r[1] || null,
              items: r[0],
              downloadLog: r[2],
              inflight: (VSD.downloader.inflight ? VSD.downloader.inflight.size : 0)
            }
          });
        });
        return true;

      default:
        reply({ ok: false, reason: 'UNKNOWN_TYPE' });
        return false;
    }
  }

  function findItem(items, id) {
    for (var i = 0; i < items.length; i++) if (items[i].id === id) return items[i];
    return null;
  }

  VSD.router = {
    handle: handle,
    envInfo: envInfo,
    permsInfo: permsInfo
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
