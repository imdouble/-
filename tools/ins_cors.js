/* ins_cors.js —— 用 CDP Fetch 域模拟 DNR（给 Ins CDN 响应补 ACAO），
 * 验证「补 CORS 头 + Range」能否拿到完整视频字节。 */
'use strict';
const { wsConnect } = require('./cdp');
const PORT = parseInt(process.argv[2] || '9222', 10);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  const info = await fetch('http://127.0.0.1:' + PORT + '/json/version').then(r => r.json());
  const ws = await wsConnect(info.webSocketDebuggerUrl);
  const all = (await ws.send('Target.getTargets')).targetInfos || [];
  const pageT = all.find(t => t.type === 'page' && /instagram\.com/.test(t.url || ''));
  if (!pageT) { console.log('no ins tab'); return; }
  const at = await ws.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true });
  const sid = at.sessionId;
  await ws.send('Runtime.enable', {}, sid);
  await ws.send('Fetch.enable', {
    patterns: [{ urlPattern: '*cdninstagram.com*', requestStage: 'Response' }]
  }, sid);

  // 响应阶段拦截：给响应补 ACAO（模拟 DNR 行为）
  const paused = [];
  const origEvents = ws.events;
  // cdp.js 把事件推进数组；用轮询消费
  setInterval(function () {
    while (origEvents.length) {
      const ev = origEvents.shift();
      if (ev && ev.method === 'Fetch.requestPaused' && ev.sessionId === sid) {
        paused.push(ev.params);
      }
    }
  }, 50);

  (async function drain() {
    for (;;) {
      while (paused.length) {
        const p = paused.shift();
        try {
          // 拿真实 body，再 fulfillRequest 完全接管（响应头完全由我们下发，CORS 必过）
          const body = await ws.send('Fetch.getResponseBody', { requestId: p.requestId }, sid);
          await ws.send('Fetch.fulfillRequest', {
            requestId: p.requestId,
            responseCode: p.responseStatusCode || 200,
            responseHeaders: (p.responseHeaders || []).concat([
              { name: 'Access-Control-Allow-Origin', value: 'https://www.instagram.com' },
              { name: 'Access-Control-Allow-Credentials', value: 'true' },
              { name: 'Access-Control-Expose-Headers', value: 'Content-Range, Content-Length' }
            ]),
            body: (body && body.body) || ''
          }, sid);
        } catch (e) { console.log('fulfill err: ' + (e && e.message)); }
      }
      await sleep(30);
    }
  })();

  async function ev(expr, awaitPromise) {
    const r = await ws.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: !!awaitPromise
    }, sid);
    return r && r.result ? r.result.value : null;
  }

  // 拿直链
  const urlRaw = await ev(`(function(){
    var out = [];
    document.querySelectorAll('script[data-sjs]').forEach(function(s){
      var t = s.textContent || '';
      if (t.indexOf('video_versions') < 0) return;
      try {
        var d = JSON.parse(t);
        (function walk(n, dep){
          if (!n || typeof n !== 'object' || dep > 20 || out.length > 0) return;
          if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i], dep+1); return; }
          if (Array.isArray(n.video_versions) && n.video_versions.length) {
            var best = n.video_versions[0];
            n.video_versions.forEach(function(v){ if (v && (v.width||0) > (best.width||0)) best = v; });
            if (best && best.url) out.push(best.url);
          }
          var ks = Object.keys(n);
          for (var j = 0; j < ks.length; j++) { var v2 = n[ks[j]]; if (v2 && typeof v2 === 'object') walk(v2, dep+1); }
        })(d, 0);
      } catch (e) {}
    });
    return out[0] || '';
  })()`);
  if (!urlRaw) { console.log('没拿到直链'); return; }
  console.log('直链: ' + urlRaw.slice(0, 100));
  await sleep(600);

  console.log('\n① 模拟DNR + 无 Range:');
  console.log(await ev(`(async function(){
    var t0 = Date.now();
    try {
      var res = await fetch(${JSON.stringify(urlRaw)}, { credentials: 'include' });
      var b = await res.arrayBuffer();
      return JSON.stringify({ status: res.status, bytes: b.byteLength, ms: Date.now()-t0,
        head: Array.from(new Uint8Array(b.slice(0,12))) });
    } catch (e) { return JSON.stringify({ ERR: (e && e.name) + ':' + ((e && e.message)||'').slice(0,60) }); }
  })()`, true));

  await sleep(400);
  console.log('\n② 模拟DNR + Range:bytes=0-:');
  console.log(await ev(`(async function(){
    var t0 = Date.now();
    try {
      var res = await fetch(${JSON.stringify(urlRaw)}, { credentials: 'include', headers: { 'Range': 'bytes=0-' } });
      var b = await res.arrayBuffer();
      return JSON.stringify({ status: res.status, bytes: b.byteLength, ms: Date.now()-t0,
        cr: res.headers.get('content-range'),
        head: Array.from(new Uint8Array(b.slice(0,12))) });
    } catch (e) { return JSON.stringify({ ERR: (e && e.name) + ':' + ((e && e.message)||'').slice(0,60) }); }
  })()`, true));

  try { ws.close(); } catch (e) {}
  process.exit(0);
}
main().catch(e => { console.log('EXC', e && e.message); process.exit(1); });
