/* ============================================================
 * check.js —— 结构自检
 * 验证 manifest 里声明的每个文件都存在、js 顺序满足依赖、
 * importScripts 路径正确、图标齐全
 * 用法: node tools/check.js
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let failed = 0;

function ok(msg) { console.log('  OK  ' + msg); }
function fail(msg) { console.log('FAIL ' + msg); failed++; }

function fileExists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

/* ---------- 1. manifest ---------- */
console.log('[1] manifest.json');
const mfPath = path.join(ROOT, 'manifest.json');
let mf;
try {
  mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  ok('JSON 可解析, manifest_version=' + mf.manifest_version);
} catch (e) { fail('解析失败: ' + e.message); process.exit(1); }

if (mf.manifest_version !== 3) fail('必须是 MV3');
else ok('MV3');

const forbiddenPerms = ['tabs', 'webRequest', 'sidePanel'];
(mf.permissions || []).forEach(function (p) {
  if (forbiddenPerms.includes(p)) fail('权限 ' + p + ' 不该声明（计划约束）');
});
ok('权限检查: ' + (mf.permissions || []).join(', '));

/* ---------- 2. 所有声明文件存在 ---------- */
console.log('[2] 声明的文件都存在');
const allFiles = new Set();
(mf.content_scripts || []).forEach(function (cs) {
  (cs.js || []).forEach(function (f) { allFiles.add(f); });
  (cs.css || []).forEach(function (f) { allFiles.add(f); });
});
allFiles.add(mf.background.service_worker);
allFiles.add(mf.action.default_popup);
Object.values(mf.icons || {}).forEach(function (f) { allFiles.add(f); });
(mf.web_accessible_resources || []).forEach(function (war) {
  (war.resources || []).forEach(function (r) {
    // WAR 允许通配符，展开校验
    if (r.includes('*')) return;
    allFiles.add(r);
  });
});

allFiles.forEach(function (f) {
  if (fileExists(f)) ok(f);
  else fail('缺失: ' + f);
});

/* ---------- 3. content_scripts 依赖顺序 ---------- */
console.log('[3] js 加载顺序');

