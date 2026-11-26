/* ins_shared.js —— 查 window._sharedData 里的视频数据 */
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

  // ① _sharedData 顶层结构
  const top = await ev(`(function(){
    var d = window._sharedData;
    if (!d) return 'NO _sharedData';
    return JSON.stringify({ keys: Object.keys(d),
      entryKeys: d.entry_data ? Object.keys(d.entry_data) : null,
      clen: JSON.stringify(d).length });
  })()`);
  console.log('_sharedData 顶层: ' + top);

  // ② 递归挖 _sharedData 里的视频直链
  const dig = await ev(`(function(){
    var urls = [], seen = {};
    function walk(n, d){
      if (!n || typeof n !== 'object' || d > 18 || urls.length > 8) return;
      if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i], d+1); return; }
      if (typeof n.video_url === 'string' && /^https?:/.test(n.video_url) && !seen[n.video_url]) { seen[n.video_url]=1; urls.push(n.video_url); }
      if (Array.isArray(n.video_versions)) n.video_versions.forEach(function(v){
        if (v && v.url && !seen[v.url]) { seen[v.url]=1; urls.push(v.url); }
      });
      var ks = Object.keys(n);
      for (var j = 0; j < ks.length; j++) { var v2 = n[ks[j]]; if (v2 && typeof v2 === 'object') walk(v2, d+1); }
    }
    walk(window._sharedData, 0);
    return JSON.stringify({ count: urls.length, sample: urls.slice(0, 4).map(function(u){ return u.slice(0, 150); }) });
  })()`);
  console.log('_sharedData 直链: ' + dig);

  // ③ 检查 data-sjs script（另一种内嵌格式）
  const sjs = await ev(`(function(){
    var out = { sjsCount: 0, hit: 0, urls: [] };
    var seen = {};
    document.querySelectorAll('script[data-sjs]').forEach(function(s){
      out.sjsCount++;
      var t = s.textContent || '';
      if (t.indexOf('video_versions') < 0 && t.indexOf('video_url') < 0) return;
      out.hit++;
      try {
        var d = JSON.parse(t);
        (function walk(n, dep){
          if (!n || typeof n !== 'object' || dep > 18 || out.urls.length > 5) return;
          if (Array.isArray(n)) { for (var i = 0; i < n.length; i++) walk(n[i], dep+1); return; }
          if (typeof n.video_url === 'string' && /^https?:/.test(n.video_url) && !seen[n.video_url]) { seen[n.video_url]=1; out.urls.push(n.video_url.slice(0,140)); }
          if (Array.isArray(n.video_versions)) n.video_versions.forEach(function(v){
            if (v && v.url && !seen[v.url]) { seen[v.url]=1; out.urls.push(String(v.url).slice(0,140)); }
          });
          var ks = Object.keys(n);
          for (var j = 0; j < ks.length; j++) { var v2 = n[ks[j]]; if (v2 && typeof v2 === 'object') walk(v2, dep+1); }
        })(d, 0);
      } catch (e) {}
    });
    return JSON.stringify(out);
  })()`);
  console.log('data-sjs: ' + sjs);

  try { ws.close(); } catch (e) {}
}
main().catch(e => { console.log('EXC', e && e.message); process.exit(1); });
