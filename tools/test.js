/* ============================================================
 * test.js —— 纯函数单测（Node 运行，无浏览器依赖）
 * 覆盖：水印判定 / 文件名 / 打分 / 抖音快手解析 / model / merge
 * 用法: node tools/test.js
 * ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failedCnt = 0;

function t(name, cond) {
  if (cond) { passed++; }
  else { failedCnt++; console.log('  ✗ ' + name); }
}

function eq(name, actual, expected) {
  const okk = JSON.stringify(actual) === JSON.stringify(expected);
  if (!okk) console.log('  ✗ ' + name + '\n    期望 ' + JSON.stringify(expected) + '\n    实际 ' + JSON.stringify(actual));
  okk ? passed++ : failedCnt++;
}

function load(rel) {
  vm.runInThisContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { filename: rel });
}

/* ---------- 加载被测代码 ---------- */
[ 'src/shared/util.js', 'src/shared/protocol.js', 'src/shared/watermark.js',
 'src/shared/quality.js', 'src/shared/model.js', 'src/shared/mux.js',
 'src/adapters/registry.js', 'src/adapters/base.js',
 'src/adapters/douyin.js', 'src/adapters/kuaishou.js',
 'src/adapters/weibo.js', 'src/adapters/xiaohongshu.js', 'src/adapters/zhihu.js',
 'src/adapters/xigua.js', 'src/adapters/bilibili.js', 'src/adapters/twitter.js',
 'src/adapters/tiktok.js', 'src/adapters/instagram.js',
 'src/sw/filename.js', 'src/content/merge.js'
].forEach(load);

const VSD = globalThis.VSD;

/* ============================================================
 * 1. 水印判定
 * ============================================================ */
console.log('[1] 水印判定');
const wm = VSD.wm.detect;
t('tplv-dy-water 是水印', wm('https://v.douyinvod.com/x/tplv-dy-water/img.png?a=1') === true);
t('playwm 是水印', wm('https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v123') === true);
t('watermark=1 是水印', wm('https://x.com/a.mp4?watermark=1') === true);
t('tplv-dy-aweme-images 不是水印', wm('https://p3-sign.douyinpic.com/tplv-dy-aweme-images/x.jpeg') === false);
t('tplv-dy-cropcenter 不是水印', wm('https://p9.douyinpic.com/tplv-dy-cropcenter/x.jpeg') === false);
t('watermark=0 不是水印', wm('https://x.com/a.mp4?watermark=0') === false);
t('普通 mp4 是未知', wm('https://cdn.example.com/video.mp4') === null);
t('空 URL 是未知', wm('') === null);

/* ============================================================
 * 2. 文件名
 * ============================================================ */