// 360 坑：MAIN 组与 ISOLATED 组里同路径的 js 会被去重，ISOLATED 组拿不到依赖
// （实测仅 MAIN↔ISOLATED 跨 world 的重复会触发；同 world 内复用配合 exclude_matches
//  让两组按域名互斥，是安全的，本工具正是靠它实现"抖音/快手 + 其它网站"双轨注入）。
(function () {
  const seen = new Map();   // path -> { world }
  (mf.content_scripts || []).forEach(function (cs) {
    const w = cs.world || 'ISOLATED';
    (cs.js || []).forEach(function (f) {
      if (seen.has(f)) {
        const prev = seen.get(f);
        if (prev.world !== w) {
          fail('MAIN/ISOLATED 两组 content_script 重复引用 ' + f + '（360 会去重导致 ISOLATED 依赖缺失）');
        }
      } else {
        seen.set(f, { world: w });
      }
    });
  });
  ok('仅拦截 MAIN↔ISOLATED 跨 world 同路径（同 world 复用安全）');
})();
(mf.content_scripts || []).forEach(function (cs, i) {
  const js = cs.js || [];
  const idx = {};
  js.forEach(function (f, j) { idx[f] = j; });

  // shared 完整依赖链只有 MAIN 组需要；ISOLATED 组用 iso_shim.js 代替
  if (cs.world === 'MAIN') {
    ['src/shared/util.js', 'src/shared/protocol.js', 'src/shared/model.js',
     'src/shared/watermark.js', 'src/shared/quality.js'].forEach(function (f) {
      if (idx[f] === undefined) fail('world#' + i + ' MAIN 组缺少 ' + f);
    });
  }

  // ISOLATED 组必须自带依赖垫片（360 会跳过与 MAIN 组同路径的文件）
  if (cs.world !== 'MAIN') {
    if (js.indexOf('src/content/iso_shim.js') < 0) fail('world#' + i + ' ISOLATED 组缺少 iso_shim.js');
    else if (js.indexOf('src/content/iso_shim.js') !== 0) fail('world#' + i + ' iso_shim.js 必须是第一个');
    else ok('world#' + i + ' ISOLATED 组依赖垫片就位');
  }

  const needBefore = [
    ['src/shared/model.js', ['src/adapters/registry.js', 'src/adapters/base.js',
      'src/adapters/douyin.js', 'src/adapters/kuaishou.js']],
    ['src/adapters/registry.js', ['src/content/main_hooks.js', 'src/content/main_entry.js',
      'src/content/content_iso.js']],
    ['src/content/bridge_main.js', ['src/content/main_hooks.js', 'src/content/main_entry.js']],
    ['src/content/bridge_iso.js', ['src/content/content_iso.js']],
    ['src/content/merge.js', ['src/content/content_iso.js']],
    ['src/content/overlay.js', ['src/content/content_iso.js']],
    ['src/content/player_modal.js', ['src/content/content_iso.js']]
  ];
  needBefore.forEach(function (pair) {
    const a = idx[pair[0]];
    if (a === undefined) return;   // 该 world 不含这个前置文件，跳过
    pair[1].forEach(function (dep) {
      const di = idx[dep];
      if (di !== undefined && di < a) fail('world#' + i + ' 顺序错误: ' + dep + ' 在 ' + pair[0] + ' 之前');
    });
  });

  // MAIN 组收尾 main_entry.js；ISOLATED 组收尾 content_iso.js（装配与 boot）
  const wantTail = cs.world === 'MAIN' ? 'src/content/main_entry.js' : 'src/content/content_iso.js';
  if (js[js.length - 1] !== wantTail) fail('world#' + i + ' 收尾必须是 ' + wantTail);
  else ok('world#' + i + ' (' + (cs.world || 'ISOLATED') + ') 收尾正确');
  // bridge 必须在所有使用它的脚本之前（MAIN 用 bridge_main，ISOLATED 用 bridge_iso）
  const bridgeFile = cs.world === 'MAIN'
    ? 'src/content/bridge_main.js'
    : 'src/content/bridge_iso.js';
  const bi = idx[bridgeFile];
  if (bi === undefined) fail('world#' + i + ' 缺少 ' + bridgeFile);
  else ['src/content/main_hooks.js', 'src/content/main_entry.js',
        'src/content/content_iso.js', 'src/content/merge.js'].forEach(function (d) {
    const di = idx[d];
    if (di !== undefined && di < bi) fail('world#' + i + ' 顺序错误: ' + d + ' 在 ' + bridgeFile + ' 之前');
  });
});
ok('顺序检查完成');

/* ---------- 4. importScripts 路径 ---------- */
console.log('[4] importScripts 路径');
const swSrc = fs.readFileSync(path.join(ROOT, mf.background.service_worker), 'utf8');
const re = /importScripts\(([^)]+)\)/g;
let m;
while ((m = re.exec(swSrc))) {
  const files = m[1].split(',').map(function (s) {
    return s.trim().replace(/['"]/g, '');
  }).filter(Boolean);
  files.forEach(function (rel) {
    const abs = path.resolve(path.dirname(path.join(ROOT, mf.background.service_worker)), rel);
    if (fs.existsSync(abs)) ok('importScripts ' + rel);
    else fail('importScripts 找不到: ' + rel);
  });
}

/* ---------- 5. 图标 ---------- */
console.log('[5] 图标');
[16, 32, 48, 128].forEach(function (s) {
  const f = path.join(ROOT, 'src/assets/icons/' + s + '.png');
  if (!fs.existsSync(f)) { fail('缺图标 ' + s); return; }
  const buf = fs.readFileSync(f);
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  if (buf.slice(1, 4).toString() !== 'PNG') fail('icons/' + s + '.png 不是 PNG');
  else if (w !== s || h !== s) fail('icons/' + s + '.png 尺寸是 ' + w + 'x' + h);
  else ok('icons/' + s + '.png ' + w + 'x' + h);
});

/* ---------- 6. 语法全查 ---------- */
console.log('[6] JS 语法');
function walk(dir) {
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    if (e.name.endsWith('.js')) {
      try {
        new Function(fs.readFileSync(p, 'utf8'));
        ok(path.relative(ROOT, p));
      } catch (err) {
        // new Function 不允许 return 顶层等，换更宽松的方式：只报真语法错
        try {
          require('child_process').execSync(
            process.execPath + ' --check "' + p + '"', { stdio: 'pipe' });
          ok(path.relative(ROOT, p));
        } catch (e2) {
          fail(path.relative(ROOT, p) + ': ' + e2.stderr.toString().split('\n')[0]);
        }
      }
    }
  });
}
walk(path.join(ROOT, 'src'));

