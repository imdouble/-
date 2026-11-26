/* ins_netload.js —— 用 Chrome 网络栈（Network.loadNetworkResource）测 Ins 直链字节 */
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

  async function ev(expr) {
    const r = await ws.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid);
    return r && r.result ? r.result.value : null;
  }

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
  console.log('直链: ' + urlRaw.slice(0, 90));

  // Network.loadNetworkResource：走 Chrome 的网络栈（含代理），不受页面 CORS 限制
  try {
    const r = await ws.send('Network.loadNetworkResource', {
      url: urlRaw,
      options: { disableCache: true }
    });
    const res = (r && r.resource) || {};
    console.log('loadNetworkResource:');
    console.log(JSON.stringify({
      success: res.success,
      base64: res.base64Encoded,
      contentLen: res.content ? res.content.length : 0,
      netError: res.netError || null,
      httpStatusCode: res.httpStatusCode || null,
      head: res.content ? res.content.slice(0, 24) : null
    }));
    if (res.content) {
      // base64 解出头 16 字节看 box 类型
      const b = Buffer.from(res.content, res.base64Encoded ? 'base64' : 'utf8');
      console.log('总字节: ' + b.length);
      console.log('head16: ' + JSON.stringify(Array.from(b.slice(0, 16))));
      const s = b.toString('latin1', 4, 8);
      console.log('box类型: ' + s + (s === 'ftyp' ? '（完整 mp4 头 ✓）' : s === 'sidx' ? '（只是索引段 ✗）' : ''));
    }
  } catch (e) {
    console.log('loadNetworkResource ERR: ' + (e && e.message));
  }

  try { ws.close(); } catch (e) {}
  process.exit(0);
}
main().catch(e => { console.log('EXC', e && e.message); process.exit(1); });
