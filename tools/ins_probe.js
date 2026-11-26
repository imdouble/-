/* ============================================================
 * ins_probe.js —— 在已运行的 Chrome（CDP attach）里直接探测 Instagram
 *
 * 为什么不用扩展：新版 Chrome 禁了 --load-extension、副本 profile 的
 * 扩展注册 HMAC 校验不过，扩展进不去。但**页面本身**能跑 JS——
 * 把扫描和 fetch 探测直接 Runtime.evaluate 进去，等价于扩展干的事。
 *
 * 用法：先启动带调试端口的 Chrome 打开 Ins 页面，再
 *   node tools/ins_probe.js [port]
 * ============================================================ */
'use strict';
const { wsConnect } = require('./cdp');
const PORT = parseInt(process.argv[2] || '9222', 10);

const SCAN_SCRIPT = `
(function(){
  var urls = [];
  var seen = {};
  function walk(n, d){
    if(!n || typeof n!=='object' || d>14 || urls.length>8) return;
    if(Array.isArray(n)){ for(var i=0;i<n.length;i++) walk(n[i], d+1); return; }
    if(typeof n.video_url==='string' && /^https?:/.test(n.video_url) && !seen[n.video_url]){ seen[n.video_url]=1; urls.push(n.video_url); }
    if(Array.isArray(n.video_versions)){
      n.video_versions.forEach(function(v){
        if(v && typeof v.url==='string' && /^https?:/.test(v.url) && !seen[v.url]){ seen[v.url]=1; urls.push(v.url); }
      });
    }
    var keys = Object.keys(n);
    for(var j=0;j<keys.length;j++){ var v=n[keys[j]]; if(v && typeof v==='object') walk(v, d+1); }
  }
  var scripts = document.querySelectorAll('script[type="application/json"]');
  var nParsed = 0;
  for (var i=0;i<scripts.length && i<40;i++){
    var t = scripts[i].textContent || '';
    if (t.length<100) continue;
    if (t.indexOf('video_versions')<0 && t.indexOf('video_url')<0) continue;
    try { walk(JSON.parse(t), 0); nParsed++; } catch(e){}
  }
  return JSON.stringify({ jsonScripts: scripts.length, parsed: nParsed, urlCount: urls.length,
    sample: urls.slice(0,3).map(function(u){ return u.slice(0,150); }) });
})()
`;

const FETCH_SCRIPT = (url, useRange) => `
(async function(){
  var u = ${JSON.stringify(url)};
  var t0 = Date.now();
  try {
    var opt = { credentials: 'include' };
    if (${useRange ? 'true' : 'false'}) opt.headers = { 'Range': 'bytes=0-' };
    var res = await fetch(u, opt);
    var b = await res.arrayBuffer();
    var h8 = Array.from(new Uint8Array(b.slice(0, 8)));
    return JSON.stringify({
      url: u.slice(0, 90), range: ${useRange ? 'true' : 'false'},
      status: res.status, bytes: b.byteLength, ms: Date.now()-t0,
      ct: res.headers.get('content-type'),
      cr: res.headers.get('content-range'),
      head8: h8,
      acao: res.headers.get('access-control-allow-origin')
    });
  } catch (e) {
    return JSON.stringify({ url: u.slice(0, 90), range: ${useRange ? 'true' : 'false'},
      ERR: (e && e.name) + ': ' + ((e && e.message) || '').slice(0, 60) });
  }
})()
`;

