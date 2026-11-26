/* ============================================================
 * live.js —— 真浏览器 + 真扩展，打开真实网站，看扩展到底抓到了什么
 *
 * 用途：e2e.js 用的是本地假站；真实风控（验证码 / a_bogus）只有真站能暴露。
 * 用法:
 *   node tools/live.js                                  # 默认 360 headless + 一条抖音图文
 *   node tools/live.js "<浏览器exe>" "<url>" --headful  # 有头模式（风控更松）
 * ============================================================ */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { wsConnect } = require('./cdp');

const ROOT = path.resolve(__dirname, '..');
const CHROME = process.argv[2] || 'G:\\360\\360ChromeX\\Chrome\\Application\\360ChromeX.exe';
const TARGET = process.argv[3] || 'https://www.douyin.com/note/7679853899630026085';
const HEADFUL = process.argv.indexOf('--headful') >= 0;
const DLTEST = process.argv.indexOf('--dltest') >= 0;
const PARSETEST = process.argv.indexOf('--parsetest') >= 0;
const IMGTEST = process.argv.indexOf('--imgtest') >= 0;
const POPUPTEST = process.argv.indexOf('--popuptest') >= 0;
const DLITEM = process.argv.indexOf('--dlitem') >= 0;
const URLTEST = process.argv.indexOf('--urltest') >= 0;
const _pickArg = process.argv.find(function (a) { return a.indexOf('--pick=') === 0; });
const PICK_N = _pickArg ? parseInt(_pickArg.slice('--pick='.length), 10) : 0;
// --profile=<dir>：加载现成 profile（如登录态副本），用于真机抓需要登录的页面
const _profileArg = process.argv.find(function (a) { return a.indexOf('--profile=') === 0; });
const PROFILE_DIR = _profileArg ? _profileArg.slice('--profile='.length) : '';
const PORT = 9348;
const _waitArg = process.argv.find(function (a) { return a.indexOf('--wait=') === 0; });
const WAIT_MS = _waitArg ? parseInt(_waitArg.slice('--wait='.length), 10) : (DLTEST ? 22000 : 10000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(CHROME)) { console.log('未找到浏览器: ' + CHROME); process.exit(2); }

  const profile = PROFILE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-live-'));
  if (PROFILE_DIR) console.log('使用 profile: ' + PROFILE_DIR);
  const args = [
    '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + profile,
    '--load-extension=' + ROOT,
    '--window-size=1280,900',
    'about:blank'
  ];
  if (!HEADFUL) args.unshift('--headless=new');
  // Chrome 137+ 默认禁用 --load-extension，需要这个开关（360 无此限制）
  args.unshift('--disable-features=DisableLoadExtensionCommandLineSwitch');
  // 境外站点（Instagram 等）必须走本机代理：系统代理是关的（ProxyEnable=0），
  // 用户是靠在 Chrome 里挂代理扩展走 mihomo:7890，测试浏览器没有那个扩展 → 直连必失败。
  if (/instagram\.com|facebook\.com|tiktok\.com|x\.com|twitter\.com/i.test(TARGET)) {
    args.unshift('--proxy-server=127.0.0.1:7890');
    console.log('已启用代理 127.0.0.1:7890（境外站点）');
  }

  /**
   * --attach=<port>：连接已运行的浏览器。
   * 沙箱里 spawn 的 Chrome 会在会话结束时被清理，必须由同一条命令
   * 先起浏览器再立即跑完整个测试。
   */
  const ATTACH = (() => {
    const i = process.argv.indexOf('--attach');
    return (i >= 0 && process.argv[i + 1]) ? (parseInt(process.argv[i + 1], 10) || 9222) : null;
  })();

  let chrome = null;
  let wsUrl = null;
  if (ATTACH) {
    console.log('attach 模式: 连接 127.0.0.1:' + ATTACH);
    for (let i = 0; i < 30 && !wsUrl; i++) {
      try {
        const info = await fetch('http://127.0.0.1:' + ATTACH + '/json/version').then(r => r.json());
        wsUrl = info.webSocketDebuggerUrl;
      } catch (e) { await sleep(500); }
    }
    if (!wsUrl) { console.log('attach 失败：端口 ' + ATTACH + ' 连不上'); process.exit(1); }
  } else {
    const errLog = [];
    chrome = spawn(CHROME, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    chrome.stderr.on('data', (d) => {
      const s = d.toString();
      errLog.push(s);
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(s);
      if (m) wsUrl = m[1];
    });

    for (let i = 0; i < 60 && !wsUrl; i++) await sleep(500);
    if (!wsUrl) {
      console.log('无法获取 DevTools。stderr 尾部:\n' + errLog.join('').slice(-1500));
      cleanup(); process.exit(1);
    }
  }

  const ws = await wsConnect(wsUrl);
  console.log('模式: ' + (HEADFUL ? '有头' : 'headless=new') + '  →  ' + TARGET);
  const created = await ws.send('Target.createTarget', { url: TARGET });
  await sleep(WAIT_MS);

  // 不直接用 createTarget 的 id：扩展/页面可能又开了新标签，id 会失效。
  // 按 URL 重新找页面 target 更稳。
  let pageT = null;
  for (let i = 0; i < 20 && !pageT; i++) {
    const all = ((await ws.send('Target.getTargets')).targetInfos) || [];
    pageT = all.find((t) => t.type === 'page' && /douyin\.com/.test(t.url || '')) ||
      all.find((t) => t.type === 'page' && t.targetId === created.targetId) ||
      all.find((t) => t.type === 'page' && !/^about:/.test(t.url || ''));
    if (!pageT) await sleep(500);
  }
  if (!pageT) { console.log('找不到页面 target，退出'); try { ws.close(); } catch (e) {} cleanup(); process.exit(1); }
  console.log('page target: ' + pageT.url);

  const at = await ws.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true });
  const sid = at.sessionId;
  await ws.send('Runtime.enable', {}, sid);

  async function ev(expr) {
    const r = await ws.send('Runtime.evaluate',
      { expression: expr, returnByValue: true, awaitPromise: true }, sid);
    if (r.exceptionDetails) {
      return '__ERR__ ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || 'err');
    }
    return r.result && r.result.value;
  }

  console.log('---- 页面状态 ----');
  console.log('title    : ' + await ev('document.title'));
  console.log('href     : ' + await ev('location.href'));
  console.log('captcha  : ' + await ev('/验证码/.test(document.title) || /captcha|verify/i.test(location.href)'));
  console.log('bodyHead : ' + String(await ev('(document.body&&document.body.innerText||"").slice(0,160).replace(/\\s+/g," ")')).slice(0, 160));
  console.log('VSD      : ' + await ev('typeof window.VSD'));
  console.log('videos   : ' + await ev('document.querySelectorAll("video").length'));
  console.log('imgs     : ' + await ev('document.querySelectorAll("img").length'));
  console.log('douyinpic imgs : ' + await ev(
    'Array.prototype.filter.call(document.querySelectorAll("img"),function(e){return /douyinpic|byteimg/.test(e.currentSrc||e.src||"");}).length'));

  console.log('---- 扩展扫描结果（VSD.debug.dump） ----');
  const dump = await ev(
    '(function(){try{var d=window.VSD&&VSD.debug;if(!d)return "no VSD.debug";' +
    'var items=d.dump()||[];' +
    'return items.map(function(i){return {site:i.site,kind:i.kind||"video",title:(i.title||"").slice(0,28),' +
    'imgs:(i.images||[]).length,vars:(i.variants||[]).length,' +
    'src:(i.images&&i.images[0]&&i.images[0].source)||(i.variants&&i.variants[0]&&i.variants[0].source)||""};});' +
    '}catch(e){return "ERR:"+e.message;}})()'
  );
  console.log(JSON.stringify(dump, null, 2));

  console.log('---- scanGallery() 直调 ----');
  const gal = await ev(
    '(function(){try{var d=window.VSD&&VSD.adapters&&VSD.adapters.douyin;' +
    'if(!d||!d.scanGallery)return "no scanGallery";var a=d.scanGallery()||[];' +
    'return {n:a.length,first:a[0]?{kind:a[0].kind,videoId:a[0].videoId,imgs:(a[0].images||[]).length,' +
    'urls:(a[0].images||[]).slice(0,3).map(function(x){return x.url.slice(0,100);})}:null};' +
    '}catch(e){return "ERR:"+e.message;}})()'
  );
  console.log(JSON.stringify(gal, null, 2));

  console.log('---- 把 apiImageSeen 强压回 false 再扫（验证 DOM 兜底本身行不行） ----');
  const gal2 = await ev(
    '(function(){try{var d=window.VSD.adapters.douyin;d.setApiImageSeen(false);var a=d.scanGallery()||[];' +
    'return {n:a.length,imgs:a[0]?(a[0].images||[]).length:0,videoId:a[0]?a[0].videoId:"",' +
    'urls:((a[0]&&a[0].images)||[]).slice(0,4).map(function(x){return x.url.slice(0,115);})};' +
    '}catch(e){return "ERR:"+e.message;}})()'
  );
  console.log(JSON.stringify(gal2, null, 2));

  console.log('---- 页面发过的 aweme 接口（performance） ----');
  const apis = await ev(
    '(function(){try{return performance.getEntriesByType("resource")' +
    '.filter(function(e){return /aweme\\/v1\\/web/.test(e.name);})' +
    '.map(function(e){return e.name.slice(0,130);}).slice(0,14);}catch(e){return "ERR:"+e.message;}})()'
  );
  console.log(JSON.stringify(apis, null, 1));

  /* ---------- 真·端到端：打开扩展 popup，看用户实际能看到什么 ---------- */
  console.log('---- popup 实际渲染（最终裁决） ----');
  const allT = ((await ws.send('Target.getTargets')).targetInfos) || [];
  const swT = allT.find((t) => t.type === 'service_worker' && /^chrome-extension:\/\//.test(t.url || ''));
  const em = swT ? /^chrome-extension:\/\/([a-p]+)/.exec(swT.url) : null;
  const extId = em ? em[1] : null;
  console.log('SW        : ' + (swT ? swT.url : '(无，扩展可能没加载)'));
  console.log('扩展 ID   : ' + extId);

  if (extId) {
    try { await ws.send('Target.activateTarget', { targetId: pageT.targetId }); } catch (e) {}
    const pop = await ws.send('Target.createTarget', {
      url: 'chrome-extension://' + extId + '/src/popup/popup.html'
    });
    await sleep(1500);
    const pat = await ws.send('Target.attachToTarget', { targetId: pop.targetId, flatten: true });
    const psid = pat.sessionId;
    await ws.send('Page.enable', {}, psid);
    await ws.send('Page.reload', {}, psid);
    await sleep(2500);

    async function evp(expr) {
      const r = await ws.send('Runtime.evaluate',
        { expression: expr, returnByValue: true, awaitPromise: true }, psid);
      if (r.exceptionDetails) {
        return '__ERR__ ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || '');
      }
      return r.result && r.result.value;
    }

    console.log('版本号    : ' + await evp('(document.getElementById("verTag")||{}).textContent'));
    console.log('统计条    : ' + await evp('(document.getElementById("statText")||{}).textContent'));
    console.log('卡片      : ' + await evp(
      'JSON.stringify(Array.from(document.querySelectorAll(".card")).map(function(c){' +
      'var t=c.querySelector(".title");var a=c.querySelector(".img-all");' +
      'return (t?t.textContent.slice(0,26):"")+" | 图文按钮:"+(a?a.textContent:"无");}))'));
    console.log('GET_STATE : ' + await evp(
      'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
      'r(JSON.stringify({ok:x&&x.ok,n:(x&&x.items||[]).length,' +
      'items:(x&&x.items||[]).map(function(i){return (i.kind||"video")+"|img"+((i.images||[]).length)+' +
        '"|v"+((i.variants||[]).length)+"|"+(i.title||"").slice(0,18);})}));});})'));

    if (process.argv.indexOf('--mainfetch') >= 0) {
      // MAIN world fetch：若页面 CSP connect-src 没拦这个 CDN，就能拿字节
      const mu = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var its=((x&&x.items)||[]).filter(function(i){return i.variants&&i.variants.length;});' +
        'if(!its.length)return r("NO_ITEMS");var it=its[0];' +
        'var v=it.variants[it.bestIndex||0]||it.variants[0];r(v.url||"");});})'
      );
      console.log('---- MAIN world fetch（--mainfetch） ----');
      console.log('URL: ' + String(mu || '').slice(0, 100));
      if (mu) {
        const r3 = await evp(
          'new Promise(function(r){chrome.tabs.query({},function(ts){' +
          'var t=(ts||[]).filter(function(x){return /bilibili\\.com|douyin\\.com|instagram\\.com/.test(x.url||"");})[0];' +
          'if(!t)return r("noTab");' +
          'chrome.scripting.executeScript({target:{tabId:t.id},world:"MAIN",func:function(u){' +
          'return fetch(u,{credentials:"include"}).then(function(res){' +
          'return res.arrayBuffer().then(function(b){return JSON.stringify({status:res.status,bytes:b.byteLength});});})' +
          '.catch(function(e){return "ERR:"+(e&&e.name)+":"+((e&&e.message)||"");});' +
          '},args:[' + JSON.stringify(mu) + ']})' +
          '.then(function(out){r((out&&out[0]&&out[0].result)||"noResult");},function(e){r("EXEC_ERR:"+(e&&e.message));});});})'
        );
        console.log('MAIN fetch 结果: ' + r3);
      }
    }

    if (process.argv.indexOf('--extfetch') >= 0) {
      // 扩展上下文（popup/SW）fetch：不受页面 CORS 约束（host_permissions 覆盖），
      // 只可能被 CDN 的 Referer/Origin 校验拦。验证 B站 CDN 是否可走这条路。
      const eu = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var its=((x&&x.items)||[]).filter(function(i){return i.variants&&i.variants.length;});' +
        'if(!its.length)return r("NO_ITEMS");var it=its[0];' +
        'var v=it.variants[it.bestIndex||0]||it.variants[0];r(v.url||"");});})'
      );
      console.log('---- 扩展上下文 fetch（--extfetch） ----');
      // 先确认 DNR 动态规则是否真的注册上了（360 可能不支持 modifyHeaders）
      const dnr = await evp(
        'new Promise(function(r){try{chrome.declarativeNetRequest.getDynamicRules(function(rs){' +
        'r(JSON.stringify((rs||[]).map(function(x){return {id:x.id,cond:x.condition,action:x.action};})));});' +
        '}catch(e){r("ERR:"+e.message);}})'
      );
      console.log('DNR 动态规则: ' + String(dnr || '').slice(0, 400));
      console.log('URL: ' + String(eu || '').slice(0, 110));
      if (eu) {
        const r2 = await evp(
          'fetch(' + JSON.stringify(eu) + ',{credentials:"omit"}).then(function(res){' +
          'return res.arrayBuffer().then(function(b){return JSON.stringify({status:res.status,bytes:b.byteLength,' +
          'ct:res.headers.get("content-type")});});})' +
          '.catch(function(e){return "ERR:"+(e&&e.name)+":"+((e&&e.message)||"");})'
        );
        console.log('扩展 fetch 结果: ' + r2);
      }
    }

    if (process.argv.indexOf('--blobtest') >= 0) {
      // 绕过扩展的派发链路，直接在目标页 ISOLATED world 做 fetch→blob→a[download]，
      // 用来区分「派发/tabId 问题」和「360 拦 blob 下载」。
      const bs = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var its=((x&&x.items)||[]).filter(function(i){return i.variants&&i.variants.length;});' +
        'if(!its.length)return r("NO_ITEMS");var it=its[0];' +
        'var v=it.variants[it.bestIndex||0]||it.variants[0];r(v.url||"");});})'
      );
      console.log('---- blob 落盘测试（--blobtest） ----');
      console.log('测试 URL: ' + String(bs || '').slice(0, 110));
      if (!bs) { console.log('没有可用 URL'); }
      else {
        const r1 = await evp(
          'new Promise(function(r){chrome.tabs.query({},function(ts){' +
          'var t=(ts||[]).filter(function(x){return /bilibili\\.com|douyin\\.com|instagram\\.com/.test(x.url||"");})[0];' +
          'if(!t)return r("noTab");' +
          'chrome.scripting.executeScript({target:{tabId:t.id},world:"ISOLATED",func:function(u){' +
          'var t0=Date.now();' +
          'return fetch(u,{credentials:"include"}).then(function(res){' +
          'if(!res.ok)throw new Error("HTTP_"+res.status);return res.blob();})' +
          '.then(function(b){var a=document.createElement("a");a.href=URL.createObjectURL(b);' +
          'a.download="vsd-blobtest.mp4";a.style.display="none";document.body.appendChild(a);a.click();' +
          'return JSON.stringify({bytes:b.size,ms:Date.now()-t0,name:"vsd-blobtest.mp4"});})' +
          '.catch(function(e){return "ERR:"+(e&&e.name)+":"+((e&&e.message)||"");});' +
          '},args:[' + JSON.stringify(bs) + ']})' +
          '.then(function(out){r((out&&out[0]&&out[0].result)||"noResult");},function(e){r("EXEC_ERR:"+(e&&e.message));});});})'
        );
        console.log('ISOLATED blob 结果: ' + r1);
        await sleep(35000);
      }
    }

    if (process.argv.indexOf('--vardump') >= 0) {
      const vd = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'void chrome.runtime.lastError;' +
        'var its=(x&&x.items)||[];if(!its.length)return r("NO_ITEMS");' +
        'var it=its[0];var out=[];' +
        'for(var i=0;i<(it.variants||[]).length;i++){var v=it.variants[i];' +
        'var h="";try{h=new URL(v.url).hostname;}catch(e){}' +
        'var ah="";try{ah=v.dashAudioUrl?new URL(v.dashAudioUrl).hostname:"";}catch(e){ah="(bad)";}' +
        'out.push(i+"|"+v.quality+"|"+v.source+"|audio="+v.hasAudio+"|dash="+(v.dashRole||"-")+"|host="+h+"|aHost="+ah+"|bk="+((v.backupUrls||[]).length));' +
        'out.push("   U="+String(v.url||"").slice(0,300));' +
        'if(v.dashAudioUrl)out.push("   A="+String(v.dashAudioUrl).slice(0,300));' +
        'if((v.backupUrls||[]).length)out.push("   B1="+String(v.backupUrls[0]).slice(0,300));}' +
        'r(JSON.stringify({title:it.title||"",author:it.author||"",kind:it.kind,vars:out},null,1));});})'
      );
      console.log('---- 变体详情（--vardump） ----');
      console.log(vd);
    }

    if (process.argv.indexOf('--apilist') >= 0) {
      const apiRes = await evp(
        'new Promise(function(r){chrome.tabs.query({},function(ts){' +
        'var t=(ts||[]).filter(function(x){return /douyin\\.com/.test(x.url||"");})[0];' +
        'if(!t)return r("noTab");' +
        'chrome.scripting.executeScript({target:{tabId:t.id},world:"MAIN",func:function(){' +
        'var out=[];var es=(performance.getEntriesByType("resource"))||[];' +
        'for(var i=0;i<es.length;i++){var n=es[i].name||"";' +
        'if(n.indexOf("/aweme/")>=0||n.indexOf("/search/")>=0)out.push(n.slice(0,150));}' +
        'return out;}},function(out){r(JSON.stringify((out&&out[0]&&out[0].result)||[],null,1));});});})'
      );
      console.log('---- 页面 API 请求(performance) ----');
      console.log(apiRes);
    }

    if (POPUPTEST) {
      console.log('---- popup 图标位置 / 点击命中实测（--popuptest） ----');
      console.log('图片格式控件: ' + await evp(
        '(function(){var s=document.getElementById("imgFormat");' +
        'return s?("value="+s.value+" 文本="+s.options[s.selectedIndex].text):"(没有 imgFormat 控件)";})()'
      ));
      console.log('设置+图片统计: ' + await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'void chrome.runtime.lastError;' +
        'r(JSON.stringify({imgJpeg:(x&&x.settings||{}).imgJpeg,img:(x&&x.diag||{}).img,area:(x&&x.env||{}).hasSession}));});})'
      ));
      const geo = await evp(
        '(function(){var out=[];' +
        'var btns=document.querySelectorAll(".mini-btn");' +
        'out.push({miniBtn:btns.length,cards:document.querySelectorAll(".card").length});' +
        'for(var i=0;i<btns.length&&i<4;i++){' +
        'var b=btns[i],r=b.getBoundingClientRect();' +
        'var cx=Math.round(r.left+r.width/2),cy=Math.round(r.top+r.height/2);' +
        'var hitC=document.elementFromPoint(cx,cy);' +
        'var hitB=document.elementFromPoint(cx,Math.round(r.bottom+8));' +
        'out.push({i:i,cls:b.className,txt:b.textContent,' +
        'rect:[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)],' +
        'hitCenter:hitC?(hitC.tagName+"."+hitC.className):"null",' +
        'hit8pxBelow:hitB?(hitB.tagName+"."+hitB.className):"null"});}' +
        'return JSON.stringify(out,null,1);})()'
      );
      console.log(geo);

      // 截图：看字符究竟画在按钮里还是按钮外
      try {
        const shot = await ws.send('Page.captureScreenshot', { format: 'png' }, psid);
        const shotPath = path.resolve(ROOT, '..', '_popup.png');
        fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
        console.log('popup 截图: ' + shotPath);
      } catch (e) { console.log('截图失败: ' + e.message); }

      // 真实点击对比：点按钮中心 vs 点按钮下方 8px（= 字符被画到的位置）
      const dlRectRaw = await evp(
        '(function(){var b=document.querySelector(".mini-btn.dl");if(!b)return "null";' +
        'var r=b.getBoundingClientRect();' +
        'return JSON.stringify({x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2),bottom:Math.round(r.bottom)});})()'
      );
      console.log('下载按钮 rect: ' + dlRectRaw);
      let dr = null;
      try { dr = JSON.parse(dlRectRaw || 'null'); } catch (e) {}
      if (dr) {
        const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsd-dl-'));
        try {
          await ws.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });
        } catch (e) { console.log('（setDownloadBehavior 失败: ' + e.message + '）'); }

        async function clickAt(x, y, tag) {
          const before = await evp('(document.getElementById("statusText")||{}).textContent');
          await ws.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x, y: y, button: 'left', clickCount: 1 }, psid);
          await ws.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x, y: y, button: 'left', clickCount: 1 }, psid);
          await sleep(3000);
          const after = await evp('(document.getElementById("statusText")||{}).textContent');
          console.log(tag + ' → status 变化: ' + JSON.stringify(before) + ' → ' + JSON.stringify(after));
          return after;
        }

        await clickAt(dr.x, dr.bottom + 8, '【点字符位置（按钮下方8px）】');
        await clickAt(dr.x, dr.y, '【点按钮中心】');
        await sleep(1500);
        const files = fs.existsSync(dlDir) ? fs.readdirSync(dlDir) : [];
        console.log('临时下载目录文件: ' + JSON.stringify(files));
      }
    }

    if (DLTEST) {
      const pickRaw = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var items=(x&&x.items||[]).filter(function(i){return i.variants&&i.variants.length;});' +
        'var hit=items.filter(function(i){' +
        '  return (i.variants||[]).some(function(v){return /douyinvod|kwaicdn|kwimgs|yximgs|amemv/.test(v.url||"");});})[0];' +
        'var it=hit||items[0];' +
        'if(!it)return r(JSON.stringify({none:true}));' +
        'var vs=(it.variants||[]).slice().sort(function(a,b){return (b.url||"").length-(a.url||"").length;});' +
        'r(JSON.stringify({site:it.site,title:(it.title||"").slice(0,22),videoId:it.videoId,url:vs[0].url}));});})'
      );
      console.log('---- 下载 A/B 实测 ----');
      console.log('选中档位: ' + pickRaw);
      let u = null;
      try { const o = JSON.parse(pickRaw || '{}'); if (o && o.url) u = o.url; } catch (e) {}
      if (u) {
        const pageFetch = await ev(
          '(async function(){try{var r=await fetch(' + JSON.stringify(u) + ',{credentials:"include",mode:"cors"});' +
          'var b=await r.arrayBuffer();var h=new Uint8Array(b.slice(0,12));var s="";' +
          'for(var i=0;i<h.length;i++)s+=h[i].toString(16).padStart(2,"0")+",";' +
          'return {status:r.status,type:(r.headers.get("content-type")||"").slice(0,40),' +
          'bytes:b.byteLength,head16:s};}' +
          'catch(e){return {err:(e&&e.name)+": "+(e&&e.message).slice(0,90)};}})()'
        );
        console.log('【B】抖音页面内 fetch（=blob 兜路，带 Referer/Cookie）: ' + JSON.stringify(pageFetch));
      } else {
        console.log('（扩展没抓到可测的视频档位）');
      }
    }
    if (URLTEST) {
      console.log('---- 直链 fetch A/B 实测（--urltest）: 页面上下文 vs 扩展上下文 ----');
      const pick = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var all=((x&&x.items)||[]);' +
        'var real=all.filter(function(i){return i.variants&&i.variants.length&&i.site!=="generic"&&' +
        '(i.videoId||/douyinvod|aweme|video\\/|note\\//.test((i.variants[0].url)||""));});' +
        'var its=real.length?real:all.filter(function(i){return i.variants&&i.variants.length;});' +
        'if(!its.length)return r(JSON.stringify({none:true}));' +
        'var it=its[' + PICK_N + ']||its[0];var vs=it.variants;var v=vs[it.bestIndex||0]||vs[0];' +
        'var av=(vs||[]).filter(function(x){return x.dashRole==="audio";})[0];' +
        'r(JSON.stringify({site:it.site,q:v.quality,url:v.url,ext:v.format,dash:v.dashRole||"",' +
        'au:v.dashAudioUrl||"",audioUrl:av?av.url:""}));});})'
      );
      console.log('选中档位: ' + pick);
      let po = {}; try { po = JSON.parse(pick || '{}'); } catch (e) {}
      if (po.url) {
        const uj = JSON.stringify(po.url);
        // A: 页面上下文（带 Referer + Cookie，等价于用户浏览器正常播放）
        const pageR = await ev(
          '(async function(){try{var r=await fetch(' + uj + ',{credentials:"include"});' +
          'var b=await r.arrayBuffer();var h=new Uint8Array(b.slice(0,8));var s="";' +
          'for(var i=0;i<h.length;i++)s+=("0"+h[i].toString(16)).slice(-2);' +
          'return {status:r.status,type:(r.headers.get("content-type")||"").slice(0,50),' +
          'len:b.byteLength,head:s,acceptRanges:r.headers.get("accept-ranges"),' +
          'contentRange:r.headers.get("content-range")};}' +
          'catch(e){return {err:(e&&e.name)+":"+((e&&e.message)||"").slice(0,80)};}})()'
        );
        console.log('【页面上下文 fetch】(带 Referer/Cookie): ' + JSON.stringify(pageR));
        // blobDownload 实际用的参数：mode:'cors' —— 验证是否是它触发 CSP 拦截
        const pageCors = await ev(
          '(async function(){try{var r=await fetch(' + uj + ',{credentials:"include",mode:"cors"});' +
          'var b=await r.arrayBuffer();return {status:r.status,len:b.byteLength};}' +
          'catch(e){return {err:(e&&e.name)+":"+((e&&e.message)||"").slice(0,80)};}})()'
        );
        console.log('【页面上下文 fetch + mode:cors】(blobDownload 实际参数): ' + JSON.stringify(pageCors));
        // D: ISOLATED world（content script 世界）—— 不受页面 CSP connect-src 约束，Referer 仍是页面 URL
        const isoR = await evp(
          'new Promise(function(r){chrome.tabs.query({},function(ts){' +
          'var t=(ts||[]).filter(function(x){return /bilibili|douyin|kuaishou|xigua|zhihu|weibo|xiaohongshu|tiktok|twitter|x\\.com/.test(x.url||"");})[0];' +
          'if(!t)return r("noTab");' +
          'chrome.scripting.executeScript({target:{tabId:t.id},world:"ISOLATED",func:function(u){' +
          'return fetch(u,{credentials:"include"}).then(function(r){return r.arrayBuffer().then(function(b){' +
          'return JSON.stringify({status:r.status,len:b.byteLength,type:(r.headers.get("content-type")||"").slice(0,30)});});})' +
          '.catch(function(e){return JSON.stringify({err:(e&&e.name)+":"+((e&&e.message)||"").slice(0,70)});});},args:[' + uj + ']})' +
          '.then(function(out){r((out&&out[0]&&out[0].result)||"noResult");},function(e){r("EXEC_ERR:"+(e&&e.message));});});})'
        );
        console.log('【ISOLATED world fetch】(不受页面CSP,Referer=页面URL): ' + isoR);
        if (po.audioUrl) {
          const auj = JSON.stringify(po.audioUrl);
          const isoAudio = await evp(
            'new Promise(function(r){chrome.tabs.query({},function(ts){' +
            'var t=(ts||[]).filter(function(x){return /bilibili|douyin|kuaishou|xigua|zhihu|weibo|xiaohongshu|tiktok|twitter|x\\.com/.test(x.url||"");})[0];' +
            'if(!t)return r("noTab");' +
            'chrome.scripting.executeScript({target:{tabId:t.id},world:"ISOLATED",func:function(u){' +
            'return fetch(u,{credentials:"include"}).then(function(r){return r.arrayBuffer().then(function(b){' +
            'return JSON.stringify({status:r.status,len:b.byteLength,type:(r.headers.get("content-type")||"").slice(0,30)});});})' +
            '.catch(function(e){return JSON.stringify({err:(e&&e.name)+":"+((e&&e.message)||"").slice(0,70)});});},args:[' + auj + ']})' +
            '.then(function(out){r((out&&out[0]&&out[0].result)||"noResult");},function(e){r("EXEC_ERR:"+(e&&e.message));});});})'
          );
          console.log('【音轨 ISOLATED fetch】(' + po.audioUrl.slice(0, 55) + '...): ' + isoAudio);
        }
        // B: 扩展上下文（popup，无页面 Referer，等价 SW 下载环境）
        const extR = await evp(
          'fetch(' + uj + ',{credentials:"omit"}).then(function(r){return r.arrayBuffer().then(function(b){' +
          'var h=new Uint8Array(b.slice(0,8));var s="";for(var i=0;i<h.length;i++)s+=("0"+h[i].toString(16)).slice(-2);' +
          'return JSON.stringify({status:r.status,type:(r.headers.get("content-type")||"").slice(0,50),' +
          'len:b.byteLength,head:s});});}).catch(function(e){return JSON.stringify({err:(e&&e.name)+":"+((e&&e.message)||"").slice(0,80)});})'
        );
        console.log('【扩展上下文 fetch】(无 Referer,SW 等价): ' + extR);
        // C: 带 Range 头试整段（B站 CDN 常见行为：默认只给首片，Range 给全量）
        const rangeR = await evp(
          'fetch(' + uj + ',{credentials:"omit",headers:{Range:"bytes=0-"}}).then(function(r){return r.arrayBuffer().then(function(b){' +
          'return JSON.stringify({status:r.status,len:b.byteLength,contentRange:r.headers.get("content-range")});});})' +
          '.catch(function(e){return JSON.stringify({err:(e&&e.name)+":"+((e&&e.message)||"").slice(0,80)});})'
        );
        console.log('【扩展上下文 + Range:bytes=0-】: ' + rangeR);
      }
    }

    if (PARSETEST) {
      const pr = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_PARSE_URL",' +
        'text:"0.00 03/30 Dus:/ :5pm U@Y.Mw 享受片刻的安静，感受大自然。# 公园20分钟效应  ' +
        'https://v.douyin.com/14q_izAXaWA/ 复制此链接，打开Dou音搜索，直接观看视频！"},' +
        'function(x){void chrome.runtime.lastError;r(JSON.stringify(x||{null:true}));});})'
      );
      console.log('---- PARSE_URL 真机验证 ----');
      console.log('SW 返回: ' + pr);
      await sleep(2500);
      const tabs = await evp(
        'new Promise(function(r){chrome.tabs.query({},function(ts){' +
        'r(JSON.stringify(ts.map(function(t){return t.url||"";}));}));})'
      );
      let dy = [];
      try { dy = JSON.parse(tabs || '[]').filter(function (u) { return /douyin\.com/.test(u); }); } catch (e) {}
      console.log('tabs.query 看到的抖音标签: ' + JSON.stringify(dy));
      const tt = await ws.send('Target.getTargets');
      const pages = (tt.targetInfos || [])
        .filter(function (t) { return t.type === 'page' && /douyin\.com/.test(t.url || ''); })
        .map(function (t) { return t.url.slice(0, 80); });
      console.log('CDP 看到的抖音标签: ' + JSON.stringify(pages, null, 1));
    }

    if (IMGTEST) {
      console.log('---- 图文下载 + 图片格式实测 ----');
      const pick = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var its=(x&&x.items||[]).filter(function(i){return i.kind==="image"&&(i.images||[]).length;});' +
        'if(!its.length)return r(JSON.stringify({none:true}));' +
        // 优先挑带图集标记（无水印）的那条
        'var it=its.filter(function(i){return (i.images||[]).some(function(im){return /tplv-dy-aweme-images/.test(im.url||"");});})[0]||its[0];' +
        'r(JSON.stringify({n:its.length,id:it.id,title:(it.title||"").slice(0,16),cnt:it.images.length,' +
        'srcs:it.images.map(function(im){return im.source;}),urls:it.images.map(function(im){return im.url;})}));});})'
      );
      let o = {};
      try { o = JSON.parse(pick || '{}'); } catch (e) {}
      console.log('图文项数=' + o.n + '  选中: ' + o.title + '  张数=' + o.cnt + '  来源=' + JSON.stringify(o.srcs));
      // 逐张打印：URL 路径末尾 + 是否需要转 jpg（needsJpeg 只看 path 是否以 .webp 结尾）
      (o.urls || []).forEach(function (u, i) {
        const p0 = String(u).split('?')[0];
        const tail = p0.slice(-46);
        const need = /\.(webp|heic|heif|avif)$/i.test(p0);
        console.log('  [' + (i + 1) + '] ' + (need ? '需转jpg' : '不转   ') + ' ...' + tail);
      });
      const u0 = (o.urls || [])[0] || '';
      console.log('第 1 张 URL:\n' + u0);
      if ((o.urls || [])[1]) console.log('第 2 张 URL:\n' + o.urls[1]);

      if (u0) {
        // 扩展上下文（popup）能不能读到图片字节？—— 决定 jpg 转码方案
        const extFetch = await evp(
          'fetch(' + JSON.stringify(u0) + ',{credentials:"omit"}).then(function(r){' +
          'return r.arrayBuffer().then(function(b){return JSON.stringify({status:r.status,' +
          'type:(r.headers.get("content-type")||""),acao:r.headers.get("access-control-allow-origin"),' +
          'bytes:b.byteLength});});})' +
          '.catch(function(e){return JSON.stringify({err:(e&&e.name)+": "+((e&&e.message)||"").slice(0,60)});})'
        );
        console.log('【扩展上下文 popup】fetch 图片: ' + extFetch);
        const canJpeg = await evp(
          'fetch(' + JSON.stringify(u0) + ',{credentials:"omit"}).then(function(r){return r.blob();})' +
          '.then(function(b){return createImageBitmap(b).then(function(bm){' +
          'var c=new OffscreenCanvas(bm.width,bm.height);var cx=c.getContext("2d");cx.drawImage(bm,0,0);' +
          'return c.convertToBlob({type:"image/jpeg",quality:0.95});})' +
          '.then(function(j){return JSON.stringify({ok:true,jpegBytes:j.size});});})' +
          '.catch(function(e){return JSON.stringify({ok:false,err:(e&&e.name)+": "+((e&&e.message)||"").slice(0,70)});})'
        );
        console.log('【扩展上下文】WebP→JPEG 转码实测: ' + canJpeg);

        // SW 里没有 URL.createObjectURL，jpeg 只能走 data URL 下载 —— 必须验证可行
        const dataDl = await evp(
          'fetch(' + JSON.stringify(u0) + ',{credentials:"omit"}).then(function(r){return r.blob();})' +
          '.then(function(b){return createImageBitmap(b).then(function(bm){' +
          'var c=new OffscreenCanvas(bm.width,bm.height);c.getContext("2d").drawImage(bm,0,0);' +
          'return c.convertToBlob({type:"image/jpeg",quality:0.95});});})' +
          '.then(function(j){return j.arrayBuffer();})' +
          '.then(function(buf){var bytes=new Uint8Array(buf);var s="";var chunk=0x8000;' +
          'for(var i=0;i<bytes.length;i+=chunk){s+=String.fromCharCode.apply(null,bytes.subarray(i,i+chunk));}' +
          'var du="data:image/jpeg;base64,"+btoa(s);' +
          'return new Promise(function(res){chrome.downloads.download({url:du,filename:"vsd-jpeg-test.jpg",saveAs:false},' +
          'function(id){var le=chrome.runtime.lastError;res(JSON.stringify({id:id,err:le?String(le.message):null,dataUrlLen:du.length}));});});})' +
          '.catch(function(e){return JSON.stringify({err:(e&&e.name)+": "+((e&&e.message)||"").slice(0,70)});})'
        );
        console.log('dataURL 下载测试: ' + dataDl);
        await sleep(4000);
        const chk = await evp(
          'new Promise(function(r){chrome.downloads.search({orderBy:["-startTime"],limit:3},function(rs){' +
          'r(JSON.stringify((rs||[]).map(function(d){return {f:d.filename,b:d.fileSize,s:d.state,m:d.mime};})));});})'
        );
        console.log('下载校验: ' + chk);
      }

      // 真正走一遍扩展的图文下载：
      // (A) 点 popup 按钮（注意：popup 当标签页打开时 tabId 指向自己，DOWNLOAD 可能 ITEM_NOT_FOUND —— 测试工具局限）
      // (B) 从抖音标签自己的 ISOLATED world 发 DOWNLOAD（等价用户真实弹窗场景），并用文件系统快照判落盘
      if (o.id) {
        const DL_DIR = ATTACH ? path.join(os.homedir(), 'Downloads') : 'D:/360极速浏览器X下载';   // Chrome(attach) 下载目录与 360 不同
        const snap = (dir) => { const m = {}; try { fs.readdirSync(dir).forEach(function (f) { try { m[f] = fs.statSync(path.join(dir, f)).size; } catch (e) {} }); } catch (e) {} return m; };
        const before = snap(DL_DIR);
        console.log('落盘基准文件数: ' + Object.keys(before).length);

        const clickRes = await evp(
          '(function(){var b=document.querySelector(".mini-btn.img-all");' +
          'if(!b)return "no button";b.click();return "clicked";})()'
        );
        await sleep(600);
        console.log('点popup按钮 → status: ' + await evp('(document.getElementById("statusText")||{}).textContent'));

        const resDL = await evp(
          'new Promise(function(r){chrome.tabs.query({},function(ts){' +
          'var t=(ts||[]).filter(function(x){return /douyin\\.com|bilibili\\.com|instagram\\.com/.test(x.url||"");})[0];' +
          'if(!t)return r("noTab");' +
          'chrome.scripting.executeScript({target:{tabId:t.id},world:"ISOLATED",func:function(id){' +
          'return new Promise(function(res){chrome.runtime.sendMessage({type:"VSD_DOWNLOAD",itemId:id},function(x){' +
          'void chrome.runtime.lastError;res(JSON.stringify(x||{null:true}));});});},args:[' + JSON.stringify(o.id) + ']})' +
          '.then(function(out){r((out&&out[0]&&out[0].result)||"noResult");},function(e){r("EXEC_ERR:"+(e&&e.message));});});})'
        );
        console.log('SW返回(抖音tab注入,等价真实场景): ' + resDL);
        await sleep(22000);
        const after = snap(DL_DIR);
        const added = Object.keys(after).filter(function (f) { return before[f] == null; })
          .map(function (f) { return f + ' (' + after[f] + 'B)'; });
        console.log('★ 新增落盘文件(文件系统快照): ' + JSON.stringify(added));
      }

      if (u0) {
        // 用 <img> 探测（媒体元素不受 CORS 限制，fetch 在页面里必被拦）
        const fmt = await ev(
          '(async function(){var u=' + JSON.stringify(u0) + ';' +
          'var vs=[{n:"原样",u:u}];' +
          'if(/\\.webp/i.test(u)){' +
          '  vs.push({n:"webp->jpeg",u:u.replace(/\\.webp/i,".jpeg")});' +
          '  vs.push({n:"webp->jpg",u:u.replace(/\\.webp/i,".jpg")});}' +
          'vs.push({n:"去tplv变换(原图)",u:u.replace(/~tplv-[^?]*/i,"")});' +
          'var out=[];' +
          'function probe(x){return new Promise(function(res){var im=new Image();' +
          ' var t=setTimeout(function(){res({n:x.n,ok:false,why:"timeout"});},8000);' +
          ' im.onload=function(){clearTimeout(t);res({n:x.n,ok:true,w:im.naturalWidth,h:im.naturalHeight});};' +
          ' im.onerror=function(){clearTimeout(t);res({n:x.n,ok:false,why:"load-error"});};' +
          ' im.src=x.u;});}' +
          'for(var i=0;i<vs.length;i++){out.push(await probe(vs[i]));}' +
          'return out;})()'
        );
        console.log('格式变体实测（<img> 探测）: ' + JSON.stringify(fmt, null, 1));
      }
    }

    if (DLITEM) {
      // 列表页（个人主页/收藏夹）那类「从 API 拿到的作品」走一遍真实下载，
      // 确认下载链路本身没问题（区别于「点不到按钮」）。
      //
      // ⚠️ 坑：popup.html 以**标签页**打开时，sender.tab 是 popup 自己，
      // router 拿到的 tabId 就是错的（实测必得 ITEM_NOT_FOUND）。
      // 所以这里用 chrome.scripting.executeScript({world:'ISOLATED'}) 把请求注入到
      // 抖音标签自己的 content script 世界里发 —— 那里的 sender.tab 才是那个标签，
      // 与真实场景（popup 向活动标签下指令）等价。
      console.log('---- 列表项真实下载实测（--dlitem） ----');
      const pickRaw2 = await evp(
        'new Promise(function(r){chrome.runtime.sendMessage({type:"VSD_GET_STATE",tabId:null},function(x){' +
        'var all=((x&&x.items)||[]);' +
        // 优先选真正的平台作品（有 videoId / site 非 generic），排除抖音静态资源被误判的 generic 项
        'var real=all.filter(function(i){if(!(i.variants&&i.variants.length&&i.site!=="generic"))return false;' +
        'var u=(i.variants[0].url)||"";' +
        // 页面链接不是媒体（www.bilibili.com/video/BVxxx 这类曾被误当成视频项）
        'if(/^https?:\\/\\/(www\\.)?(bilibili|douyin)\\.com\\//i.test(u))return false;' +
        'return !!(i.videoId||/douyinvod|aweme|bilivideo|mountaintoys|m4s|\\.mp4|video\\/|note\\//.test(u));});' +
        'var its=real.length?real:all.filter(function(i){return i.variants&&i.variants.length;});' +
        'if(!its.length)return r(JSON.stringify({noItem:true}));' +
        'var it=its[' + PICK_N + ']||its[0];' +
        'r(JSON.stringify({total:all.length,realCount:real.length,pick:' + PICK_N + ',' +
        'itemId:it.id,title:(it.title||"").slice(0,22),' +
        'best:it.bestIndex||0,site:it.site,videoId:it.videoId||"",' +
        'vars:(it.variants||[]).map(function(v){return {q:v.quality,f:v.format,' +
        'u:(v.url||""),hls:!!v.isHls,dash:v.dashRole||"",' +
        'au:v.dashAudioUrl?(v.dashAudioUrl||"").slice(0,50):"",wm:v.hasWatermark,' +
        'use:v.usable,bk:(v.backupUrls||[]).length};})}));});})'
      );
      console.log('选中项: ' + (pickRaw2 || '').slice(0, 500));
      let po = {};
      try { po = JSON.parse(pickRaw2 || '{}'); } catch (e) {}
      if (po.itemId) {
        try { fs.writeFileSync(require('path').join(__dirname, '..', '_picked.json'), JSON.stringify(po, null, 2)); } catch (e) {}
      }

      const keys = await evp(
        'new Promise(function(r){try{chrome.storage.session.get(null,function(all){' +
        'r(JSON.stringify(Object.keys(all||{}).filter(function(k){return /items|last_tab|retry|auto/.test(k);})' +
        '.map(function(k){return k+"="+(Array.isArray(all[k])?all[k].length:all[k]);})));' +
        '});}catch(e){r("ERR:"+e.message);}})'
      );
      console.log('存储键: ' + keys);
      const tabsInfo = await evp(
        'new Promise(function(r){chrome.tabs.query({},function(ts){' +
        'r(JSON.stringify((ts||[]).map(function(t){return t.id+" "+(t.url||"(空)").slice(0,55);})));});})'
      );
      console.log('所有标签: ' + tabsInfo);

      if (po.itemId) {
        const hostKey = (function () { try { return new URL(TARGET).hostname.replace(/^www\./, ''); } catch (e) { return 'douyin.com'; } })();
        // 先在发指令前拍落盘基准快照（360 默认下载目录）
        const DL_DIR = ATTACH ? path.join(os.homedir(), 'Downloads') : 'D:/360极速浏览器X下载';   // Chrome(attach) 下载目录与 360 不同
        const snap0 = (dir) => {
          const m = {};
          const walk = (d) => { try { fs.readdirSync(d).forEach(function (f) {
            const p = path.join(d, f);
            try { if (fs.statSync(p).isDirectory()) walk(p); else m[path.relative(dir, p).replace(/\\/g, '/')] = fs.statSync(p).size; } catch (e) {}
          }); } catch (e) {} };
          walk(dir); return m;
        };
        const before = snap0(DL_DIR);
        console.log('落盘基准文件数(含子目录): ' + Object.keys(before).length);
        const res = await evp(
          'new Promise(function(r){chrome.tabs.query({},function(ts){' +
          'var t=(ts||[]).filter(function(x){return (x.url||"").indexOf(' + JSON.stringify(hostKey) + ')>=0;})[0];' +
          'if(!t)return r("noTab");' +
          'chrome.scripting.executeScript({target:{tabId:t.id},world:"ISOLATED",func:function(id){' +
          'return new Promise(function(res){chrome.runtime.sendMessage(' +
          '{type:"VSD_DOWNLOAD",itemId:id},function(x){void chrome.runtime.lastError;' +
          'res(JSON.stringify(x||{null:true}));});});},args:[' + JSON.stringify(po.itemId) + ']})' +
          '.then(function(out){r((out&&out[0]&&out[0].result)||"noResult");},' +
          'function(e){r("EXEC_ERR:"+(e&&e.message));});});})'
        );
        console.log('SW 返回: ' + res);
        // 360 下载管理器接管，CDP downloadPath / downloads.search 都看不到文件；
        // 用文件系统快照做落盘判据。注意：360 先把字节写进根目录 UUID.tmp，
        // 约 60~90 秒后才改名移到 抖音/作者/ 下的最终文件 —— 等太短会误判成"截断"。
        await sleep(95000);
        const after = snap0(DL_DIR);
        const added = Object.keys(after).filter(function (f) { return before[f] == null; })
          .map(function (f) { return f + ' (' + after[f] + 'B)'; });
        console.log('★ 新增落盘文件(等95秒后): ' + JSON.stringify(added));
        // 最终成品（非 .tmp）才算真正下载成功
        const finals = Object.keys(after).filter(function (f) { return before[f] == null && !/\.tmp$/i.test(f); });
        console.log('★ 最终成品文件: ' + JSON.stringify(finals));
        const dlLog = await evp(
          'new Promise(function(r){chrome.storage.session.get("vsd_dl_log",function(o){' +
          'var a=o&&o.vsd_dl_log||[];r(JSON.stringify(a.slice(-8).map(function(x){' +
          'return {site:x.site,mode:x.mode,ok:x.ok,reason:x.reason,tries:x.tries};})));});})'
        );
        console.log('下载历史(最近8条): ' + dlLog);
      } else {
        console.log('（拿不到可测的列表项）');
      }
    }

    try { await ws.send('Target.closeTarget', { targetId: pop.targetId }); } catch (e) {}
  }

  console.log('---- <video> 实测尺寸（看守卫为啥误伤） ----');
  const vids = await ev(
    '(function(){var out=[];var v=document.querySelectorAll("video");' +
    'for(var i=0;i<v.length;i++){var r=v[i].getBoundingClientRect();' +
    'out.push({i:i,w:Math.round(r.width),h:Math.round(r.height),top:Math.round(r.top),' +
    'src:(v[i].currentSrc||v[i].src||"").slice(0,70)});}return out;})()'
  );
  console.log(JSON.stringify(vids, null, 1));

  console.log('---- 字节图床 <img> 实测（前 25 张） ----');
  const imgD = await ev(
    '(function(){var out=[];var imgs=document.querySelectorAll("img");' +
    'for(var i=0;i<imgs.length;i++){var e=imgs[i];var s=e.currentSrc||e.src||"";' +
    'if(!/douyinpic|byteimg|pstatp/.test(s))continue;' +
    'var r=e.getBoundingClientRect();' +
    'out.push({w:Math.round(r.width),h:Math.round(r.height),nw:e.naturalWidth,nh:e.naturalHeight,' +
    'gal:/tplv-dy-aweme-images/.test(s),url:s.slice(0,105)});}' +
    'return out.slice(0,25);})()'
  );
  console.log(JSON.stringify(imgD, null, 1));

  const cons = ws.events.filter((e) =>
    e.method === 'Runtime.exceptionThrown' || e.method === 'Runtime.consoleAPICalled');
  /* ---------- 下载链路实测：blob 兜路到底能不能拿到真 mp4 ---------- */
  if (DLTEST) {
    console.log('---- 下载链路实测（--dltest） ----');
    const tryPlay = '(function(){var v=document.querySelector("video");if(!v)return "no video";' +
      'v.muted=true;v.volume=0;try{var p=v.play();if(p&&p.catch)p.catch(function(){});}catch(e){}' +
      'return (v.currentSrc||v.src||"(mse)") + " dur=" + v.duration;})()';
    const collectUrls = '(function(){try{return performance.getEntriesByType("resource")' +
      '.filter(function(e){return /douyinvod|kwaicdn|kwimgs|yximgs|amemv/.test(e.name);})' +
      '.map(function(e){return e.name;}).slice(0,6);}catch(e){return ["ERR:"+e.message];}})()';

    let cands = await ev(collectUrls);
    console.log('尝试播放: ' + await ev(tryPlay));
    console.log('页面实际用过的媒体 URL:\n' + JSON.stringify(cands, null, 1));

    // 没抓到就自己找一条视频详情页跳过去（信息流在 headless 里常常不拉流）
    if (!Array.isArray(cands) || !cands.length) {
      const link = await ev(
        '(function(){var a=document.querySelector(\'a[href*="/video/"]\');' +
        'return a ? a.href.split("?")[0] : null;})()'
      );
      console.log('没抓到媒体直链，改去视频详情页: ' + link);
      if (link) {
        try { await ws.send('Page.enable', {}, sid); } catch (e) {}
        try { await ws.send('Page.navigate', { url: link }, sid); } catch (e) {}
        await sleep(18000);
        console.log('尝试播放: ' + await ev(tryPlay));
        await sleep(7000);
        cands = await ev(collectUrls);
        console.log('视频详情页的媒体 URL:\n' + JSON.stringify(cands, null, 1));
      }
    }

    if (Array.isArray(cands) && cands.length) {
      const u = cands[cands.length - 1];
      const t = await ev(
        '(async function(){' +
        'async function probe(cred){' +
        ' try{var r=await fetch(' + JSON.stringify(u) + ',{credentials:cred,mode:"cors"});' +
        '  var b=await r.arrayBuffer();' +
        '  var head=new Uint8Array(b.slice(0,12));var s="";' +
        '  for(var i=0;i<head.length;i++)s+=head[i].toString(16).padStart(2,"0")+",";' +
        '  return {status:r.status,type:(r.headers.get("content-type")||"").slice(0,40),' +
        '          bytes:b.byteLength,head16:s};}' +
        ' catch(e){return {err:(e&&e.name)+": "+(e&&e.message).slice(0,80)};}}' +
        'return {withCookie:await probe("include"),noCookie:await probe("omit")};})()'
      );
      console.log('页面内 fetch 实测（blob 兜路走的就是这条路，Referer 天然是抖音的）:');
      console.log(JSON.stringify(t, null, 1));
      console.log('提示: 若 withCookie 能拿到几 MB 的 ftyp/mp4 头，说明 blob 路完全可行，' +
        '主路(chrome.downloads，不带 Referer)才需要退居兜底。');
    }
  }

  console.log('---- 控制台/异常（' + cons.length + '） ----');
  cons.slice(0, 12).forEach((e) => {
    if (e.method === 'Runtime.exceptionThrown') {
      const d = e.params.exceptionDetails;
      console.log('  EXC: ' + d.text + ' | ' + ((d.exception && (d.exception.description || d.exception.value)) || ''));
    } else {
      console.log('  LOG[' + e.params.type + ']: ' +
        (e.params.args || []).map((a) => (a.value != null ? a.value : a.description)).join(' '));
    }
  });

  try { ws.close(); } catch (e) {}
  cleanup();
  process.exit(0);

  function cleanup() {
    try { chrome.kill(); } catch (e) {}
    // 绝不删除用户显式传入的 profile（可能是登录态副本/真实数据）
    if (!PROFILE_DIR) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {} }
  }
}

main().catch((e) => { console.log('EXCEPTION ' + ((e && e.stack) || e)); process.exit(1); });
