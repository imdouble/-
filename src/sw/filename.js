/* ============================================================
 * filename.js —— 文件名生成与 Windows 非法字符过滤
 *
 * Windows 文件系统约束（必须全处理，否则 Chrome 直接报错或静默失败）：
 *   - 非法字符：\ / : * ? " < > | 以及 0x00-0x1F 控制字符
 *   - 保留名：CON PRN AUX NUL COM1-9 LPT1-9
 *   - 不能以空格或点结尾
 *   - MAX_PATH 260，这里把完整相对路径控制在 180 以内，给下载根目录留余量
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});

  var ILLEGAL = /[\\/:*?"<>|\x00-\x1f]/g;
  var RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

  var MAX_PATH = 180;

  /** 单段安全化（目录名 / 文件名片段） */
  function safeSeg(s, max) {
    max = max || 60;
    s = String(s == null ? '' : s);

    s = s.replace(ILLEGAL, '_');          // 非法字符
    s = s.replace(/\s+/g, ' ').trim();    // 折叠空白
    s = s.replace(/^[.\s]+/, '');         // 开头不能有空格或点
    s = s.replace(/[.\s]+$/, '');         // 结尾不能有空格或点（Windows 会自动剥掉，导致意外）
    s = s.replace(/\.{2,}/g, '.');        // 防止构造出 ..
    if (RESERVED.test(s)) s = '_' + s;
    if (!s) return 'untitled';

    // 按码点截断，避免切坏 emoji 代理对产生乱码
    var arr = Array.from(s);
    if (arr.length > max) arr = arr.slice(0, max);
    s = arr.join('');

    // 截断后可能又出现尾随空格/点
    s = s.replace(/[.\s]+$/, '');
    return s || 'untitled';
  }

  /**
   * 构造相对路径（相对浏览器默认下载目录）
   * 模板：{site}/{author}/{YYYY-MM-DD}_{title}_{quality}_{id}.{ext}
   * @param {object} o {site, author, title, date, quality, id, ext, dirDepth, stripEmoji}
   */
  function build(o) {
    o = o || {};
    var stripEmoji = !!o.stripEmoji;
    var clean = function (s, max) {
      if (stripEmoji && VSD.util && VSD.util.stripEmoji) s = VSD.util.stripEmoji(s);
      return safeSeg(s, max);
    };

    var siteLabel = (VSD.SITE_LABEL && VSD.SITE_LABEL[o.site]) || o.site || '网页视频';

    var dirDepth = o.dirDepth == null ? 2 : o.dirDepth;
    var segs = [clean(siteLabel, 20)];
    if (dirDepth >= 2) segs.push(clean(o.author || '未知作者', 40));

    var ext = (o.ext || 'mp4').replace(/^\./, '').toLowerCase();
    if (!/^[a-z0-9]{2,5}$/.test(ext)) ext = 'mp4';

    var date = o.date || (VSD.util && VSD.util.fmtDate ? VSD.util.fmtDate() : '1970-01-01');
    var titleLen = 60;
    var authorLen = 40;

    function makeName() {
      return [
        date,
        clean(o.title || '', titleLen),
        clean(o.quality || '默认', 12),
        clean(o.id || '', 24)
      ].join('_') + '.' + ext;
    }

    var name = makeName();
    var path = segs.concat(name).join('/');

    // 超长时：先截 title，再截 author
    while (path.length > MAX_PATH && titleLen > 12) {
      titleLen -= 10;
      name = makeName();
      path = segs.concat(name).join('/');
    }
    while (path.length > MAX_PATH && authorLen > 8 && segs.length > 1) {
      authorLen -= 8;
      segs[1] = clean(o.author || '未知作者', authorLen);
      path = segs.concat(name).join('/');
    }

    // 最后兜底：还不够短就只留 id
    if (path.length > MAX_PATH) {
      name = date + '_' + clean(o.id || 'video', 24) + '.' + ext;
      path = [segs[0], name].join('/');
    }

    // 安全网：绝不能以 / 开头，绝不能含 ..
    path = path.replace(/^\/+/, '').replace(/\.\./g, '.');
    return path;
  }

  /**
   * 兜路（a[download]）用的文件名：不支持子目录，必须展平
   */
  function flat(o) {
    return build(o).replace(/[\\/]/g, '_');
  }

  VSD.filename = { safeSeg: safeSeg, build: build, flat: flat, MAX_PATH: MAX_PATH };
})(typeof globalThis !== 'undefined' ? globalThis : this);