async function main() {
  let ws = null;
  for (let i = 0; i < 20 && !ws; i++) {
    try {
      const info = await fetch('http://127.0.0.1:' + PORT + '/json/version').then(r => r.json());
      ws = await wsConnect(info.webSocketDebuggerUrl);
    } catch (e) { await new Promise(r => setTimeout(r, 500)); }
  }
  if (!ws) { console.log('连不上 CDP ' + PORT); process.exit(1); }

  const all = (await ws.send('Target.getTargets')).targetInfos || [];
  const pageT = all.find(t => t.type === 'page' && /instagram\.com/.test(t.url || ''));
  if (!pageT) { console.log('没找到 Instagram 标签页'); process.exit(1); }
  console.log('页面: ' + pageT.url);

  const at = await ws.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true });
  const sid = at.sessionId;
  await ws.send('Runtime.enable', {}, sid);

  async function ev(expr, awaitPromise) {
    const r = await ws.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: !!awaitPromise
    }, sid);
    const res = r && r.result;
    if (res && res.subtype === 'error') return 'EVAL_ERR: ' + (res.description || '').slice(0, 200);
    return res ? res.value : null;
  }

  console.log('---- ① 扫描内嵌 JSON ----');
  const scan = await ev(SCAN_SCRIPT);
  console.log(scan);
  let parsed = {};
  try { parsed = JSON.parse(scan); } catch (e) {}

  // ② 注入 fetch/XHR 钩子，收集 GraphQL 响应里的视频直链
  console.log('\n---- ② 注入 hook + 滚动触发 GraphQL ----');
  await ev(`
    (function(){
      window.__insCatches = [];
      var of = window.fetch;
      window.fetch = function(){
        var u = arguments[0];
        u = (u && u.url) || u;
        if (typeof u === 'string' && /instagram\\.com\\/api|graphql/i.test(u)) {
          return of.apply(this, arguments).then(function(res){
            try {
              res.clone().json().then(function(j){
                window.__insCatches.push({ u: u.slice(0, 130), json: JSON.stringify(j).slice(0, 300000) });
              }).catch(function(){});
            } catch (e) {}
            return res;
          });
        }
        return of.apply(this, arguments);
      };
      var ox = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function(m, u){
        this.__u = String(u || '');
        return ox.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function(){
        var self = this;
        if (/instagram\\.com\\/api|graphql/i.test(this.__u || '')) {
          this.addEventListener('loadend', function(){
            try {
              if (self.responseText && self.responseText.length > 2 && self.responseText[0] === '{') {
                window.__insCatches.push({ u: self.__u.slice(0, 130), json: self.responseText.slice(0, 300000) });
              }
            } catch (e) {}
          });
        }
        return os.apply(this, arguments);
      };
      return 'hook installed';
    })()
  `);

  // 滚动几下触发下一批 Reels 加载
  for (let k = 0; k < 3; k++) {
    await ev('window.scrollBy(0, 900)');
    await new Promise(r => setTimeout(r, 2500));
  }

  const caught = await ev('(window.__insCatches||[]).length');
  console.log('捕获响应数: ' + caught);

  // ③ 从捕获的响应里挖 video_versions
  const dig = await ev(`
    (function(){
      var urls = [], seen = {};
      (window.__insCatches||[]).forEach(function(c){
        try {
          var j = JSON.parse(c.json);
          (function walk(n, d){
            if (!n || typeof n !== 'object' || d > 16 || urls.length > 10) return;
            if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i], d+1); return; }
            if (typeof n.video_url === 'string' && /^https?:/.test(n.video_url) && !seen[n.video_url]) { seen[n.video_url]=1; urls.push(n.video_url); }
            if (Array.isArray(n.video_versions)) {
              n.video_versions.forEach(function(v){ if (v && v.url && !seen[v.url]) { seen[v.url]=1; urls.push(v.url); } });
            }
            var ks = Object.keys(n);
            for (var q = 0; q < ks.length; q++) { var v2 = n[ks[q]]; if (v2 && typeof v2 === 'object') walk(v2, d+1); }
          })(j, 0);
        } catch (e) {}
      });
      return JSON.stringify({ gqlCount: (window.__insCatches||[]).length, urlCount: urls.length,
        gqlUrls: (window.__insCatches||[]).slice(0,3).map(function(c){ return c.u; }),
        sample: urls.slice(0,3).map(function(u){ return u.slice(0,140); }) });
    })()
  `);
  console.log(dig);

  let digP = {};
  try { digP = JSON.parse(dig); } catch (e) {}
  const url = digP.sample && digP.sample[0];

  if (!url) { console.log('\nGraphQL 响应里也没有直链 —— 数据结构需要重新分析'); return; }

  console.log('\n---- ④ 页面 fetch（无 Range）----');
  console.log(await ev(FETCH_SCRIPT(url, false), true));
  console.log('\n---- ⑤ 页面 fetch（Range: bytes=0-）----');
  console.log(await ev(FETCH_SCRIPT(url, true), true));

  try { ws.close(); } catch (e) {}
}

main().catch(function (e) { console.log('EXCEPTION', e && e.message); process.exit(1); });
