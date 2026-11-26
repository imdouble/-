/* ins_fetch.js —— 测 Ins 视频直链的 fetch 可行性（带/不带 Range） */
'use strict';
const { wsConnect } = require('./cdp');
const PORT = parseInt(process.argv[2] || '9222', 10);

async function main() {
  const info = await fetch('http://127.0.0.1:' + PORT + '/json/version').then(r => r.json());
  const ws = await wsConnect(info.webSocketDebuggerUrl);
  const all = (await ws.send('Target.getTargets')).targetInfos || [];
  const pageT = all.find(t => t.type === 'page' && /instagram\.com/.test(t.url || ''));
  if (!pageT) { console.log('no ins tab'); return; }
  const at = await ws.send('Target.attachToTarget', { targetId: pageT.targetId, flatten: true });
  const sid = at.sessionId;
  await ws.send('Runtime.enable', {}, sid);

  async function ev(expr, awaitPromise) {
    const r = await ws.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: !!awaitPromise
    }, sid);
    return r && r.result ? r.result.value : null;
  }

  // 拿第一条完整直链（不截断）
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
  console.log('直链: ' + urlRaw.slice(0, 110));

  // 三种 fetch 测试
  const mk = (label, opt) => `
    (async function(){
      var t0 = Date.now();
      try {
        var res = await fetch(${JSON.stringify(urlRaw)}, ${opt});
        var b = await res.arrayBuffer();
        var h = Array.from(new Uint8Array(b.slice(0, 16)));
        return JSON.stringify({ label: ${JSON.stringify(label)}, status: res.status,
          bytes: b.byteLength, ms: Date.now() - t0,
          ct: res.headers.get('content-type'),
          acao: res.headers.get('access-control-allow-origin'),
          head: h });
      } catch (e) {
        return JSON.stringify({ label: ${JSON.stringify(label)},
          ERR: (e && e.name) + ': ' + ((e && e.message) || '').slice(0, 80) });
      }
    })()`;

  console.log('\n① 页面 fetch（credentials:include，无 Range）:');
  console.log(await ev(mk('plain', "{ credentials: 'include' }"), true));
  console.log('\n② 页面 fetch + Range:bytes=0-:');
  console.log(await ev(mk('range', "{ credentials: 'include', headers: { 'Range': 'bytes=0-' } }"), true));

  try { ws.close(); } catch (e) {}
}
main().catch(e => { console.log('EXC', e && e.message); process.exit(1); });
