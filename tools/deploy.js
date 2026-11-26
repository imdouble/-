/* ============================================================
 * deploy.js —— 把扩展同步到浏览器实际加载的目录
 *
 * 背景：用「加载已解压的扩展程序」安装时，浏览器加载的可能是源码目录，
 * 也可能是另一处副本。只改源码而不跑本脚本，那边永远是旧版本
 * （判据：扩展弹窗顶栏的版本号）。
 *
 * 目标路径优先自动从浏览器 Preferences 探测（location=4 的解压扩展），
 * 探测不到再用环境变量 VSD_DEPLOY_DIR。
 *
 * 用法:
 *   node tools/deploy.js                          # 自动探测 / 环境变量
 *   node tools/deploy.js "\\\\host\\share\\xxx"    # 显式指定
 *   node tools/deploy.js --no-backup
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// 兜底目录（可选）：环境变量 VSD_DEPLOY_DIR，不设就走自动探测
const FALLBACK_TARGET = process.env.VSD_DEPLOY_DIR || '';

const ARGS = process.argv.slice(2).filter((a) => a !== '--no-backup');
const EXPLICIT = ARGS[0] || null;
const DO_BACKUP = process.argv.indexOf('--no-backup') < 0;

/* ---------- 自动探测 360 加载的扩展目录 ---------- */
function profilePrefs() {
  const out = [];
  const roots = [
    'G:\\360\\360ChromeX\\Chrome\\User Data',
    'E:\\360\\360ChromeX\\Chrome\\User Data',
    'D:\\360\\360ChromeX\\Chrome\\User Data',
    path.join(process.env.LOCALAPPDATA || '', '360ChromeX', 'Chrome', 'User Data'),
    path.join(process.env.LOCALAPPDATA || '', '360Chrome', 'Chrome', 'User Data')
  ];
  for (const r of roots) {
    if (!r || !fs.existsSync(r)) continue;
    let profs = [];
    try { profs = fs.readdirSync(r, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (e) { continue; }
    for (const pr of profs) {
      const pd = path.join(r, pr.name);
      out.push(path.join(pd, 'Preferences'));
      // 360 会在 Default 下再套一层 360UID*_V8
      try {
        fs.readdirSync(pd, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .forEach((e) => out.push(path.join(pd, e.name, 'Preferences')));
      } catch (e) {}
    }
  }
  return out;
}

function detectTarget() {
  for (const p of profilePrefs()) {
    if (!fs.existsSync(p)) continue;
    let d;
    try { d = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { continue; }
    const st = ((d.extensions || {}).settings) || {};
    for (const eid of Object.keys(st)) {
      const v = st[eid] || {};
      const pth = String(v.path || '');
      // location 4 = 解压加载；只要目录名里带 vs-downloader 就是我们的
      if (v.location === 4 && /vs-downloader$/i.test(pth.replace(/[\\/]+$/, ''))) {
        return { target: pth, from: p };
      }
    }
  }
  return null;
}

function walk(root) {
  const out = [];
  (function rec(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) rec(p);
      else if (!e.name.endsWith('.pyc')) out.push(path.relative(root, p));
    }
  })(root);
  return out;
}

function main() {
  let TARGET = EXPLICIT;
  if (!TARGET) {
    const det = detectTarget();
    if (det) {
      TARGET = det.target;
      console.log('自动探测到目标（来自 ' + det.from + '）');
    } else {
      TARGET = FALLBACK_TARGET;
      console.log('未探测到，使用兜底目标');
    }
  }
  console.log('目标: ' + TARGET);

  if (!fs.existsSync(TARGET)) {
    console.log('✗ 目标不存在或不可访问（检查目录名逐字拼写，中文字差一个字就 ENOENT）');
    process.exit(1);
  }

  const runtime = ['manifest.json']
    .concat(walk(path.join(ROOT, 'src')).map((p) => 'src/' + p.replace(/\\/g, '/')));

  const stale = walk(TARGET)
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => runtime.indexOf(p) < 0);

  if (DO_BACKUP) {
    const bak = path.join(path.resolve(ROOT, '..'), '_deploy_backup', String(Date.now()));
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.cpSync(TARGET, bak, { recursive: true });
    console.log('备份 → ' + bak);
  }

  let n = 0;
  for (const rel of runtime) {
    const s = path.join(ROOT, rel);
    const d = path.join(TARGET, rel);
    if (!fs.existsSync(s)) { console.log('  ! 源缺失 ' + rel); continue; }
    fs.mkdirSync(path.dirname(d), { recursive: true });
    fs.copyFileSync(s, d);
    n++;
  }
  console.log('复制 ' + n + ' 个文件');

  for (const rel of stale) {
    try { fs.unlinkSync(path.join(TARGET, rel)); console.log('  删除残留 ' + rel); } catch (e) {}
  }

  const mf = JSON.parse(fs.readFileSync(path.join(TARGET, 'manifest.json'), 'utf8'));
  let same = 0; const diff = [];
  for (const rel of runtime) {
    const a = fs.readFileSync(path.join(ROOT, rel));
    const b = fs.readFileSync(path.join(TARGET, rel));
    if (Buffer.compare(a, b) === 0) same++; else diff.push(rel);
  }
  console.log('');
  console.log('目标版本 : v' + mf.version + '  (' + mf.name + ')');
  console.log('字节校验 : ' + same + '/' + runtime.length + ' 一致' + (diff.length ? '  差异: ' + diff.join(', ') : ''));
  console.log('');
  console.log('✅ 部署完成。到 360 扩展管理页点「刷新」（保险起见「移除」再「加载已解压的扩展程序」），');
  console.log('   点开插件确认顶栏版本号 = v' + mf.version + '。');
  process.exit(diff.length ? 1 : 0);
}

main();
