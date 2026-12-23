# 工作原理

本文自上而下带读 `client.js`。行号引用都指向当前文件；文末的代码地图是一份快速索引。

> 🔍 **导航提示：** 13 个小节按事件生命周期排列；需要按函数定位时直接跳到[代码地图](#代码地图)。

```text
paste / drop (capture phase)
        |
        v
  handle(event, data)
        |  no files, > settings.maxFiles files, or no image candidate -> return, native path
        |  preventDefault() + stopPropagation()
        v
  for each candidate file -> normalize(file)
        |
        | sniff(bytes) -> kind
        | native kind and the declaration agrees -> null (keep the file untouched)
        | declared type is empty      -> retype the File, no re-encode
        v
  toCanvas()
        | XPM                 -> decodeXpm()
        | SVG                 -> loadSvg() + <img> rasterisation
        | BMP / DIB           -> createImageBitmap(), fallback decodeBmp()
        |                        (embedded JPEG/PNG payloads are unwrapped first)
        | ICO / CUR           -> createImageBitmap(), fallback to the largest PNG entry
        | everything else     -> createImageBitmap()
        v
  canvasOf()   longest side clamped to 4096
        v
  encodeCanvas()  canvas.toBlob(profile.mime[, quality])
        v
  new File(name.<ext>, encodedMime(blob.type))
        |
        v
  reroute(files) -> synthetic DragEvent('drop') on [data-composer-card]
```

```mermaid
flowchart LR
  subgraph 捕获与分发
    A["paste / drop"] --> B["handle() 前置校验"]
  end
  subgraph 逐文件处理
    C["sniff() 魔数"] --> D{"原生且声明一致?"}
    D -- 是 --> E["原样放行"]
    D -- 否 --> F["toCanvas() 解码"]
    F --> G["canvasOf() 钳制长边 ≤ 4096"]
    G --> H["encodeCanvas() 按格式编码"]
  end
  B --> C
  E --> I["reroute() 合成 drop"]
  H --> I
```

## 1. 捕获阶段

[`install()`](../client.js#L917-L950) 在 `document` 上挂两个监听器：

```js
document.addEventListener(
  'paste',
  function (event) {
    void handle(event, event.clipboardData)
  },
  true,
)
document.addEventListener(
  'drop',
  function (event) {
    void handle(event, event.dataTransfer)
  },
  true,
)
```

`true` 这个标志就是全部要点：捕获阶段从 `document` 一路向下传到目标，因此插件会在输入框自身的冒泡阶段处理函数之前看到事件。如果插件转换了文件，它就能在输入框读取 `clipboardData` 之前调用 `preventDefault()`。

## 2. 前置校验与分发

[`handle()`](../client.js#L871-L915) 是分发器。它在以下几种情况下提前退出：

- 总开关关闭（`settings.enabled === false`，[第 873 行](../client.js#L873)）：直接返回；监听器不会卸载，保存设置后立即恢复。
- 已设置 `event[REROUTED]`（[第 136 行](../client.js#L136)）；一旦设置，插件立即返回。没有这个标志，插件自己的捕获监听器会再次看到自己派发的合成事件，从而递归。
- 这一批文件数为零，或多于 `settings.maxFiles` 个（默认 8，[`handle()` 第 880 行](../client.js#L880)；配置页可调到 1–8）。这个检查发生在 `preventDefault()` _之前_，所以一次九个图片的批次会整体交给原生路径，而不会被部分转换。
- 没有任何文件是图片候选（[`isImageCandidate()`](../client.js#L832-L837)）：声明类型必须以 `image/` 开头，或者文件名以 [`IMAGE_EXT`](../client.js#L26) 中的某个扩展名结尾。纯文本粘贴永远不匹配，因此永远不会被处理。
- `DataTransfer`/`DragEvent` 构造器缺失（[`canReroute()`](../client.js#L847-L849)）：插件无法把文件回投给输入框，于是直接放手，浏览器原生 paste/drop 路径继续运行，不会出现事件被吞掉却没人接管的情况。
- 找不到真正的输入框卡片（[`composer()`](../client.js#L841-L843) 返回 `null`）：同样直接返回，不 claim、不 `preventDefault()`，浏览器原生粘贴/拖放保持原样。

每个候选文件都在各自的 `try/catch` 里转换；失败时保留原文件（见[第 11 节](#11-失败处理与日志)）。

## 3. 魔数检测

[`sniff()`](../client.js#L188-L222) 读取文件开头的若干字节，返回一个类似 MIME 的字符串；无法识别格式时返回 `null`：

| 签名                                                | 结果           |
| --------------------------------------------------- | -------------- |
| `89 50 4E 47 0D 0A 1A 0A`                           | `image/png`    |
| `FF D8 FF`                                          | `image/jpeg`   |
| 偏移 0 处的 `GIF`                                   | `image/gif`    |
| 偏移 0 处的 `RIFF`，偏移 8 处的 `WEBP`              | `image/webp`   |
| `BM`                                                | `image/bmp`    |
| 偏移 0 处的 `BITMAP*HEADER` 长度，且宽/高/位深合理  | `image/bmp`    |
| `II 2A 00` 或 `MM 00 2A`（小端/大端 TIFF）          | `image/tiff`   |
| 偏移 0 处的 `/* XPM */`，大小写不敏感               | `image/xpm`    |
| 偏移 4 处的 `ftyp`，偏移 8 处为 `avif`/`avis` brand | `image/avif`   |
| 偏移 4 处的 `ftyp`，偏移 8 处为 HEIC/HEIF brand     | `image/heic`   |
| `00 00 01 00`（图标）或 `00 00 02 00`（光标）       | `image/x-icon` |
| 开头为 `<`，且前 1 KiB 内含 `<svg`                  | `image/svg`    |

无文件头的 DIB 那一行，就是 Windows 代码里看到的 `CF_DIB` 形态：一个裸的 `BITMAPINFOHEADER`（或 OS/2 core header），前面没有 14 字节的 `BITMAPFILEHEADER`。[`dibHeaderSize()`](../client.js#L159-L179) 会先用 `BMP_HEADERS` 校验头长度，再校验宽高的符号和位深，通过之后才放行，所以碰巧以 `0x28` 开头的随机二进制文件不会被判定为图片。

这些辅助函数刻意做得很小：[`ascii()`](../client.js#L144-L148) 把一段字节转成字符串供文本签名使用，[`unit32()`](../client.js#L150-L152) 为 DIB 探测按小端读取 `uint32`，其余的则是直接比较。

## 4. 原样透传规则

[`normalize()`](../client.js#L788-L828) 是做出判断的地方。它先只读文件头，再决定要不要碰整个文件：

```js
var declared = aliasMime((file.type || '').toLowerCase())
var head = await readHead(file)
var kind = head ? sniff(head.bytes) : null
// 该格式的转换被关掉：头部已经能定性，直接放行原文件，连整份字节都不读。
if (kind && !conversionAllowed(kind)) return null
// 原生类型且声明一致：本来就要原样放行，读 1KB 头就够了，整个文件不必进内存。
if (head && kind && NATIVE_SET.has(kind) && declared === kind) return null
var bytes
if (head && head.whole) {
  bytes = head.bytes
} else {
  bytes = new Uint8Array(await file.arrayBuffer())
  kind = sniff(bytes)
}
if (kind && !conversionAllowed(kind)) return null
if (kind && NATIVE_SET.has(kind)) {
  if (declared === kind) return null
  if (!declared) {
    return {
      file: new File([bytes], fileName(file, NATIVE_EXT[kind]), { type: kind }),
      from: '(no type)',
      to: kind,
      width: 0,
      height: 0,
    }
  }
}
```

[`readHead()`](../client.js#L781-L786) 通过 `file.slice(0, HEAD_PROBE)` 只取前 `HEAD_PROBE = 1024` 字节（[第 135 行](../client.js#L135)）。声明类型与嗅探结果一致的原生文件在这一步就直接返回 `null`，整个文件不会进内存——20 MiB PNG 直通因此从约 3.8–3.9 ms/op、每次全量读取 20,971,520 字节，降到约 0.0038–0.0063 ms/op、全量读取 0 字节。只有两种情况会继续调用 `file.arrayBuffer()` 读全量：声明类型为空、需要把字节重新包成带嗅探类型的 `File`；或者嗅探结果不是原生格式、必须解码转码。文件本身不足 1 KiB 时，读到的头就是整个文件，后续直接复用；缺少 `slice()`/`size` 的类 `File` 对象会得到 `null`，退回全量读取。

返回 `null` 表示「不转换」；`handle()` 会保留原始的 `File`。这正是真实截图能保持完全相同的字节、元数据与动画的原因：当声明与嗅探结果一致时，PNG、JPEG、WebP 和 GIF 从不会被重新编码。

0.2.0 里有两处新细节：

- **MIME 别名。** [`aliasMime()`](../client.js#L154-L156) 把应用实际发出的各种拼写映射到规范类型——`image/jpg`、`image/pjpeg`、`image/x-png`、`image/x-bmp`、`image/x-ms-bmp`、`image/vnd.microsoft.icon`、`image/x-xpixmap`、`image/xpm`、`image/svg+xml`。没有它，一个完好的 `image/jpg` JPEG 会被白白解码再重新编码。
- **缺失声明。** `type` 为空的 `File` 过去会被原样透传，然后被宿主拒绝，因为白名单跟着标签走。现在会把字节重新包进一个带嗅探类型的 `File`，从而在不重新编码的情况下被接受。

这里的声明类型只有否决权。字节是 JPEG 却声称 `image/png` 的文件通不过 `declared === kind` 检查，于是会被转换成所选输出格式（默认 WebP）。同理，声明为 PNG 的 BMP 也会被转换，因为宿主的白名单和宿主的解码器都跟着标签走。

发生转换时会重建文件名：扩展名随实际编码类型替换（默认 `.png`），因此 `shot.xpm` 变成 `shot.png`，而 `wechat.png`（实际装着 BMP 字节）仍是 `wechat.png`。被重标类型的原生文件则保留自己的扩展名（JPEG 是 `.jpg`，以及 `.webp`、`.gif`）。

## 5. 解码

[`toCanvas()`](../client.js#L743-L772) 选择解码路径：

- `image/xpm` 直接交给 [`decodeXpm()`](../client.js#L269-L315)，因为没有浏览器解码 XPM。
- `image/svg` 交给 [`loadSvg()`](../client.js#L607-L630)，它通过 `<img>` 元素加载标记，并把固有尺寸绘制到 canvas 上。Chromium 没有为 SVG blob 实现 `createImageBitmap()`，所以这是每个 Chromium 构建都能用的唯一路径。
- 其余全部交给 `createImageBitmap(new Blob([bytes], { type }))`，其中 `type` 在已知时是嗅探出的格式，否则是声明类型（别名映射之后），再否则是 `application/octet-stream`。使用嗅探出的格式正是标错类型的 BMP 能正确解码的原因：blob 会按字节被重新标注类型。
- 如果 `createImageBitmap` 拒绝，且嗅探格式是 BMP，插件会先检查有没有**内嵌**的 JPEG 或 PNG 数据（压缩方式 `BI_JPEG`/`BI_PNG`）并解码它；如果没有，就运行 [`decodeBmp()`](../client.js#L478-L577) 作为回退。
- 如果 `createImageBitmap` 拒绝，且嗅探格式是 `image/x-icon`，[`icoPngEntry()`](../client.js#L632-L654) 会从图标目录里挑出最大的 PNG 压缩条目并解码它。仅含 DIB 的图标仍然不支持。
- 其它任何解码错误都会被重新抛出。`handle()` 捕获它，保留原文件并记录原因。

[`canvasOf()`](../client.js#L658-L667) 随后规范化尺寸：`scale = min(1, settings.maxSide / max(width, height))`，其中 `settings.maxSide` 默认 4096（[第 36 行](../client.js#L36)，可调范围 512–8192），宽高取整且不小于 1，然后把源图绘制到缩放后的 canvas 上。小图不缩放，直接通过。

## 6. XPM 解码器

XPM 是 C 源码文本，所以 [`decodeXpm()`](../client.js#L269-L315) 先用 [`xpmStrings()`](../client.js#L226-L234) 提取每个双引号字符串，并对引号、反斜杠、换行和制表符做反转义。开头的 UTF-8 BOM 会先被剥掉。

第一个字符串是头部：`width height ncolors chars-per-pixel`。宽、高和颜色数都必须为正；省略时 `chars-per-pixel` 默认为 1。像素数超过 `MAX_PIXELS` 的头部会在分配任何缓冲区之前被拒绝。

接下来的 `ncolors` 个字符串是调色板。每一行以像素键开头（前 `chars-per-pixel` 个字符）；其余部分被扫描以寻找 `c` 颜色说明。提取器接受一个或两个以空白分隔的 token，这足以覆盖 `#RRGGBB` 和带空格的名称。[`resolveColor()`](../client.js#L249-L267) 随后用 1×1 canvas 解析该值：把字符串赋给 `fillStyle`，再通过 `getImageData()` 读回像素，因此它接受的正好是浏览器 CSS 颜色解析器所接受的内容——`#rgb`、`#rgba`、`#rrggbb`、`#rrggbbaa` 以及单词形式的 CSS 颜色名。不是 CSS 颜色的调色板名，例如两个词的 `light gray`，会被 `fillStyle` 拒绝并变成不透明黑色。字面量 `None` 变成完全透明；其它被拒绝的值会让 `resolveColor()` 返回 `null`，该调色板条目同样回退为不透明黑色。

像素行从 `strings[1 + ncolors]` 开始。每行被切成 `chars-per-pixel` 个块，在调色板里查找，然后写入 `ImageData` 缓冲区。未知的键或过短的行会产生透明像素。

不支持：XPM1/XPM2 头部布局、除 `c` 以外的颜色键（`m`、`g`、`g4`、`s` 会被忽略），以及不是合法 CSS 颜色的调色板颜色名——包括 `light gray` 这类多词名称，它们会输出成黑色。

## 7. BMP / DIB 解码器

BMP 是一个家族而不是一种格式，所以 0.2.0 把工作拆成两部分：[`parseBmp()`](../client.js#L319-L376) 校验头部并计算布局，[`decodeBmp()`](../client.js#L478-L577) 把像素转换成 RGBA。

`parseBmp()` 接受：

- 文件以 `BM` 开头时的 14 字节 `BITMAPFILEHEADER`，否则按**无文件头 DIB** 处理。对 DIB 来说，像素偏移由头部长度、可选的位掩码和调色板大小推导，而不是从第 10 个字节读取。
- 头部长度 `12`（OS/2 `BITMAPCOREHEADER`）、`40`（`BITMAPINFOHEADER`）、`52`（`BITMAPV2INFOHEADER`）、`56`（`BITMAPV3INFOHEADER`）、`64`（OS/2 v2）、`108`（`BITMAPV4HEADER`）和 `124`（`BITMAPV5HEADER`）。
- 位深 1、4、8、16、24 和 32。
- 压缩方式 `0`（`BI_RGB`）、`1`（`BI_RLE8`）、`2`（`BI_RLE4`）、`3`（`BI_BITFIELDS`）和 `6`（`BI_ALPHABITFIELDS`）。
- 16 位和 32 位文件的位掩码：V4/V5 从头里取，否则取 40 字节头之后的 12（或 16）个字节。对 `BI_RGB` 的 16 位文件，掩码为零时回退到标准 RGB555 布局（`0x7C00 / 0x03E0 / 0x001F`）。
- 负的高度（自上而下的位图）；每一处行循环都读取 `topDown ? y : height - 1 - y`，包括 RLE 路径。

`decodeBmp()` 随后转换：

- **索引位深**（`1/4/8`）：调色板由 [`bmpPalette()`](../client.js#L393-L406) 读取，core header 用 3 字节条目，否则用 4 字节 `RGBQUAD` 条目；alpha 字节仅在非零时使用，因为多数调色板 BMP 把它留成 `0`。
- **16 位**：每个通道用 [`maskValue()`](../client.js#L387-L391) 提取并缩放到 0–255。
- **24 位**：BGR 通道，采用标准的 `floor((bpp * width + 31) / 32) * 4` 行跨度。
- **32 位**：`BI_RGB` 复制 `BGRA`；下面的 alpha 启发式规则适用。带掩码的 32 位使用 `r/g/b` 掩码，以及文件声明了 alpha 掩码时的 alpha 掩码。
- **RLE4 / RLE8**：[`decodeRleBmp()`](../client.js#L416-L476) 遍历操作码流——编码行程、带字填充的绝对模式、`delta`、行结束和位图结束——并通过 [`putIndexed()`](../client.js#L408-L414) 写出，使用与未压缩路径相同的自下而上映射。
- **内嵌数据**（`BI_JPEG`/`BI_PNG`）：[`bmpEmbedded()`](../client.js#L579-L593) 提取数据并交给浏览器解码。

两道防护避免畸形文件把渲染进程拖垮：总像素超过 `MAX_PIXELS = 64 Mi pixels` 的图片会在分配内存之前被拒绝，并且每次读行都会在触碰字节之前检查文件长度。

32 位 alpha 启发式规则堵住了一个长期存在的坑：当**每个**像素的第四个字节都是零时，插件把位图当作不透明，而不是导出透明像素；PNG 输出保留透明，JPEG 输出会把透明压成白底。真正带 alpha 的文件（有像素非零）则保留它。

## 8. SVG 与图标回退

[`loadSvg()`](../client.js#L607-L630) 把 blob 按 UTF-8 解码，包进一个 object URL，然后等待 `Image` 加载完成。[`svgSize()`](../client.js#L597-L605) 提供固有尺寸——优先 `<svg width="…" height="…">`，其次 `viewBox`，最后兜底 `300×150`——这样只带 `viewBox` 的 SVG 不会塌成浏览器的默认盒子。object URL 在成功和失败两条路径上都会被撤销。

[`icoPngEntry()`](../client.js#L632-L654) 读取图标目录，筛选出负载嗅探为 PNG 的条目，保留声明面积最大的那个。光标（`type = 2`）和仅含 DIB 的图标返回 `null`；随后原始错误被重新抛出，文件被原样透传。

## 9. 尺寸钳制与图片编码

[`canvasOf()`](../client.js#L658-L667) 接受一个可选的显式尺寸，因为 `ImageBitmap` 暴露 `width`/`height`，而 `HTMLImageElement` 暴露 `naturalWidth`/`naturalHeight`。其余部分与之前的钳制相同。

[`encodeCanvas()`](../client.js#L706-L722) 是统一编码入口：把 `canvas.toBlob()` 包进 Promise，PNG 只传两个参数，JPEG/WebP 才带 `settings.quality`；没有 `toBlob` 时 [`dataUrlBlob()`](../client.js#L694-L702) 用同一个 MIME 和质量调 `toDataURL()`，再把 base64 解码成 `Blob`。实际编码类型由 [`encodedMime()`](../client.js#L738-L741) 读取 `blob.type` 决定，JPEG 白底与回退规则见[第 13 节](#13-设置与配置页)。

## 10. 重路由

[`reroute()`](../client.js#L851-L859) 搭建回到输入框的桥：

```js
var dt = new DataTransfer()
files.forEach(function (file) {
  dt.items.add(file)
})
var event = new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt })
Object.defineProperty(event, REROUTED, { value: true })
target.dispatchEvent(event)
```

[`composer()`](../client.js#L841-L843) 只认真正的合成器卡片：`document.querySelector('[data-composer-card]')` 拿不到就返回 `null`，`handle()` 随即放手，绝不把合成 drop 派发到 `document.body`。派发一个真正的 `drop` 事件意味着插件不需要了解任何私有的输入框 API：它复用与手动拖放相同的附件路径。`REROUTED` 属性被定义为不可枚举，因此不会泄漏到任何检查该事件的地方。

## 11. 失败处理与日志

转换按文件在 `try/catch` 内运行（[`handle()`，第 871–915 行](../client.js#L871-L915)）。成功时插件记录：

```text
[dsh-paste-image] image/xpm -> image/png 1440x900
[dsh-paste-image] (no type) -> image/png
```

左侧是声明类型，`File` 没有类型时是 `(no type)`。失败时它记录：

```text
[dsh-paste-image] keep original (image/bmp): bmp: unsupported bpp 2
```

并把原始的 `File` 推入待发送批次。一个坏文件永远不会阻塞其它文件，合成 drop 仍然会发生——这就是为什么一次失败的转换最终表现为宿主原本的红色报错，而不是静默。两条消息都用 `console.debug`，所以浏览器控制台必须设到 Verbose 级别才能看到。

## 12. 模块注册

该文件是包在 IIFE 里的经典脚本。在底部（[第 964–1346 行](../client.js#L964-L1346)）它把自己注册到 DSH 客户端模块加载器：

```js
window.__ModuleLoader__.load({
  id: 'dsh-paste-image',
  factory: function (require) {
    // react 只在这里取：Node 测试没有 window，就不会走到这；顶层绝不能 require。
    // NS / DICTIONARIES / createPage() 等定义在同一工厂内，此处从略。
    var React = null
    try {
      React = require('react')
    } catch (error) {
      React = null
    }
    var Page = React ? createPage() : null
    var pageRegistered = false

    function debugUnavailable(error) {
      // 失败只留一行 debug：既不刷屏也不静默。
      var msg = error && error.message ? error.message : String(error)
      console.debug('[dsh-paste-image] settings page unavailable: ' + msg)
    }

    function registerSettingsPage(slots, locale, effect) {
      // pageRegistered 保证只注册一次；locale.register 与
      // slots.inject('plugins.row.config', ...) 都尽量走 effect 作用域。
    }

    return {
      // 宿主 facade 服务门：只声明 slots，不声明 locale。
      inject: ['slots'],
      apply: function (ctx) {
        if (!ctx || typeof ctx.effect !== 'function') {
          install()
          return
        }
        // 先挂监听：粘贴/拖放绝不等待可选的配置页服务。
        ctx.effect(install, 'paste-image')
        if (!Page) return
        // slots/locale 的读取分别兜住：宿主 guard 下可能抛错，失败只影响配置页。
        if (hasPageServices(slots, locale)) {
          registerSettingsPage(slots, locale, effect)
        } else if (typeof ctx.inject === 'function') {
          // 服务未就绪：locale 交给 ctx.inject 延迟取，回调到达时再注册；此时粘贴早已可用。
          ctx.inject(['slots', 'locale'], function (scope) {
            registerSettingsPage(resolvedSlots, resolvedLocale, resolvedEffect)
          })
        } else {
          debugUnavailable(new Error('slots/locale service unavailable'))
        }
      },
    }
  },
})
```

返回对象里的 `inject: ['slots']` 是**宿主 facade 服务门**，不是阻碍：宿主 cordis-client-runner 的 guard 白名单不含 `slots`/`locale`/`inject`，不声明时 `apply()` 里读 `ctx.slots` 或 `typeof ctx.inject` 会抛错并被空 catch 吞掉，配置页因此从未注册到 `plugins.row.config`（0.4.1 的回归，0.4.2 修复）。只声明 `slots`、不声明 `locale`，避免 `locale` 偶发缺失时 park 整个包。`ctx.effect(install, 'paste-image')` 仍是 `apply` 的第一步，把 paste/drop 监听绑定到插件的 effect 作用域并命名以便诊断；回退的 `install()` 让模块在没有 effect 作用域的环境里仍然可用。

配置页是纯可选能力：`hasPageServices()` 检查 `Page` 与 `slots`/`locale` 的形状，满足就内联调用 `registerSettingsPage(slots, locale, effect)`——`locale.register(NS, DICTIONARIES)` 与 `slots.inject('plugins.row.config', ...)` → `slots.register(...)`（[第 1266–1280 行](../client.js#L1266-L1280)）；否则用 `ctx.inject(['slots', 'locale'], cb)` 等延迟注入，`pageRegistered` 保证只注册一次。读取服务、注册和注入回调都各自包在 `try/catch` 里，失败统一经 `debugUnavailable()` 输出一行 `console.debug('[dsh-paste-image] settings page unavailable: ...')`（[第 1250–1253 行](../client.js#L1250-L1253)），只影响配置页，绝不影响粘贴。

`factory(require)` 只在工厂内部 `require('react')`，Node 测试没有 `window` 就永远走不到这里，顶层也不会加载 React。Node 测试里没有 `window`，所以整个注册代码块被跳过，文件通过 `module.exports` 导出 [`api`](../client.js#L952-L962) 供测试套件使用。

## 13. 设置与配置页

运行时设置对象在文件顶部：`SETTINGS_KEY` 是 `dsh-paste-image.settings.v1`，`SETTINGS_DEFAULTS` 保持引入配置页之前的行为（启用、最多 8 个文件、长边 4096、输出 WebP、质量 0.92、四种格式全转换、转换日志开），`SETTINGS_RANGES` 把 `maxFiles` 限制在 1–8、`maxSide` 限制在 512–8192、`quality` 限制在 0.1–1（按两位小数取整），`SETTINGS_ENUMS` 只接受 `outputFormat` 的 `png` / `jpeg` / `webp`。对外的入口是 `api.getSettings()`、`api.applySettings(patch)`、`api.resetSettings()` 和 `api.subscribeExternalSettings(listener)`：`applySettings()` 先把布尔开关强制布尔化、把枚举值规整或回默认、把数字按各自精度取整并夹进范围，再写入 `localStorage`；`localStorage` 不存在或抛错时只保留内存副本，粘贴照常工作。`install()` 在 `window` 可用时监听 `storage` 事件，其它标签页改写同一 key 后同步内存副本并通知订阅者，本页之后的粘贴立即使用新值。

三个消费点各管一段：

- [`canvasOf()`](../client.js#L658-L667) 用 `settings.maxSide` 计算缩放比例，只影响转码后的图片。
- [`normalize()`](../client.js#L788-L828) 读到文件头、嗅探出格式后立即用 `conversionAllowed(kind)` 判定；被关掉的格式返回 `null`，原文件原样交给合成器，连整份字节都不再读取。BMP 冒充 PNG 是否转码也走同一判断，所以关掉 BMP 转换后它同样原样放行。需要转码时，它按 `settings.outputFormat` 与 `settings.quality` 选择输出编码。
- [`handle()`](../client.js#L871-L915) 先看 `settings.enabled`，关掉时直接返回；再用 `settings.maxFiles` 决定是否整批交给原生路径；日志由 `settings.logConversions` 控制。

输出编码由 `OUTPUT_FORMATS`（[`client.js:8-12`](../client.js#L8-L12)）定义：`png` → `image/png`（无损，不传质量参数），`jpeg` → `image/jpeg`，`webp` → `image/webp`。JPEG 没有 alpha 通道，所以 `normalize()` 先经 [`flattenOnWhite()`](../client.js#L725-L734) 把画布合成到不透明白底上，透明像素不会变黑；PNG 无损，WebP 保留透明度。随后 [`encodeCanvas()`](../client.js#L706-L722) 调 `canvas.toBlob(callback, mime)`——PNG 只用两个参数，JPEG/WebP 第三个参数传 `quality`；没有 `toBlob` 时 [`dataUrlBlob()`](../client.js#L694-L702) 以相同的 MIME 和质量走 `toDataURL()` 并解码 base64。

最终类型以浏览器实际编码结果为准：[`encodedMime()`](../client.js#L738-L741) 读取 `blob.type`（经 MIME 别名映射），只接受 PNG/JPEG/WebP，识别不了就回退 `image/png`；文件名扩展名同样按实际 MIME 取。因此浏览器不支持所选编码器时，得到的是一个标签与字节一致的图片；以实际 `blob.type` 为准，无法识别时回退 PNG，而不是伪装成 JPEG/WebP 的 PNG 数据。

配置页注册在模块加载器的 factory 里：`slots.inject('settings.section', ...)` 注册设置侧栏主入口，`slots.inject('plugins.row.config', ...)` 保留插件页行配置入口，`NS = 'dsh-paste-image:settings'`。`Page` 在 `view === 'summary'` 时返回一行摘要（含启用状态、输出格式与质量），否则渲染表单：头部是标题、实时摘要与主开关；「输出格式与质量」分组里是 1 个下拉框（PNG / JPEG / WebP）、1 个质量滑杆（0.1–1、步进 0.01，选 PNG 时禁用并显示 `—`）和随格式切换的建议文案；「数量与上限」分组里是 2 个数字输入（文件数 1–8、长边 512–8192，旁边标注可调范围）；「高级设置」默认收起，展开后是 4 个格式转换复选框、日志复选框和长说明；底部是保存、恢复默认与状态标签。表单草稿放在 `React.useState` 里，只有点“保存”才调用 `applySettings()`；“恢复默认”只改草稿，保存后才落盘，误触可以反悔。`ctx.locale.register()` 注册七语字典，样式全部使用 `--dsw-alias-*` 变量。Node 测试没有 `window`，factory 不会执行，因此 `require('react')` 只出现在 factory 内部，不影响顶层加载。

> 📊 **实测数据：** 这些设置对实际体积的影响另见[输出格式实测](output-formats.md)：照片用 JPEG/WebP 约小 82%，UI 截图用 PNG 往往更小。

## 代码地图

| 关注点               | 函数 / 入口             | 位置                                     |
| -------------------- | ----------------------- | ---------------------------------------- |
| 格式签名             | `sniff()`               | [client.js:188](../client.js#L188-L222)  |
| DIB 头部探测         | `dibHeaderSize()`       | [client.js:159](../client.js#L159-L179)  |
| SVG 头部探测         | `looksLikeSvg()`        | [client.js:181](../client.js#L181-L186)  |
| 字节转字符串辅助函数 | `ascii()`               | [client.js:144](../client.js#L144-L148)  |
| MIME 别名表          | `aliasMime()`           | [client.js:154](../client.js#L154-L156)  |
| XPM 字符串提取       | `xpmStrings()`          | [client.js:226](../client.js#L226-L234)  |
| CSS 颜色解析         | `resolveColor()`        | [client.js:249](../client.js#L249-L267)  |
| XPM 解码             | `decodeXpm()`           | [client.js:269](../client.js#L269-L315)  |
| BMP 头部解析         | `parseBmp()`            | [client.js:319](../client.js#L319-L376)  |
| 位掩码通道           | `maskChannel()`         | [client.js:378](../client.js#L378-L385)  |
| 调色板加载           | `bmpPalette()`          | [client.js:393](../client.js#L393-L406)  |
| RLE4 / RLE8 解码     | `decodeRleBmp()`        | [client.js:416](../client.js#L416-L476)  |
| BMP 像素解码         | `decodeBmp()`           | [client.js:478](../client.js#L478-L577)  |
| 内嵌 JPEG/PNG 数据   | `bmpEmbedded()`         | [client.js:579](../client.js#L579-L593)  |
| SVG 尺寸 / 光栅化    | `loadSvg()`             | [client.js:607](../client.js#L607-L630)  |
| 图标内的 PNG 条目    | `icoPngEntry()`         | [client.js:632](../client.js#L632-L654)  |
| 尺寸钳制             | `canvasOf()`            | [client.js:658](../client.js#L658-L667)  |
| 输出编码             | `encodeCanvas()`        | [client.js:706](../client.js#L706-L722)  |
| JPEG 白底            | `flattenOnWhite()`      | [client.js:725](../client.js#L725-L734)  |
| 实际编码类型         | `encodedMime()`         | [client.js:738](../client.js#L738-L741)  |
| 解码路由             | `toCanvas()`            | [client.js:743](../client.js#L743-L772)  |
| 透传 / 转换          | `normalize()`           | [client.js:788](../client.js#L788-L828)  |
| 候选判定             | `isImageCandidate()`    | [client.js:832](../client.js#L832-L837)  |
| 输入框目标           | `composer()`            | [client.js:841](../client.js#L841-L843)  |
| 合成 drop            | `reroute()`             | [client.js:851](../client.js#L851-L859)  |
| 前置校验与分发       | `handle()`              | [client.js:871](../client.js#L871-L915)  |
| 事件监听器           | `install()`             | [client.js:917](../client.js#L917-L950)  |
| 模块入口             | `__ModuleLoader__.load` | [client.js:964](../client.js#L964-L1346) |

## 设计说明

- **字节优先于标签。** MIME 类型由来源应用提供；魔数由图片编码器提供。信任字节是同时处理「不支持但诚实」和「支持但在撒谎」的唯一办法。
- **捕获阶段与同步取消。** 输入框绝不能看到未受支持的原始文件，而 `preventDefault()` 只在事件派发期间有效。
- **以 WebP 作为默认输出。** 它保留透明且体积较小，每个 Chromium 构建都能通过 `canvas.toBlob` 编码它；需要无损可选 PNG，浏览器不支持所选编码器时回退 PNG。
- **用合成 drop 而不是私有 API。** 复用原生 drop 路径，使插件在不触碰 `[data-composer-card]` 的输入框改动下仍然兼容。
- **无宿主进程。** 粘贴是 UI 事件。一个渲染进程监听器就够了；宿主侧的剪贴板守护进程只会多出一个进程、权限和轮询，毫无收益。
- **无第三方解码器。** TIFF 和 HEIC 只检测不解码：内置一个编解码器要么让模块加载器注入的单个脚本膨胀，要么给一个本来完全离线的插件增加运行时拉取。BMP、XPM 和 SVG 覆盖了这个插件为之而写的格式，其余交给浏览器继续覆盖。
