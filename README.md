# dsh-paste-image

[![CI](https://github.com/pengtang1024/dsh-paste-image/actions/workflows/ci.yml/badge.svg)](https://github.com/pengtang1024/dsh-paste-image/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/dsh-paste-image.svg)](https://www.npmjs.com/package/dsh-paste-image)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![version](https://img.shields.io/badge/version-0.8.0-blue.svg)](CHANGELOG.md)

[简体中文](docs/DETAIL.zh.md) · [English](docs/DETAIL.en.md) · [Español](docs/DETAIL.es.md) · [Français](docs/DETAIL.fr.md) · [Deutsch](docs/DETAIL.de.md) · [Русский](docs/DETAIL.ru.md) · [Português](docs/DETAIL.pt.md)

把几乎任何图片粘进或拖进 DeepSeek Harness —— 哪怕剪贴板声称它是 `image/xpm`，或者干脆把 MIME 类型写错了。

| 当前版本 | 默认输出 | 运行时依赖 | Node 要求 |
| -------- | -------- | ---------- | --------- |
| 0.8.0    | WebP     | 零         | ≥ 20      |

> 📌 **一句话：** 字节优先于标签 —— 嗅探真实格式、在渲染进程内转码为白名单内的格式（默认 WebP），再交回原生附件通道。

## 快速导航

| 想做什么       | 去哪里                                                                                        |
| -------------- | --------------------------------------------------------------------------------------------- |
| 了解它解决什么 | [为什么需要它](#为什么需要它) · [工作原理](#工作原理) · [支持的格式](#支持的格式)             |
| 装好并用起来   | [安装](#安装) · [验证](#验证) · [配置](#配置)                                                 |
| 深入技术细节   | [限制](#限制) · [性能](#性能) · [兼容性](#兼容性) · [实现原理](docs/how-it-works.md)          |
| 排查与参与     | [安全与隐私](#安全与隐私) · [常见问题](docs/troubleshooting.md) · [贡献指南](CONTRIBUTING.md) |

## 为什么需要它

DSH 桌面客户端（Electron/Chromium）的附件通道只接受四种类型：`image/png`、`image/jpeg`、`image/webp`、`image/gif`。其它类型一律报红：

> ⚠️ **宿主提示：** 仅支持 PNG、JPG、WebP、GIF

这份白名单会打断两种在 Linux 上很常见的场景：

- **截图被声明成 XPM。** 部分截图工具（尤其是 Ubuntu/Wayland 上）会把图片以 `image/xpm` 类型放进剪贴板。像素本身没问题，但这个类型不在白名单里，粘贴直接被拒。
- **BMP 字节披着 PNG 的皮。** 有些应用交上来的是 BMP（或基线 TIFF）数据，却声明成 `image/png`。声明类型过了白名单检查，后面解码失败，还是同一个红字。

`dsh-paste-image` 在渲染进程里把这两类问题一起解决：看真实字节、解出剪贴板里真正的内容（XPM、BMP/DIB、SVG，以及基线 TIFF）、重编码为所选输出格式（默认 WebP），再交回原生附件通道。

## 工作原理

```mermaid
flowchart LR
  A["paste / drop"] --> B["嗅探真实字节"]
  B --> C{"原生格式且声明一致?"}
  C -- 是 --> D["原样放行"]
  C -- 否 --> E["解码 → 画布"]
  E --> F["重编码（默认 WebP）"]
  D --> G["合成 drop 回投输入框"]
  F --> G
```

1. **捕获。** `install()` 在 `document` 上以捕获阶段挂 `paste` 和 `drop` 监听，确保先于输入框自己的处理逻辑看到事件。
2. **嗅探。** `handle()` 从 `clipboardData` 或 `dataTransfer` 取出 `File`，`sniff()` 按魔数判断真实格式 —— 不看声明的 MIME 类型。
3. **重编码。** `normalize()` 对四种原生格式原样放行；其余先解码（XPM、BMP/DIB、SVG 走自带路径，TIFF 先交给浏览器、失败回退 `decodeTiff()`，其它交给浏览器），画到画布上（最长边超过 4096 会被缩放），再按所选输出格式（默认 WebP）导出；扩展名随实际编码 MIME（.png/.jpg/.webp）。
4. **回投。** `handle()` 在合适的输入框卡片上派发一个携带新 `File` 的合成 `drop` 事件（事件目标所在卡片 > 当前焦点所在卡片 > 第一张不在 `[inert]`/`[hidden]` 里的卡片；一张都没有时直接放手），和真实拖拽走同一条路径；`__dshPasteImageRerouted` 标记防止插件截获自己的事件。

全部逻辑都在客户端。没有宿主进程、不轮询剪贴板、不发网络请求。

## 支持的格式

下表是简版；完整决策流程、BMP 变体网格以及明确不做的格式，见[格式支持参考](docs/formats.md)。

| 格式                     | 常见声明类型    | 处理方式                                                                                                                                                  |
| ------------------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PNG                      | `image/png`     | 原样放行，不改写                                                                                                                                          |
| JPEG / JFIF              | `image/jpeg`    | 原样放行，不改写                                                                                                                                          |
| WebP                     | `image/webp`    | 原样放行，不改写                                                                                                                                          |
| GIF                      | `image/gif`     | 原样放行，不改写                                                                                                                                          |
| XPM（XPM3 文本）         | `image/xpm`     | 由 `decodeXpm()` 解码，按所选输出格式重编码（默认 WebP）                                                                                                  |
| BMP / DIB                | `image/bmp`     | 先交给浏览器解码，失败则用 `decodeBmp()` 兜底：1/4/8/16/24/32 位、RLE4/RLE8、BITFIELDS、OS/2 头与无头 DIB                                                 |
| SVG                      | `image/svg+xml` | 通过 `<img>` 元素光栅化，按所选输出格式重编码（默认 WebP）                                                                                                |
| ICO / CUR                | `image/x-icon`  | 先交给浏览器解码，失败则取最大的 PNG 压缩条目                                                                                                             |
| TIFF                     | `image/tiff`    | 先交给浏览器解码，失败则用 `decodeTiff()` 回退：基线 TIFF（II/MM、首个 IFD、strip、未压缩 / PackBits / LZW、8 位灰度 / RGB / 调色板）；其余变体保留原文件 |
| AVIF                     | `image/avif`    | Chromium 能解码，按所选输出格式重编码（默认 WebP）                                                                                                        |
| HEIC / HEIF 等 `image/*` | `image/...`     | 能按魔数识别；浏览器有对应解码器才解码（Chromium 不解 HEIC），否则原样放行                                                                                |

只有在「魔数属于四种原生格式」**且**「声明类型与之一致」时才原样放行。字节是 JPEG 却声称 `image/png` 的文件会被重编码为所选输出格式（默认 WebP），声明类型从此骗不了人。声明类型为空的原生文件会按嗅探结果重新包一层 `File`（不重编码）；`image/jpg`、`image/x-png`、`image/x-bmp`、`image/x-xpixmap`、`image/svg+xml` 等常见别名视为一致。

一个文件会被纳入处理，条件是 MIME 类型以 `image/` 开头，或文件名以 `.png`、`.jpg`、`.jpeg`、`.jfif`、`.gif`、`.webp`、`.bmp`、`.dib`、`.tif`、`.tiff`、`.xpm`、`.avif`、`.ico`、`.cur`、`.svg`、`.heic`、`.heif` 结尾。同一次粘贴里的非图片文件会原样转发。

## 安装

```bash
dsh plugin --profile <profile> add dsh-paste-image
```

包里是预构建产物——渲染端 bundle、宿主入口、加载补丁、展示元数据和多语言文档——安装直接从 npm registry 拉取。也可以直接从 GitHub 装、绕开 registry：

```bash
dsh plugin --profile <profile> add github:pengtang1024/dsh-paste-image
```

本地开发时指向你的工作副本：

```bash
dsh plugin --profile <profile> add file:/absolute/path/to/dsh-paste-image
```

把 `<profile>` 换成应用实际使用的 profile。

> 🔄 **装完必须重载页面**（`Ctrl+R`，macOS 上是 `Cmd+R`）：客户端模块只在渲染进程加载时注入，没重载之前插件不会拦截任何东西。

**宿主要求：** DSH 需满足包内声明的 `engines.dsh`（覆盖 0.2.0-rc.2 起的 0.2.x 至 0.4.x，0.4.0-rc.1 已实测），Node >= 20；逐版本兼容性见包内 `dsh.compatibility.dshReleases`。DSH 版本不满足时插件不会被加载，插件详情页也会给出对应提示。

## 验证

先跑仓库自带检查：

```bash
cd dsh-paste-image
npm test
npm run check
```

`npm test` 跑 Node 测试：魔数嗅探、候选判定、各个 BMP 变体、基线 TIFF 解码、BMP 冒充 PNG 的转码、无头 DIB、原生 PNG 放行、配置页与运行时设置，以及每个语种的展示元数据。`npm run check` 对 `client.js` 和 `lib/index.js` 做语法检查。

再验证真实链路：

1. 重载 DSH 窗口。
2. 用平时的截图工具截图后粘进输入框，或把图片文件拖进去。
3. 附件正常出现。打开开发者工具（`Ctrl+Shift+I`）→ Console，把日志级别切到 **Verbose**，应能看到：

```text
[dsh-paste-image] image/xpm -> image/webp 1440x900
```

如果转码失败，插件会保留原文件并打印 `keep original (...)`。

## 配置

插件设置现在位于**设置 → 粘贴任意图片**，打开就是完整表单。原来的插件页行配置入口仍然保留：**设置 → 插件 → dsh-paste-image → 配置**，插件行上也有一行摘要（已启用 / 已停用），点进去同样是这张表单。两处入口共用同一份设置，改一处即可。默认值等于引入配置页之前的行为：

| 字段           | 默认值 | 范围 / 行为                                                                          |
| -------------- | ------ | ------------------------------------------------------------------------------------ |
| 启用插件       | 开     | 关掉后 `handle()` 直接返回，粘贴与拖拽完全走原生路径（监听器保留，重新打开立即恢复） |
| 单次最大文件数 | 8      | 1–8；超过这个数量的批次整批交回原生路径                                              |
| 长边上限 (px)  | 4096   | 512–8192；只约束转码后的图片，原生放行的文件不缩放                                   |
| 输出格式       | WebP   | PNG / JPEG / WebP；转码产物的编码格式                                                |
| 质量           | 0.92   | 0.1–1，仅 JPEG / WebP 生效；选 PNG 时隐藏（无损）                                    |
| 转换 XPM       | 开     | 关掉后 `image/xpm` 不再转码，原样交给原生通道                                        |
| 转换 BMP / DIB | 开     | 关掉后 BMP/DIB（包括字节是 BMP、声明是 PNG 的文件）原样放行                          |
| 转换 SVG       | 开     | 关掉后 SVG 不再光栅化，原样交给原生通道                                              |
| 转换 ICO / CUR | 开     | 关掉后图标不再转码，原样交给原生通道                                                 |
| 控制台转换日志 | 开     | 关掉后不再打印 `[dsh-paste-image] ...` 的 `console.debug` 日志                       |

> 💡 **生效方式：** 所有控件即改即存，无需再点保存；改动仅保存在此浏览器。**恢复默认**需再点一次确认，确认后立即写回上表默认值。数字输入在失焦或回车时取整并夹到范围内（清空输入框不会把已保存的值打成 0）。

表单按「输出格式与质量 / 数量与上限 / 高级设置」分组：输出格式是 PNG / JPEG / WebP 分段选择，质量是 0.1–1 的滑杆（选 PNG 时改为无损说明）；数字输入旁标注可调范围；「高级设置」默认收起，里面有已自定义项时自动展开并显示「已自定义」标记。

默认输出 WebP：WebP 同时保留透明与较小体积；PNG 无损；JPEG 体积更小，但编码前会把透明像素合成到白底。浏览器不支持所选编码器时按实际编码类型回退，识别不了就回到 PNG——上面的格式表里没切换格式时，转码产物仍按默认 WebP 输出。

实际能省多少取决于图片内容（q=0.92，单位 KB，1 KB = 1000 B）：

| 内容      | 尺寸      | PNG    | JPEG                   | WebP  |
| --------- | --------- | ------ | ---------------------- | ----- |
| UI 截图   | 1440×900  | 69.7   | 103.6                  | 33.9  |
| 照片      | 1600×1200 | 3535.3 | 649.3                  | 628.0 |
| 透明 logo | 512×512   | 349.1  | 25.8（白底，丢 alpha） | 56.6  |
| 像素画    | 256×256   | 4.1    | 2.9                    | 2.9   |

照片用 JPEG/WebP 约小 82%，而 UI 截图和像素画用 PNG 往往更小；透明图别选 JPEG。环境、方法、耗时与 q=0.8 对照见[完整实测](docs/output-formats.md)。

设置只保存在当前浏览器的 `localStorage` 里，键名是 `dsh-paste-image.settings.v1`：不上传、不写宿主，也不跨浏览器或 profile 同步。隐私模式或 `localStorage` 不可用时退回内存，重载页面后回到默认值。更改后无需重载页面，下一次粘贴就按新设置处理；同一浏览器的其它标签页更改设置时，本页通过 `storage` 事件同步，之后的粘贴立即使用新值。

## 限制

- **XPM：** 只支持 XPM3 文本格式。解析器只读 `c` 颜色键，`m`、`g`、`s` 等键会被忽略；颜色交给浏览器的 CSS 解析器，调色板里带空格的名字（如 `light gray`）不是合法 CSS，会退化为不透明黑色。
- **BMP：** 支持 1/4/8/16/24/32 位、`BI_RGB`/`BI_RLE8`/`BI_RLE4`/`BI_BITFIELDS`/`BI_ALPHABITFIELDS`、core/扩展头/V4/V5/OS/2 头，以及无文件头的 DIB。2 位和 64 位像素格式不支持。32 位图若没有声明 alpha 掩码，且整幅图 alpha 全为 0，会按不透明处理，不再导出全透明 PNG。
- **TIFF：** 内置 `decodeTiff()` 只解基线 TIFF：II/MM 字节序、仅首个 IFD、strip（不支持 tile）、未压缩 / PackBits / LZW、8 位灰度（WhiteIsZero / BlackIsZero）/ RGB / 调色板、SamplesPerPixel 1 或 3、PlanarConfiguration=1、Orientation=1/缺省。16 位、CMYK、tile、alpha/4 sample 以及其它压缩、方向或取样数会被拒绝并保留原文件（宿主照旧拒绝）。
- **其它编解码器：** SVG 由插件自己光栅化；ICO/CUR 会回退到 PNG 压缩条目；AVIF 依赖浏览器解码器。HEIC 能被识别，但 Chromium 没有对应解码器，会原样放行、宿主仍然拒绝。插件不捆绑任何第三方解码库。
- **尺寸：** 转码后的图片最长边默认缩到不超过 4096 px，可在[配置](#配置)里调整；原生放行的文件不做任何缩放。
- **数量：** 一次粘贴或拖入默认最多 8 个文件，可在[配置](#配置)里调整；超过就整批交回原生路径。
- **扁平化：** 转码结果是一帧静态图（默认 WebP），动画、EXIF 元数据和内嵌色彩配置都不会保留。
- **范围：** 只覆盖 `paste` 与 `drop`；文件选择器等其它入口保持原生行为。

## 性能

0.3.1 对热路径做了实测优化，数字来自 `bench/bench.mjs`，同一台机器、Node 24：

| 场景                          | 0.3.0                                           | 0.3.1                                           |
| ----------------------------- | ----------------------------------------------- | ----------------------------------------------- |
| 原生 PNG 直通（20 MiB）       | 3.803–3.929 ms/op；每次全量读取 20,971,520 字节 | 0.0038–0.0063 ms/op；全量读取 0 字节            |
| XPM 解码（512×512，64 色）    | 4.712–4.837 ms/op                               | 3.35–3.95 ms/op（约 -24%，观测区间 -18%～-29%） |
| BMP→PNG 转换（1024×1024）     | 约 3.9–4.0 ms/op                                | 约 3.9–4.0 ms/op，未变                          |
| `decodeBmp`（24/32 位、RLE8） | —                                               | 在运行噪声内不变                                |

`normalize()` 现在先用 `file.slice()` 读至多 1 KiB 头做嗅探；只要嗅探结果是原生格式（PNG/JPEG/WebP/GIF）且声明的 MIME 与之一致，就直接返回、不再把整个文件读进内存。只有需要重新标注类型（声明为空）或真的要转码时才回退到全量 `arrayBuffer()`。`resolveColor()` 复用一个 1×1 画布，XPM 在编码为单字符时用字符码 Map 查表，省掉逐像素 `row.slice()`。BMP 解码与转码路径没有改动。

优化只发生在这段同步的渲染进程代码里：没有新增 worker、没有网络请求，也没有改变插件的处理时机。基准可以用 `npm run bench`（或 `npm run bench -- --quick`）在本机复现；仓库记录的数字是参考值，不是 CI 阈值。

## 兼容性

插件面向现代 Chromium/Electron 提供的渲染进程 API：`File`/`Blob`、`TextDecoder`、`createImageBitmap`、`canvas.toBlob`、`DataTransfer`/`DragEvent`，以及带 `signal` 的 `addEventListener`。在这套基线上，四处缺失做了显式降级，避免某个 API 不存在时插件整体失效或吞掉原生事件：

| 缺失的能力                   | 降级行为                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `AbortController`            | `install()` 改用不带 `signal` 的监听，disposer 用 `removeEventListener` 精确卸载                                                       |
| `canvas.toBlob`              | `encodeCanvas()` 回退到 `toDataURL()`，再把 base64 解码成 `Blob`                                                                       |
| `DataTransfer` / `DragEvent` | `handle()` 在 claim 事件与 `preventDefault()` 之前返回，浏览器原生 paste/drop 路径完全不受影响                                         |
| `[data-composer-card]`       | `handle()` 按事件目标卡片 > 焦点卡片 > 第一张可用卡片挑选目标；一张都没有就直接返回：不 claim、不 `preventDefault()`，原生粘贴保持原样 |

缺少 `slice()`/`size` 的类 `File` 对象无法只读文件头，会退回原有的全量读取路径。CI 在 Node 20、22、24 上运行完整测试套件，并额外跑一个 `bench/bench.mjs --quick` 冒烟任务。测试覆盖无头 DIB、1/4/8/16/24/32 位 BMP、RLE4/RLE8、BITFIELDS、OS/2 core header、基线 TIFF 解码、TIFF/HEIC/AVIF 嗅探、MIME 别名直通、BMP 冒充 PNG、8 文件上限、非图片透传、上面四条降级路径，以及配置页的注册契约与设置行为。逐格式的平台差异与浏览器能力依赖见[格式支持](docs/formats.md)。

## 安全与隐私

- 全部逻辑运行在渲染进程，不发网络请求、不上传、不落盘。
- 没有后台进程、不轮询剪贴板、不修改 DSH 宿主代码。
- 图片字节只从 paste 或 drop 事件读取，本地解码后交回同一窗口。
- 解码器很小，但确实在渲染进程里处理不可信输入。发现崩溃或解析问题请见 [SECURITY.md](SECURITY.md)。

## 多语言

插件为 DSH 界面支持的全部语言提供展示元数据——简体中文、英语、西班牙语、法语、德语、俄语和葡萄牙语。每种语言的 `locale/<语言>.json` 各自携带本地化的标题与简介，并把详情页指向本仓库对应语言的 README，因此插件管理器与插件详情页显示的语言与界面一致。

**简体中文是源语言。** 本 README、`docs/` 下的文档以及 `CONTRIBUTING.md`、`CHANGELOG.md`、`SECURITY.md` 都用中文撰写；其余语言是紧随其后的译文，其中英语版为 `README.en.md` 与 `docs/en/`。译文随代码一起维护，不是运行时机器翻译。测试会检查每个已声明语言都有 locale 文件、详情文档，并且 README 之间互相链接。要修正或新增翻译，见[贡献指南](CONTRIBUTING.md#翻译)。

## 文档

- [实现原理](docs/how-it-works.md) —— 事件流、解码器内部实现、逐函数代码地图。
- [格式支持](docs/formats.md) —— 决策流程、格式矩阵、BMP 变体与新增格式清单。
- [输出格式实测](docs/output-formats.md) —— PNG / JPEG / WebP 的体积与编码耗时，按内容类型分列。
- [常见问题](docs/troubleshooting.md) —— 典型故障与日志查看方法。
- [发版流程](docs/releasing.md) —— 版本策略与维护者发布清单。

## 社区

- [贡献指南](CONTRIBUTING.md) —— 开发环境、测试、代码风格、翻译与格式贡献要求。
- [行为准则](CODE_OF_CONDUCT.md) —— Contributor Covenant 2.1。
- [安全策略](SECURITY.md) —— 私下报告、影响范围与支持版本。
- [更新日志](CHANGELOG.md) 与[发布记录](https://github.com/pengtang1024/dsh-paste-image/releases) —— 改了什么、为什么改。
- [Issues](https://github.com/pengtang1024/dsh-paste-image/issues) —— 缺陷报告与格式需求。

## 许可证

MIT © 2026 pengtang1024，见 [LICENSE](LICENSE)。

## 支持本项目

如果这款插件在日常使用中帮到了你，欢迎到 [dsh-paste-image](https://github.com/pengtang1024/dsh-paste-image) 点个 star ⭐。一个小小的 star，就是对我继续维护它的最大鼓励。
