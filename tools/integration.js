/* ============================================================
 * integration.js —— 无浏览器集成测试
 *
 * 本机的 Chrome/Edge 拒绝启用未打包扩展（--load-extension 无效），
 * 所以 e2e.js 跑不起来。这里用最小 DOM/浏览器 API stub 加载真实
 * content script 代码，验证核心链路：
 *
 *   fetch/XHR hook → 适配器解析 → CustomEvent 桥 → ISOLATED merge 归并
 *
 * 覆盖不了真实浏览器行为（world 隔离、注入时机），但能验证
 * 最容易出错的 hook 拦截、字段解析、跨 world 消息、幂等归并。
 *
 * 用法: node tools/integration.js
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
/**
 * 在独立 vm 上下文里执行源码。比污染 globalThis 干净：
 * 源码里的 globalThis / window / document 都是沙箱的一等公民。
 */
function loadInto(sandbox, rel) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox, { filename: rel });
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* ============================================================
 * 最小浏览器 stub
 * ============================================================ */
function makeEnv(pageUrl) {
  const listeners = {};
  const docListeners = {};

  class CustomEventStub {
    constructor(type, opt) { this.type = type; this.detail = opt && opt.detail; }
  }
  class EventStub {
    constructor(type) { this.type = type; }
  }

  const doc = {
    readyState: 'complete',
    title: '集成测试页',
    fullscreenElement: null,
    documentElement: {},
    body: {
      appendChild: function () {}, removeChild: function () {},
      querySelectorAll: function () { return []; }
    },
    querySelectorAll: function () { return []; },
    createElement: function (tag) {
      return { tagName: tag, style: {}, setAttribute: function () {}, appendChild: function () {} };
    },
    addEventListener: function (type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener: function () {},
    dispatchEvent: function (e) {
      (docListeners[e.type] || []).forEach(function (fn) { fn(e); });
      return true;
    }
  };

  const performanceStub = {
    getEntriesByType: function (type) {
      if (type !== 'resource') return [];
      return [
        { name: 'https://v3.douyinvod.com/perf/video/tos/cn/x.mp4?watermark=0', encodedBodySize: 0 },
        { name: 'https://cdn.example.com/other/x.mp4', encodedBodySize: 1234567 }
      ];
    }
  };

  const win = {
    location: { href: pageUrl },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/132.0.0.0 Safari/537.36' },
    document: doc,
    performance: performanceStub,
    CustomEvent: CustomEventStub,
    Event: EventStub,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: function () { return 0; },
    clearInterval: function () {},
    addEventListener: function (type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener: function () {},
    dispatchEvent: function (e) { (listeners[e.type] || []).forEach(function (fn) { fn(e); }); return true; },
    history: { pushState: function () {}, replaceState: function () {} },
    Blob: function (parts, opt) { this.parts = parts; this.type = opt && opt.type; },
    URL: {
      createObjectURL: function () { return 'blob:mock'; },
      revokeObjectURL: function () {}
    }
  };
  win.window = win;
  win.self = win;
  win.console = console;

  const sandbox = vm.createContext(win);
  return { win: win, doc: doc, docListeners: docListeners, sandbox: sandbox };
}

/* ============================================================
 * 假 Response / fetch / XHR
 * ============================================================ */
function makeResponse(json, url) {
  const body = JSON.stringify(json);
  return {
    ok: true, status: 200, url: url,
    headers: { get: function (k) { return k.toLowerCase() === 'content-type' ? 'application/json' : null; } },
    clone: function () { return makeResponse(json, url); },
    json: function () { return Promise.resolve(JSON.parse(body)); },
    text: function () { return Promise.resolve(body); }
  };
}

const DOUYIN_FIXTURE = {
  aweme_detail: {
    aweme_id: '7352123456789012345',
    desc: '集成测试视频',
    duration: 42000,
    author: { nickname: '集成作者' },
    video: {
      width: 1080, height: 1920,
      origin_cover: { url_list: ['https://p3-sign.douyinpic.com/cover.jpeg'] },
      download_addr: {
        url_list: [
          'https://v3.douyinvod.com/a/video/tos/cn/x?watermark=0&x-expires=1893456000',
          'https://v26.douyinvod.com/b/video/tos/cn/x?watermark=0'
        ]
      },
      play_addr: { url_list: ['https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v1'] },
      bit_rate: [{
        format: 'dash', is_dash: 1, gear_name: 'dash', bitrate: 800000, width: 720, height: 1280,
        play_addr: { url_list: ['https://v3.douyinvod.com/dash/v.mp4?mime_type=video_mp4'] }
      }]
    }
  }
};

const KS_FIXTURE = {
  data: {
    visionVideoDetail: {
      photo: {
        id: '3xint123',
        caption: '快手集成视频',
        duration: 30000,
        photoUrl: 'https://v2.kwaicdn.com/video/x.mp4?pkey=abc',
        coverUrls: [{ url: 'https://p5.a.yximgs.com/cover.jpg' }],
        author: { name: '快手集成' }
      }
    }
  }
};

/* 图文作品（aweme_type=68）：走同一套 detail 接口，但返回的是图片列表 */
const DOUYIN_IMG_FIXTURE = {
  aweme_detail: {
    aweme_id: '7352999888777666',
    desc: '享受片刻的安静，感受大自然 #公园20分钟效应',
    aweme_type: 68,
    author: { nickname: '图文集成' },
    image_post_info: {
      images: [
        {
          width: 1080, height: 1440,
          origin_image: {
            url_list: [
              'https://p3-sign.douyinpic.com/tos-cn-i-abc/origin1.jpeg?x-expires=1893456000',
              'https://p9-sign.douyinpic.com/tos-cn-i-abc/origin1.jpeg'
            ]
          },
          owner_watermark_image: { url_list: ['https://p3-sign.douyinpic.com/tos-cn-i-abc/wm1.jpeg'] }
        },
        {
          width: 1080, height: 1440,
          url_list: [
            'https://p3-sign.douyinpic.com/tos-cn-i-abc/hwm2.jpeg',
            'https://p3-sign.douyinpic.com/tos-cn-i-abc/origin2.jpeg'
          ]
        }
      ]
    }
  }
};

const API_BODIES = {
  douyin: DOUYIN_FIXTURE,
  kuaishou: KS_FIXTURE
};

/* 接口被拦到了、但字段对不上 → 解析 0 条（用于验证诊断留痕） */
const DOUYIN_MISS_FIXTURE = { aweme_detail: { foo: 1, bar: 2 } };

/** 按 URL 选 fixture：graphql → 快手；note=1 → 抖音图文；miss=1 → 无法解析；其余 → 抖音视频 */
function bodyFor(url) {
  if (/graphql/i.test(url)) return API_BODIES.kuaishou;
  if (/note=1/.test(url)) return DOUYIN_IMG_FIXTURE;
  if (/miss=1/.test(url)) return DOUYIN_MISS_FIXTURE;
  return API_BODIES.douyin;
}

/** 给 env 装上 fetch / XHR，并记录页面拿到的原始响应未被破坏 */
function installNetwork(env) {
  const calls = [];

  env.win.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    calls.push({ kind: 'fetch', url: url, init: init });
    return Promise.resolve(makeResponse(bodyFor(url), url));
  };

  class XHRStub {
    constructor() { this.listeners = {}; this.status = 0; this.responseText = ''; this.responseType = ''; }
    open(m, u) { this.__m = String(m || '').toUpperCase(); this.__u = String(u || ''); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    send(body) {
      calls.push({ kind: 'xhr', url: this.__u, body: body });
      this.status = 200;
      this.responseText = JSON.stringify(bodyFor(this.__u));
      const self = this;
      // 异步派发，模拟真实 XHR
      setTimeout(function () {
        (self.listeners.loadend || []).forEach(function (fn) { fn.call(self); });
      }, 0);
    }
  }
  env.win.XMLHttpRequest = XHRStub;
  return calls;
}

/* ============================================================
 * 主流程
 * ============================================================ */
async function main() {
  console.log('[1] 构建模拟浏览器环境');
  const env = makeEnv('https://www.douyin.com/video/7352123456789012345');
  const calls = installNetwork(env);
  const sandbox = env.sandbox;

  // 收集桥上发出的消息（模拟 ISOLATED 侧接收）
  const bridgeMsgs = [];
  env.doc.addEventListener('__VSD_BRIDGE__', function (e) {
    try { bridgeMsgs.push(JSON.parse(e.detail)); } catch (err) {}
  });

  console.log('[2] 加载 MAIN world 源码（真实文件）');
  ['src/shared/util.js', 'src/shared/protocol.js', 'src/shared/watermark.js',
   'src/shared/quality.js', 'src/shared/model.js',
   'src/adapters/registry.js', 'src/adapters/base.js',
   'src/adapters/douyin.js', 'src/adapters/kuaishou.js',
   'src/content/bridge_main.js', 'src/content/main_hooks.js',
   'src/content/main_scan.js', 'src/content/main_download.js'
  ].forEach(function (rel) { loadInto(sandbox, rel); });

  const VSD = sandbox.VSD;
  t('VSD 命名空间已建立', !!VSD);
  t('registry 已注册', !!(VSD && VSD.registry));
  t('hooks 模块已定义', !!(VSD && VSD.hooks));

  console.log('[3] 安装 fetch/XHR hook');
  const origFetchName = sandbox.fetch.name;
  VSD.hooks.install();
  t('fetch 已被替换（hook 生效）', sandbox.fetch !== origFetchName && typeof sandbox.fetch === 'function');
  t('hook 保留了 fetch 函数名（防检测）', sandbox.fetch.name === 'fetch', sandbox.fetch.name);
  t('hook 保留了 toString 特征（防检测）',
    /native code/.test(String(sandbox.fetch.toString())), String(sandbox.fetch.toString()).slice(0, 50));

  console.log('[4] 真实调用 fetch 触发抖音接口');
  // 页面视角：调用 fetch 应当照常拿到响应
  const res = await sandbox.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1');
  const json = await res.json();
  t('页面仍能正常拿到响应（hook 未破坏原行为）', json && json.aweme_detail && json.aweme_detail.aweme_id === '7352123456789012345');

  await sleep(50);
  const dyMsg = bridgeMsgs.filter(function (m) { return m.type === 'VSD_SCANNED'; });
  t('桥上收到 SCANNED 消息', dyMsg.length > 0, bridgeMsgs.map(function (m) { return m.type; }));

  if (dyMsg.length) {
    const items = (dyMsg[0].payload || {}).items || [];
    t('解析出 1 个 MediaItem', items.length === 1, items.length);
    const it = items[0] || {};
    t('站点 = douyin', it.site === 'douyin', it.site);
    t('videoId 正确', it.videoId === '7352123456789012345', it.videoId);
    t('标题正确', it.title === '集成测试视频', it.title);
    t('作者正确', it.author === '集成作者', it.author);
    t('封面为无水印 origin_cover', /douyinpic/.test(it.cover), it.cover);

    const srcs = (it.variants || []).map(function (v) { return v.source; });
    t('含 download_addr 档', srcs.indexOf('douyin.download_addr') >= 0, srcs);
    t('含 play_addr 档', srcs.indexOf('douyin.play_addr') >= 0, srcs);
    t('含 bit_rate 档', srcs.indexOf('douyin.bit_rate') >= 0, srcs);

    const dl = (it.variants || []).find(function (v) { return v.source === 'douyin.download_addr'; });
    t('download_addr 无水印', dl && dl.hasWatermark === false, dl && dl.hasWatermark);
    t('download_addr 有音轨', dl && dl.hasAudio === true);
    t('douyinvod 优先作主 URL', dl && /v3\.douyinvod/.test(dl.url), dl && dl.url);
    t('第二个 CDN 进备份', dl && dl.backupUrls.length === 1);
    t('过期时间已解析', dl && dl.expiresAt === 1893456000000, dl && dl.expiresAt);

    const pw = (it.variants || []).find(function (v) { return v.source === 'douyin.play_addr'; });
    t('playwm 判为带水印', pw && pw.hasWatermark === true, pw && pw.hasWatermark);

    const dash = (it.variants || []).find(function (v) { return v.source === 'douyin.bit_rate'; });
    t('DASH 被标记且无音轨', dash && dash.isDash === true && dash.hasAudio === false, dash && [dash.isDash, dash.hasAudio]);

    t('bestIndex 指向 download_addr',
      it.bestIndex >= 0 && it.variants[it.bestIndex].source === 'douyin.download_addr',
      it.bestIndex);
  }

  console.log('[5] XHR 触发快手 graphql');
  bridgeMsgs.length = 0;
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open('POST', 'https://www.kuaishou.com/graphql');
  xhr.send(JSON.stringify({ operationName: 'visionVideoDetail' }));
  await sleep(80);

  const ksMsg = bridgeMsgs.filter(function (m) { return m.type === 'VSD_SCANNED'; });
  t('XHR hook 也抓到了', ksMsg.length > 0, bridgeMsgs.map(function (m) { return m.type; }));
  if (ksMsg.length) {
    const it = ((ksMsg[0].payload || {}).items || [])[0] || {};
    t('站点 = kuaishou', it.site === 'kuaishou', it.site);
    t('photoUrl 档存在且无水印',
      (it.variants || []).some(function (v) { return v.source === 'ks.photoUrl' && v.hasWatermark === false; }),
      (it.variants || []).map(function (v) { return v.source; }));
    t('标题正确', it.title === '快手集成视频', it.title);
  }

  console.log('[6] 兜底扫描（performance + DOM）');
  const scanned = VSD.registry.scanPage('douyin');
  t('performance 条目被扫到', scanned.length > 0, scanned.length);
  const generic = scanned.find(function (i) { return i.site === 'generic'; });
  t('通用层产出 generic item', !!generic, scanned.map(function (i) { return i.site; }));
  if (generic) {
    t('douyinvod 条目被收录',
      generic.variants.some(function (v) { return /douyinvod/.test(v.url); }),
      generic.variants.map(function (v) { return v.url; }));
  }

  console.log('[7] ISOLATED merge 幂等归并');
  loadInto(sandbox, 'src/content/merge.js');
  VSD.merge.clearAll();

  bridgeMsgs.length = 0;
  await sandbox.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1');
  await sleep(50);
  const first = ((bridgeMsgs[0] || {}).payload || {}).items || [];
  const c1 = VSD.merge.upsert(first);
  t('首次 upsert 产生变化', c1.length === 1, c1.length);

  bridgeMsgs.length = 0;
  await sandbox.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1');
  await sleep(50);
  const again = ((bridgeMsgs[0] || {}).payload || {}).items || [];
  const c2 = VSD.merge.upsert(again);
  t('重复 upsert 幂等（无变化）', c2.length === 0, c2.length);

  const all = VSD.merge.getAll();
  t('内存里只有 1 条（去重生效）', all.length === 1, all.length);

  console.log('[8] 无关接口不被拦截');
  bridgeMsgs.length = 0;
  t('registry.shouldInspect 对无关 URL 返回 false',
    VSD.registry.shouldInspect('https://www.douyin.com/api/other/thing') === false);
  t('registry.shouldInspect 对快手 graphql 返回 true',
    VSD.registry.shouldInspect('https://www.kuaishou.com/graphql') === true);

  console.log('[9] 图文作品端到端（hook → 解析 → 桥 → merge）');
  bridgeMsgs.length = 0;
  VSD.merge.clearAll();

  await sandbox.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1&note=1');
  await sleep(50);

  const imgMsgs = bridgeMsgs.filter(function (m) { return m.type === 'VSD_SCANNED'; });
  t('图文也走桥上 SCANNED', imgMsgs.length > 0, bridgeMsgs.map(function (m) { return m.type; }));

  const imgItems = ((imgMsgs[0] || {}).payload || {}).items || [];
  t('图文解析出 1 条', imgItems.length === 1, imgItems.length);
  const iit = imgItems[0] || {};
  t('kind = image', iit.kind === 'image', iit.kind);
  t('图文不含视频档位', (iit.variants || []).length === 0, (iit.variants || []).length);
  t('图片数为 2', (iit.images || []).length === 2, (iit.images || []).length);
  t('图文标题正确', iit.title === '享受片刻的安静，感受大自然 #公园20分钟效应', iit.title);
  t('图文作者正确', iit.author === '图文集成', iit.author);

  const i0 = (iit.images || [])[0] || {};
  t('第 1 张来自 origin_image', i0.source === 'douyin.origin_image', i0.source);
  t('第 1 张无水印', i0.hasWatermark === false, i0.hasWatermark);
  t('第 1 张格式 jpeg', i0.format === 'jpeg', i0.format);
  t('第 1 张有备份 URL', (i0.backupUrls || []).length === 1, i0.backupUrls);
  t('过期时间透传', i0.expiresAt === 1893456000000, i0.expiresAt);
  t('封面 = 第 1 张图', iit.cover === i0.url, iit.cover);

  const imgChanged = VSD.merge.upsert(imgItems);
  t('图文项能被归并（不再当风控占位丢弃）', imgChanged.length === 1, imgChanged.length);
  const mergedImg = VSD.merge.get(iit.id);
  t('归并后图片数不变', mergedImg && mergedImg.images.length === 2, mergedImg && mergedImg.images.length);
  t('归并后 kind 仍为 image', mergedImg && mergedImg.kind === 'image', mergedImg && mergedImg.kind);

  bridgeMsgs.length = 0;
  await sandbox.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1&note=1');
  await sleep(50);
  const imgAgain = ((bridgeMsgs[0] || {}).payload || {}).items || [];
  t('图文重复归并幂等', VSD.merge.upsert(imgAgain).length === 0);

  console.log('[10] 接口拦到但解析不出时的诊断留痕');
  bridgeMsgs.length = 0;
  await sandbox.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=1&miss=1');
  await sleep(60);
  const missMsgs = bridgeMsgs.filter(function (m) { return m.type === 'VSD_SCANNED'; });
  t('解析不出也会发信号（否则诊断分不清原因）', missMsgs.length > 0, bridgeMsgs.map(function (m) { return m.type; }));
  const mp = (missMsgs[0] || {}).payload || {};
  t('reason = api-miss', mp.reason === 'api-miss', mp.reason);
  t('带上接口 URL', /aweme\/detail/.test(String(mp.apiUrl)), mp.apiUrl);
  t('带上响应顶层字段', JSON.stringify(mp.apiKeys || []).indexOf('aweme_detail=') >= 0, mp.apiKeys);

  console.log('[11] SCAN_NOW 必须重置签名（修「路由变化后列表卡空」）');
  // 实测诊断：scanHits=4 但 itemCount=0 —— 路由变化清了归并表，
  // 而 SCAN_NOW 只调 runOnce()，被内容签名去重挡住，列表再也填不回来。
  loadInto(sandbox, 'src/content/main_entry.js');   // 注册下行 SCAN_NOW 处理
  await sleep(1100);                                 // 等首次扫描落定签名

  bridgeMsgs.length = 0;
  VSD.scan.runOnce();
  await sleep(80);
  t('内容未变时 runOnce 被去重挡住（反证）',
    bridgeMsgs.filter(function (m) { return m.type === 'VSD_SCANNED'; }).length === 0,
    bridgeMsgs.map(function (m) { return m.type; }));

  bridgeMsgs.length = 0;
  VSD.emitDown(VSD.M.SCAN_NOW, {});
  await sleep(1400);
  t('SCAN_NOW 后能重新上报（签名已重置）',
    bridgeMsgs.filter(function (m) { return m.type === 'VSD_SCANNED'; }).length > 0,
    bridgeMsgs.map(function (m) { return m.type; }));

  console.log('');
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
}

main().catch(function (e) {
  console.log('EXCEPTION: ' + (e && e.stack || e));
  process.exit(1);
});
