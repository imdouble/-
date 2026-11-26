/* ============================================================
 * merge.js —— ISOLATED world：唯一权威归并器
 *
 * 所有来源（API hook / 播放器 / performance / DOM）都汇到这里，
 * 做幂等去重、元数据补齐、档位合并、bestIndex 重算。
 * 这样 popup 和 SW 拿到的永远是同一份数据。
 * ============================================================ */
(function (root) {
  'use strict';

  var VSD = (root.VSD = root.VSD || {});
  var U = VSD.util || {};
  var Q = VSD.quality || {};
  var Model = VSD.model || {};

  var map = new Map();     // id → MediaItem

  /** 来源 → 可信度 */
  function confOf(source) {
    if (/^douyin\.(download_addr|logo_addr|play_addr|bit_rate)|^ks\.(photoUrl|manifest)/.test(source || '')) return 100;
    if (/^douyin\.(origin_image|display_image|image_download|image|owner_watermark|user_watermark)/.test(source || '')) return 100;
    if (/\.player$/.test(source || '')) return 70;
    if (source === 'performance') return 50;
    if (source === 'dom') return 40;
    return 30;
  }

  /** 变体优先级：无水印 > 未知 > 有水印；同级比可信度 */
  function variantRank(v) {
    var s = 0;
    if (v.hasWatermark === false) s += 100;
    else if (v.hasWatermark === true) s -= 100;
    s += confOf(v.source);
    if (v.hasAudio === true) s += 10;
    return s;
  }

  /** 合并两个同 key 的变体：保留更优的 URL 作主，另一个进备份 */
  function mergeVariant(oldV, newV) {
    var ro = variantRank(oldV), rn = variantRank(newV);
    var keep = rn > ro ? newV : oldV;
    var drop = rn > ro ? oldV : newV;

    var out = Object.assign({}, keep);
    // 补齐缺失字段
    ['width', 'height', 'bitrate', 'frameRate', 'size', 'expiresAt', 'quality'].forEach(function (k) {
      if (out[k] == null && drop[k] != null) out[k] = drop[k];
    });
    if (out.hasWatermark == null && drop.hasWatermark != null) out.hasWatermark = drop.hasWatermark;
    if (out.hasAudio == null && drop.hasAudio != null) out.hasAudio = drop.hasAudio;

    // 备份 URL 去重合并
    var set = {};
    set[out.url] = true;
    var backups = [];
    (out.backupUrls || []).concat([drop.url], (drop.backupUrls || [])).forEach(function (u) {
      if (u && !set[u]) { set[u] = true; backups.push(u); }
    });
    out.backupUrls = backups.slice(0, 5);

    return out;
  }

  /** 是否为 API 来源的图片（DOM 兜底抓的不算） */
  function isApiImage(im) {
    return !!(im && im.source && !/dom/i.test(im.source));
  }

  function mergeItem(oldItem, newItem) {
    var out = Object.assign({}, oldItem);

    // 1) 元数据：可信度高的覆盖，且只填空不覆盖已有值（除非新的更可信）
    var newConf = newItem.confidence || 0;
    var oldConf = oldItem.confidence || 0;
    var winner = newConf >= oldConf ? newItem : oldItem;
    ['title', 'author', 'cover', 'videoId', 'duration', 'pageUrl'].forEach(function (k) {
      if (!out[k] && winner[k]) out[k] = winner[k];
    });
    out.confidence = Math.max(oldConf, newConf);

    // 2) variants 按 keyOf 合并
    var byKey = new Map();
    (oldItem.variants || []).forEach(function (v) {
      byKey.set(Model.keyOf(v.url), v);
    });
    (newItem.variants || []).forEach(function (v) {
      var k = Model.keyOf(v.url);
      if (byKey.has(k)) byKey.set(k, mergeVariant(byKey.get(k), v));
      else byKey.set(k, v);
    });

    out.variants = Array.from(byKey.values());

    // 2b) images（图文作品）
    // DOM 兜底抓的图（douyin.dom_image）清晰度和去水印都不如 API 原图：
    // 一旦 API 版本到达就整组替换，而不是求并集（否则会多出一堆缩略图/展示图）
    var oldImgs = oldItem.images || [];
    var newImgs = newItem.images || [];
    var oldHasApi = oldImgs.some(isApiImage);
    var newHasApi = newImgs.some(isApiImage);

    if (newHasApi && !oldHasApi) {
      out.images = newImgs.slice();
    } else if (oldHasApi && !newHasApi) {
      out.images = oldImgs.slice();
    } else {
      var imgByKey = new Map();
      oldImgs.forEach(function (im) {
        if (im && im.url) imgByKey.set(Model.keyOf(im.url), im);
      });
      newImgs.forEach(function (im) {
        if (!im || !im.url) return;
        var k = Model.keyOf(im.url);
        if (!imgByKey.has(k)) imgByKey.set(k, im);
      });
      out.images = Array.from(imgByKey.values());
    }

    // 保留首次发现时间：轮询扫描会反复抓到同一条，若每次刷新时间戳，
    // 内容就"永远在变"，导致每轮都白上报一次给 SW。
    out.discoveredAt = oldItem.discoveredAt || newItem.discoveredAt || 0;
    out.blocked = newItem.blocked || oldItem.blocked || null;

    // 3) 重算 kind / bestIndex
    out.kind = newItem.kind || oldItem.kind ||
      ((out.images.length && !out.variants.length) ? 'image' : 'video');

    if (out.kind === 'image') {
      out.bestIndex = 0;
      out.expired = false;
      return out;
    }

    out.bestIndex = Q.pickBest ? Q.pickBest(out.variants) : 0;
    if (out.bestIndex < 0) { out.bestIndex = 0; out.expired = true; }
    else out.expired = false;

    return out;
  }

  /**
   * 幂等 upsert
   * @param {Array} items
   * @returns {Array} 实际发生变化（新增或内容变更）的 item，用于增量上报
   */
  function upsert(items) {
    var changed = [];
    (items || []).forEach(function (raw) {
      if (!raw) return;
      try {
        // 风控占位项：既没有 variants 也没有 images，只更新 blocked 状态
        var hasVariants = raw.variants && raw.variants.length;
        var hasImages = raw.images && raw.images.length;
        if (!hasVariants && !hasImages) {
          if (raw.blocked) {
            var existing = map.get(raw.id);
            if (!existing) { map.set(raw.id, raw); changed.push(raw); }
            else if (existing.blocked !== raw.blocked) { existing.blocked = raw.blocked; changed.push(existing); }
          }
          return;
        }

        var id = raw.id;
        var prev = map.get(id);
        if (!prev) {
          map.set(id, raw);
          changed.push(raw);
        } else {
          var merged = mergeItem(prev, raw);
          map.set(id, merged);
          // 内容有实质变化才上报
          if (JSON.stringify(merged) !== JSON.stringify(prev)) changed.push(merged);
        }
      } catch (e) {
        U.err('merge.upsert 单项异常', e);
      }
    });
    return changed;
  }

  function getAll() {
    var out = [];
    map.forEach(function (v) { out.push(v); });
    // 按发现时间倒序，最新的在前
    return out.sort(function (a, b) { return (b.discoveredAt || 0) - (a.discoveredAt || 0); });
  }

  function get(id) { return map.get(id) || null; }

  function remove(ids) {
    if (ids === 'ALL') { map.clear(); return; }
    (ids || []).forEach(function (id) { map.delete(id); });
  }

  function clearAll() { map.clear(); }

  VSD.merge = {
    upsert: upsert,
    getAll: getAll,
    get: get,
    remove: remove,
    clearAll: clearAll,
    mergeVariant: mergeVariant,
    confOf: confOf,
    _map: map
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