console.log('[2] 文件名');
const FN = VSD.filename;
eq('非法字符替换', FN.safeSeg('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');
eq('保留名加前缀', FN.safeSeg('CON'), '_CON');
eq('保留名带扩展名', FN.safeSeg('com1.txt'), '_com1.txt');
eq('空串兜底', FN.safeSeg(''), 'untitled');
eq('结尾点剥掉', FN.safeSeg('abc...'), 'abc');
eq('开头空格剥掉', FN.safeSeg('  abc'), 'abc');
eq('.. 防护', FN.safeSeg('a..b'), 'a.b');
eq('按码点截断不产生乱码', Array.from(FN.safeSeg('你'.repeat(100), 10)).length, 10);

const path1 = FN.build({
  site: 'douyin', author: '张三', title: '今天的视频',
  date: '2026-09-06', quality: '1080p', id: '73521234567', ext: 'mp4', dirDepth: 2
});
eq('目录结构', path1.split('/').length, 3);
t('含站点中文目录名', path1.startsWith('抖音/张三/'), path1);
t('含日期', path1.includes('2026-09-06'), path1);

const longTitle = '标题'.repeat(200);
const path2 = FN.build({
  site: 'douyin', author: '作'.repeat(100), title: longTitle,
  date: '2026-09-06', quality: '1080p', id: '123', ext: 'mp4'
});
t('超长路径截到 180 内', path2.length <= FN.MAX_PATH, path2.length + ' > ' + FN.MAX_PATH);
t('不含非法字符', !/[\\:*?"<>|\x00-\x1f]/.test(path2.slice(path2.lastIndexOf('/') + 1)));

const flat = FN.flat({ site: 'douyin', author: '张三', title: '视频', date: '2026-09-06', quality: '1080p', id: '1' });
t('flat 无路径分隔符', !/[\\/]/.test(flat));

/* ============================================================
 * 3. 打分器
 * ============================================================ */
console.log('[3] 打分器');
const score = VSD.quality.score;
t('有音轨 > 无音轨', score({ usable: true, hasAudio: true, hasWatermark: false, height: 720 }) > score({ usable: true, hasAudio: false, hasWatermark: false, height: 2160 }));
t('无水印 > 有水印', score({ usable: true, hasAudio: true, hasWatermark: false, height: 720 }) > score({ usable: true, hasAudio: true, hasWatermark: true, height: 720 }));
t('清晰度高的分高', score({ usable: true, hasAudio: true, hasWatermark: null, height: 1080 }) > score({ usable: true, hasAudio: true, hasWatermark: null, height: 720 }));
t('不可用 = -Inf', score({ usable: false }) === -Infinity);
t('已过期 = -Inf', score({ usable: true, hasAudio: true, expiresAt: Date.now() - 1000 }) === -Infinity);
t('null 不打分', score(null) === -Infinity);

/* ============================================================
 * 4. model
 * ============================================================ */
console.log('[4] model');
const Model = VSD.model;
eq('keyOf 去掉签名参数', Model.keyOf('https://v.douyinvod.com/abc/video/tos/x?sign=aaa&expires=123'), 'https://v.douyinvod.com/abc/video/tos/x');
eq('不同 pathname 不去重', Model.keyOf('https://a.com/1.mp4?s=1') !== Model.keyOf('https://a.com/2.mp4?s=1'), true);
t('blob 被拒', Model.mkVariant('blob:https://x/abc', {}) === null);
t('m3u8 不可用', Model.mkVariant('https://x.com/a.m3u8', {}).usable === false);
t('HLS 标记', Model.mkVariant('https://x.com/a.m3u8', {}).isHls === true);

/* 非媒体文件防线（用户曾下到 _https.js） */
t('.js 文件被拒', Model.mkVariant('https://g.alicdn.com/code/https.js', {}) === null);
t('CDN 上的 .js 也被拒', Model.looksLikeMedia('https://g.alicdn.com/x/video/tos/app.js') === false);
t('图片被拒', Model.mkVariant('https://p3.douyinpic.com/cover.jpeg', {}) === null);
t('音频被拒', Model.mkVariant('https://cdn.example.com/bgm.mp3', {}) === null);
t('无扩展名直链放行', Model.mkVariant('https://v3.douyinvod.com/abc/video/tos/cn/x?watermark=0', {}) !== null);
eq('extOf 对 .js 返回空（走 mp4 兜底）', VSD.util.extOf('https://x.com/bundle.js?ver=1'), '');
eq('extOf 对 mp4 正常', VSD.util.extOf('https://x.com/a.mp4'), 'mp4');
const fromJsList = Model.mkVariantFromList([
  'https://g.alicdn.com/app.js',
  'https://v3.douyinvod.com/ok/video/tos/cn/x?watermark=0'
], { source: 'douyin.download_addr' });
t('url_list 里的 js 项被过滤', !!fromJsList && /\.js/.test(fromJsList.url) === false, fromJsList && fromJsList.url);

/* CDN 白名单收紧：通用资源域不算媒体（用户曾下到 p-pc-webof.bytegoofy.com 的脚本） */
t('bytegoofy 播放器资源不收', Model.looksLikeMedia('https://p-pc-webof.bytegoofy.com/obj/video/tos/https') === false);
t('byteimg 图片域不收', Model.looksLikeMedia('https://p3-sign.douyinpic.com/tplv/x.jpeg') === false);
t('douyinvod 无扩展名直链仍收', Model.looksLikeMedia('https://v3.douyinvod.com/abc/video/tos/cn/x?a=1&watermark=0') === true);
t('kwaicdn 仍收', Model.looksLikeMedia('https://v2.kwaicdn.com/video/x.mp4?pkey=1') === true);

/* 快手 API 短链 / 字节通用资源域 host 黑名单（用户曾下到 gdfp.gifshow.com 的 .json） */
t('gdfp.gifshow.com 整个 host 拒', Model.looksLikeMedia('https://gdfp.gifshow.com/s/w/c?xxx=video.json') === false);
t('gdfp.gifshow.com 即便无扩展名也拒', Model.looksLikeMedia('https://gdfp.gifshow.com/s/w/c') === false);
t('bytegoofy 仍拒', Model.looksLikeMedia('https://p-pc-webof.bytegoofy.com/x/y') === false);
t('gifshow.com 移出白名单', Model.looksLikeMedia('https://h5.gifshow.com/some-video-no-ext') === false);
t('kwimgs/yximgs 加入', Model.looksLikeMedia('https://txmov2.a.kwimgs.com/abc?sign=x') === true);
t('快手 graphql photoUrl 收', Model.looksLikeMedia('https://v2.kwaicdn.com/video/x.mp4?pkey=abc') === true);
/* 抖音前端性能探针 uuu_265.mp4 在 douyinstatic.com，不是作品，必须拒（否则混进列表第一项） */
t('douyinstatic 探针 mp4 拒', Model.looksLikeMedia('https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/uuu_265.mp4') === false);
t('douyinstatic 子域任意 mp4 拒', Model.looksLikeMedia('https://lf-douyin-pc-web.douyinstatic.com/obj/foo/bar.mp4') === false);
t('真视频 douyinvod 仍收', Model.looksLikeMedia('https://v95-web-sz.douyinvod.com/abc/video/tos/cn/to/x') === true);

eq('过期解析（秒级）', Model.mkVariant('https://x.com/a.mp4?x-expires=1893456000', {}).expiresAt, 1893456000000);
eq('过期解析（毫秒级）', Model.mkVariant('https://x.com/a.mp4?expire=1893456000000', {}).expiresAt, 1893456000000);
eq('无过期参数', Model.mkVariant('https://x.com/a.mp4', {}).expiresAt, null);

/* url_list 排序：douyinvod 优先于 amemv 中转 */
const vList = Model.mkVariantFromList([
  'https://api.amemv.com/aweme/v1/play/?video_id=x&watermark=0',
  'https://v3.douyinvod.com/abc/video/tos/cn/x?watermark=0'
], { source: 'douyin.download_addr' });
t('douyinvod 排在中转前面', /douyinvod/.test(vList.url), vList.url);
eq('另一个进备份', vList.backupUrls.length, 1);

/* 图片（图文作品）：mkImage 必须放行图片 CDN ——
   RE_NOT_MEDIA / RE_NOT_MEDIA_HOST 是给视频直链防误抓的，对图片不适用 */
t('mkImage 放行 douyinpic 的 jpeg', Model.mkImage('https://p3-sign.douyinpic.com/tos-cn-i-abc/x.jpeg?x-expires=1893456000', { source: 'douyin.origin_image' }) !== null);
t('mkImage 放行 byteimg 的 webp', Model.mkImage('https://p9-dy.byteimg.com/obj/x.webp', {}) !== null);
t('mkImage 拒 blob', Model.mkImage('blob:https://x/y', {}) === null);
t('mkImage 拒相对路径', Model.mkImage('/relative/x.jpeg', {}) === null);
t('mkImage 拒 data:', Model.mkImage('data:image/png;base64,AAAA', {}) === null);
eq('无扩展名图片默认 jpg', Model.mkImage('https://p3.douyinpic.com/a/b/noext', {}).format, 'jpg');
eq('图片 keyOf 去掉签名', Model.mkImage('https://p3.douyinpic.com/a/x.jpeg?sig=1', {})._key, 'https://p3.douyinpic.com/a/x.jpeg');
eq('imgExtOf 识别 webp', VSD.util.imgExtOf('https://x.com/a.webp?q=1'), 'webp');
eq('imgExtOf 识别 jpeg', VSD.util.imgExtOf('https://x.com/a.jpeg'), 'jpeg');
eq('imgExtOf 对无扩展名返回空', VSD.util.imgExtOf('https://x.com/a'), '');

/* 图片是否需要转 JPG —— 这条决定用户能不能拿到 jpg（实测踩过：7 张里 5 张是 webp） */
t('图集 webp 需要转码', VSD.util.needsJpegConvert(
  'https://p3-pc-sign.douyinpic.com/tos-cn-i/x~tplv-dy-aweme-images:q75.webp?biz_tag=1&x-signature=ab%3D'));
t('heic 需要转码', VSD.util.needsJpegConvert('https://x.com/a.heic'));
t('avif 需要转码', VSD.util.needsJpegConvert('https://x.com/a.avif'));
t('本来就是 jpeg 不转', VSD.util.needsJpegConvert('https://x.com/a~tplv-dy-aweme-images:q75.jpeg') === false);
t('jpg 不转', VSD.util.needsJpegConvert('https://x.com/a.jpg?q=1') === false);
t('png 不转', VSD.util.needsJpegConvert('https://x.com/a.png') === false);
t('无扩展名不转（按 jpg 存）', VSD.util.needsJpegConvert('https://x.com/a') === false);
t('空 URL 不炸', VSD.util.needsJpegConvert(null) === false);

/* 转码判据必须和输出后缀同源：需要转 ⇔ imgExtOf 返回的是可转格式 */
t('转码判据与 ext 同源', (function () {
  var urls = ['https://x/a.webp', 'https://x/a.jpeg', 'https://x/a.png', 'https://x/a'];
  return urls.every(function (u) {
    var e = VSD.util.imgExtOf(u);
    var convertible = (e === 'webp' || e === 'heic' || e === 'heif' || e === 'avif');
    return VSD.util.needsJpegConvert(u) === convertible;
  });
})());
const miList = Model.mkImageFromList(
  ['blob:x', 'https://p3.douyinpic.com/a/1.jpeg', 'https://p3.douyinpic.com/a/2.jpeg'],
  { lastBest: true });
t('imageFromList 过滤伪 URL 且末位优先', /2\.jpeg/.test(miList.url), miList.url);
eq('imageFromList 备份数', miList.backupUrls.length, 1);

const imgOnly = Model.mkItem({ kind: 'image', site: 'douyin', videoId: 'v1', title: 't', images: [Model.mkImage('https://p3.douyinpic.com/a/1.jpeg', {})] });
t('纯图片 item 不为空', !!imgOnly);
t('kind 保留为 image', imgOnly && imgOnly.kind === 'image');
eq('图片 item bestIndex=0', imgOnly.bestIndex, 0);
eq('图片 item 不过期', imgOnly.expired, false);
t('slim 带上 images', Model.slim(imgOnly).images.length === 1);
t('slim 带上 kind', Model.slim(imgOnly).kind === 'image');
t('空图片且空档位返回 null', Model.mkItem({ kind: 'image', site: 'douyin', images: [] }) === null);

/* ============================================================
 * 5. 抖音解析（fixture 模拟真实接口结构）
 * ============================================================ */
console.log('[5] 抖音解析');
const douyin = VSD.adapters.douyin;
t('detail 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=123'));
t('feed 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/tab/feed/'));
t('无关接口不识别', !douyin.matchApi('https://www.douyin.com/aweme/v1/web/other/'));
// v0.2.4：喜欢/收藏接口（之前没覆盖 → 下载不了）
t('喜欢 favorite 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/aweme/favorite/?aid=6383'));
t('收藏 listcollection 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/aweme/listcollection/?aid=6383'));
t('收藏 collect 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/aweme/collect/?aid=6383'));
t('合集 mix 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/aweme/mix/?aid=6383'));
t('收藏宽兜底 xxxlist 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/aweme/foo_list/?aid=6383'));
/* 搜索页（www.douyin.com/search/xxx、/jingxuan/search/xxx）—— 搜索结果走这些端点，
   之前白名单只覆盖 general/，search/item、精选搜索全漏，导致"搜到几十条一条都抓不到" */
t('综合搜索 general/search 识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/general/search/single/?keyword=%E9%BB%91%E5%A4%B4'));
t('视频搜索 search/item 识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/search/item/?keyword=x&offset=0'));
t('搜索宽兜底任意 search 端点识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/foo/search/bar/?x=1'));
t('精选页 jingxuan 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/jingxuan/feed/?x=1'));
t('榜单 chart 接口识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/chart/list/?x=1'));
t('registry.shouldInspect 认 favorite', VSD.registry.shouldInspect('https://www.douyin.com/aweme/v1/web/aweme/favorite/?aid=6383'));
t('registry.shouldInspect 认 listcollection', VSD.registry.shouldInspect('https://www.douyin.com/aweme/v1/web/aweme/listcollection/?aid=6383'));