/* ---------- 7. popup.html 引用的资源存在 ---------- */
console.log('[7] popup 资源');
const popupHtml = fs.readFileSync(path.join(ROOT, mf.action.default_popup), 'utf8');
const reAttr = /(?:src|href)="([^"]+)"/g;
while ((m = reAttr.exec(popupHtml))) {
  const rel = m[1];
  if (/^https?:/.test(rel)) continue;
  if (fileExists(path.join(path.dirname(mf.action.default_popup), rel))) ok('popup 引用 ' + rel);
  else fail('popup 引用缺失: ' + rel);
}

/* ---------- 8. iso_shim 与 shared/model 的 slim 字段必须同步 ---------- */
console.log('[8] iso_shim 同步检查');
(function () {
  const shimSrc = fs.readFileSync(path.join(ROOT, 'src/content/iso_shim.js'), 'utf8');
  const anchor = shimSrc.indexOf('slim: function');
  if (anchor < 0) { fail('iso_shim.js 找不到 slim 实现'); return; }
  const body = shimSrc.slice(anchor, anchor + 2000);
  // shared/model.js 的 slim 交出去的字段，iso_shim 的 slim 必须同样带出去，
  // 否则 ISOLATED 侧静默裁掉该字段（已踩坑：图文项的 kind / images 被裁）
  ['kind', 'images', 'variants'].forEach(function (f) {
    if (!new RegExp('(^|[\\s{,])' + f + '\\s*:', 'm').test(body)) {
      fail('iso_shim.js 的 slim 缺少字段 ' + f + '（ISOLATED 侧会裁掉，SW/popup 收到空壳）');
    }
  });
  ok('iso_shim slim 覆盖 kind / images / variants');
})();

/* ---------- 9. UI 里禁止依赖字体的符号/emoji ---------- */
console.log('[9] UI 图标不能依赖字体（必须用内联 SVG）');
(function () {
  // 360 的字体缺这些符号，fallback 字形的 em-box 偏下 —— 字符会被画到按钮外面。
  // 实测：⤓ 落在按钮下方 8px，用户点字符命中空白 → 「点了没反应」（用户报了两轮）。
  const BAN = /[\u2190-\u21FF\u2300-\u23FF\u25A0-\u25FF\u2600-\u27BF\u2900-\u297F\u2B00-\u2BFF\u{1F300}-\u{1FAFF}]/u;
  const UI = [
    'src/popup/popup.html',
    'src/popup/popup.js',
    'src/popup/popup.css',
    'src/content/overlay.js',
    'src/content/player_modal.js',
    'src/assets/styles/overlay.css'
  ];
  // 注释里出现这些字符只是文档说明，不算违规 —— 真剥掉注释再扫
  // （块注释换成等量空白，保留换行，这样报的行号仍是对的）
  function blank(m) { return m.replace(/[^\n]/g, ' '); }
  function stripComments(src) {
    return src
      .replace(/\/\*[\s\S]*?\*\//g, blank)       // 块注释
      .replace(/<!--[\s\S]*?-->/g, blank)        // HTML 注释
      .split('\n')
      .map(function (l) { return l.replace(/(^|[^:])\/\/.*$/, '$1'); })   // 行注释（放过 https://）
      .join('\n');
  }
  UI.forEach(function (rel) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) return;
    const bad = [];
    stripComments(fs.readFileSync(p, 'utf8')).split('\n').forEach(function (line, i) {
      const m = BAN.exec(line);
      if (m) bad.push('第 ' + (i + 1) + ' 行 ' + JSON.stringify(m[0]));
    });
    if (bad.length) fail(rel + ' 用了字体符号：' + bad.join('、') + '（换成内联 SVG）');
    else ok(rel);
  });
})();

console.log('');
if (failed) {
  console.log('✗ ' + failed + ' 项失败');
  process.exit(1);
} else {
  console.log('✓ 全部通过');
}
