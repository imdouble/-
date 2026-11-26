/* ============================================================
 * protocol.js —— 消息类型常量 + 站点常量
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});

  /** 消息类型枚举 */
  var M = {
    /* content(ISOLATED) → SW */
    HELLO:            'VSD_HELLO',          // {tabId?, site, url}
    MEDIA_UPSERT:     'VSD_MEDIA_UPSERT',   // {items:[MediaItem]}  增量，幂等
    MEDIA_REMOVE:     'VSD_MEDIA_REMOVE',   // {ids:[] | 'ALL'}
    PING:             'VSD_PING',           // 保活
    DL_PROGRESS:      'VSD_DL_PROGRESS',    // {itemId, loaded, total, mode}
    DL_RESULT:        'VSD_DL_RESULT',      // {itemId, ok, reason, mode}
    BLOCKED:          'VSD_BLOCKED',        // {site, reason} 风控/需登录
    DIAG:             'VSD_DIAG',           // 诊断信息上报

    /* popup → SW */
    GET_STATE:        'VSD_GET_STATE',      // {tabId} → {items, settings, env}
    DOWNLOAD:         'VSD_DOWNLOAD',       // {tabId, itemId, variantIndex}
    DOWNLOAD_BATCH:   'VSD_DOWNLOAD_BATCH', // {tabId, picks:[{itemId,variantIndex}]}
    OPEN_FOLDER:      'VSD_OPEN_FOLDER',
    SET_SETTINGS:     'VSD_SET_SETTINGS',
    RESCAN:           'VSD_SCAN_NOW',
    EXPORT_DIAG:      'VSD_EXPORT_DIAG',
    PARSE_URL:        'VSD_PARSE_URL',         // {text} 粘贴的分享文案 → 解析并打开作品页

    /* SW → content(ISOLATED) */
    SCAN_NOW:         'VSD_SCAN_NOW',
    FALLBACK:         'VSD_DOWNLOAD_FALLBACK', // {url, filename, itemId}
    ROUTE_CHANGED:    'VSD_ROUTE_CHANGED',
    PLAY:             'VSD_PLAY',              // {itemId, variantIndex} 页面内播放
    PROBE_URL:        'VSD_PROBE_URL',         // {url, reqId} 预检直链是否还有效
    SW_BLOB:          'VSD_SW_BLOB',           // {dataUrl, filename, itemId} SW 已 fetch 全字节，交给 ISOLATED 用 a[download] 落盘（绕开 360 对 chrome.downloads 的截断）

    /* ISOLATED ⇄ MAIN（走 CustomEvent 桥） */
    API_JSON:         'VSD_API_JSON',          // up: {url, requestBody, json}
    SCANNED:          'VSD_SCANNED',           // up: {items:[MediaItem]}
    DO_BLOB_DOWNLOAD: 'VSD_DO_BLOB_DOWNLOAD',  // down: {url, filename, itemId}
    BLOB_PROGRESS:    'VSD_BLOB_PROGRESS',     // up
    BLOB_DONE:        'VSD_BLOB_DONE',         // up
    PROBE_RESULT:     'VSD_PROBE_RESULT'       // up: {reqId, result}
  };

  /** 站点标识 */
  var SITE = {
    DOUYIN:      'douyin',
    KUAISHOU:    'kuaishou',
    WEIBO:       'weibo',
    XIAOHONGSU:  'xiaohongshu',
    ZHIHU:       'zhihu',
    XIGUA:       'xigua',
    BILIBILI:    'bilibili',
    TWITTER:     'twitter',
    TIKTOK:      'tiktok',
    INSTAGRAM:   'instagram',
    GENERIC:     'generic'
  };

  /** 站点中文名（用于下载子目录） */
  var SITE_LABEL = {
    douyin:      '抖音',
    kuaishou:    '快手',
    weibo:       '微博',
    xiaohongshu: '小红书',
    zhihu:       '知乎',
    xigua:       '西瓜视频',
    bilibili:    '哔哩哔哩',
    twitter:     'X',
    tiktok:      'TikTok',
    instagram:   'Instagram',
    generic:     '网页视频'
  };

  /** 来源标签（popup 展示，让用户判断可信度） */
  var SOURCE_LABEL = {
    'douyin.download_addr':  'API',
    'douyin.logo_addr':      'API',
    'douyin.play_addr':      'API',
    'douyin.bit_rate':       'API',
    'douyin.player':         '播放器',
    'douyin.origin_image':   'API原图',
    'douyin.display_image':  'API展示图',
    'douyin.image_download': 'API',
    'douyin.image':          'API',
    'douyin.owner_watermark': 'API水印',
    'douyin.user_watermark': 'API水印',
    'douyin.dom_image':      '页面图片',
    'ks.photoUrl':           'API',
    'ks.manifest':           'API',
    'ks.player':             '播放器',
    'weibo.api':             'API',
    'weibo.dom':             '页面',
    'xhs.api':               'API',
    'xhs.dom':               '页面',
    'zhihu.api':             'API',
    'zhihu.state':           '页面数据',
    'zhihu.dom':             '页面',
    'xigua.api':             'API',
    'xigua.state':           '页面数据',
    'bili.api':              'API',
    'bili.dash':             'API分流',
    'bili.state':            '页面数据',
    'twitter.api':           'API',
    'tiktok.api':            'API',
    'performance':           '性能条目',
    'dom':                   'DOM'
  };

  /** 跨 world 桥的 CustomEvent 名 */
  var BRIDGE_EVENT = '__VSD_BRIDGE__';

  VSD.M = M;
  VSD.SITE = SITE;
  VSD.SITE_LABEL = SITE_LABEL;
  VSD.SOURCE_LABEL = SOURCE_LABEL;
  VSD.BRIDGE_EVENT = BRIDGE_EVENT;
})(typeof globalThis !== 'undefined' ? globalThis : this);