const awemeFixture = {
  aweme_id: '7352123456789012345',
  desc: '这是一个测试视频 #测试',
  duration: 42000,
  author: { nickname: '测试作者', short_id: 'zhangsan' },
  video: {
    width: 1080, height: 1920,
    origin_cover: { url_list: ['https://p3-sign.douyinpic.com/tplv-dy-aweme-images/cover.jpeg'] },
    download_addr: {
      url_list: [
        'https://v3.douyinvod.com/abc/video/tos/cn/oAAQ/video?watermark=0&mime_type=video_mp4',
        'https://v26.douyinvod.com/def/video/tos/cn/oAAQ/video?watermark=0'
      ]
    },
    play_addr: {
      url_list: ['https://www.douyin.com/aweme/v1/playwm/?video_id=v123&line=0']
    },
    bit_rate: [
      {
        format: 'mp4', gear_name: 'highest', bitrate: 2500000, width: 1080, height: 1920,
        play_addr: { url_list: ['https://v3.douyinvod.com/hd/video/tos/cn/x?watermark=0'] }
      },
      {
        format: 'dash', is_dash: 1, gear_name: 'dash_low', bitrate: 800000, width: 720, height: 1280,
        play_addr: { url_list: ['https://v3.douyinvod.com/dash/video/tos/cn/y?mime_type=video_mp4'] }
      }
    ]
  }
};

const dyItems = douyin.parse('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=x', { aweme_detail: awemeFixture });
eq('解析出 1 条', dyItems.length, 1);
const dy = dyItems[0];
t('videoId 正确', dy.videoId === '7352123456789012345');
t('标题正确', dy.title.includes('这是一个测试视频'));
t('作者正确', dy.author === '测试作者');
t('封面取 origin_cover', /douyinpic/.test(dy.cover));
t('时长毫秒', dy.duration === 42000);

t('download_addr 在档位里', dy.variants.some(function (v) { return v.source === 'douyin.download_addr'; }));
const dlVariant = dy.variants.find(function (v) { return v.source === 'douyin.download_addr'; });
t('download_addr 无水印', dlVariant.hasWatermark === false);
t('download_addr 有音轨', dlVariant.hasAudio === true);
t('douyinvod 优先作主 URL', /v3\.douyinvod/.test(dlVariant.url), dlVariant.url);
eq('备份 URL', dlVariant.backupUrls.length, 1);

t('playwm 判为带水印', dy.variants.some(function (v) { return v.source === 'douyin.play_addr' && v.hasWatermark === true; }));

const dashVariant = dy.variants.find(function (v) { return v.source === 'douyin.bit_rate' && v.isDash; });
t('DASH 被识别', !!dashVariant);
t('DASH 无音轨', dashVariant && dashVariant.hasAudio === false);
const hdVariant = dy.variants.find(function (v) { return v.source === 'douyin.bit_rate' && !v.isDash; });
t('非 DASH 码率有音轨', hdVariant && hdVariant.hasAudio === true);

