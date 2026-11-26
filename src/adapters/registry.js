/* ============================================================
 * registry.js —— 适配器注册与分发
 * 加载顺序依赖：util / protocol / watermark / quality / model 必须先载入
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var SITE = VSD.SITE;

  /** 站点 host 匹配表（顺序即优先级，越具体越靠前） */
  var HOST_RULES = [
    { re: /(^|\.)douyin\.com$/i,            site: SITE.DOUYIN },
    { re: /(^|\.)iesdouyin\.com$/i,         site: SITE.DOUYIN },
    { re: /(^|\.)tiktok\.com$/i,            site: SITE.TIKTOK },
    { re: /(^|\.)kuaishou\.com$/i,          site: SITE.KUAISHOU },
    { re: /(^|\.)kuaishou\.cn$/i,           site: SITE.KUAISHOU },
    { re: /(^|\.)gifshow\.com$/i,           site: SITE.KUAISHOU },
    { re: /(^|\.)weibo\.com$/i,             site: SITE.WEIBO },
    { re: /(^|\.)weibo\.cn$/i,              site: SITE.WEIBO },
    { re: /(^|\.)sina\.com\.cn$/i,          site: SITE.WEIBO },
    { re: /(^|\.)xiaohongshu\.com$/i,       site: SITE.XIAOHONGSU },
    { re: /(^|\.)xhslink\.com$/i,           site: SITE.XIAOHONGSU },
    { re: /(^|\.)zhihu\.com$/i,             site: SITE.ZHIHU },
    { re: /(^|\.)zhimg\.com$/i,             site: SITE.ZHIHU },
    { re: /(^|\.)ixigua\.com$/i,            site: SITE.XIGUA },
    { re: /(^|\.)toutiao\.com$/i,           site: SITE.XIGUA },
    { re: /(^|\.)snssdk\.com$/i,            site: SITE.XIGUA },
    { re: /(^|\.)bilibili\.com$/i,          site: SITE.BILIBILI },
    { re: /(^|\.)bili\.com$/i,              site: SITE.BILIBILI },
    { re: /(^|\.)bilivideo\.com$/i,         site: SITE.BILIBILI },
    { re: /(^|\.)hdslb\.com$/i,             site: SITE.BILIBILI },
    { re: /(^|\.)twitter\.com$/i,           site: SITE.TWITTER },
    { re: /(^|\.)x\.com$/i,                 site: SITE.TWITTER },
    { re: /(^|\.)twimg\.com$/i,             site: SITE.TWITTER },
    { re: /(^|\.)instagram\.com$/i,         site: SITE.INSTAGRAM },
    { re: /(^|\.)cdninstagram\.com$/i,      site: SITE.INSTAGRAM },
    { re: /(^|\.)fbcdn\.net$/i,             site: SITE.INSTAGRAM }
  ];

  /** 适配器注册表：site → 适配器变量（在 adapterFor/parseApi 里懒解析，避免加载顺序问题） */
  var ADAPTER_KEYS = {
    douyin: 'douyin', kuaishou: 'kuaishou',
    weibo: 'weibo', xiaohongshu: 'xiaohongshu', zhihu: 'zhihu',
    xigua: 'xigua', bilibili: 'bilibili', twitter: 'twitter', tiktok: 'tiktok',
    instagram: 'instagram'
  };

  function hostOf(url) {
    try {
      return new URL(url, root.location ? root.location.href : 'https://x/').hostname;
    } catch (e) { return ''; }
  }

  /** 判断当前页面属于哪个站点 */
  function siteOf(url) {
    var h = hostOf(url || (root.location && root.location.href) || '');
    for (var i = 0; i < HOST_RULES.length; i++) {
      if (HOST_RULES[i].re.test(h)) return HOST_RULES[i].site;
    }
    return SITE.GENERIC;
  }

  /** 取适配器（具体平台 → 对应适配器；未知 → base 通用兜底） */
  function adapterFor(site) {
    var key = ADAPTER_KEYS[site];
    return (key && VSD.adapters && VSD.adapters[key]) || VSD.adapters.base;
  }

  /**
   * 遍历所有已加载的适配器，返回 matchApi(url) 为真的那一个。
   * 平台适配器的 matchApi 都带自家域名/端点特征，不会误命中。
   */
  function adapterForApi(url) {
    if (!url || !VSD.adapters) return null;
    var u = String(url);
    for (var key in ADAPTER_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(ADAPTER_KEYS, key)) continue;
      var ad = VSD.adapters[ADAPTER_KEYS[key]];
      if (ad && typeof ad.matchApi === 'function') {
        try { if (ad.matchApi(u)) return ad; } catch (e) {}
      }
    }
    return null;
  }

  /**
   * 这个 URL 的响应值得解析吗？（hook 里调用，决定是否读 body）
   * 遍历所有平台适配器；只有明确命中自家 API 端点才解析，避免读无关 JSON 浪费性能。
   */
  function shouldInspect(url) {
    return !!adapterForApi(url);
  }

  /**
   * 解析 API 响应 → MediaItem[]
   * @param {string} url 请求 URL
   * @param {object} json 已解析的响应体
   * @param {string} requestBody POST 请求体（快手 graphql 需要读 operationName）
   * @returns {Array}
   */
  function parseApi(url, json, requestBody) {
    if (!json || typeof json !== 'object') return [];
    var ad = adapterForApi(url);
    if (!ad || typeof ad.parse !== 'function') return [];
    try {
      return ad.parse(String(url || ''), json, requestBody) || [];
    } catch (e) {
      if (VSD.util) VSD.util.err('registry.parseApi 异常', e);
    }
    return [];
  }

  /**
   * 页面兜底扫描（API hook 没命中时用）
   * @param {string} site
   * @returns {Array} MediaItem[]
   */
  function scanPage(site) {
    var items = [];
    try {
      if (site === SITE.GENERIC) {
        // 其它网站：逐视频拆分扫描，不混入平台适配器
        if (VSD.adapters.base && VSD.adapters.base.scanGeneric) {
          items = items.concat(VSD.adapters.base.scanGeneric() || []);
        }
      } else {
        var ad = adapterFor(site);
        if (ad && ad.scan) items = items.concat(ad.scan() || []);
        // 通用层永远再跑一次，兜住播放器/DOM 里能直接拿到的直链
        if (VSD.adapters.base && VSD.adapters.base.scan) {
          items = items.concat(VSD.adapters.base.scan() || []);
        }
      }
    } catch (e) {
      if (VSD.util) VSD.util.err('registry.scanPage 异常', e);
    }
    return items;
  }

  VSD.adapters = VSD.adapters || {};
  VSD.registry = {
    siteOf: siteOf,
    hostOf: hostOf,
    adapterFor: adapterFor,
    adapterForApi: adapterForApi,
    shouldInspect: shouldInspect,
    parseApi: parseApi,
    scanPage: scanPage,
    ADAPTER_KEYS: ADAPTER_KEYS,
    HOST_RULES: HOST_RULES
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
