/* ============================================================
 * service_worker.js —— MV3 后台入口
 *
 * 铁律：监听器必须在顶层【同步】注册，绝不能放在 await 之后，
 * 否则 SW 被唤醒时监听器还没注册，消息直接丢失。
 * classic worker（不写 type:module）才能用 importScripts。
 * ============================================================ */

importScripts(
  '../shared/util.js',
  '../shared/protocol.js',
  '../shared/watermark.js',
  '../shared/quality.js',
  '../shared/model.js',
  '../shared/mux.js',
  'vendor/mp4box.all.min.js',
  'muxer.js',
  'store.js',
  'filename.js',
  'downloader.js',
  'router.js'
);

var VSD = self.VSD || {};
var U = VSD.util || {};
var M = VSD.M || {};

/* ---------- DNR：给各平台 CDN 补 Referer + CORS 头 ----------
 * 通用问题（在 Ins/TikTok/B站上都实测过）：
 *   ① 页面上下文 fetch —— CDN 不返回 Access-Control-Allow-Origin → 浏览器拒；
 *   ② 扩展发起下载（chrome.downloads）—— 没有 Referer → CDN 返回 403 错误页；
 *   ③ fetch 带 Range 头会先发 OPTIONS 预检，缺 Allow-Headers 直接失败。
 * 解法：按平台分别注册规则，请求补 Referer、响应补 CORS 三件套。
 *
 * ⚠️ domains 只写**媒体 CDN 域**，绝不能包含主站域（改主站请求的 Referer 会搞坏页面）。
 * ⚠️ 360 不支持 DNR（动态规则注册恒为空，实测）→ 静默失败，靠 ISO fetch 的
 *    chrome.downloads 回退兜底；Chrome/Edge 正常生效。
 */
var PLATFORM_NET_RULES = [
  { id: 1001, ref: 'https://www.bilibili.com/',  domains: ['bilivideo.com', 'bilivideo.cn', 'mountaintoys.cn', 'hdslb.com'] },
  { id: 1002, ref: 'https://www.instagram.com/', domains: ['cdninstagram.com', 'fbcdn.net'] },
  { id: 1003, ref: 'https://www.tiktok.com/',    domains: ['tiktokcdn.com', 'tiktokv.com', 'webapp-prime.tiktok.com'] },
  { id: 1004, ref: 'https://www.douyin.com/',    domains: ['douyinvod.com', 'douyinpic.com', 'douyinstatic.com', 'byteimg.com', 'bytedance.com'] },
  { id: 1005, ref: 'https://www.kuaishou.com/',  domains: ['kwaicdn.com', 'yximgs.com', 'ksyungsl.com', 'kscdn.com', 'kwimgs.com'] },
  { id: 1006, ref: 'https://weibo.com/',         domains: ['weibocdn.com', 'sinaimg.cn'] },
  { id: 1007, ref: 'https://www.xiaohongshu.com/', domains: ['xhscdn.com'] },
  { id: 1008, ref: 'https://www.zhihu.com/',     domains: ['zhimg.com'] },
  { id: 1009, ref: 'https://www.ixigua.com/',    domains: ['ixigua.com', 'pstatp.com'] },
  { id: 1010, ref: 'https://x.com/',             domains: ['twimg.com'] }
];

function buildNetRule(cfg) {
  return {
    id: cfg.id,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: [
        { header: 'referer', operation: 'set', value: cfg.ref }
      ],
      responseHeaders: [
        { header: 'access-control-allow-origin', operation: 'set', value: cfg.ref.replace(/\/$/, '') },
        { header: 'access-control-allow-credentials', operation: 'set', value: 'true' },
        { header: 'access-control-allow-headers', operation: 'set', value: 'Range, Content-Type' }
      ]
    },
    condition: {
      requestDomains: cfg.domains,
      resourceTypes: ['xmlhttprequest', 'media', 'other']
    }
  };
}

function installPlatformNetRules() {
  try {
    if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) return;
    chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: PLATFORM_NET_RULES.map(function (r) { return r.id; }),
      addRules: PLATFORM_NET_RULES.map(buildNetRule)
    }, function () {
      var le = chrome.runtime.lastError;
      if (le) { try { console.warn('[VSD] DNR 规则注册失败:', le.message); } catch (e) {} }
      else { try { console.log('[VSD] DNR 规则已注册 ' + PLATFORM_NET_RULES.length + ' 条'); } catch (e) {} }
    });
  } catch (e) {}
}
installPlatformNetRules();

/* ---------- Port：content script 长连接 ---------- */
var portsByTab = {};   // tabId → Port，用于 SW 主动下发（FALLBACK/RESCAN/PLAY）

chrome.runtime.onConnect.addListener(function (port) {
  if (port.name !== 'vsd') return;
  var tabId = (port.sender && port.sender.tab && port.sender.tab.id) != null
    ? port.sender.tab.id
    : null;

  if (tabId != null) portsByTab[tabId] = port;
  port.onDisconnect.addListener(function () {
    try { if (tabId != null && portsByTab[tabId] === port) delete portsByTab[tabId]; } catch (e) {}
  });

  port.onMessage.addListener(function (msg) {
    if (!msg || !msg.type) return;
    VSD.router.handle(msg, {
      tabId: tabId,
      reply: function (r) {
        try { port.postMessage(Object.assign({ __ack: msg.type }, r || {})); } catch (e) {}
      }
    });
  });
});

/**
 * SW → content 下发：优先走长连接（不依赖 host_permissions，对"其它网站"也有效），
 * 失败再回退到 tabs.sendMessage。
 */
VSD.sendToTab = function (tabId, msg) {
  try {
    var p = portsByTab[tabId];
    if (p) { p.postMessage(msg); return true; }
  } catch (e) {}
  try {
    chrome.tabs.sendMessage(tabId, msg, function () { void chrome.runtime.lastError; });
    return true;
  } catch (e) { return false; }
};

/* ---------- runtime.onMessage：popup / 一次性消息 ---------- */
chrome.runtime.onMessage.addListener(function (msg, sender, reply) {
  if (!msg || !msg.type) return false;
  var tabId = (sender && sender.tab && sender.tab.id) != null
    ? sender.tab.id
    : (msg.tabId != null ? msg.tabId : null);
  return VSD.router.handle(msg, { tabId: tabId, reply: reply });
});

/* ---------- 下载事件 ---------- */
chrome.downloads.onChanged.addListener(function (delta) {
  try { VSD.downloader.onChanged(delta); } catch (e) { U.err('onChanged', e); }
});

chrome.downloads.onDeterminingFilename.addListener(function (item, suggest) {
  try { VSD.downloader.onDeterminingFilename(item, suggest); } catch (e) { suggest(); }
});

/* ---------- 生命周期 ---------- */
chrome.runtime.onInstalled.addListener(function (details) {
  U.log('已安装/更新', details.reason);
  if (details.reason === 'install') {
    VSD.store.setSettings(VSD.store.DEFAULT_SETTINGS);
  }
});

chrome.runtime.onStartup.addListener(function () {
  U.log('浏览器启动，SW 唤醒');
});

/* ---------- 标签页关闭：清理该页数据 ---------- */
chrome.tabs.onRemoved.addListener(function (tabId) {
  try { VSD.store.clearTab(tabId); } catch (e) {}
});

U.log('Service Worker 已就绪 (storage=' + (VSD.store ? VSD.store.areaName : '?') + ')');
