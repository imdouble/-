/* ============================================================
 * e2e.js —— 真浏览器端到端验证（headless Chrome + CDP）
 *
 * 验证链路：
 *   content script(MAIN world) 注入 → fetch/XHR hook 抓 API → 解析
 *   → CustomEvent 桥 → ISOLATED merge → Port → SW storage
 *   → popup 读取渲染
 *
 * 做法：起本地假站模拟抖音/快手接口，用带 --load-extension 的 headless
 * Chrome 真加载扩展，再用 CDP 执行 JS 检查结果。
 * 临时副本改 manifest 加 127.0.0.1 匹配，不污染交付代码。
 *
 * 用法: node tools/e2e.js
 * ============================================================ */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// 默认用 360 极速浏览器X：本机 Chrome 152 会默认停用未打包扩展，360 不会
const CHROME = process.argv[2] || 'G:\\360\\360ChromeX\\Chrome\\Application\\360ChromeX.exe';

let pass = 0, fail = 0;
function t(name, cond, extra) {
  if (cond) { pass++; console.log('  OK   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

/* ============================================================
 * 1. 本地假站
 * ============================================================ */
const DOUYIN_FIXTURE = {
  aweme_detail: {
    aweme_id: '7352123456789012345',
    desc: 'e2e 测试视频',
    duration: 42000,
    author: { nickname: 'E2E作者' },
    video: {
      width: 1080, height: 1920,
      origin_cover: { url_list: ['https://p3-sign.douyinpic.com/cover.jpeg'] },
      download_addr: {
        url_list: [
          'https://v3.douyinvod.com/abc/video/tos/cn/oAAQ/video?watermark=0&x-expires=1893456000',
          'https://v26.douyinvod.com/def/video/tos/cn/oAAQ/video?watermark=0'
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
        id: '3xe2e123',
        caption: '快手 e2e 视频',
        duration: 30000,
        photoUrl: 'https://v2.kwaicdn.com/video/x.mp4?pkey=abc',
        coverUrls: [{ url: 'https://p5.a.yximgs.com/cover.jpg' }],
        author: { name: '快手E2E' },
        manifest: {
          adaptationSet: [{
            mimeType: 'video/mp4',
            representation: [{
              url: 'https://v2.kwaicdn.com/hd.mp4?pkey=x',
              width: 1080, height: 1920, bitrate: 3000000, qualityType: 'UPPER'
            }]
          }]
        }
      }
    }
  }
};

/* 图文作品（aweme_type=68）：同一 detail 接口，返回图片列表 */
const DOUYIN_IMG_FIXTURE = {
  aweme_detail: {
    aweme_id: '7352999888777666',
    desc: '享受片刻的安静，感受大自然',
    aweme_type: 68,
    author: { nickname: '图文E2E' },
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

const TEST_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>e2e</title></head>
<body>
<video id="vid" src="/fake.mp4?watermark=0" width="640" height="360"></video>
<script>
  // 页面自己触发抖音/快手接口（模拟真实站点行为）
  window.__vsdLog = [];
  document.addEventListener('__VSD_BRIDGE__', function (e) {
    try { window.__vsdLog.push(JSON.parse(e.detail)); } catch (err) {}
  });
  window.__fire = function (which) {
    if (which === 'douyin') {
      return fetch('/aweme/v1/web/aweme/detail/?aweme_id=1').then(function (r) { return r.json(); });
    }
    if (which === 'note') {
      return fetch('/aweme/v1/web/aweme/detail/?aweme_id=1&note=1').then(function (r) { return r.json(); });
    }
    return fetch('/graphql', {
      method: 'POST',
      body: JSON.stringify({ operationName: 'visionVideoDetail' })
    }).then(function (r) { return r.json(); });
  };
  // 首屏自动触发一次，验证 hook 在 document_start 就装好了
  fetch('/aweme/v1/web/aweme/detail/?aweme_id=1').then(function (r) { return r.json(); }).catch(function () {});
</script>
</body></html>`;

/* 模拟"个人页点开图文弹层"的页面：URL 带 modal_id，页面上**同时有一个大视频在播**
   （弹层/信息流页的真实情况）+ 大图。用于验证：
   1) 图集标记优先，不会被"有大视频"否决
   2) 头像 / 网格封面 被排掉 */
const GALLERY_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8">
<title>享受片刻的安静 - 抖音</title>
<style>
  .play { width: 720px; height: 1280px; display: block; }
  .big  { width: 375px; height: 500px; display: block; }
  .ava  { width: 40px;  height: 40px; }
  .grid { width: 150px; height: 200px; }
</style></head>
<body>
<video class="play" playsinline muted></video>
<img class="big"  src="https://p3-sign.douyinpic.com/tos-cn-i-abc/big1~tplv-dy-aweme-images:q75.jpeg">
<img class="big"  src="https://p3-sign.douyinpic.com/tos-cn-i-abc/big2~tplv-dy-aweme-images:q75.jpeg">
<img class="ava"  src="https://p3-pc-sign.douyinpic.com/aweme-avatar/head.jpeg">
<img class="grid" src="https://p3-sign.douyinpic.com/cover/t~tplv-dy-cropcenter:300:400.jpeg">
</body></html>`;

function startServer() {
  return new Promise(function (resolve) {
    const srv = http.createServer(function (req, res) {
      const u = req.url.split('?')[0];
      if (u === '/test.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(TEST_HTML);
      }
      if (u === '/gallery.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(GALLERY_HTML);
      }
      if (u.indexOf('/aweme/v1/web/aweme/detail/') === 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        var payload = /note=1/.test(req.url) ? DOUYIN_IMG_FIXTURE : DOUYIN_FIXTURE;
        return res.end(JSON.stringify(payload));
      }
      if (u === '/graphql') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(KS_FIXTURE));
      }
      if (u === '/fake.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        return res.end(Buffer.alloc(2048));   // 假内容，只为让 performance 有条目
      }
      res.writeHead(404); res.end('nope');
    });
    srv.listen(0, '127.0.0.1', function () { resolve({ srv, port: srv.address().port }); });
  });
}

/* ============================================================
 * 2. 临时扩展副本（manifest 加 127.0.0.1 匹配）
 * ============================================================ */
function makeTempExt(port) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-e2e-'));
  const dst = path.join(tmp, 'ext');
  copyDir(ROOT, dst, ['tools', '.workbuddy']);

  const mfPath = path.join(dst, 'manifest.json');
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  const local = 'http://127.0.0.1:*/*';
  const local2 = 'http://localhost:*/*';
  mf.content_scripts.forEach(function (cs) {
    cs.matches.push(local, local2);
    // 顺带覆盖 http 版抖音域名，方便用 host-resolver-rules 做真实域名测试
    cs.matches.push('http://*.douyin.com/*', 'http://*.kuaishou.com/*');
  });
  mf.host_permissions.push(local, local2, 'http://*.douyin.com/*', 'http://*.kuaishou.com/*');
  mf.web_accessible_resources[0].matches.push(local, local2);
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));
  return { dir: dst, tmp: tmp, matches: mf.content_scripts[0].matches };
}

function copyDir(src, dst, exclude) {
  fs.mkdirSync(dst, { recursive: true });
  fs.readdirSync(src, { withFileTypes: true }).forEach(function (e) {
    if (exclude.indexOf(e.name) >= 0) return;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, exclude);
    else fs.copyFileSync(s, d);
  });
}

