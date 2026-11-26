# 大波哥视频下载助手

浏览器扩展（Manifest V3）：抓取抖音 / 快手 / 小红书 / 微博 / 知乎 / 西瓜 / B 站 / X / TikTok / Instagram
的视频与图文作品，提供下载与播放查看。纯被动嗅探，无构建工具，解压即用。

支持 Chrome / Edge / 360 极速浏览器（Chromium 111+）。

## 安装

1. 克隆或下载本仓库到本地目录
2. 打开扩展管理页（Chrome：`chrome://extensions`，Edge：`edge://extensions`）
3. 打开右上角「开发者模式」
4. 点「加载已解压的扩展程序」，选择本仓库根目录
5. 打开任意支持的站点，点扩展图标即可看到检测结果

> 详细步骤（含截图）见 **docs/安装与故障排查.md**。

> ⚠️ 仅供个人备份自己有权使用的内容，请遵守各平台服务条款。见 [docs/免责声明.md](docs/免责声明.md)。

## 功能

| 功能 | 说明 |
|---|---|
| 页面浮层按钮 | 视频右上角 ⤓ 下载 / ▶ 播放查看，可拖动，支持全屏 |
| popup 列表 | 本页检测到的全部视频：封面 / 标题 / 作者 / 时长 / 来源 / 多清晰度选择 |
| 图文（图集）下载 | 抖音图文作品（`aweme_type=68`）解析出图片列表，popup 出「下载全部（N）」，文件名自动带 `_01/_02` 序号；点击封面可单独下第 1 张 |
| 批量下载 | 串行下发（800~1500ms 随机间隔防频控），单次上限 20 个作品；图文按张展开，总数上限 120 |
| 原图 / 原档优先 | 抖音优先取 `download_addr`（合并流，有音轨）；快手直接取 `photoUrl`；图文优先 `origin_image` 原图 |
| 下载双通道 | 主路 `chrome.downloads`；403/防盗链自动切「页面内 blob 下载」兜路 |
| 直链预检 | 下载前用页面媒体元素探测直链死活（不受 CORS 限制）。抖音/快手直链签名短、放一会儿就过期，过期只下得到几百字节的错误页 —— 预检发现失效会自动换备份档，全部失效就重扫页面并**自动重下同一条**（实测：以前要点三次才出 mp4） |
| 通用兜底 | 任意网站扫描 video 标签和已加载媒体，抓 mp4/webm 直链（HLS 分片流只标记不下载） |
| 诊断导出 | popup ⤴ 一键导出 JSON（内核/权限/数据/下载日志/错误堆栈） |

## 不支持 / 明确不做

- m3u8/HLS 分片合并（直播流、部分长视频）→ 只标记「分片流，暂不支持」
- DASH 音视频合并（抖音 `bit_rate` 里的 DASH 档会标 ⚠️ 无声音，默认不选）
- DRM 内容、直播录制、付费内容绕过

## 技术架构

```
MAIN world    hook fetch/XHR（document_start）→ 拦截抖音/快手 API 响应 → 解析直链
              兜底：xgplayer 实例 / performance 资源条目 / DOM <video>
              兜路下载：fetch→blob→a[download]（页面 origin 下，Referer/CORS 天然合法）
ISOLATED      幂等归并（唯一权威）→ 档位打分（有音轨>无水印>清晰度）→ 浮层 UI
ServiceWorker storage.session 按 tab 分桶（SW 休眠不丢数据）
              下载状态机：主路失败判定（含 0 字节假成功检测）→ 重试备份 CDN → 切兜路
popup         列表渲染 / 批量指令 / 诊断导出（activeTab 权限拿当前 tab，不要 tabs）
```

关键决策：
- **纯被动嗅探**：不主动发任何 API 请求 → 不触发抖音 `a_bogus` 签名 / 快手 did 风控
- **双 content script**：MAIN world（Chromium 111+）嗅探 + ISOLATED 组织，WAR 保留降级路径
- **不用 ES Module / 构建工具**：IIFE + `globalThis.VSD` 命名空间，MV3 content script 不支持 import

## 目录

```
src/shared/     纯函数（模型/水印判定/清晰度打分/工具）
src/adapters/   抖音 / 快手 / 通用 三层抓取
src/content/    MAIN world 嗅探 + ISOLATED 归并与 UI
src/sw/         下载状态机 / 存储 / 文件名
src/popup/      列表 UI
tools/          check.js 结构自检 · test.js 单测 · make_icons.py 图标生成
docs/           安装排查 / 免责声明
```

## 图片（图集）→ JPG

抖音图集只提供 **webp**，而且签名覆盖整条路径（改后缀 / 去掉 `~tplv-` 变换全部 403），
所以只能在扩展里转码：`fetch`（douyinpic 有 ACAO）→ `createImageBitmap` →
`OffscreenCanvas.convertToBlob('image/jpeg', 0.95)` → data URL 交给 `chrome.downloads`。
popup 的**「图片 → JPG / 原始格式」下拉框**控制这个行为，默认 JPG。