/* playwm → play 无水印变体（精选页接口没有 download_addr 时的兜底） */
const wmOnly = douyin.parse('', { aweme_detail: {
  aweme_id: '222', desc: '无download_addr的视频', duration: 5000,
  author: { nickname: '作者' },
  video: {
    play_addr: { url_list: ['https://www.douyin.com/aweme/v1/playwm/?video_id=v222&line=0'] }
  }
}});
const nowm = wmOnly[0].variants.find(function (v) { return v.source === 'douyin.play_nowm'; });
t('playwm 地址生成无水印变体', !!nowm, wmOnly[0] && wmOnly[0].variants.map(function(v){return v.source;}));
t('无水印变体 URL 已替换', nowm && /\/play\//.test(nowm.url) && !/playwm/.test(nowm.url), nowm && nowm.url);
t('无水印变体优先于带水印',
  wmOnly[0].variants[wmOnly[0].bestIndex].source === 'douyin.play_nowm',
  wmOnly[0].variants[wmOnly[0].bestIndex].source);

/* v0.2.4：喜欢/收藏列表响应（aweme_list）能解析出可下载视频 */
const favList = douyin.parse('https://www.douyin.com/aweme/v1/web/aweme/favorite/?aid=6383',
  { aweme_list: [awemeFixture], status_code: 0 });
eq('favorite 列表解析出 1 条', favList.length, 1);
t('favorite 列表项有档位', !!(favList[0] && favList[0].variants && favList[0].variants.length));
t('favorite 列表项 videoId 正确', favList[0] && favList[0].videoId === '7352123456789012345');
const favViaRegistry = VSD.registry.parseApi('https://www.douyin.com/aweme/v1/web/aweme/listcollection/?aid=6383',
  { aweme_list: [awemeFixture], status_code: 0 });
eq('registry.parseApi 收藏列表解析出 1 条', favViaRegistry.length, 1);

/* bestIndex 应指向 download_addr（有音轨 + 无水印 + 同源加分） */
t('best 指向 download_addr', dy.variants[dy.bestIndex] && dy.variants[dy.bestIndex].source === 'douyin.download_addr',
  dy.variants[dy.bestIndex] && dy.variants[dy.bestIndex].source);

/* 未登录风控 */
const blocked = douyin.parse('https://www.douyin.com/aweme/v1/web/aweme/post/', { status_code: 2483, status_msg: '请先登录' });
t('风控返回占位', blocked.length === 1 && blocked[0].blocked && /2483/.test(blocked[0].blocked));

/* 图文作品（aweme_type=68）—— 必须能解析出图片，而不是跳过 */
const imgPost = douyin.parse('', { aweme_detail: {
  aweme_id: '7352999888777666',
  desc: '享受片刻的安静，感受大自然 #公园20分钟效应',
  aweme_type: 68,
  author: { nickname: '图文作者' },
  image_post_info: {
    images: [
      {
        width: 1080, height: 1440,
        origin_image: { url_list: ['https://p3-sign.douyinpic.com/tos-cn-i-abc/origin1.jpeg?x-expires=1893456000', 'https://p9-sign.douyinpic.com/tos-cn-i-abc/origin1.jpeg'] },
        display_image: { url_list: ['https://p3-sign.douyinpic.com/tos-cn-i-abc/display1.jpeg'] },
        owner_watermark_image: { url_list: ['https://p3-sign.douyinpic.com/tos-cn-i-abc/wm1.jpeg'] }
      },
      {
        width: 1080, height: 1440,
        // 旧版接口：纯字符串 url_list，末位才是无水印原图
        url_list: ['https://p3-sign.douyinpic.com/tos-cn-i-abc/hwm2.jpeg', 'https://p3-sign.douyinpic.com/tos-cn-i-abc/origin2.jpeg']
      }
    ]
  }
}});
eq('图文解析出 1 条', imgPost.length, 1);
const ip = imgPost[0];
t('kind = image', ip.kind === 'image');
eq('图片数量', ip.images.length, 2);
eq('图文项不含视频档位', ip.variants.length, 0);
t('第 1 张优先 origin_image（无水印原图）', /origin1\.jpeg/.test(ip.images[0].url), ip.images[0].url);
t('第 1 张来源标记', ip.images[0].source === 'douyin.origin_image', ip.images[0].source);
t('第 1 张判为无水印', ip.images[0].hasWatermark === false);
eq('第 1 张扩展名', ip.images[0].format, 'jpeg');
eq('第 1 张备份 URL 数', ip.images[0].backupUrls.length, 1);
eq('第 1 张过期时间', ip.images[0].expiresAt, 1893456000000);
t('旧版 url_list 取末位为原图', /origin2\.jpeg/.test(ip.images[1].url), ip.images[1].url);
eq('封面取第 1 张', ip.cover, ip.images[0].url);
eq('bestIndex 恒为 0', ip.bestIndex, 0);

/* 水印优先级（用户实测：下到的图右下角带抖音号水印）
 * download_url_list 实为 tplv-dy-water-v2，必须让位给 url_list 的无水印原图 */
const wmPost = douyin.parse('', { aweme_detail: {
  aweme_id: '7352999888777777',
  desc: '水印优先级测试',
  aweme_type: 68,
  image_post_info: { images: [{
    width: 1440, height: 2160,
    url_list: ['https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/orig.jpe?biz_tag=pcweb_cover'],
    download_url_list: ['https://p3-pc-sign.douyinpic.com/tos-cn-i-0813/orig~tplv-dy-water-v2:1440:2160:q75.webp']
  }] }
}});
const wp1 = wmPost[0] && wmPost[0].images[0];
t('无水印原图优先于 download_url_list 水印版', !!(wp1 && !/tplv-dy-water/.test(wp1.url)), wp1 && wp1.url);
t('无水印图 hasWatermark=false', !!(wp1 && wp1.hasWatermark === false));

/* 只剩水印版时必须如实标记，不能骗用户说无水印 */
const onlyWm = douyin.parse('', { aweme_detail: {
  aweme_id: '7352999888777788', desc: 'x', aweme_type: 68,
  image_post_info: { images: [{ download_url_list: ['https://x.example.com/d~tplv-dy-water-v2:1:2.webp'] }] }
}});
const ow1 = onlyWm[0] && onlyWm[0].images[0];
t('只有水印版时如实标记 hasWatermark=true', !!(ow1 && ow1.hasWatermark === true), ow1 && ow1.hasWatermark);
eq('图文不过期', ip.expired, false);
t('pageUrl 走 /note/', /\/note\//.test(ip.pageUrl), ip.pageUrl);
t('标题正确', ip.title.indexOf('公园20分钟效应') >= 0, ip.title);

/* 只有顶层 images[] 的旧结构也要能解析 */
const legacyImg = douyin.parse('', { aweme_detail: {
  aweme_id: '888', desc: '旧版图文', author: { nickname: 'A' },
  images: [{ url_list: ['https://p3.douyinpic.com/a/wm.jpeg', 'https://p3.douyinpic.com/a/origin.jpeg'] }]
}});
eq('顶层 images 也能解析', legacyImg.length, 1);
eq('顶层 images 产出 1 张', legacyImg[0].images.length, 1);

/* 图文图片去重：两张图指向同一 pathname 只留一张 */
const dupImg = douyin.parse('', { aweme_detail: {
  aweme_id: '999', desc: '重复图', author: { nickname: 'A' },
  image_post_info: { images: [
    { origin_image: { url_list: ['https://p3.douyinpic.com/a/same.jpeg?s=1'] } },
    { origin_image: { url_list: ['https://p3.douyinpic.com/a/same.jpeg?s=2'] } }
  ] }
}});
eq('同图去重', dupImg[0].images.length, 1);

/* 空图文不产出空壳 */
eq('空图文不产出', douyin.parse('', { aweme_detail: Object.assign({}, awemeFixture, { image_post_info: { images: [] } }) }).length, 0);

/* 图集页 DOM 兜底：API 打不到时（个人页弹层就是这种）直接扫页面大图 */
douyin.setApiImageSeen(false);
const savedDoc = globalThis.document, savedLoc = globalThis.location;

function stubImg(src, rect, natural) {
  return {
    src: src, currentSrc: '',
    naturalWidth: natural ? natural[0] : 0,
    naturalHeight: natural ? natural[1] : 0,
    getBoundingClientRect: function () { return rect || { width: 0, height: 0 }; }
  };
}
function stubVideo(rect) {
  return { getBoundingClientRect: function () { return rect; } };
}

/* 场景 1：个人页"喜欢"里点开弹层（用户实测的真实 URL 形态） */
globalThis.location = {
  href: 'https://www.douyin.com/user/self?from_tab_name=main&modal_id=7684274210479585094&showTab=like',
  pathname: '/user/self'
};
globalThis.document = {
  title: '享受片刻的安静 - 抖音',
  querySelectorAll: function (sel) {
    if (sel === 'video') return [];
    if (sel === 'img') return [
      stubImg('https://p3-sign.douyinpic.com/tos-cn-i-abc/big1~tplv-dy-aweme-images:q75.jpeg', { width: 375, height: 500 }, [1080, 1440]),
      stubImg('https://p3-sign.douyinpic.com/tos-cn-i-abc/big2~tplv-dy-aweme-images:q75.jpeg', { width: 375, height: 500 }, [1080, 1440]),
      stubImg('https://p3-pc-sign.douyinpic.com/aweme-avatar/head.jpeg', { width: 40, height: 40 }, [100, 100]),
      // 背后作品网格的封面：不大、也不是图集标记 → 必须被排掉
      stubImg('https://p3-sign.douyinpic.com/cover/t~tplv-dy-cropcenter:300:400.jpeg', { width: 150, height: 200 }, [1080, 1440]),
      stubImg('https://other-site.com/pic.jpeg', { width: 400, height: 400 }, [800, 800])
    ];
    return [];
  }
};
const modalItems = douyin.scanGallery();
eq('个人页弹层能扫出 1 条', modalItems.length, 1);
const mi = modalItems[0] || {};
t('弹层场景 kind=image', mi.kind === 'image');
eq('只收大图，排掉头像/网格封面/站外图', (mi.images || []).length, 2);
t('图片来源标记', mi.images && mi.images[0].source === 'douyin.dom_image', mi.images && mi.images[0].source);
eq('videoId 取 modal_id', mi.videoId, '7684274210479585094');
t('标题去掉「- 抖音」后缀', mi.title === '享受片刻的安静', mi.title);

/* 场景 2：页面上有正在播的大视频，但确实有图集图 → 仍然要抓
   （弹层页/信息流页几乎总有视频在播，不能用"有视频"否决图集） */
globalThis.document = {
  title: '某视频 - 抖音',
  querySelectorAll: function (sel) {
    if (sel === 'video') return [stubVideo({ width: 720, height: 1280 })];
    if (sel === 'img') return [stubImg('https://p3-sign.douyinpic.com/tos-cn-i-abc/big1~tplv-dy-aweme-images:q75.jpeg', { width: 375, height: 500 }, [1080, 1440])];
    return [];
  }
};
eq('有大视频但确有图集图时仍要抓', douyin.scanGallery().length, 1);

/* 场景 2b：视频作品 + 只有封面（无图集标记）→ 不抓，别把封面当图集 */
globalThis.document = {
  title: '某视频 - 抖音',
  querySelectorAll: function (sel) {
    if (sel === 'video') return [stubVideo({ width: 720, height: 1280 })];
    if (sel === 'img') return [stubImg('https://p3-sign.douyinpic.com/cover/t~tplv-dy-cropcenter:300:400.jpeg', { width: 720, height: 1280 }, [1080, 1440])];
    return [];
  }
};
eq('视频作品只有封面时不抓图', douyin.scanGallery().length, 0);

/* 场景 3：个人页没开弹层 → 不扫（否则会把整个作品网格当图集） */
globalThis.location = { href: 'https://www.douyin.com/user/self?showTab=like', pathname: '/user/self' };
globalThis.document = {
  title: 'x',
  querySelectorAll: function (sel) {
    return sel === 'img'
      ? [stubImg('https://p3-sign.douyinpic.com/tos-cn-i-abc/a~tplv-dy-aweme-images:q75.jpeg', { width: 375, height: 500 }, [1080, 1440])]
      : [];
  }
};
eq('个人页无弹层不扫图', douyin.scanGallery().length, 0);

/* 场景 4：经典 /note/ 路径仍然生效 */
globalThis.location = { href: 'https://www.douyin.com/note/7352999888777666', pathname: '/note/7352999888777666' };
globalThis.document = {
  title: '公园20分钟效应 - 抖音',
  querySelectorAll: function (sel) {
    return sel === 'img'
      ? [stubImg('https://p3-sign.douyinpic.com/tos-cn-i-abc/p1~tplv-dy-aweme-images:q75.jpeg', { width: 500, height: 660 }, [1080, 1440])]
      : [];
  }
};
const noteItems = douyin.scanGallery();
eq('/note/ 路径仍生效', noteItems.length, 1);
eq('/note/ 取到 note id', noteItems[0] && noteItems[0].videoId, '7352999888777666');

/* 只有视频项时不能抑制图集扫描：个人主页会命中 aweme/post 出一堆视频项，
   但用户正在看的那个图集并不在里面（真机上踩过） */
douyin.setApiImageSeen(false);
douyin.parse('', { aweme_detail: awemeFixture });        // 只产出 video 项
t('解析出视频项不抑制图集扫描', douyin.scanGallery().length === 1, douyin.scanGallery().length);

/* 真从 API 解析出图集时才抑制 DOM 兜底（避免重复） */
douyin.setApiImageSeen(false);
douyin.parse('', { aweme_detail: {
  aweme_id: 'x', desc: 'd',
  image_post_info: { images: [{ origin_image: { url_list: ['https://p3.douyinpic.com/a/b.jpeg'] } }] }
} });
eq('解析出图集后抑制 DOM 兜底', douyin.scanGallery().length, 0);
douyin.setApiImageSeen(false);

globalThis.document = savedDoc;
globalThis.location = savedLoc;

/* 新增的图文/笔记 detail 端点也要被 shouldInspect 认出来 */
t('note detail 端点被识别', douyin.matchApi('https://www.douyin.com/aweme/v1/web/note/detail/?note_id=1'));

/* 列表解析 */
const feedItems = douyin.parse('', { aweme_list: [awemeFixture, awemeFixture] });
eq('列表解析', feedItems.length, 2);
eq('同视频去重 id 相同', feedItems[0].id, feedItems[1].id);

/* ============================================================
 * 6. 快手解析
 * ============================================================ */
console.log('[6] 快手解析');
const ks = VSD.adapters.kuaishou;
t('graphql 识别', ks.matchApi('https://www.kuaishou.com/graphql'));
t('非 graphql 不识别', !ks.matchApi('https://www.kuaishou.com/api/other'));

const ksFixture = {
  data: {
    visionVideoDetail: {
      photo: {
        id: '3xabc123',
        caption: '快手测试视频 🎬',
        duration: 30000,
        width: 1080, height: 1920,
        photoUrl: 'https://v2.kwaicdn.com/video/x.mp4?pkey=abc',
        coverUrls: [{ url: 'https://p5.a.yximgs.com/cover.jpg' }],
        author: { name: '快手作者' },
        manifest: {
          adaptationSet: [
            {
              mimeType: 'video/mp4',
              representation: [
                { url: 'https://v2.kwaicdn.com/hd.mp4?pkey=x', width: 1080, height: 1920, bitrate: 3000000, qualityType: 'UPPER' },
                { url: 'https://v2.kwaicdn.com/sd.mp4?pkey=y', width: 720, height: 1280, bitrate: 1200000, qualityType: 'NORMAL' }
              ]
            },
            { mimeType: 'audio/mp4', representation: [{ url: 'https://v2.kwaicdn.com/audio.m4a?pkey=z' }] }
          ]
        }
      }
    }
  }
};

const ksItems = ks.parse('https://www.kuaishou.com/graphql', ksFixture, JSON.stringify({ operationName: 'visionVideoDetail' }));
eq('解析出 1 条', ksItems.length, 1);
const ksi = ksItems[0];
t('videoId', ksi.videoId === '3xabc123');
t('作者', ksi.author === '快手作者');
t('封面', /yximgs/.test(ksi.cover));

const photoUrlVariant = ksi.variants.find(function (v) { return v.source === 'ks.photoUrl'; });
t('photoUrl 存在且无水印', photoUrlVariant && photoUrlVariant.hasWatermark === false);

/* 存在独立音频轨 → manifest 里的都是纯视频 */
const manifestVariants = ksi.variants.filter(function (v) { return v.source === 'ks.manifest'; });
eq('manifest 档位数', manifestVariants.length, 2);
t('manifest 判为无音轨（有独立音频轨）', manifestVariants.every(function (v) { return v.hasAudio === false; }));

/* bestIndex 应指向 photoUrl（有音轨 > 无声音） */
t('best 指向 photoUrl', ksi.variants[ksi.bestIndex].source === 'ks.photoUrl',
  ksi.variants[ksi.bestIndex].source);

/* 快手 PC 首页/搜索/主页走 REST，不是 graphql —— 之前只匹配 graphql，
 * 这些页面 API 一条都不读，用户只看到 DOM 兜底的 1 条。 */
t('REST feed 接口识别', ks.matchApi('https://www.kuaishou.com/rest/wd/feed/profile'));
t('REST photo/list 识别', ks.matchApi('https://www.kuaishou.com/rest/wd/photo/list'));
t('REST search 识别', ks.matchApi('https://www.kuaishou.com/rest/wd/search/photo'));
t('REST 接口不误伤其它域', !ks.matchApi('https://example.com/rest/wd/feed/profile'));

const ksRest = ks.parse('https://www.kuaishou.com/rest/wd/feed/profile', {
  data: {
    list: [
      { photo: { id: 'p1', caption: '推荐视频A', photoUrl: 'https://v2.kwaicdn.com/a.mp4', duration: 15000, coverUrl: 'https://p1.a.yximgs.com/c.jpg', author: { name: '作者A' } } },
      { photo: { id: 'p2', caption: '推荐视频B', photoUrl: 'https://v2.kwaicdn.com/b.mp4', duration: 8000 } },
      { photo: { id: 'ad' } }   // 无播放地址（广告/用户卡）应被过滤
    ],
    pcursor: 'x'
  }
}, null);
eq('REST 列表解析出 2 条（无播放地址的被过滤）', ksRest.length, 2);
eq('REST 第一条标题', ksRest[0] && ksRest[0].title, '推荐视频A');
eq('REST 第一条作者', ksRest[0] && ksRest[0].author, '作者A');
t('REST 作品 id', !!(ksRest[0] && ksRest[0].videoId === 'p1'));
t('REST 第二条无作者也不崩', !!(ksRest[1] && ksRest[1].title === '推荐视频B'));

/* 外层包 author 的结构（feeds[].author） */
const ksFeeds = ks.parse('https://www.kuaishou.com/rest/wd/feed/follow', {
  data: { feeds: [{ photo: { id: 'f1', photoUrl: 'https://v2.kwaicdn.com/f.mp4' }, author: { name: '外层作者' } }] }
}, null);
eq('feeds 结构解析出 1 条', ksFeeds.length, 1);
eq('外层 author 被采纳', ksFeeds[0] && ksFeeds[0].author, '外层作者');

/* 没有 operationName 时从 data keys 推断 */
const ksItems2 = ks.parse('https://www.kuaishou.com/graphql', ksFixture, null);
eq('从 data keys 推断 operationName', ksItems2.length, 1);

/* 其他 operationName 不处理 */
eq('其他 operation 忽略',
  ks.parse('', { data: { visionSearchPhoto: {} } }, JSON.stringify({ operationName: 'visionSearchPhoto' })).length, 0);

/* 风控：photo 为空 */
const ksBlocked = ks.parse('', { data: { visionVideoDetail: {} } }, null);
t('风控占位', ksBlocked.length === 1 && /did/.test(ksBlocked[0].blocked));

/* graphql errors */
const ksErr = ks.parse('', { errors: [{ message: '滑块验证' }] }, null);
t('errors 占位', ksErr.length === 1 && /滑块/.test(ksErr[0].blocked));

/* ============================================================
 * 7. merge 幂等归并
 * ============================================================ */
console.log('[7] merge');
VSD.merge.clearAll();

const raw1 = Model.slim(Model.mkItem({
  site: 'douyin', videoId: 'v1', title: '', author: '',
  variants: [Model.mkVariant('https://a.com/1.mp4?wm=1', { source: 'douyin.play_addr', hasWatermark: true })],
  confidence: 50
}));
const raw2 = Model.slim(Model.mkItem({
  site: 'douyin', videoId: 'v1', title: '完整标题', author: '作者',
  variants: [Model.mkVariant('https://b.com/other-path/video.mp4?wm=0', { source: 'douyin.download_addr', hasWatermark: false })],
  confidence: 100
}));

let changed = VSD.merge.upsert([raw1]);
eq('首次 upsert 有变化', changed.length, 1);
changed = VSD.merge.upsert([raw2]);
eq('合并后有变化', changed.length, 1);

const merged = VSD.merge.get(raw1.id);
t('元数据补齐', merged.title === '完整标题' && merged.author === '作者');
eq('variants 合并为 2 个（不同 pathname 视为不同文件）', merged.variants.length, 2);
t('bestIndex 指向无水印的', merged.variants[merged.bestIndex].hasWatermark === false);

changed = VSD.merge.upsert([raw2]);
eq('重复 upsert 幂等', changed.length, 0);

/* 相同 pathname 的两个变体 → 合并成 1 个，优者作主 URL */
VSD.merge.clearAll();
const dup1 = Model.slim(Model.mkItem({
  site: 'douyin', videoId: 'v2',
  variants: [Model.mkVariant('https://a.com/2.mp4?sig=aaa', { source: 'douyin.play_addr', hasWatermark: null })],
  confidence: 50
}));
const dup2 = Model.slim(Model.mkItem({
  site: 'douyin', videoId: 'v2',
  variants: [Model.mkVariant('https://a.com/2.mp4?sig=bbb&watermark=0', { source: 'douyin.download_addr', hasWatermark: false })],
  confidence: 100
}));
VSD.merge.upsert([dup1]);
VSD.merge.upsert([dup2]);
const mergedDup = VSD.merge.get(dup1.id);
eq('同 pathname 合并', mergedDup.variants.length, 1);
t('主 URL 是无水印的', mergedDup.variants[0].hasWatermark === false);
eq('另一条进备份', mergedDup.variants[0].backupUrls.length, 1);

/* 图片项：过去 merge.upsert 会把"没有 variants"的项当风控占位丢弃，必须修好 */
VSD.merge.clearAll();
const imgRaw = Model.slim(Model.mkItem({
  kind: 'image', site: 'douyin', videoId: 'img1', title: '图文',
  images: [
    Model.mkImage('https://p3.douyinpic.com/a/1.jpeg', { source: 'douyin.origin_image', hasWatermark: false }),
    Model.mkImage('https://p3.douyinpic.com/a/2.jpeg', { source: 'douyin.origin_image', hasWatermark: false })
  ],
  confidence: 100
}));
const imgChanged = VSD.merge.upsert([imgRaw]);
eq('图片项能被 upsert（不再当风控占位丢弃）', imgChanged.length, 1);
const mergedImg = VSD.merge.get(imgRaw.id);
t('图片项在归并表里', !!mergedImg);
eq('图片数保留', mergedImg.images.length, 2);
eq('图片项 bestIndex=0', mergedImg.bestIndex, 0);
eq('图片项重复 upsert 幂等', VSD.merge.upsert([imgRaw]).length, 0);

/* ============================================================
 * 8. 粘贴分享链接
 * ============================================================ */
console.log('[8] 分享链接解析');
const EX = VSD.util.extractShareUrl;
eq('从整段分享文案里抠出链接',
  EX('0.00 03/30 Dus:/ :5pm U@Y.Mw 享受片刻的安静，感受大自然。# 公园20分钟效应  https://v.douyin.com/14q_izAXaWA/ 复制此链接，打开Dou音搜索，直接观看视频！'),
  'https://v.douyin.com/14q_izAXaWA/');
eq('纯 URL 原样返回', EX('https://v.douyin.com/abcDEF/'), 'https://v.douyin.com/abcDEF/');
eq('没写协议头的短链自动补 https', EX('快看 v.douyin.com/xyz123/'), 'https://v.douyin.com/xyz123/');
eq('没有链接返回空', EX('享受片刻的安静，感受大自然'), '');
eq('URL 后面跟句号不带上', EX('https://v.douyin.com/abc/。'), 'https://v.douyin.com/abc/');

const PA = Model.pickAutoTarget;
const mkTestV = function (url, usable) {
  var v = Model.mkVariant(url, { source: 'douyin.download_addr', hasWatermark: false });
  if (usable === false) v.usable = false;
  return v;
};
const itNote = Model.mkItem({
  kind: 'image', site: 'douyin', videoId: '7684274210479585094',
  images: [Model.mkImage('https://p3.douyinpic.com/a/1.jpeg', {})]
});
const itVideo1 = Model.mkItem({ site: 'douyin', videoId: '111', variants: [mkTestV('https://a.com/1.mp4')] });
const itVideo2 = Model.mkItem({ site: 'douyin', videoId: '222', variants: [mkTestV('https://a.com/2.mp4')] });
t('指定 targetId 只认那一条', PA([itVideo1, itNote, itVideo2], '7684274210479585094') === itNote);
t('不指定就挑第一条可用的（旧行为）', PA([itVideo1, itNote], '') === itVideo1);
t('目标还没抓到返回 null（标记保留等下一批）', PA([itVideo1, itVideo2], '7684274210479585094') === null);
t('跳过 blocked 占位', PA([Object.assign({}, itVideo1, { blocked: 'x' })], '') === null);
t('跳过不可用档位', PA([{ site: 'douyin', videoId: '333', variants: [mkTestV('https://a.com/3.m3u8', false)] }], '') === null);

/* ============================================================
 * 9. 多平台站点识别与适配器解析
 * ============================================================ */
console.log('[9] 多平台适配器');
const reg = VSD.registry;
const SITE = VSD.SITE;
eq('siteOf 微博', reg.siteOf('https://weibo.com/123/abc'), SITE.WEIBO);
eq('siteOf 小红书', reg.siteOf('https://www.xiaohongshu.com/explore/abc'), SITE.XIAOHONGSU);
eq('siteOf 知乎', reg.siteOf('https://www.zhihu.com/video/123'), SITE.ZHIHU);
eq('siteOf 西瓜', reg.siteOf('https://www.ixigua.com/7123'), SITE.XIGUA);
eq('siteOf B站', reg.siteOf('https://www.bilibili.com/video/BV1xx'), SITE.BILIBILI);
eq('siteOf X', reg.siteOf('https://x.com/user/status/123'), SITE.TWITTER);
eq('siteOf TikTok', reg.siteOf('https://www.tiktok.com/@u/video/123'), SITE.TIKTOK);
eq('siteOf 抖音仍是抖音', reg.siteOf('https://www.douyin.com/video/123'), SITE.DOUYIN);
eq('siteOf 未知站是 generic', reg.siteOf('https://example.com/x'), SITE.GENERIC);

// 每个平台适配器都注册了
['weibo', 'xiaohongshu', 'zhihu', 'xigua', 'bilibili', 'twitter', 'tiktok'].forEach(function (k) {
  t('适配器已注册: ' + k, !!(VSD.adapters[k] && typeof VSD.adapters[k].matchApi === 'function' && typeof VSD.adapters[k].parse === 'function'));
});

// shouldInspect 认得各平台 API
t('shouldInspect 微博', reg.shouldInspect('https://weibo.com/ajax/statuses/show?id=1'));
t('shouldInspect 小红书', reg.shouldInspect('https://edith.xiaohongshu.com/api/sns/web/v1/feed'));
t('shouldInspect 知乎', reg.shouldInspect('https://www.zhihu.com/api/v4/videos/123'));
t('shouldInspect B站', reg.shouldInspect('https://api.bilibili.com/x/player/playurl?bvid=BV1'));
t('shouldInspect X', reg.shouldInspect('https://x.com/i/api/graphql/abc/TweetDetail'));
t('shouldInspect 抖音仍生效', reg.shouldInspect('https://www.douyin.com/aweme/v1/web/aweme/detail/'));

// 微博解析
const wb = VSD.adapters.weibo;
const wbItems = wb.parse('https://weibo.com/ajax/statuses/show?id=1', {
  page_info: { media_info: {
    stream_url_hd: 'https://us.sinaimg.cn/a/video_hd.mp4?k=1',
    stream_url: 'https://us.sinaimg.cn/a/video_sd.mp4'
  } },
  user: { screen_name: '博主' }, idstr: '5001', text_raw: '好看的视频'
});
eq('微博解析出 1 条', wbItems.length, 1);
eq('微博 site', wbItems[0] && wbItems[0].site, 'weibo');
eq('微博作者', wbItems[0] && wbItems[0].author, '博主');
t('微博高清档排前', wbItems[0] && wbItems[0].bestIndex === 0 && /video_hd/.test(wbItems[0].variants[wbItems[0].bestIndex].url));

// 小红书解析
const xhs = VSD.adapters.xiaohongshu;
const xhsItems = xhs.parse('https://edith.xiaohongshu.com/api/sns/web/v1/feed', {
  data: { items: [{
    id: 'xhs001',
    note_card: {
      display_title: '小红书视频',
      user: { nickname: '小红' },
      cover: { url_default: 'https://sns-img.xhscdn.com/cover.jpg' },
      video: { media: { stream: { h264: [{
        master_url: 'https://sns-video.xhscdn.com/v.m3u8', width: 1080, height: 1920
      }] } } }
    }
  }] }
});
eq('小红书解析出 1 条', xhsItems.length, 1);
eq('小红书 site', xhsItems[0] && xhsItems[0].site, 'xiaohongshu');
eq('小红书作者', xhsItems[0] && xhsItems[0].author, '小红');

// 知乎解析
const zh = VSD.adapters.zhihu;
const zhItems = zh.parse('https://www.zhihu.com/api/v4/videos/123', {
  id: 'zh123', title: '知乎视频', author: { name: '知乎用户' },
  video: { playback_url: 'https://vdq.zhihu.com/v/123.mp4', duration: 60000 }
});
eq('知乎解析出 1 条', zhItems.length, 1);
eq('知乎 site', zhItems[0] && zhItems[0].site, 'zhihu');
eq('知乎时长', zhItems[0] && zhItems[0].duration, 60000);

// 西瓜解析
const xg = VSD.adapters.xigua;
const xgItems = xg.parse('https://www.ixigua.com/api/player/videov2', {
  group_id: 'xg999', title: '西瓜视频', user: { name: '西瓜作者' },
  video_list: [{ main_url: 'https://v1.ixigua.com/play/video.mp4', quality: '1080p', backup_url_1: 'https://v2.ixigua.com/play/video.mp4' }]
});
eq('西瓜解析出 1 条', xgItems.length, 1);
eq('西瓜 site', xgItems[0] && xgItems[0].site, 'xigua');
t('西瓜带备份档', xgItems[0] && xgItems[0].variants[0].backupUrls.length === 1);

// B站 durl 合并流优先
const bili = VSD.adapters.bilibili;
bili.setMeta({ bvid: 'BV1xx411c7mu', title: 'B站视频', author: 'UP主', cover: 'https://i0.hdslb.com/c.jpg', duration: 180 });
const biliItems = bili.parse('https://api.bilibili.com/x/player/playurl?bvid=BV1xx', {
  data: { bvid: 'BV1xx411c7mu', durl: [{ url: 'https://upos-sz.bilivideo.com/play/video.mp4', size: 1000, backup_url: ['https://backup.bilivideo.com/play/video.mp4'] }], format: { description: '1080P' } }
});
eq('B站解析出 1 条', biliItems.length, 1);
eq('B站 site', biliItems[0] && biliItems[0].site, 'bilibili');
eq('B站作者', biliItems[0] && biliItems[0].author, 'UP主');
t('B站 durl 有音轨', biliItems[0] && biliItems[0].variants[0].hasAudio === true);

// B站 DASH 分流标记
const biliDash = bili.parse('https://api.bilibili.com/x/player/playurl?bvid=BV2', {
  data: { bvid: 'BV2', dash: {
    video: [{ baseUrl: 'https://upos.bilivideo.com/dash/video.m4s', bandwidth: 2000000, width: 1920, height: 1080, quality: 80, backup_url: [] }],
    audio: [{ baseUrl: 'https://upos.bilivideo.com/dash/audio.m4s', bandwidth: 128000 }]
  } }
});
eq('B站 DASH 解析出 1 条', biliDash.length, 1);
const dashV = biliDash[0] && biliDash[0].variants.find(function (v) { return v.dashRole === 'video'; });
t('B站 DASH 视频轨标记 dashRole=video', !!dashV);
t('B站 DASH 视频轨带 audioUrl', !!(dashV && dashV.dashAudioUrl));
t('B站 DASH 视频轨无音轨', !!(dashV && dashV.hasAudio === false));

/* B站接口匹配：view 已改成 wbi 签名版，旧正则漏掉 → popup 显示"(无标题)" */
t('B站 wbi/view 接口识别', bili.matchApi('https://api.bilibili.com/x/web-interface/wbi/view?bvid=BV1URW86FEnY'));
t('B站 旧版 view 接口仍识别', bili.matchApi('https://api.bilibili.com/x/web-interface/view?bvid=BV1xx'));

/* 音频轨必须保留 backupUrl（PCDN 主路常无 ACAO，要靠 upos 备份兜） */
const biliDash2 = bili.parse('https://api.bilibili.com/x/player/playurl?bvid=BV3', {
  data: { bvid: 'BV3', dash: {
    video: [{ baseUrl: 'https://mcdn.bilivideo.cn/v.m4s', quality: 80, backupUrl: ['https://upos-sz.bilivideo.com/v.m4s'] }],
    audio: [{ baseUrl: 'https://mcdn.bilivideo.cn/a.m4s', bandwidth: 128000, backupUrl: ['https://upos-sz.bilivideo.com/a.m4s'] }]
  } }
});
const dashV2 = biliDash2[0] && biliDash2[0].variants.find(function (v) { return v.dashRole === 'video'; });
const dashA2 = biliDash2[0] && biliDash2[0].variants.find(function (v) { return v.dashRole === 'audio'; });
t('DASH 视频轨备份（驼峰 backupUrl）被收', !!(dashV2 && dashV2.backupUrls.length === 1 && /mcdn/.test(dashV2.backupUrls[0]) && /upos-sz/.test(dashV2.url)));
t('DASH 音频轨备份（驼峰 backupUrl）被收', !!(dashA2 && dashA2.backupUrls.length === 1 && /mcdn/.test(dashA2.backupUrls[0]) && /upos-sz/.test(dashA2.url)));

/* PCDN 重排：mcdn/mountaintoys 不返回 ACAO，必须把普通 CDN 排到主地址 */
const biliPcdn = bili.parse('https://api.bilibili.com/x/player/playurl?bvid=BV4', {
  data: { bvid: 'BV4', dash: {
    video: [{ baseUrl: 'https://xy1.mcdn.bilivideo.cn:8082/v.m4s', quality: 80, backupUrl: ['https://upos-sz.bilivideo.com/v.m4s'] }],
    audio: [{ baseUrl: 'https://b-x.edge.mountaintoys.cn:4483/a.m4s', backupUrl: ['https://upos-sz.bilivideo.com/a.m4s'] }]
  } }
});
const pv = biliPcdn[0] && biliPcdn[0].variants.find(function (v) { return v.dashRole === 'video'; });
const pa = biliPcdn[0] && biliPcdn[0].variants.find(function (v) { return v.dashRole === 'audio'; });
t('PCDN 视频轨被普通 CDN 顶到主位', !!(pv && /upos-sz/.test(pv.url)));
t('PCDN 视频轨降级为备份', !!(pv && pv.backupUrls.some(function (u) { return /mcdn/.test(u); })));
t('PCDN 音频轨被普通 CDN 顶到主位', !!(pa && /upos-sz/.test(pa.url)));

// X 解析
const tw = VSD.adapters.twitter;
const twItems = tw.parse('https://x.com/i/api/graphql/abc/TweetDetail', {
  data: { tweet_result: { result: {
    rest_id: 'tw123', legacy: {
      id_str: 'tw123', full_text: 'X 视频',
      user: { screen_name: 'xuser' },
      extended_entities: { media: [{ video_info: { variants: [
        { content_type: 'video/mp4', url: 'https://video.twimg.com/a/720.mp4', bitrate: 2176000 },
        { content_type: 'video/mp4', url: 'https://video.twimg.com/a/480.mp4', bitrate: 832000 }
      ] } }] }
    }
  } } }
});
eq('X 解析出 1 条', twItems.length, 1);
eq('X site', twItems[0] && twItems[0].site, 'twitter');
t('X 选最高码率', twItems[0] && /720\.mp4/.test(twItems[0].variants[0].url));

// TikTok 复用抖音解析
const tt = VSD.adapters.tiktok;
const ttItems = tt.parse('https://www.tiktok.com/api/aweme/v1/web/aweme/detail/', {
  aweme_detail: {
    aweme_id: 'tt001', desc: 'tiktok video',
    author: { nickname: 'ttuser' },
    video: { download_addr: { url_list: ['https://v16.tiktokcdn.com/play/video.mp4'] }, width: 720, height: 1280 }
  }
});
eq('TikTok 解析出 1 条', ttItems.length, 1);
eq('TikTok site', ttItems[0] && ttItems[0].site, 'tiktok');

/* TikTok web 真实接口 + 驼峰字段（用户实测：首页推荐流一条都抓不到，
 * popup 里只剩 performance 兜底的一个假项，标题是页面标题 "TikTok - Make Your Day"） */
t('TikTok 推荐流 item_list 接口识别', tt.matchApi('https://www.tiktok.com/api/recommend/item_list/?aid=1988&count=30'));
t('TikTok 用户作品 item_list 识别', tt.matchApi('https://www.tiktok.com/api/post/item_list/?secUid=abc'));
t('TikTok 详情 item/detail 识别', tt.matchApi('https://www.tiktok.com/api/item/detail/?itemId=123'));
t('TikTok 搜索 item/full 识别', tt.matchApi('https://www.tiktok.com/api/search/item/full/?keyword=x'));

const ttWeb = tt.parse('https://www.tiktok.com/api/recommend/item_list/', {
  itemList: [{
    id: '7300000000000000000',
    desc: 'TikTok 测试视频',
    author: { uniqueId: 'tester', nickname: '测试作者' },
    video: {
      duration: 15,
      playAddr: 'https://v16-webapp-prime.tiktok.com/video/tos/useast2a/abc/?a=1988',
      downloadAddr: 'https://v16-webapp-prime.tiktok.com/video/tos/useast2a/def/?a=1988',
      originCover: { url_list: ['https://p16-sign.tiktokcdn.com/obj/ocover.jpeg'] }
    }
  }]
});
eq('TikTok itemList 解析出 1 条', ttWeb.length, 1);
eq('TikTok 标题取自 desc', ttWeb[0] && ttWeb[0].title, 'TikTok 测试视频');
eq('TikTok 作者取自 nickname', ttWeb[0] && ttWeb[0].author, '测试作者');
t('TikTok 有可用播放地址', !!(ttWeb[0] && ttWeb[0].variants.length > 0));
t('TikTok 直链未被当非媒体丢弃',
  !!(ttWeb[0] && ttWeb[0].variants.some(function (v) { return /webapp-prime\.tiktok/.test(v.url); })),
  ttWeb[0] && ttWeb[0].variants.map(function (v) { return v.url; }).join(' | '));

/* TikTok 图文（imagePost 驼峰）+ 条目被 {itemStruct} 包一层 */
const ttImg = tt.parse('https://www.tiktok.com/api/recommend/item_list/', {
  itemList: [{ itemStruct: {
    id: '7400000000000000000',
    desc: 'TikTok 图文作品',
    author: { uniqueId: 'photo_user', nickname: '图文作者' },
    imagePost: { images: [
      { imageURL: { urlList: ['https://p16-sign.tiktokcdn.com/obj/a.jpeg'] }, imageWidth: 1080, imageHeight: 1440 },
      { imageURL: { urlList: ['https://p16-sign.tiktokcdn.com/obj/b.jpeg'] }, imageWidth: 1080, imageHeight: 1440 }
    ] }
  } }]
});
eq('TikTok 图文解析出 1 条', ttImg.length, 1);
t('TikTok 图文 kind=image', !!(ttImg[0] && ttImg[0].kind === 'image'));
eq('TikTok 图文 2 张', (ttImg[0] && ttImg[0].images.length) || 0, 2);
eq('TikTok 图文标题', ttImg[0] && ttImg[0].title, 'TikTok 图文作品');
eq('TikTok 图文作者', ttImg[0] && ttImg[0].author, '图文作者');

// findMediaUrls 通用兜底
const fm = VSD.util.findMediaUrls({ a: { b: [{ url: 'https://cdn.example.com/x/video.mp4?sign=1' }, { js: 'https://cdn.example.com/a.js' }] } }, { hostRe: /example/, limit: 5 });
eq('findMediaUrls 只收视频不收 js', fm.length, 1);
t('findMediaUrls 收到 mp4', fm[0] && /video\.mp4/.test(fm[0]));

/* ============================================================
 * Instagram（Reels / 图文）
 * ============================================================ */
console.log('[Ins] Instagram');
const ins = VSD.adapters.instagram;
t('Ins graphql 识别', ins.matchApi('https://www.instagram.com/graphql/query/'));
t('Ins api/graphql 识别', ins.matchApi('https://www.instagram.com/api/graphql'));
t('Ins 非 ins 域不识别', !ins.matchApi('https://example.com/graphql'));

const insItems = ins.parse('https://www.instagram.com/graphql/query/', {
  data: {
    xdt_api__v1__media__shortcode__web_info: {
      items: [{
        code: 'DgBKeVdl3-Q',
        pk: '123',
        video_duration: 12.5,
        video_url: 'https://scontent.cdninstagram.com/o1/v/t2/f2/m86/abc.mp4?x=1',
        video_versions: [
          { url: 'https://scontent.cdninstagram.com/o1/v/t2/f2/m86/abc.mp4?x=1', width: 720, height: 1280 },
          { url: 'https://scontent.cdninstagram.com/o1/v/t2/f2/m86/abc_hd.mp4?x=1', width: 1080, height: 1920 }
        ],
        display_url: 'https://scontent.cdninstagram.com/v/t51/cover.jpg',
        caption: { text: 'POV: you are boyfriend forgot put on his glasses' },
        user: { username: 'rosie.blair32' }
      }]
    }
  }
});
eq('Ins 解析出 1 条', insItems.length, 1);
eq('Ins 标题取自 caption.text', insItems[0] && insItems[0].title, 'POV: you are boyfriend forgot put on his glasses');
eq('Ins 作者取自 user.username', insItems[0] && insItems[0].author, 'rosie.blair32');
t('Ins 多档视频', !!(insItems[0] && insItems[0].variants.length >= 2));
t('Ins 直链未被当非媒体丢弃', !!(insItems[0] && /cdninstagram/.test(insItems[0].variants[0].url)));
eq('Ins site', insItems[0] && insItems[0].site, 'instagram');
t('Ins pageUrl 用 reel 地址', !!(insItems[0] && /instagram\.com\/reel\/DgBKeVdl3-Q/.test(insItems[0].pageUrl)));

/* 图文：image_versions2 多档要选面积最大的 */
const insImg = ins.parse('', { data: { items: [{
  code: 'X1',
  image_versions2: { candidates: [
    { url: 'https://scontent.cdninstagram.com/small.jpg', width: 320, height: 320 },
    { url: 'https://scontent.cdninstagram.com/large.jpg', width: 1080, height: 1080 }
  ] },
  caption: { text: '图文测试' },
  user: { username: 'u1' }
}] } });
eq('Ins 图文解析出 1 条', insImg.length, 1);
t('Ins 图文选最大尺寸', !!(insImg[0] && /large\.jpg/.test(insImg[0].images[0].url)));
t('Ins 图文 kind=image', !!(insImg[0] && insImg[0].kind === 'image'));

/* ============================================================
 * 10. 合流纯逻辑（m3u8 解析 / base64 / 拼接）
 * ============================================================ */
console.log('[10] 合流逻辑');
const Mux = VSD.mux;

// master playlist：选最高带宽变体
const masterText = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\nhigh.m3u8';
eq('m3u8 master 选最高带宽', Mux.parseM3u8(masterText, 'https://cdn.example.com/v/master.m3u8'), ['https://cdn.example.com/v/high.m3u8']);

// media playlist：展开分片，相对路径绝对化
const mediaText = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nseg0.ts\n#EXTINF:10.0,\nseg1.ts\n#EXT-X-ENDLIST';
eq('m3u8 media 展开分片', Mux.parseM3u8(mediaText, 'https://cdn.example.com/v/p/index.m3u8'),
  ['https://cdn.example.com/v/p/seg0.ts', 'https://cdn.example.com/v/p/seg1.ts']);

// fMP4 分片
const fmp4Text = '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\nseg0.m4s\n#EXTINF:5,\nseg1.m4s';
eq('m3u8 fMP4 展开', Mux.parseM3u8(fmp4Text, 'https://cdn.example.com/v/p/index.m3u8'),
  ['https://cdn.example.com/v/p/seg0.m4s', 'https://cdn.example.com/v/p/seg1.m4s']);
eq('m3u8 取 init segment', Mux.parseInitSegment(fmp4Text, 'https://cdn.example.com/v/p/index.m3u8'), 'https://cdn.example.com/v/p/init.mp4');

// 非 m3u8 返回空
eq('非 m3u8 文本返回空', Mux.parseM3u8('hello world', 'https://x/'), []);

// base64 / data URL
const ab1 = new Uint8Array([72, 101, 108, 108, 111]).buffer;  // "Hello"
eq('bufToBase64', Mux.bufToBase64(ab1), 'SGVsbG8=');
t('bufToDataUrl 带 mime', Mux.bufToDataUrl(ab1, 'video/mp4').indexOf('data:video/mp4;base64,') === 0);

// concatBuffers
const cat = Mux.concatBuffers([ab1, new Uint8Array([33]).buffer]);
eq('concatBuffers 字节', Array.from(new Uint8Array(cat)), [72, 101, 108, 108, 111, 33]);

/* ============================================================
 * 汇总
 * ============================================================ */
console.log('');
console.log('通过 ' + passed + ' / 失败 ' + failedCnt);
process.exit(failedCnt ? 1 : 0);