/* ============================================================
 * 3. CDP 客户端（已抽到 tools/cdp.js，live.js 共用）
 * ============================================================ */
const { wsConnect } = require('./cdp');

/* ============================================================
 * 4. 主流程
 * ============================================================ */
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

async function main() {
  if (!fs.existsSync(CHROME)) {
    console.log('未找到 Chrome: ' + CHROME);
    process.exit(2);
  }

  console.log('[准备] 启动本地假站…');
  const { srv, port } = await startServer();
  const { dir: extDir, tmp, matches } = makeTempExt(port);
  console.log('  假站端口 ' + port + '，临时扩展 ' + extDir);
  console.log('  content_scripts matches: ' + JSON.stringify(matches));

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-prof-'));
  const testUrl = 'http://127.0.0.1:' + port + '/test.html';

  console.log('[启动] headless Chrome…');
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu', '--no-sandbox', '--no-first-run',
    '--no-default-browser-check', '--disable-dev-shm-usage',
    '--remote-debugging-port=9347',
    '--user-data-dir=' + profile,
    '--load-extension=' + extDir,
    testUrl
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let wsUrl = null;
  const stderrLog = [];
  chrome.stderr.on('data', function (d) {
    const s = d.toString();
    stderrLog.push(s);
    const m = /DevTools listening on (ws:\/\/\S+)/.exec(s);
    if (m) wsUrl = m[1];
  });

  // 等 DevTools 端口就绪
  for (let i = 0; i < 60 && !wsUrl; i++) await sleep(500);
  if (!wsUrl) {
    console.log('  无法获取 DevTools 地址。stderr 片段:\n' + stderrLog.join('').slice(-2000));
    cleanup();
    process.exit(1);
  }
  console.log('  DevTools: ' + wsUrl);

  let ws;
  try {
    await sleep(2500);   // 等页面加载 + content script 注入 + SW 启动

    ws = await wsConnect(wsUrl);
    const targets = await ws.send('Target.getTargets');
    const list = targets.targetInfos || [];

    /* ---- 1. Service Worker 是否启动（扩展加载成功的硬指标） ---- */
    console.log('[1] 扩展加载与 SW');
    const swT = list.filter(function (x) { return x.type === 'service_worker'; });
    t('Service Worker 已启动', swT.length > 0, list.map(function (x) { return x.type; }));

    let extId = '';
    const m = /chrome-extension:\/\/([a-z0-9]+)/i.exec((swT[0] || {}).url || '');
    if (m) extId = m[1];
    t('能解析出扩展 ID', !!extId, extId);

    /* ---- 2. content script 注入（MAIN world） ---- */
    console.log('[2] content script 注入');
    const pageT = list.find(function (x) { return x.type === 'page' && x.url.indexOf('test.html') >= 0; });
    t('找到测试页 target', !!pageT, pageT && pageT.url);

    const page = await ws.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true });
    const sid = page.sessionId;

    async function evalJs(expr) {
      const r = await ws.send('Runtime.evaluate',
        { expression: expr, returnByValue: true, awaitPromise: true }, sid);
      if (r.exceptionDetails) {
        return { __err: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || 'eval 异常' };
      }
      return r.result && r.result.value;
    }

    // 重新加载一次，确保能捕获 content script 注入时的报错
    await ws.send('Runtime.enable', {}, sid);
    await ws.send('Page.enable', {}, sid);
    await ws.send('Page.reload', {}, sid);
    await sleep(3500);

    console.log('  [诊断] 页面 URL = ' + pageT.url);
    console.log('  [诊断] readyState = ' + await evalJs('document.readyState'));
    console.log('  [诊断] ISOLATED 浮层 host = ' + await evalJs('!!document.getElementById("vsd-overlay-host")'));
    console.log('  [诊断] MAIN world VSD = ' + await evalJs('typeof window.VSD'));
    const evs = ws.events.filter(function (e) {
      return e.method === 'Runtime.exceptionThrown' || e.method === 'Runtime.consoleAPICalled';
    });
    console.log('  [诊断] 控制台/异常事件 ' + evs.length + ' 条:');
    evs.slice(0, 10).forEach(function (e) {
      if (e.method === 'Runtime.exceptionThrown') {
        const d = e.params.exceptionDetails;
        console.log('    EXC: ' + d.text + ' | ' +
          ((d.exception && (d.exception.description || d.exception.value)) || ''));
      } else {
        console.log('    LOG[' + e.params.type + ']: ' +
          (e.params.args || []).map(function (a) { return a.value != null ? a.value : a.description; }).join(' '));
      }
    });

    const vsdType = await evalJs('typeof window.VSD');
    t('MAIN world 已注入 window.VSD', vsdType === 'object', vsdType);

    const mods = await evalJs('Object.keys(window.VSD||{}).sort().join(",")');
    t('registry 已加载', /registry/.test(String(mods)), mods);
    t('hooks 已安装', /hooks/.test(String(mods)), mods);
    t('scan 已启动', /scan/.test(String(mods)), mods);
    t('blobDownload 可用', /blobDownload/.test(String(mods)), mods);

    /* ---- 3. fetch hook 抓取（真实触发一次请求） ---- */
    console.log('[3] fetch hook 抓取');
    // 页面首屏已自动触发过一次抖音接口，这里再触发快手，验证两条链路
    await evalJs('window.__vsdLog = []; window.__fire("kuaishou")');
    await sleep(1200);
    const log = await evalJs('JSON.stringify(window.__vsdLog.slice(0,3))');
    let logs = [];
    try { logs = JSON.parse(log); } catch (e) { logs = []; }
    const scanned = logs.filter(function (x) { return x.type === 'VSD_SCANNED'; });
    t('桥上收到 SCANNED 消息', scanned.length > 0, logs);

    if (scanned.length) {
      const items = (scanned[0].payload || {}).items || [];
      t('解析出 MediaItem', items.length > 0, items.length);
      const it = items[0] || {};
      t('站点识别为快手', it.site === 'kuaishou', it.site);
      t('取到 photoUrl 无水印档',
        (it.variants || []).some(function (v) { return v.source === 'ks.photoUrl' && v.hasWatermark === false; }),
        (it.variants || []).map(function (v) { return v.source; }));
      t('标题解析正确', it.title === '快手 e2e 视频', it.title);
    }

    /* ---- 3b. 图文作品：页面触发 detail 接口 → hook → 桥 ---- */
    console.log('[3b] 图文作品抓取');
    await evalJs('window.__vsdLog = []; window.__fire("note")');
    await sleep(1200);
    const noteRaw = await evalJs('JSON.stringify(window.__vsdLog.slice(0,4))');
    let noteLogs = [];
    try { noteLogs = JSON.parse(noteRaw); } catch (e) { noteLogs = []; }
    const noteScanned = noteLogs.filter(function (x) { return x.type === 'VSD_SCANNED'; });
    t('桥上收到图文 SCANNED', noteScanned.length > 0, noteLogs);

    if (noteScanned.length) {
      const nItems = (noteScanned[0].payload || {}).items || [];
      const imgIt = nItems.find(function (x) { return x.kind === 'image'; });
      t('识别出图文项（kind=image）', !!imgIt, nItems.map(function (x) { return x.kind; }));
      t('图文图片数为 2', imgIt && imgIt.images.length === 2, imgIt && imgIt.images.length);
      t('第 1 张取 origin_image 无水印原图',
        imgIt && imgIt.images[0].source === 'douyin.origin_image' && imgIt.images[0].hasWatermark === false,
        imgIt && [imgIt.images[0].source, imgIt.images[0].hasWatermark]);
      t('图文没有视频档位', imgIt && imgIt.variants.length === 0, imgIt && imgIt.variants.length);
    }

    /* ---- 4. 抖音 fixture 走一遍解析器（含 DASH 判定） ---- */
    console.log('[4] 抖音解析（在浏览器内跑真实代码）');
    const dyJson = JSON.stringify(DOUYIN_FIXTURE);
    const dyRes = await evalJs(
      '(function(){var r=VSD.registry.parseApi("https://www.douyin.com/aweme/v1/web/aweme/detail/?id=1",' +
      dyJson + ',null);var i=r[0];if(!i)return {n:0};' +
      'return {n:r.length,vid:i.videoId,title:i.title,' +
      'srcs:i.variants.map(function(v){return v.source}),' +
      'best:i.variants[i.bestIndex]?i.variants[i.bestIndex].source:null,' +
      'dash:i.variants.filter(function(v){return v.isDash}).length,' +
      'expire:i.variants.filter(function(v){return v.expiresAt>Date.now()}).length,' +
      'wmTrue:i.variants.filter(function(v){return v.hasWatermark===true}).length};})()'
    );
    t('抖音解析出 1 条', dyRes && dyRes.n === 1, dyRes);
    t('videoId 正确', dyRes && dyRes.vid === '7352123456789012345', dyRes && dyRes.vid);
    t('DASH 档被标记', dyRes && dyRes.dash === 1, dyRes && dyRes.dash);
    t('playwm 判为带水印', dyRes && dyRes.wmTrue === 1, dyRes && dyRes.wmTrue);
    t('best 指向 download_addr', dyRes && dyRes.best === 'douyin.download_addr', dyRes && dyRes.best);
    t('过期时间已解析', dyRes && dyRes.expire >= 1, dyRes && dyRes.expire);

    /* ---- 4b. 新平台解析（真实浏览器里跑真实适配器） ---- */
    console.log('[4b] 多平台解析（浏览器内真实代码）');
    const fixtures = {
      wb: JSON.stringify({ page_info: { media_info: { stream_url_hd: 'https://us.sinaimg.cn/a/v.mp4', stream_url: 'https://us.sinaimg.cn/a/s.mp4' } }, user: { screen_name: '博主' }, idstr: '5001', text_raw: '微博视频' }),
      bili: JSON.stringify({ data: { bvid: 'BV1', durl: [{ url: 'https://upos.bilivideo.com/p/v.mp4', size: 99 }], format: { description: '1080P' } } }),
      tw: JSON.stringify({ data: { tweet_result: { result: { rest_id: 't1', legacy: { id_str: 't1', full_text: 'x', user: { screen_name: 'u' }, extended_entities: { media: [{ video_info: { variants: [{ content_type: 'video/mp4', url: 'https://video.twimg.com/a/720.mp4', bitrate: 2176000 }] } }] } } } } } }),
      fav: JSON.stringify({ aweme_list: [{ aweme_id: '88001', desc: '收藏的视频', author: { nickname: '作者' }, duration: 8000, video: { download_addr: { url_list: ['https://v3.douyinvod.com/a/video/tos/x?watermark=0'] }, play_addr: { url_list: ['https://www.douyin.com/aweme/v1/playwm/?video_id=v1'] } } }], status_code: 0 })
    };
    const multiRes = await evalJs(
      '(function(){' +
      'var R=VSD.registry, out={};' +
      'function P(u,j){return R.parseApi(u,JSON.parse(j),null);}' +
      'var wb=P("https://weibo.com/ajax/statuses/show?id=1",' + JSON.stringify(fixtures.wb) + ');' +
      'out.wb={n:wb.length,site:wb[0]&&wb[0].site};' +
      'var bili=P("https://api.bilibili.com/x/player/playurl?bvid=BV1",' + JSON.stringify(fixtures.bili) + ');' +
      'out.bili={n:bili.length,site:bili[0]&&bili[0].site};' +
      'var tw=P("https://x.com/i/api/graphql/a/TweetDetail",' + JSON.stringify(fixtures.tw) + ');' +
      'out.tw={n:tw.length,site:tw[0]&&tw[0].site};' +
      'var favU="https://www.douyin.com/aweme/v1/web/aweme/favorite/?aid=6383";' +
      'var colU="https://www.douyin.com/aweme/v1/web/aweme/listcollection/?aid=6383";' +
      'var fav=P(favU,' + JSON.stringify(fixtures.fav) + ');' +
      'var col=P(colU,' + JSON.stringify(fixtures.fav) + ');' +
      'out.fav={n:fav.length,vars:fav[0]&&fav[0].variants&&fav[0].variants.length,inspectFav:R.shouldInspect(favU),inspectCol:R.shouldInspect(colU),colN:col.length};' +
      'out.sites=["weibo","bilibili","twitter","xiaohongshu","zhihu","xigua","tiktok"].map(function(s){var h=(s==="xigua"?"ixigua":s);return s+":"+(R.siteOf("https://www."+h+".com/x")===s);});' +
      'return out;})()'
    );
    t('微博解析出 1 条', multiRes && multiRes.wb && multiRes.wb.n === 1, multiRes && multiRes.wb);
    t('微博 site 正确', multiRes && multiRes.wb && multiRes.wb.site === 'weibo', multiRes && multiRes.wb);
    t('B站解析出 1 条', multiRes && multiRes.bili && multiRes.bili.n === 1, multiRes && multiRes.bili);
    t('B站 site 正确', multiRes && multiRes.bili && multiRes.bili.site === 'bilibili', multiRes && multiRes.bili);
    t('X 解析出 1 条', multiRes && multiRes.tw && multiRes.tw.n === 1, multiRes && multiRes.tw);
    t('X site 正确', multiRes && multiRes.tw && multiRes.tw.site === 'twitter', multiRes && multiRes.tw);
    t('喜欢接口 hook 命中', multiRes && multiRes.fav && multiRes.fav.inspectFav === true, multiRes && multiRes.fav);
    t('收藏接口 hook 命中', multiRes && multiRes.fav && multiRes.fav.inspectCol === true, multiRes && multiRes.fav);
    t('喜欢列表解析出 1 条带档位', multiRes && multiRes.fav && multiRes.fav.n === 1 && multiRes.fav.vars > 0, multiRes && multiRes.fav);
    t('收藏列表解析出 1 条', multiRes && multiRes.fav && multiRes.fav.colN === 1, multiRes && multiRes.fav);
    const siteOk = multiRes && multiRes.sites && multiRes.sites.filter(function (s) { return /:true$/.test(s); }).length;
    t('全部平台 siteOf 正确（≥6）', siteOk >= 6, multiRes && multiRes.sites);

    /* ---- 5. 文件名（SW 侧逻辑，在页面里用同一份代码验证） ---- */
    console.log('[5] 文件名生成');
    // filename.js 是 SW 专用，content 层没有它，先注入源码再测
    await evalJs(fs.readFileSync(path.join(ROOT, 'src/sw/filename.js'), 'utf8'));
    const fnJs = await evalJs(
      '(function(){var F=VSD.filename;' +
      'var p=F.build({site:"douyin",author:"作/者:名*",title:"含|非法?字符<的>标题",date:"2026-09-06",quality:"1080p",id:"123",ext:"mp4"});' +
      'var long=F.build({site:"douyin",author:"作".repeat(200),title:"标".repeat(500),date:"2026-09-06",quality:"1080p",id:"1"});' +
      'var win=F.build({site:"douyin",author:"a",title:"b",date:"2026-09-06",quality:"1080p",id:"1",ext:"mp4"});' +
      'return {p:p,len:long.length,win:win};})()'
    );
    t('非法字符被替换', fnJs && !/[\\/:*?"<>|]/.test(fnJs.p.split('/').pop()), fnJs && fnJs.p);
    t('超长路径截到 180 内', fnJs && fnJs.len <= 180, fnJs && fnJs.len);
    t('正常路径含站点目录', fnJs && fnJs.win.indexOf('抖音/a/') === 0, fnJs && fnJs.win);

    /* ---- 5b. 图集 DOM 兜底（真实浏览器，模拟"个人页点开图文弹层"） ---- */
    console.log('[5b] 图集 DOM 兜底');
    const galT = await ws.send('Target.createTarget', {
      url: 'http://127.0.0.1:' + port + '/gallery.html?modal_id=7684242424242424242'
    });
    await sleep(2500);
    const gAt = await ws.send('Target.attachToTarget', { targetId: galT.targetId, flatten: true });
    const gsid = gAt.sessionId;
    await ws.send('Runtime.enable', {}, gsid);

    async function evalGallery(expr) {
      const r = await ws.send('Runtime.evaluate',
        { expression: expr, returnByValue: true, awaitPromise: true }, gsid);
      if (r.exceptionDetails) {
        return { __err: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || 'err' };
      }
      return r.result && r.result.value;
    }

    console.log('  [诊断] MAIN VSD = ' + await evalGallery('typeof window.VSD'));
    const galRes = await evalGallery(
      '(function(){var d=window.VSD&&VSD.adapters&&VSD.adapters.douyin;' +
      'if(!d||!d.scanGallery)return {n:0,why:"no scanGallery"};' +
      'var it=d.scanGallery()[0];if(!it)return {n:0,vids:document.querySelectorAll("video").length};' +
      'return {n:1,kind:it.kind,videoId:it.videoId,imgs:it.images.length,src:it.images[0].source,' +
      'vids:document.querySelectorAll("video").length};})()'
    );
    t('图集兜底在真实 DOM 里生效', galRes && galRes.n === 1, galRes);
    t('页面同时有大视频时依然不否决图集', galRes && galRes.vids === 1, galRes && galRes.vids);
    t('兜底产出 kind=image', galRes && galRes.kind === 'image', galRes && galRes.kind);
    t('兜底只收大图（2 张，排掉头像/网格封面）', galRes && galRes.imgs === 2, galRes && galRes.imgs);
    t('兜底 videoId 取 modal_id', galRes && galRes.videoId === '7684242424242424242', galRes && galRes.videoId);
    t('兜底图片来源标记', galRes && galRes.src === 'douyin.dom_image', galRes && galRes.src);

    try { await ws.send('Target.closeTarget', { targetId: galT.targetId }); } catch (e) {}

    /* ---- 6. popup 渲染（端到端最后一环） ---- */
    console.log('[6] popup 渲染');
    if (extId) {
      const popupUrl = 'chrome-extension://' + extId + '/src/popup/popup.html';
      const created = await ws.send('Target.createTarget', { url: popupUrl });
      await sleep(1500);

      // CDP 打开的 popup 会自己变成 active tab，导致 popup.js 的 tabs.query
      // 拿到 popup 自己（没有视频数据）。真实场景里内容页才是 active，
      // 所以这里先把内容页激活，再重载 popup 让它重新取一次当前 tab。
      await ws.send('Target.activateTarget', { targetId: pageT.targetId });
      await sleep(300);

      const at = await ws.send('Target.attachToTarget',
        { targetId: created.targetId, flatten: true });
      const psid = at.sessionId;
      await ws.send('Page.enable', {}, psid);
      await ws.send('Page.reload', {}, psid);
      await sleep(2500);

      async function evalPopup(expr) {
        const r = await ws.send('Runtime.evaluate',
          { expression: expr, returnByValue: true, awaitPromise: true }, psid);
        if (r.exceptionDetails) {
          return { __err: (r.exceptionDetails.exception && r.exceptionDetails.exception.description) || 'err' };
        }
        return r.result && r.result.value;
      }

      // 先直接问 SW 要一次状态，区分「SW 没数据」和「popup 取错 tab」
      const dump = await evalPopup(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},' +
        'function(x){r(JSON.stringify({ok:x&&x.ok,n:(x&&x.items||[]).length,' +
        'tab:(x&&x.items&&x.items[0]&&x.items[0].site)||"",env:x&&x.env&&x.env.storageArea,' +
        'kinds:(x&&x.items||[]).map(function(i){return (i.kind||"video")+"|img"+(i.images||[]).length+"|v"+(i.variants||[]).length;})}));});})'
      );
      console.log('  [诊断] GET_STATE(tabId=null) = ' + dump);

      const storeDump = await evalPopup(
        'new Promise(function(r){try{chrome.storage.session.get(null,function(x){' +
        'r(JSON.stringify(Object.keys(x||{})));});}catch(e){r("ERR:"+e.message)}})'
      );
      console.log('  [诊断] storage.session keys = ' + storeDump);

      const isoEnv = await evalJs('document.documentElement.getAttribute("data-vsd-iso")');
      console.log('  [诊断] ISOLATED 环境自检 = ' + isoEnv);

      const cards = await evalPopup('document.querySelectorAll(".card").length');
      t('popup 渲染出视频卡片', typeof cards === 'number' && cards > 0, cards);

      const stat = await evalPopup('document.getElementById("statText").textContent');
      t('统计条显示检测到视频', /检测到\s*\d+\s*个/.test(String(stat)), stat);

      const selText = await evalPopup(
        '(function(){var s=document.querySelector(".variant-select");return s?Array.from(s.options).map(function(o){return o.textContent}).join(" | "):null;})()'
      );
      t('档位下拉有内容', !!selText && selText.length > 0, selText);
      t('档位标注无水印/有音轨', /无水印/.test(String(selText)) && /有音轨|无声音/.test(String(selText)), selText);

      const hasBatch = await evalPopup('!!document.getElementById("btnBatch") && !document.getElementById("toolbar").style.display');
      t('批量工具条已显示', hasBatch === true, hasBatch);

      const imgAll = await evalPopup('document.querySelectorAll(".mini-btn.img-all").length');
      t('popup 渲染出图文卡片（下载全部按钮）', typeof imgAll === 'number' && imgAll > 0, imgAll);

      const cardDump = await evalPopup(
        'JSON.stringify(Array.from(document.querySelectorAll(".card")).map(function(c){' +
        'var t=c.querySelector(".title");var a=c.querySelector(".img-all");' +
        'return (t?t.textContent.slice(0,12):"")+"|imgAll:"+(a?1:0);}))'
      );
      console.log('  [诊断] popup 卡片明细 = ' + cardDump);

      const imgCard = await evalPopup(
        '(function(){var b=document.querySelector(".mini-btn.img-all");return b?b.textContent:null;})()'
      );
      t('图文按钮显示张数', /下载全部（\s*2\s*）/.test(String(imgCard)), imgCard);

      const empty = await evalPopup('document.getElementById("empty").style.display');
      t('空态已隐藏', empty === 'none', empty);

      try { await ws.send('Target.closeTarget', { targetId: created.targetId }); } catch (e) {}
    }

    /* ---- 7. 控制台错误 ---- */
    console.log('[7] 运行时错误检查');
    const errs = await evalJs('(window.__vsdErrors||[]).length');
    t('页面无扩展引发的 JS 错误', errs === 0 || errs === undefined, errs);

  } catch (e) {
    fail++;
    console.log('  EXCEPTION ' + (e && e.message));
    if (stderrLog.length) console.log('  chrome stderr 尾部:\n' + stderrLog.join('').slice(-1500));
  }

  cleanup();

  function cleanup() {
    try { if (ws) ws.close(); } catch (e) {}
    try { chrome.kill(); } catch (e) {}
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
  }

  console.log('');
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
}

main();