踩过的两个坑：
1. **别用 checkbox 做"开启型"设置**。原来是个默认已勾选的「图片转 JPG」，
   用户想开启时去点它，反而把默认开着的东西关掉了 → 7 张图 5 张还是 webp。
   换成下拉框后状态直接写在脸上，没有"点一下是开还是关"的歧义。
2. **转码失败必须把文件名后缀改回 webp**。否则会落下一个「叫 .jpg 但内容是 webp」的假文件。
   `downloader.revertFormat()` 负责这件事。
3. 判据 `U.needsJpegConvert()`（= `imgExtOf ∈ webp/heic/heif/avif`）必须和决定输出后缀的
   `ext` 同源，保证「不转 ⇔ 本来就是 jpg」不会错配；改 `shared/util.js` 的 `IMG_EXT` 要一起想。
4. 排查"为什么这张还是 webp"：popup ⤴ 导出的诊断里 `diag.img` 有
   `jpegTry / jpegOk / jpegFail / origDirect / lastJpegErr`。

## 设置持久化

`vsd_settings` 放 **`chrome.storage.local`**（见 `store.js` 的 `cfgArea`）。
曾经和 items 共用 `chrome.storage.session`（内存态）→ 360 一重启设置就回默认，
用户会看到"我明明设过"。**items / 诊断才放 session**（临时数据，重启即清是对的）。

## 开发

```bash
node tools/check.js        # 结构自检：manifest 声明文件齐全 / js 加载顺序 / importScripts / 图标 / 语法 / iso_shim 字段同步
node tools/test.js         # 单测：水印判定 / 文件名 sanitize / 清晰度打分 / 各平台解析 fixture / 图文 / merge 幂等
node tools/integration.js  # 集成测试：vm 沙箱里跑真实 content script 全链路
node tools/e2e.js          # 真浏览器 e2e（本地假站）
node tools/live.js         # 真实站点验证：真浏览器 + 真扩展，直接看 popup 渲染了什么
                           #   node tools/live.js "<浏览器exe>" "<url>" [--headful] [--attach=9222]
                           #     --popuptest  图标位置 + 真实点击命中
                           #     --dlitem     列表项真实下载链路
                           #     --dltest     直链 A/B（页面内 fetch vs 扩展侧）
                           #     --imgtest    图文下载 + 转 jpg
                           #     --parsetest  粘贴解析全链路
                           #     --vardump    变体详情（码率 / 来源 / CDN host / 备份数）
python tools/deploy.py     # 同步到浏览器实际加载的目录（自动探测 + 备份 + 字节校验）
python tools/make_icons.py # 重新生成图标
```

**为什么需要 live.js**：本地假站测不出真实风控（验证码中间页、请求签名）和真实页面结构变化。
各平台接口和数据来源会随改版变动（同一平台不同页面也可能一套走 API、一套走 SSR），
所以"到底能不能抓到"只能靠真浏览器裁决。

**更新后**：扩展管理页点「刷新」（保险起见「移除」→「加载已解压的扩展程序」），
并刷新目标页面（旧 content script 还在跑）。点开插件看顶栏版本号是最直接的确认手段。

并刷新目标页面（旧 content script 还在跑）。**点开插件看顶栏版本号**是最直接的确认手段。

⚠️ **改 iso_shim.js 时注意**：ISOLATED world 不加载 `src/shared/*`（360 会去重同路径脚本），
`iso_shim.js` 里有一份手写的 `slim` / `pickBest` / `keyOf`。改 `shared/model.js` 的 slim
字段必须同步过去，否则 ISOLATED 侧会静默裁掉新字段。`check.js` 第 8 项会拦这个。

🔴 **UI 图标一律用内联 SVG，禁止用 `⤓ ⤴ ↻ ▶ ⚠️ 🎞 🖼 📁` 这类字符 / emoji**
（`check.js` 第 9 项会拦）。原因：360 的字体没有这些字形，fallback 字形的 em-box 偏下，
**字符会被画到按钮外面** —— 实测 `⤓` 落在按钮下方 8px，用户点字符 = 点空白，于是
"点了没反应"（连报两轮）。emoji 同理会渲染成方块。改前先在真机 `--popuptest` 量一遍。

## 已知限制与待实测

- 抖音/快手 CDN 的 Referer 防盗链严格程度**未实测**（本机无 360 浏览器）。架构上已做双通道兜底，实测后如兜路 CORS 也失败，需要追加 declarativeNetRequest 第三路。
- 360 部分版本有「自动停用来源不明扩展」的 bug，见故障排查文档第 1 条。
- 快手 graphql 依赖 `did` cookie，隐身窗口/新设备首次访问可能被风控，正常播放一次即可。

## 合规

仅供个人自用。不上架、不分发、不批量爬取。只下载自己有权使用的内容。详见 docs/免责声明.md。
