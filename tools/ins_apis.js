/* ins_apis.js —— 查 Ins 页面实际发过的 API 请求（performance resource entries） */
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

  const r = await ws.send('Runtime.evaluate', {
    expression: `JSON.stringify(performance.getEntriesByType('resource')
      .map(function(e){ return e.name; })
      .filter(function(n){ return /instagram\\.com\\/api|graphql/i.test(n); })
      .slice(0, 40)
      .map(function(n){ return n.replace(/\\?.*/,'').slice(0, 130); }))`,
    returnByValue: true
  }, sid);
  console.log('API 请求:');
  try {
    JSON.parse(r.result.value).forEach(u => console.log('  ' + u));
  } catch (e) { console.log(String(r.result && r.result.value).slice(0, 800)); }

  // 顺便查全局变量里有没有数据容器
  const r2 = await ws.send('Runtime.evaluate', {
    expression: `JSON.stringify(Object.keys(window).filter(function(k){
      return /store|State|DATA|data|Loaded|api|API|initial|INITIAL/i.test(k) && !/^webkit|^on/.test(k);
    }).slice(0, 40))`,
    returnByValue: true
  }, sid);
  console.log('\n可疑全局变量:');
  try {
    JSON.parse(r2.result.value).forEach(k => console.log('  ' + k));
  } catch (e) { console.log(String(r2.result && r2.result.value).slice(0, 600)); }

  try { ws.close(); } catch (e) {}
}
main().catch(e => { console.log('EXC', e && e.message); process.exit(1); });
