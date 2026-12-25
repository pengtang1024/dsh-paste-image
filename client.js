;(function () {
  'use strict'

  var NATIVE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
  var NATIVE_SET = new Set(NATIVE_TYPES)
  var NATIVE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
  // 转换产出的编码：PNG 不传 quality，JPEG/WebP 按设置的质量编码。
  var OUTPUT_FORMATS = {
    png: { mime: 'image/png', ext: 'png', quality: false },
    jpeg: { mime: 'image/jpeg', ext: 'jpg', quality: true },
    webp: { mime: 'image/webp', ext: 'webp', quality: true },
  }
  var OUTPUT_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
  var MIME_ALIAS = {
    'image/jpg': 'image/jpeg',
    'image/pjpeg': 'image/jpeg',
    'image/x-png': 'image/png',
    'image/x-bmp': 'image/bmp',
    'image/x-ms-bmp': 'image/bmp',
    'image/x-win-bitmap': 'image/bmp',
    'image/vnd.microsoft.icon': 'image/x-icon',
    'image/x-xpixmap': 'image/xpm',
    'image/x-xpm': 'image/xpm',
    'image/svg+xml': 'image/svg',
  }
  var IMAGE_EXT = /\.(png|jpe?g|jfif|gif|webp|bmp|dib|tiff?|xpm|avif|ico|cur|svg|heic|heif)$/i
  var MAX_PIXELS = 64 * 1024 * 1024

  // ---------- 运行时设置 ----------
  // 运行时设置默认值：开启、最多 8 个文件、长边 4096、输出 WebP、质量 0.92、
  // 四种格式全转换、转换日志开。只存在浏览器 localStorage 里（隐私模式或被禁用时退回内存），Host 侧不参与。
  var SETTINGS_KEY = 'dsh-paste-image.settings.v1'
  var SETTINGS_DEFAULTS = {
    enabled: true,
    maxFiles: 8,
    maxSide: 4096,
    outputFormat: 'webp',
    quality: 0.92,
    convertXpm: true,
    convertBmp: true,
    convertSvg: true,
    convertIco: true,
    logConversions: true,
  }
  var SETTINGS_RANGES = { maxFiles: [1, 8], maxSide: [512, 8192], quality: [0.1, 1] }
  var SETTINGS_DECIMALS = { quality: 2 }
  var SETTINGS_FLAGS = ['enabled', 'convertXpm', 'convertBmp', 'convertSvg', 'convertIco', 'logConversions']
  var SETTINGS_ENUMS = { outputFormat: ['png', 'jpeg', 'webp'] }
  // 文件头嗅探出的类型 -> 对应的转换开关；未列出的类型（PNG/JPEG/GIF/WebP/TIFF 等）不受开关约束。
  var CONVERT_FLAGS = {
    'image/xpm': 'convertXpm',
    'image/bmp': 'convertBmp',
    'image/svg': 'convertSvg',
    'image/x-icon': 'convertIco',
  }

  function copySettings(source) {
    var out = {}
    Object.keys(SETTINGS_DEFAULTS).forEach(function (key) {
      out[key] = source && typeof source[key] !== 'undefined' ? source[key] : SETTINGS_DEFAULTS[key]
    })
    return out
  }

  // 布尔值强制布尔化；枚举只认设定值，其余一律回默认；数字先按各自精度取整再夹到区间内，
  // 非数字（NaN/Infinity/对象）保留原值，这样界面里清空输入框不会被当成 0 写进设置。
  function sanitizeSettings(patch, base) {
    var next = copySettings(base)
    if (!patch || typeof patch !== 'object') return next
    SETTINGS_FLAGS.forEach(function (flag) {
      if (typeof patch[flag] !== 'undefined') next[flag] = Boolean(patch[flag])
    })
    Object.keys(SETTINGS_ENUMS).forEach(function (name) {
      if (typeof patch[name] === 'undefined') return
      var value = String(patch[name]).toLowerCase()
      next[name] = SETTINGS_ENUMS[name].indexOf(value) < 0 ? SETTINGS_DEFAULTS[name] : value
    })
    Object.keys(SETTINGS_RANGES).forEach(function (name) {
      if (typeof patch[name] === 'undefined') return
      var value = Number(patch[name])
      if (!Number.isFinite(value)) return
      var range = SETTINGS_RANGES[name]
      var decimals = SETTINGS_DECIMALS[name]
      var rounded = decimals ? Number(value.toFixed(decimals)) : Math.round(value)
      next[name] = Math.min(range[1], Math.max(range[0], rounded))
    })
    return next
  }

  function readStoredSettings() {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return null
      var raw = localStorage.getItem(SETTINGS_KEY)
      return raw ? JSON.parse(raw) : null
    } catch (error) {
      return null
    }
  }

  function writeStoredSettings(value) {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) return false
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(value))
      return true
    } catch (error) {
      return false
    }
  }

  var settings = sanitizeSettings(readStoredSettings(), SETTINGS_DEFAULTS)

  function getSettings() {
    return copySettings(settings)
  }

  function applySettings(patch) {
    settings = sanitizeSettings(patch, settings)
    writeStoredSettings(settings)
    return copySettings(settings)
  }

  function resetSettings() {
    settings = copySettings(SETTINGS_DEFAULTS)
    writeStoredSettings(settings)
    return copySettings(settings)
  }

  // 设置页订阅：storage 事件只在其它标签页写 localStorage 时触发，这里把最新值推给订阅者。
  // 回调异常必须隔离，既不能影响其它订阅者，也不能打断粘贴链路。
  var externalSettingsListeners = []

  function subscribeExternalSettings(listener) {
    if (typeof listener !== 'function') return function () {}
    externalSettingsListeners.push(listener)
    return function () {
      var index = externalSettingsListeners.indexOf(listener)
      if (index >= 0) externalSettingsListeners.splice(index, 1)
    }
  }

  function syncSettingsFromStorage() {
    settings = sanitizeSettings(readStoredSettings(), SETTINGS_DEFAULTS)
    var snapshot = copySettings(settings)
    externalSettingsListeners.slice().forEach(function (listener) {
      try {
        listener(copySettings(snapshot))
      } catch (error) {
        if (typeof console !== 'undefined' && console.debug)
          console.debug(
            '[dsh-paste-image] settings listener failed: ' + (error && error.message ? error.message : String(error)),
          )
      }
    })
  }

  // 用户在配置页关掉某种格式的转换后，该类型的粘贴必须原样交给合成器：返回 null 即“别动这个文件”。
  function conversionAllowed(kind) {
    var flag = CONVERT_FLAGS[kind]
    return !flag || settings[flag] !== false
  }

  // 头探测长度：所有魔数、DIB 头（<=124B）与 SVG 文本探测（1024B）都落在这一段内。
  var HEAD_PROBE = 1024
  var REROUTED = '__dshPasteImageRerouted'
  var HANDLED = '__dshPasteImageHandled'
  var INSTALLED = '__dshPasteImageInstalled'
  var BMP_HEADERS = { 12: true, 40: true, 52: true, 56: true, 64: true, 108: true, 124: true }
  var HEIC_BRANDS = { heic: true, heix: true, heis: true, heim: true, hevc: true, hevx: true, mif1: true, msf1: true }
  var BMP_BPPS = { 1: true, 4: true, 8: true, 16: true, 24: true, 32: true }
  var BMP_COMPRESSION = { 0: true, 1: true, 2: true, 3: true, 4: true, 5: true, 6: true }

  function ascii(bytes, start, len) {
    var out = ''
    for (var i = start; i < start + len && i < bytes.length; i++) out += String.fromCharCode(bytes[i])
    return out
  }

  function unit32(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
  }

  function aliasMime(type) {
    return MIME_ALIAS[type] || type
  }

  // 无文件头的 DIB（BITMAPINFOHEADER 起步，Windows CF_DIB 形状）。
  function dibHeaderSize(bytes) {
    if (bytes.length < 16) return 0
    var size = unit32(bytes, 0)
    if (!BMP_HEADERS[size]) return 0
    if (size === 12) {
      var width = bytes[4] | (bytes[5] << 8)
      var height = bytes[6] | (bytes[7] << 8)
      var planes = bytes[8] | (bytes[9] << 8)
      var bpp = bytes[10] | (bytes[11] << 8)
      return width > 0 && height > 0 && planes === 1 && (bpp === 1 || bpp === 4 || bpp === 8 || bpp === 24) ? size : 0
    }
    if (bytes.length < 20) return 0
    var w = unit32(bytes, 4) | 0
    var h = unit32(bytes, 8) | 0
    var pl = bytes[12] | (bytes[13] << 8)
    var bits = bytes[14] | (bytes[15] << 8)
    var compression = unit32(bytes, 16)
    if (!(w > 0) || h === 0 || pl !== 1 || !BMP_BPPS[bits]) return 0
    if (compression !== 0 && compression !== 1 && compression !== 2 && compression !== 3 && compression !== 6) return 0
    return w * Math.abs(h) > MAX_PIXELS ? 0 : size
  }

  function looksLikeSvg(bytes) {
    var head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, Math.min(bytes.length, 1024)))
    head = head.replace(/^\uFEFF/, '').replace(/^\s+/, '')
    if (head.charAt(0) !== '<') return false
    return /<svg[\s>]/i.test(head)
  }

  function sniff(bytes) {
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    )
      return 'image/png'
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    if (bytes.length >= 6 && ascii(bytes, 0, 3) === 'GIF') return 'image/gif'
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp'
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
    if (
      bytes.length >= 4 &&
      ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) ||
        (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))
    )
      return 'image/tiff'
    if (bytes.length >= 9 && ascii(bytes, 0, 9).toLowerCase() === '/* xpm */') return 'image/xpm'
    if (bytes.length >= 12 && ascii(bytes, 4, 4) === 'ftyp') {
      var brand = ascii(bytes, 8, 4).toLowerCase()
      if (brand === 'avif' || brand === 'avis') return 'image/avif'
      if (HEIC_BRANDS[brand]) return 'image/heic'
    }
    if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 1 || bytes[2] === 2) && bytes[3] === 0)
      return 'image/x-icon'
    if (looksLikeSvg(bytes)) return 'image/svg'
    if (dibHeaderSize(bytes)) return 'image/bmp'
    return null
  }

  // ---------- XPM ----------

  function xpmStrings(text) {
    var out = []
    var re = /"((?:[^"\\]|\\.)*)"/g
    var m
    while ((m = re.exec(text)) !== null) {
      out.push(m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/\\n/g, '\n').replace(/\\t/g, '\t'))
    }
    return out
  }

  // 复用的 1x1 canvas：一张 XPM 动辄几十上百个调色板颜色，逐色新建 canvas 纯属开销。
  var colorCanvas = null

  function colorContext() {
    if (!colorCanvas) {
      colorCanvas = document.createElement('canvas')
      colorCanvas.width = 1
      colorCanvas.height = 1
    }
    return colorCanvas.getContext('2d')
  }

  // 用 canvas 把任意 CSS 颜色解析成 RGBA，顺带支持命名色与 4/8/12 位十六进制。
  function resolveColor(color) {
    if (!color || color === 'None') return [0, 0, 0, 0]
    var ctx = colorContext()
    ctx.clearRect(0, 0, 1, 1)
    ctx.fillStyle = '#000000'
    ctx.fillStyle = color
    var filled = ctx.fillStyle
    if (
      typeof filled === 'string' &&
      filled === '#000000' &&
      color.toLowerCase() !== '#000000' &&
      color.toLowerCase() !== 'black'
    ) {
      return null
    }
    ctx.fillRect(0, 0, 1, 1)
    var d = ctx.getImageData(0, 0, 1, 1).data
    return [d[0], d[1], d[2], d[3]]
  }

  function decodeXpm(text) {
    var strings = xpmStrings(text.replace(/^\uFEFF/, ''))
    if (strings.length < 2) throw new Error('xpm: no strings')
    var head = strings[0].trim().split(/\s+/).map(Number)
    var width = head[0]
    var height = head[1]
    var colors = head[2]
    var cpp = head[3] || 1
    if (!(width > 0 && height > 0 && colors > 0)) throw new Error('xpm: bad header ' + strings[0])
    if (width * height > MAX_PIXELS) throw new Error('xpm: too large')

    var palette = new Map()
    // cpp===1 时按字符码建索引，像素循环里就不用为每个像素 row.slice 出一枚字符串
    // （字符码与单字符 key 一一对应；越界位置两边都取到空 key，语义不变）。
    var codePalette = cpp === 1 ? new Map() : null
    for (var i = 1; i <= colors; i++) {
      var line = strings[i] || ''
      var key = line.slice(0, cpp)
      var rest = line.slice(cpp)
      var m = /\bc\s+([^\s]+(?:\s+[^\s]+)?)/.exec(rest)
      var raw = m ? m[1].trim() : '#000000'
      var color = resolveColor(raw) || [0, 0, 0, 255]
      if (codePalette) codePalette.set(key.charCodeAt(0), color)
      else palette.set(key, color)
    }

    var canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    var ctx = canvas.getContext('2d')
    var image = ctx.createImageData(width, height)
    var data = image.data
    for (var y = 0; y < height; y++) {
      var row = strings[1 + colors + y] || ''
      for (var x = 0; x < width; x++) {
        var rgba = codePalette ? codePalette.get(row.charCodeAt(x)) : palette.get(row.slice(x * cpp, (x + 1) * cpp))
        rgba = rgba || [0, 0, 0, 0]
        var o = (y * width + x) * 4
        data[o] = rgba[0]
        data[o + 1] = rgba[1]
        data[o + 2] = rgba[2]
        data[o + 3] = rgba[3]
      }
    }
    ctx.putImageData(image, 0, 0)
    return canvas
  }

  // ---------- BMP / DIB ----------

  function parseBmp(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    var file = bytes.length >= 18 && dv.getUint16(0, true) === 0x4d42
    var p = file ? 14 : 0
    if (bytes.length < p + 16) throw new Error('bmp: truncated header')
    var headerSize = dv.getUint32(p, true)
    if (!BMP_HEADERS[headerSize]) throw new Error('bmp: unsupported header ' + headerSize)
    var info = {
      headerSize: headerSize,
      width: 0,
      height: 0,
      bpp: 0,
      compression: 0,
      clrUsed: 0,
      imageSize: 0,
      paletteStride: headerSize === 12 ? 3 : 4,
      paletteOffset: p + headerSize,
      masks: null,
      offset: 0,
    }
    if (headerSize === 12) {
      info.width = dv.getUint16(p + 4, true)
      info.height = dv.getInt16(p + 6, true)
      info.bpp = dv.getUint16(p + 10, true)
      if (info.bpp !== 1 && info.bpp !== 4 && info.bpp !== 8 && info.bpp !== 24)
        throw new Error('bmp: core header bpp ' + info.bpp)
    } else {
      info.width = dv.getInt32(p + 4, true)
      info.height = dv.getInt32(p + 8, true)
      info.bpp = dv.getUint16(p + 14, true)
      info.compression = dv.getUint32(p + 16, true)
      info.imageSize = dv.getUint32(p + 20, true)
      info.clrUsed = dv.getUint32(p + 32, true)
      // BI_CMYK and friends (11/12/13) are not decoded; refuse instead of guessing channel order.
      if (!BMP_COMPRESSION[info.compression]) throw new Error('bmp: unsupported compression ' + info.compression)
    }
    if (!(info.width > 0) || info.height === 0) throw new Error('bmp: bad dimensions')
    if (info.width * Math.abs(info.height) > MAX_PIXELS) throw new Error('bmp: too large')
    if (!BMP_BPPS[info.bpp]) throw new Error('bmp: unsupported bpp ' + info.bpp)

    var maskBytes = 0
    if (info.compression === 3 || info.compression === 6) {
      var mo = p + 40
      if (mo + 12 > bytes.length) throw new Error('bmp: truncated masks')
      info.masks = [dv.getUint32(mo, true), dv.getUint32(mo + 4, true), dv.getUint32(mo + 8, true)]
      if (info.compression === 6 && mo + 16 <= bytes.length) info.masks.push(dv.getUint32(mo + 12, true))
      if (headerSize === 40) maskBytes = info.compression === 6 ? 16 : 12
    }

    if (file) {
      info.offset = dv.getUint32(10, true)
    } else {
      var paletteBytes = info.bpp <= 8 ? (info.clrUsed || 1 << info.bpp) * info.paletteStride : 0
      info.offset = p + headerSize + maskBytes + paletteBytes
    }
    if (info.offset > bytes.length) throw new Error('bmp: bad pixel offset')
    return info
  }

  function maskChannel(mask) {
    if (!mask) return null
    var m = mask >>> 0
    var shift = 0
    while (shift < 32 && ((m >>> shift) & 1) === 0) shift++
    if (shift === 32) return null
    return { shift: shift, max: m >>> shift, mask: m }
  }

  function maskValue(value, channel) {
    if (!channel) return 0
    var v = (value & channel.mask) >>> channel.shift
    return channel.max === 255 ? v : Math.round((v * 255) / channel.max)
  }

  function bmpPalette(bytes, info) {
    var palette = new Uint8Array(256 * 4)
    for (var a = 0; a < 256; a++) palette[a * 4 + 3] = 255
    var count = Math.min(info.bpp <= 8 ? info.clrUsed || 1 << info.bpp : 0, 256)
    for (var i = 0; i < count; i++) {
      var po = info.paletteOffset + i * info.paletteStride
      if (po + 3 > bytes.length) break
      palette[i * 4] = bytes[po + 2]
      palette[i * 4 + 1] = bytes[po + 1]
      palette[i * 4 + 2] = bytes[po]
      if (info.paletteStride === 4 && bytes[po + 3]) palette[i * 4 + 3] = bytes[po + 3]
    }
    return palette
  }

  function putIndexed(data, width, x, y, index, palette) {
    var o = (y * width + x) * 4
    data[o] = palette[index * 4]
    data[o + 1] = palette[index * 4 + 1]
    data[o + 2] = palette[index * 4 + 2]
    data[o + 3] = palette[index * 4 + 3]
  }

  function decodeRleBmp(bytes, info, data, width, height, topDown, palette) {
    var rle4 = info.compression === 2
    var x = 0
    var y = 0
    var i = info.offset
    while (i + 1 < bytes.length) {
      var count = bytes[i++]
      var value = bytes[i++]
      if (count > 0) {
        for (var k = 0; k < count; k++) {
          if (x < width && y < height) {
            var idx = rle4 ? (k % 2 === 0 ? value >> 4 : value & 0x0f) : value
            putIndexed(data, width, x, topDown ? y : height - 1 - y, idx, palette)
          }
          x++
        }
      } else if (value === 0) {
        x = 0
        y++
        if (y >= height) break
      } else if (value === 1) {
        break
      } else if (value === 2) {
        if (i + 1 >= bytes.length) break
        x += bytes[i++]
        y += bytes[i++]
        if (y >= height) break
      } else {
        var n = value
        var used = 0
        if (rle4) {
          var pairs = (n + 1) >> 1
          for (var j = 0; j < pairs && i < bytes.length; j++) {
            var b = bytes[i++]
            used++
            if (x < width && y < height) {
              putIndexed(data, width, x, topDown ? y : height - 1 - y, b >> 4, palette)
            }
            x++
            if (j * 2 + 1 < n) {
              if (x < width && y < height) {
                putIndexed(data, width, x, topDown ? y : height - 1 - y, b & 0x0f, palette)
              }
              x++
            }
          }
        } else {
          for (var m = 0; m < n && i < bytes.length; m++) {
            var v = bytes[i++]
            used++
            if (x < width && y < height) {
              putIndexed(data, width, x, topDown ? y : height - 1 - y, v, palette)
            }
            x++
          }
        }
        if (used & 1) i++
      }
      if (y >= height) break
    }
  }

  function decodeBmp(bytes) {
    var info = parseBmp(bytes)
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    var width = info.width
    var topDown = info.height < 0
    var height = topDown ? -info.height : info.height
    var bpp = info.bpp
    if (info.compression === 4 || info.compression === 5) throw new Error('bmp: embedded payload')

    var canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    var ctx = canvas.getContext('2d')
    var image = ctx.createImageData(width, height)
    var data = image.data

    if (info.compression === 1 || info.compression === 2) {
      decodeRleBmp(bytes, info, data, width, height, topDown, bmpPalette(bytes, info))
    } else if (bpp <= 8) {
      var palette = bmpPalette(bytes, info)
      var stride = ((bpp * width + 31) >> 5) << 2
      for (var y = 0; y < height; y++) {
        var srcRow = info.offset + (topDown ? y : height - 1 - y) * stride
        if (srcRow + stride > bytes.length) throw new Error('bmp: truncated pixels')
        for (var x = 0; x < width; x++) {
          var idx
          if (bpp === 8) idx = bytes[srcRow + x]
          else if (bpp === 4) idx = (bytes[srcRow + (x >> 1)] >> (x & 1 ? 0 : 4)) & 0x0f
          else idx = (bytes[srcRow + (x >> 3)] >> (7 - (x & 7))) & 1
          putIndexed(data, width, x, y, idx, palette)
        }
      }
    } else if (bpp === 16) {
      var masks16 = info.masks && info.masks[0] | info.masks[1] | info.masks[2] ? info.masks : [0x7c00, 0x03e0, 0x001f]
      var rc = maskChannel(masks16[0])
      var gc = maskChannel(masks16[1])
      var bc = maskChannel(masks16[2])
      var stride16 = ((16 * width + 31) >> 5) << 2
      for (var y16 = 0; y16 < height; y16++) {
        var row16 = info.offset + (topDown ? y16 : height - 1 - y16) * stride16
        if (row16 + stride16 > bytes.length) throw new Error('bmp: truncated pixels')
        for (var x16 = 0; x16 < width; x16++) {
          var v16 = dv.getUint16(row16 + x16 * 2, true)
          var o16 = (y16 * width + x16) * 4
          data[o16] = maskValue(v16, rc)
          data[o16 + 1] = maskValue(v16, gc)
          data[o16 + 2] = maskValue(v16, bc)
          data[o16 + 3] = 255
        }
      }
    } else if (bpp === 24) {
      var stride24 = ((24 * width + 31) >> 5) << 2
      for (var y24 = 0; y24 < height; y24++) {
        var row24 = info.offset + (topDown ? y24 : height - 1 - y24) * stride24
        if (row24 + stride24 > bytes.length) throw new Error('bmp: truncated pixels')
        for (var x24 = 0; x24 < width; x24++) {
          var s24 = row24 + x24 * 3
          var o24 = (y24 * width + x24) * 4
          data[o24] = bytes[s24 + 2]
          data[o24 + 1] = bytes[s24 + 1]
          data[o24 + 2] = bytes[s24]
          data[o24 + 3] = 255
        }
      }
    } else {
      var masks32 = info.masks && info.masks[0] | info.masks[1] | info.masks[2] ? info.masks : null
      var r32 = masks32 ? maskChannel(masks32[0]) : null
      var g32 = masks32 ? maskChannel(masks32[1]) : null
      var b32 = masks32 ? maskChannel(masks32[2]) : null
      var a32 = masks32 && masks32[3] ? maskChannel(masks32[3]) : null
      var anyAlpha = false
      for (var y32 = 0; y32 < height; y32++) {
        var row32 = info.offset + (topDown ? y32 : height - 1 - y32) * width * 4
        if (row32 + width * 4 > bytes.length) throw new Error('bmp: truncated pixels')
        for (var x32 = 0; x32 < width; x32++) {
          var s32 = row32 + x32 * 4
          var o32 = (y32 * width + x32) * 4
          if (masks32) {
            var v32 = dv.getUint32(s32, true)
            data[o32] = maskValue(v32, r32)
            data[o32 + 1] = maskValue(v32, g32)
            data[o32 + 2] = maskValue(v32, b32)
            data[o32 + 3] = a32 ? maskValue(v32, a32) : 255
          } else {
            var a = bytes[s32 + 3]
            data[o32] = bytes[s32 + 2]
            data[o32 + 1] = bytes[s32 + 1]
            data[o32 + 2] = bytes[s32]
            data[o32 + 3] = a
            if (a) anyAlpha = true
          }
        }
      }
      // 很多编码器把 32 位 BMP 的 alpha 全留成 0；整幅图都没有非零 alpha 时按不透明处理，
      // 否则粘贴出来的 PNG 会整张透明。
      if (!masks32 && !anyAlpha) for (var q = 3; q < data.length; q += 4) data[q] = 255
    }
    ctx.putImageData(image, 0, 0)
    return canvas
  }

  function bmpEmbedded(bytes) {
    var info
    try {
      info = parseBmp(bytes)
    } catch (error) {
      return null
    }
    if (info.compression !== 4 && info.compression !== 5) return null
    var start = info.offset
    var length = info.imageSize || bytes.length - start
    if (start + length > bytes.length) length = bytes.length - start
    var payload = bytes.subarray(start, start + length)
    var kind = sniff(payload)
    return kind === 'image/png' || kind === 'image/jpeg' ? { type: kind, data: payload } : null
  }

  // ---------- TIFF ----------

  // 只解基线 TIFF 的首个 IFD：条带存储、无压缩/LZW/PackBits、8 位灰度/RGB/调色板。
  // 16 位、CMYK/YCbCr、tile、带 alpha、非 1 方向等变体一律抛错，由调用方保留原文件。
  var TIFF_TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8 }

  function tiffEntryValues(view, bytes, entry, little) {
    var size = TIFF_TYPE_SIZES[entry.type]
    if (!size) throw new Error('tiff: unsupported field type ' + entry.type)
    if (!entry.count) throw new Error('tiff: empty field')
    var total = entry.count * size
    var base = entry.at + 8
    if (total > 4) {
      base = view.getUint32(base, little)
      if (base + total > bytes.length) throw new Error('tiff: field out of bounds')
    }
    var out = new Array(entry.count)
    for (var i = 0; i < entry.count; i++) {
      var at = base + i * size
      if (entry.type === 1 || entry.type === 2) out[i] = bytes[at]
      else if (entry.type === 3) out[i] = view.getUint16(at, little)
      else if (entry.type === 4) out[i] = view.getUint32(at, little)
      else out[i] = [view.getUint32(at, little), view.getUint32(at + 4, little)]
    }
    return out
  }

  function tiffScalar(view, bytes, entries, tag, little, fallback) {
    var entry = entries[tag]
    if (!entry) {
      if (typeof fallback === 'number') return fallback
      throw new Error('tiff: missing tag ' + tag)
    }
    var values = tiffEntryValues(view, bytes, entry, little)
    if (values.length !== 1 || typeof values[0] !== 'number') throw new Error('tiff: bad tag ' + tag)
    return values[0]
  }

  function tiffArray(view, bytes, entries, tag, little, fallback) {
    var entry = entries[tag]
    if (!entry) {
      if (fallback) return fallback
      throw new Error('tiff: missing tag ' + tag)
    }
    var values = tiffEntryValues(view, bytes, entry, little)
    for (var i = 0; i < values.length; i++) {
      if (typeof values[i] !== 'number') throw new Error('tiff: bad tag ' + tag)
    }
    return values
  }

  function tiffIfd(view, bytes, little) {
    if (view.getUint16(2, little) !== 42) throw new Error('tiff: bad magic')
    var offset = view.getUint32(4, little)
    if (offset < 8 || offset + 2 > bytes.length) throw new Error('tiff: bad ifd offset')
    var count = view.getUint16(offset, little)
    if (offset + 2 + count * 12 + 4 > bytes.length) throw new Error('tiff: truncated ifd')
    var entries = {}
    for (var i = 0; i < count; i++) {
      var at = offset + 2 + i * 12
      entries[view.getUint16(at, little)] = {
        type: view.getUint16(at + 2, little),
        count: view.getUint32(at + 4, little),
        at: at,
      }
    }
    return entries
  }

  // TIFF LZW：MSB 优先，clear=256、EOI=257，表从 258 起；early change 在
  // nextCode 达到当前位宽上限前一位（(1<<bits)-1）时升宽，与编码端保持同步。
  function tiffLzwDecode(input, expected) {
    var out = new Uint8Array(expected)
    var prefix = new Int32Array(4096)
    var suffix = new Uint8Array(4096)
    var stack = new Uint8Array(4096)
    var i
    for (i = 0; i < 256; i++) {
      prefix[i] = -1
      suffix[i] = i
    }
    var nextCode = 258
    var bits = 9
    var oldCode = -1
    var bitBuf = 0
    var bitCount = 0
    var pos = 0
    var outPos = 0

    function readCode() {
      while (bitCount < bits) {
        if (pos >= input.length) return -1
        bitBuf = ((bitBuf << 8) | input[pos++]) & 0xffffff
        bitCount += 8
      }
      bitCount -= bits
      return (bitBuf >> bitCount) & ((1 << bits) - 1)
    }

    function firstByte(code) {
      if (code < 0 || code >= nextCode) throw new Error('tiff: bad lzw code')
      while (prefix[code] >= 0) code = prefix[code]
      return suffix[code]
    }

    function emitString(code) {
      var len = 0
      var c = code
      while (c >= 0) {
        if (len >= 4096) throw new Error('tiff: bad lzw chain')
        stack[len++] = suffix[c]
        c = prefix[c]
      }
      if (outPos + len > expected) throw new Error('tiff: lzw overflow')
      for (var k = len - 1; k >= 0; k--) out[outPos++] = stack[k]
    }

    function addEntry(prefixCode, byte) {
      if (nextCode >= 4096) return
      prefix[nextCode] = prefixCode
      suffix[nextCode] = byte
      nextCode += 1
      if (bits < 12 && nextCode === (1 << bits) - 1) bits += 1
    }

    while (true) {
      var code = readCode()
      if (code < 0) break
      if (code === 256) {
        nextCode = 258
        bits = 9
        oldCode = -1
        continue
      }
      if (code === 257) break
      if (oldCode < 0) {
        if (code > 255) throw new Error('tiff: bad lzw code')
        if (outPos >= expected) throw new Error('tiff: lzw overflow')
        out[outPos++] = code
        oldCode = code
        continue
      }
      if (code < nextCode) {
        var first = firstByte(code)
        emitString(code)
        addEntry(oldCode, first)
      } else if (code === nextCode) {
        var repeat = firstByte(oldCode)
        emitString(oldCode)
        if (outPos >= expected) throw new Error('tiff: lzw overflow')
        out[outPos++] = repeat
        addEntry(oldCode, repeat)
      } else {
        throw new Error('tiff: bad lzw code')
      }
      oldCode = code
    }
    if (outPos !== expected) throw new Error('tiff: short strip')
    return out
  }

  function tiffPackBitsDecode(input, expected) {
    var out = new Uint8Array(expected)
    var outPos = 0
    var i = 0
    while (i < input.length) {
      var n = input[i++]
      if (n < 128) {
        var count = n + 1
        if (i + count > input.length) throw new Error('tiff: truncated packbits')
        if (outPos + count > expected) throw new Error('tiff: packbits overflow')
        out.set(input.subarray(i, i + count), outPos)
        i += count
        outPos += count
      } else if (n > 128) {
        if (i >= input.length) throw new Error('tiff: truncated packbits')
        var repeat = 257 - n
        if (outPos + repeat > expected) throw new Error('tiff: packbits overflow')
        out.fill(input[i++], outPos, outPos + repeat)
        outPos += repeat
      }
    }
    if (outPos !== expected) throw new Error('tiff: short strip')
    return out
  }

  function decodeTiff(bytes) {
    if (!bytes || bytes.length < 8) throw new Error('tiff: truncated header')
    var little
    if (bytes[0] === 0x49 && bytes[1] === 0x49) little = true
    else if (bytes[0] === 0x4d && bytes[1] === 0x4d) little = false
    else throw new Error('tiff: bad byte order')
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    var entries = tiffIfd(view, bytes, little)

    // tile 存储、附加通道和带方向的变体都不猜布局，直接拒绝。
    if (entries[322] || entries[323] || entries[324] || entries[325]) throw new Error('tiff: tiled layout unsupported')
    if (entries[338]) throw new Error('tiff: extra samples unsupported')

    var width = tiffScalar(view, bytes, entries, 256, little)
    var height = tiffScalar(view, bytes, entries, 257, little)
    if (!(width > 0) || !(height > 0)) throw new Error('tiff: bad dimensions')
    if (width * height > MAX_PIXELS) throw new Error('tiff: too large')

    var samples = tiffScalar(view, bytes, entries, 277, little, 1)
    var photometric = tiffScalar(view, bytes, entries, 262, little)
    if (photometric === 2) {
      if (samples !== 3) throw new Error('tiff: unsupported samples ' + samples)
    } else if (photometric === 0 || photometric === 1 || photometric === 3) {
      if (samples !== 1) throw new Error('tiff: unsupported samples ' + samples)
    } else {
      throw new Error('tiff: unsupported photometric ' + photometric)
    }

    var bits = tiffArray(view, bytes, entries, 258, little, [1])
    if (bits.length !== samples) throw new Error('tiff: bad bits per sample')
    for (var bi = 0; bi < bits.length; bi++) {
      if (bits[bi] !== 8) throw new Error('tiff: unsupported bits per sample ' + bits[bi])
    }
    var compression = tiffScalar(view, bytes, entries, 259, little, 1)
    if (compression !== 1 && compression !== 5 && compression !== 32773)
      throw new Error('tiff: unsupported compression ' + compression)
    if (tiffScalar(view, bytes, entries, 266, little, 1) !== 1) throw new Error('tiff: unsupported fill order')
    if (tiffScalar(view, bytes, entries, 274, little, 1) !== 1) throw new Error('tiff: unsupported orientation')
    if (tiffScalar(view, bytes, entries, 284, little, 1) !== 1)
      throw new Error('tiff: unsupported planar configuration')
    if (tiffScalar(view, bytes, entries, 317, little, 1) !== 1) throw new Error('tiff: unsupported predictor')
    var formats = tiffArray(view, bytes, entries, 339, little, new Array(samples).fill(1))
    if (formats.length !== samples) throw new Error('tiff: bad sample format')
    for (var fi = 0; fi < formats.length; fi++) {
      if (formats[fi] !== 1) throw new Error('tiff: unsupported sample format ' + formats[fi])
    }

    var colorMap = null
    if (photometric === 3) {
      colorMap = tiffArray(view, bytes, entries, 320, little)
      if (colorMap.length < 3 * 256 || typeof colorMap[0] !== 'number') throw new Error('tiff: bad color map')
    }

    var rowsPerStrip = tiffScalar(view, bytes, entries, 278, little, height)
    if (!(rowsPerStrip > 0)) throw new Error('tiff: bad rows per strip')
    if (rowsPerStrip > height) rowsPerStrip = height
    var offsets = tiffArray(view, bytes, entries, 273, little)
    var byteCounts = tiffArray(view, bytes, entries, 279, little)
    var stripCount = Math.ceil(height / rowsPerStrip)
    if (offsets.length !== stripCount || byteCounts.length !== stripCount) throw new Error('tiff: strip count mismatch')

    var rowBytes = width * samples
    var pixels = new Uint8Array(rowBytes * height)
    for (var s = 0; s < stripCount; s++) {
      var stripOffset = offsets[s]
      var stripBytes = byteCounts[s]
      if (stripOffset + stripBytes > bytes.length) throw new Error('tiff: strip out of bounds')
      var rows = Math.min(rowsPerStrip, height - s * rowsPerStrip)
      var expected = rows * rowBytes
      var raw = bytes.subarray(stripOffset, stripOffset + stripBytes)
      var decoded
      if (compression === 1) {
        if (stripBytes < expected) throw new Error('tiff: short strip')
        decoded = raw.subarray(0, expected)
      } else if (compression === 5) {
        decoded = tiffLzwDecode(raw, expected)
      } else {
        decoded = tiffPackBitsDecode(raw, expected)
      }
      pixels.set(decoded, s * rowsPerStrip * rowBytes)
    }

    var canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    var ctx = canvas.getContext('2d')
    var image = ctx.createImageData(width, height)
    var data = image.data
    var total = width * height
    var p
    if (photometric === 2) {
      for (p = 0, bi = 0; p < total; p++, bi += 3) {
        var o = p * 4
        data[o] = pixels[bi]
        data[o + 1] = pixels[bi + 1]
        data[o + 2] = pixels[bi + 2]
        data[o + 3] = 255
      }
    } else if (photometric === 3) {
      for (p = 0; p < total; p++) {
        var idx = pixels[p]
        var po = p * 4
        data[po] = colorMap[idx] >> 8
        data[po + 1] = colorMap[256 + idx] >> 8
        data[po + 2] = colorMap[512 + idx] >> 8
        data[po + 3] = 255
      }
    } else {
      var invert = photometric === 0
      for (p = 0; p < total; p++) {
        var value = pixels[p]
        if (invert) value = 255 - value
        var go = p * 4
        data[go] = value
        data[go + 1] = value
        data[go + 2] = value
        data[go + 3] = 255
      }
    }
    ctx.putImageData(image, 0, 0)
    return canvas
  }

  // ---------- SVG / ICO ----------

  function svgSize(text) {
    var w = /<svg[^>]*\bwidth\s*=\s*["']\s*([\d.]+)/i.exec(text)
    var h = /<svg[^>]*\bheight\s*=\s*["']\s*([\d.]+)/i.exec(text)
    var box = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text)
    return {
      width: w ? Number(w[1]) : box ? Number(box[1]) : 0,
      height: h ? Number(h[1]) : box ? Number(box[2]) : 0,
    }
  }

  function loadSvg(bytes) {
    return new Promise(function (resolve, reject) {
      if (typeof Image === 'undefined') throw new Error('svg: no Image')
      var text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
      var url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }))
      var size = svgSize(text)
      var img = new Image()
      var finish = function (fn, value) {
        URL.revokeObjectURL(url)
        fn(value)
      }
      img.onload = function () {
        finish(resolve, {
          image: img,
          width: img.naturalWidth || size.width || 300,
          height: img.naturalHeight || size.height || 150,
        })
      }
      img.onerror = function () {
        finish(reject, new Error('svg: decode failed'))
      }
      img.src = url
    })
  }

  function icoPngEntry(bytes) {
    if (bytes.length < 6) return null
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (dv.getUint16(0, true) !== 0 || dv.getUint16(2, true) !== 1) return null
    var count = dv.getUint16(4, true)
    var best = null
    var bestArea = -1
    for (var i = 0; i < count; i++) {
      var e = 6 + i * 16
      if (e + 16 > bytes.length) break
      var w = bytes[e] || 256
      var h = bytes[e + 1] || 256
      var size = dv.getUint32(e + 8, true)
      var off = dv.getUint32(e + 12, true)
      if (!size || off + 8 > bytes.length || off + size > bytes.length) continue
      if (sniff(bytes.subarray(off, off + 8)) !== 'image/png') continue
      if (w * h > bestArea) {
        bestArea = w * h
        best = bytes.subarray(off, off + size)
      }
    }
    return best
  }

  // ---------- 规范化 ----------

  function canvasOf(source, width, height) {
    var w = width || source.width || source.naturalWidth || 1
    var h = height || source.height || source.naturalHeight || 1
    var scale = Math.min(1, settings.maxSide / Math.max(w, h))
    var canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height)
    return canvas
  }

  // toDataURL 回退路径不能假设 atob 存在（非渲染进程的 vm/测试环境就没有），所以自带解码。
  // 预建 256 项查表（0 = 非法字符），避免逐字符在 64 字符表里 indexOf。
  var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  var B64_LOOKUP = new Uint8Array(256)
  for (var b64 = 0; b64 < B64_ALPHABET.length; b64++) B64_LOOKUP[B64_ALPHABET.charCodeAt(b64)] = b64 + 1

  function base64Bytes(text) {
    var out = new Uint8Array(((text.length * 3) >> 2) + 3)
    var length = 0
    var buffer = 0
    var bits = 0
    for (var i = 0; i < text.length; i++) {
      var code = text.charCodeAt(i)
      var value = code < 256 ? B64_LOOKUP[code] - 1 : -1
      if (value < 0) continue
      buffer = ((buffer << 6) | value) & 0xffffff
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out[length++] = (buffer >> bits) & 0xff
      }
    }
    return out.subarray(0, length)
  }

  function dataUrlBlob(canvas, mime, quality) {
    if (typeof canvas.toDataURL !== 'function') throw new Error('canvas.toBlob/toDataURL unavailable')
    var url = quality === null ? canvas.toDataURL(mime) : canvas.toDataURL(mime, quality)
    var comma = url.indexOf(',')
    if (comma < 0) throw new Error('canvas.toDataURL failed')
    var meta = url.slice(5, comma)
    if (meta.indexOf('base64') < 0) throw new Error('canvas.toDataURL is not base64')
    return new Blob([base64Bytes(url.slice(comma + 1))], { type: meta.split(';')[0] || 'image/png' })
  }

  // 统一编码入口：按选定 MIME 出 blob，PNG 不传 quality（浏览器不接受这个参数），
  // JPEG/WebP 传 0.1–1 的质量；没有 toBlob 时退回同一 MIME/quality 的 data URL。
  function encodeCanvas(canvas, mime, quality) {
    return new Promise(function (resolve, reject) {
      var done = function (blob) {
        blob ? resolve(blob) : reject(new Error('canvas.toBlob failed'))
      }
      if (typeof canvas.toBlob !== 'function') {
        try {
          resolve(dataUrlBlob(canvas, mime, quality))
        } catch (error) {
          reject(error)
        }
        return
      }
      if (quality === null) canvas.toBlob(done, mime)
      else canvas.toBlob(done, mime, quality)
    })
  }

  // JPEG 没有 alpha 通道：先把画布铺到不透明白底上再编码，透明像素才不会变黑。
  function flattenOnWhite(canvas) {
    var out = document.createElement('canvas')
    out.width = canvas.width
    out.height = canvas.height
    var ctx = out.getContext('2d')
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, out.width, out.height)
    ctx.drawImage(canvas, 0, 0)
    return out
  }

  // 浏览器真正编码出来的类型（blob.type / data URL 的 MIME）才是最终类型：请求的格式不被支持时
  // 以实际类型为准，无法识别时退回 PNG，保证 File 的 type 与扩展名始终自洽、宿主不会拒收。
  function encodedMime(type) {
    var mime = aliasMime(String(type || '').toLowerCase())
    return OUTPUT_EXT[mime] ? mime : 'image/png'
  }

  async function toCanvas(file, bytes, kind) {
    if (kind === 'image/xpm') {
      return canvasOf(decodeXpm(new TextDecoder('utf-8', { fatal: false }).decode(bytes)))
    }
    if (kind === 'image/svg') {
      var svg = await loadSvg(bytes)
      return canvasOf(svg.image, svg.width, svg.height)
    }
    var type = kind || aliasMime((file.type || '').toLowerCase()) || 'application/octet-stream'
    try {
      var bitmap = await createImageBitmap(new Blob([bytes], { type: type }))
      return canvasOf(bitmap)
    } catch (error) {
      if (kind === 'image/tiff') return canvasOf(decodeTiff(bytes))
      if (kind === 'image/bmp') {
        var embedded = bmpEmbedded(bytes)
        if (embedded) {
          var inner = await createImageBitmap(new Blob([embedded.data], { type: embedded.type }))
          return canvasOf(inner)
        }
        return canvasOf(decodeBmp(bytes))
      }
      if (kind === 'image/x-icon') {
        var png = icoPngEntry(bytes)
        if (!png) throw error
        var icon = await createImageBitmap(new Blob([png], { type: 'image/png' }))
        return canvasOf(icon)
      }
      throw error
    }
  }

  function fileName(file, ext) {
    var base = (file.name || 'image').replace(/\.[^.]+$/, '')
    return base + '.' + ext
  }

  // 只读文件头做嗅探。whole 为 true 表示这段头就是整个文件，后续可直接复用，
  // 不必回头再 file.arrayBuffer() 一次。缺少 slice/size 的类 File 对象返回 null，走原全量读取。
  async function readHead(file) {
    if (typeof file.slice !== 'function' || typeof file.size !== 'number') return null
    var bytes = new Uint8Array(await file.slice(0, HEAD_PROBE).arrayBuffer())
    var whole = bytes.length < HEAD_PROBE || file.size <= bytes.length
    return { bytes: bytes, whole: whole }
  }

  async function normalize(file) {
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
    var canvas = await toCanvas(file, bytes, kind)
    // 兜底固定 PNG：settings.outputFormat 经 sanitize 后必为合法枚举，这里只防运行时污染，取最广泛支持的编码。
    var profile = OUTPUT_FORMATS[settings.outputFormat] || OUTPUT_FORMATS.png
    var encoded = profile.mime === 'image/jpeg' ? flattenOnWhite(canvas) : canvas
    var blob = await encodeCanvas(encoded, profile.mime, profile.quality ? settings.quality : null)
    var mime = encodedMime(blob.type)
    return {
      file: new File([blob], fileName(file, OUTPUT_EXT[mime]), { type: mime }),
      from: declared || '(no type)',
      to: mime,
      width: canvas.width,
      height: canvas.height,
    }
  }

  // ---------- 事件桥 ----------

  function isImageCandidate(file) {
    if (!file) return false
    var type = (file.type || '').toLowerCase()
    if (type.indexOf('image/') === 0) return true
    return IMAGE_EXT.test(file.name || '')
  }

  // 只认真正的合成器卡片：拿不到目标就返回 null，调用方必须彻底放手，
  // 绝不能把合成 drop 派发到 body 上——那会吞掉宿主的原生粘贴/拖放。
  // 多会话/分屏下每张卡片各自注册：事件目标所在卡片 > 当前焦点所在卡片 > 第一张可用卡片。
  function composer(event) {
    var cards = []
    var listed = false
    if (typeof document.querySelectorAll === 'function') {
      var found = document.querySelectorAll('[data-composer-card]')
      if (found && found.length) {
        listed = true
        for (var i = 0; i < found.length; i++) {
          var card = found[i]
          if (!card) continue
          if (typeof card.closest === 'function' && card.closest('[inert], [hidden]')) continue
          cards.push(card)
        }
      }
    }
    if (!listed) {
      var single = typeof document.querySelector === 'function' ? document.querySelector('[data-composer-card]') : null
      if (single) cards.push(single)
    }
    if (cards.length === 0) return null
    var target = event && event.target
    var fromTarget = target && typeof target.closest === 'function' ? target.closest('[data-composer-card]') : null
    if (fromTarget && cards.indexOf(fromTarget) >= 0) return fromTarget
    var active = document.activeElement
    var fromFocus = active && typeof active.closest === 'function' ? active.closest('[data-composer-card]') : null
    if (fromFocus && cards.indexOf(fromFocus) >= 0) return fromFocus
    return cards[0]
  }

  // reroute() 依赖 DataTransfer/DragEvent 构造器；缺任何一个就无法把文件送进合成器，
  // 此时必须彻底放手，让浏览器原生 paste/drop 路径继续跑（不 claim、不 preventDefault）。
  function canReroute() {
    return typeof DataTransfer === 'function' && typeof DragEvent === 'function'
  }

  function reroute(files, target) {
    var dt = new DataTransfer()
    files.forEach(function (file) {
      dt.items.add(file)
    })
    var event = new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: dt })
    Object.defineProperty(event, REROUTED, { value: true })
    target.dispatchEvent(event)
  }

  // 混合剪贴板（图片 + 文字）里文件已重投，text/plain 再按原事件目标重放一次，
  // 否则编辑器只收到文件、文字被吞。拖拽没有文本重放语义，不处理。
  function replayText(event, data) {
    if (event.type === 'drop' || data !== event.clipboardData) return
    if (!data || typeof data.getData !== 'function') return
    var text = data.getData('text/plain')
    if (typeof text !== 'string' || text.length === 0) return
    var target = event.target
    if (!target || typeof target.dispatchEvent !== 'function') return
    if (target.isConnected === false) return
    var dt = new DataTransfer()
    dt.setData('text/plain', text)
    var replay = null
    if (typeof ClipboardEvent === 'function') {
      try {
        replay = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
      } catch (error) {
        replay = null
      }
    }
    if (!replay) {
      if (typeof Event !== 'function') throw new Error('no Event constructor')
      replay = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(replay, 'clipboardData', { value: dt })
    }
    Object.defineProperty(replay, REROUTED, { value: true })
    target.dispatchEvent(replay)
  }

  function claim(event) {
    if (event[HANDLED]) return false
    try {
      Object.defineProperty(event, HANDLED, { value: true })
    } catch (error) {
      event[HANDLED] = true
    }
    return true
  }

  async function handle(event, data) {
    // 总开关只停本插件的转换/拦截，不卸载监听：配置页更改后立刻生效，也不影响原生粘贴路径。
    if (!settings.enabled) return
    if (!data || event[REROUTED]) return
    // 构造器或真实合成器卡片缺一不可；缺了就 return，让浏览器原生粘贴路径继续。
    if (!canReroute()) return
    var target = composer(event)
    if (!target) return
    var files = Array.prototype.slice.call(data.files || [])
    if (files.length === 0 || files.length > settings.maxFiles) return
    if (!files.some(isImageCandidate)) return
    if (!claim(event)) return
    event.preventDefault()
    event.stopPropagation()
    var out = []
    for (var i = 0; i < files.length; i++) {
      var file = files[i]
      if (!isImageCandidate(file)) {
        out.push(file)
        continue
      }
      try {
        var converted = await normalize(file)
        out.push(converted ? converted.file : file)
        if (converted && settings.logConversions)
          console.debug(
            '[dsh-paste-image] ' +
              converted.from +
              ' -> ' +
              converted.to +
              (converted.width ? ' ' + converted.width + 'x' + converted.height : ''),
          )
      } catch (error) {
        out.push(file)
        if (settings.logConversions)
          console.debug(
            '[dsh-paste-image] keep original (' +
              (file.type || 'no type') +
              '): ' +
              (error && error.message ? error.message : String(error)),
          )
      }
    }
    reroute(out, target)
    try {
      replayText(event, data)
    } catch (error) {
      if (settings.logConversions && typeof console !== 'undefined' && console.debug)
        console.debug(
          '[dsh-paste-image] text replay failed: ' + (error && error.message ? error.message : String(error)),
        )
    }
  }

  function install() {
    if (typeof document === 'undefined') return function () {}
    var record = document[INSTALLED]
    if (!record) {
      var onPaste = function (event) {
        void handle(event, event.clipboardData)
      }
      var onDrop = function (event) {
        void handle(event, event.dataTransfer)
      }
      // 现代 Chromium/Electron 走 AbortController；缺失时退回 removeEventListener，
      // 两种方式都保留 handler 引用，保证同一 record 能被准确卸载。
      var controller = typeof AbortController === 'function' ? new AbortController() : null
      var options = controller ? { capture: true, signal: controller.signal } : { capture: true }
      document.addEventListener('paste', onPaste, options)
      document.addEventListener('drop', onDrop, options)
      // 其它标签页改写设置时同步内存副本：本页之后的粘贴立即用新值，无需刷新。
      // 没有 window（Node 测试）或没有事件 API 时跳过，不影响粘贴链路。
      var onStorage = null
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        onStorage = function (event) {
          if (!event || event.key !== SETTINGS_KEY) return
          syncSettingsFromStorage()
        }
        window.addEventListener('storage', onStorage)
      }
      record = {
        refs: 0,
        release: function () {
          record.refs -= 1
          if (record.refs > 0) return
          if (controller) controller.abort()
          else {
            document.removeEventListener('paste', onPaste, true)
            document.removeEventListener('drop', onDrop, true)
          }
          if (onStorage && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('storage', onStorage)
          }
          delete document[INSTALLED]
        },
      }
      Object.defineProperty(document, INSTALLED, { value: record, configurable: true })
    }
    record.refs += 1
    return record.release
  }

  var api = {
    sniff: sniff,
    decodeXpm: decodeXpm,
    decodeBmp: decodeBmp,
    decodeTiff: decodeTiff,
    normalize: normalize,
    isImageCandidate: isImageCandidate,
    install: install,
    getSettings: getSettings,
    applySettings: applySettings,
    resetSettings: resetSettings,
    subscribeExternalSettings: subscribeExternalSettings,
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: 'dsh-paste-image',
      factory: function (require) {
        // react 只在这里取：Node vm 测试没有 window，也就不会走到这；顶层绝不能 require。
        var React = null
        try {
          React = require('react')
        } catch (error) {
          React = null
        }

        var NS = 'dsh-paste-image:settings'
        var SECTION_ID = 'dsh-paste-image#paste-image'
        var SECTION_ORDER = 27
        var REPO_URL = 'https://github.com/pengtang1024/dsh-paste-image'
        var DICTIONARIES = {
          zh: {
            'section.title': '粘贴任意图片',
            summary: '图片粘贴转换',
            summaryEnabled: '已启用',
            summaryDisabled: '已停用',
            groupLimits: '数量与上限',
            groupAdvanced: '高级设置',
            groupOutput: '输出格式与质量',
            groupConvert: '格式转换',
            groupSystem: '系统',
            enabled: '启用插件',
            maxFiles: '单次最大文件数',
            maxSide: '长边上限 (px)',
            outputFormat: '输出格式',
            quality: '质量',
            qualityHint: '数值越高，画质越好，文件也越大。',
            moreHints: '详情',
            lessHints: '收起',
            formatHint:
              '照片用 JPEG/WebP 通常比 PNG 小约 80%；截图与像素画多用 PNG 更小；需透明选 PNG 或 WebP。实测见 docs/output-formats.md。',
            convertXpm: '转换 XPM',
            convertBmp: '转换 BMP / DIB',
            convertSvg: '转换 SVG',
            convertIco: '转换 ICO / CUR',
            logConversions: '控制台转换日志',
            reset: '恢复默认',
            resetConfirm: '再次点击确认',
            saved: '已保存',
            saveFailed: '保存失败',
            note: '更改即时生效，仅保存在此浏览器。',
            starPrompt: '如果这款插件帮到了你，欢迎到 GitHub 点个 star ⭐',
            starLink: '去 dsh-paste-image 点个 star',
            formatPngHint: '无损，适合截图、像素画和需要透明的图；照片通常比 JPEG/WebP 大。',
            formatJpegHint: '有损但体积小，照片首选；不支持透明。',
            formatWebpHint: '体积与透明兼顾，照片和截图都合适；默认推荐。',
            resetDone: '已恢复默认值',
            customized: '已自定义',
            lossless: '无损',
            pngLossless: '无损格式，无需设置质量。',
          },
          en: {
            'section.title': 'Paste any image',
            summary: 'Image paste conversion',
            summaryEnabled: 'enabled',
            summaryDisabled: 'disabled',
            groupLimits: 'Count & limits',
            groupAdvanced: 'Advanced',
            groupOutput: 'Output format & quality',
            groupConvert: 'Format conversion',
            groupSystem: 'System',
            enabled: 'Enable plugin',
            maxFiles: 'Max files per paste',
            maxSide: 'Long-edge limit (px)',
            outputFormat: 'Output format',
            quality: 'Quality',
            qualityHint: 'Higher values improve quality and increase file size.',
            moreHints: 'Details',
            lessHints: 'Less',
            formatHint:
              'Photos: JPEG/WebP are ~80% smaller than PNG; screenshots and pixel art are often smaller as PNG; use PNG or WebP for transparency. Measurements: docs/output-formats.md.',
            convertXpm: 'Convert XPM',
            convertBmp: 'Convert BMP / DIB',
            convertSvg: 'Convert SVG',
            convertIco: 'Convert ICO / CUR',
            logConversions: 'Log conversions to console',
            reset: 'Restore defaults',
            resetConfirm: 'Click again to confirm',
            saved: 'Saved',
            saveFailed: 'Save failed',
            note: 'Changes apply immediately and are stored in this browser only.',
            starPrompt: 'If this plugin has been useful, give it a star on GitHub ⭐',
            starLink: 'Star dsh-paste-image on GitHub',
            formatPngHint:
              'Lossless; best for screenshots, pixel art and transparency. Photos are usually larger than JPEG/WebP.',
            formatJpegHint: 'Lossy but small; best for photos. No transparency.',
            formatWebpHint: 'Small files with transparency; good for photos and screenshots. Recommended default.',
            resetDone: 'Defaults restored',
            customized: 'Customized',
            lossless: 'Lossless',
            pngLossless: 'Lossless format — no quality to set.',
          },
          es: {
            'section.title': 'Pega cualquier imagen',
            summary: 'Conversión de imágenes pegadas',
            summaryEnabled: 'activado',
            summaryDisabled: 'desactivado',
            groupLimits: 'Cantidad y límites',
            groupAdvanced: 'Avanzado',
            groupOutput: 'Formato y calidad de salida',
            groupConvert: 'Conversión de formato',
            groupSystem: 'Sistema',
            enabled: 'Activar el complemento',
            maxFiles: 'Máximo de archivos por pegado',
            maxSide: 'Límite del lado largo (px)',
            outputFormat: 'Formato de salida',
            quality: 'Calidad',
            qualityHint: 'Cuanto mayor sea el valor, mejor será la calidad y mayor el archivo.',
            moreHints: 'Detalles',
            lessHints: 'Ocultar',
            formatHint:
              'Las fotos suelen ser ~80 % más pequeñas en JPEG/WebP que en PNG; las capturas y el arte de píxeles suelen ser más pequeños en PNG; para transparencia usa PNG o WebP. Mediciones: docs/output-formats.md.',
            convertXpm: 'Convertir XPM',
            convertBmp: 'Convertir BMP / DIB',
            convertSvg: 'Convertir SVG',
            convertIco: 'Convertir ICO / CUR',
            logConversions: 'Registrar conversiones en la consola',
            reset: 'Restablecer valores',
            resetConfirm: 'Haz clic de nuevo para confirmar',
            saved: 'Guardado',
            saveFailed: 'Error al guardar',
            note: 'Los cambios se aplican al instante y solo se guardan en este navegador.',
            starPrompt: 'Si este complemento te ha resultado útil, dale una estrella en GitHub ⭐',
            starLink: 'Pon una estrella a dsh-paste-image',
            formatPngHint:
              'Sin pérdida; ideal para capturas, pixel art y transparencia. Las fotos suelen pesar más que en JPEG/WebP.',
            formatJpegHint: 'Con pérdida pero ligero; ideal para fotos. Sin transparencia.',
            formatWebpHint: 'Ligero y con transparencia; adecuado para fotos y capturas. Opción recomendada.',
            resetDone: 'Valores predeterminados restaurados',
            customized: 'Personalizado',
            lossless: 'Sin pérdida',
            pngLossless: 'Formato sin pérdida: no hay calidad que ajustar.',
          },
          fr: {
            'section.title': "Coller n'importe quelle image",
            summary: 'Conversion des images collées',
            summaryEnabled: 'activé',
            summaryDisabled: 'désactivé',
            groupLimits: 'Nombre et limites',
            groupAdvanced: 'Avancé',
            groupOutput: 'Format et qualité de sortie',
            groupConvert: 'Conversion de format',
            groupSystem: 'Système',
            enabled: 'Activer le plugin',
            maxFiles: 'Nombre max. de fichiers par collage',
            maxSide: 'Limite du grand côté (px)',
            outputFormat: 'Format de sortie',
            quality: 'Qualité',
            qualityHint: 'Plus la valeur est élevée, meilleure est la qualité et plus le fichier est volumineux.',
            moreHints: 'Détails',
            lessHints: 'Réduire',
            formatHint:
              'Les photos sont généralement ~80 % plus petites en JPEG/WebP qu’en PNG ; les captures et le pixel art sont souvent plus petits en PNG ; pour la transparence, utilisez PNG ou WebP. Mesures : docs/output-formats.md.',
            convertXpm: 'Convertir XPM',
            convertBmp: 'Convertir BMP / DIB',
            convertSvg: 'Convertir SVG',
            convertIco: 'Convertir ICO / CUR',
            logConversions: 'Journaliser les conversions dans la console',
            reset: 'Rétablir les valeurs par défaut',
            resetConfirm: 'Cliquez à nouveau pour confirmer',
            saved: 'Enregistré',
            saveFailed: 'Échec de l’enregistrement',
            note: 'Les modifications s’appliquent immédiatement et sont enregistrées uniquement dans ce navigateur.',
            starPrompt: 'Si ce plugin vous a été utile, attribuez-lui une étoile sur GitHub ⭐',
            starLink: 'Étoiler dsh-paste-image sur GitHub',
            formatPngHint:
              'Sans perte ; idéal pour les captures, le pixel art et la transparence. Les photos sont souvent plus lourdes qu’en JPEG/WebP.',
            formatJpegHint: 'Avec perte mais léger ; idéal pour les photos. Pas de transparence.',
            formatWebpHint: 'Léger avec transparence ; adapté aux photos et aux captures. Choix recommandé.',
            resetDone: 'Valeurs par défaut rétablies',
            customized: 'Personnalisé',
            lossless: 'Sans perte',
            pngLossless: 'Format sans perte : aucune qualité à régler.',
          },
          de: {
            'section.title': 'Beliebiges Bild einfügen',
            summary: 'Konvertierung eingefügter Bilder',
            summaryEnabled: 'aktiviert',
            summaryDisabled: 'deaktiviert',
            groupLimits: 'Anzahl & Grenzen',
            groupAdvanced: 'Erweitert',
            groupOutput: 'Ausgabeformat & -qualität',
            groupConvert: 'Formatkonvertierung',
            groupSystem: 'System',
            enabled: 'Plugin aktivieren',
            maxFiles: 'Max. Dateien pro Einfügen',
            maxSide: 'Grenze der langen Kante (px)',
            outputFormat: 'Ausgabeformat',
            quality: 'Qualität',
            qualityHint: 'Höhere Werte verbessern die Qualität und vergrößern die Datei.',
            moreHints: 'Details',
            lessHints: 'Weniger',
            formatHint:
              'Fotos sind in JPEG/WebP meist ~80 % kleiner als in PNG; Screenshots und Pixelart sind oft als PNG kleiner; für Transparenz PNG oder WebP verwenden. Messwerte: docs/output-formats.md.',
            convertXpm: 'XPM konvertieren',
            convertBmp: 'BMP / DIB konvertieren',
            convertSvg: 'SVG konvertieren',
            convertIco: 'ICO / CUR konvertieren',
            logConversions: 'Konvertierungen in der Konsole protokollieren',
            reset: 'Standardwerte wiederherstellen',
            resetConfirm: 'Zum Bestätigen erneut klicken',
            saved: 'Gespeichert',
            saveFailed: 'Speichern fehlgeschlagen',
            note: 'Änderungen gelten sofort und werden nur in diesem Browser gespeichert.',
            starPrompt: 'Wenn dieses Plugin hilfreich war, gib ihm auf GitHub einen Stern ⭐',
            starLink: 'dsh-paste-image auf GitHub mit Stern markieren',
            formatPngHint:
              'Verlustfrei; ideal für Screenshots, Pixelart und Transparenz. Fotos sind meist größer als bei JPEG/WebP.',
            formatJpegHint: 'Verlustbehaftet, aber klein; erste Wahl für Fotos. Keine Transparenz.',
            formatWebpHint: 'Klein und transparent; gut für Fotos und Screenshots. Empfohlener Standard.',
            resetDone: 'Standardwerte wiederhergestellt',
            customized: 'Angepasst',
            lossless: 'Verlustfrei',
            pngLossless: 'Verlustfreies Format – keine Qualitätseinstellung nötig.',
          },
          ru: {
            'section.title': 'Вставка любого изображения',
            summary: 'Преобразование вставляемых изображений',
            summaryEnabled: 'включено',
            summaryDisabled: 'отключено',
            groupLimits: 'Количество и лимиты',
            groupAdvanced: 'Дополнительно',
            groupOutput: 'Формат и качество вывода',
            groupConvert: 'Преобразование формата',
            groupSystem: 'Система',
            enabled: 'Включить плагин',
            maxFiles: 'Макс. файлов за одну вставку',
            maxSide: 'Предел длинной стороны (px)',
            outputFormat: 'Формат вывода',
            quality: 'Качество',
            qualityHint: 'Чем выше значение, тем лучше качество и больше размер файла.',
            moreHints: 'Подробнее',
            lessHints: 'Свернуть',
            formatHint:
              'Фотографии в JPEG/WebP обычно примерно на 80 % меньше, чем в PNG; скриншоты и пиксель-арт часто меньше в PNG; для прозрачности используйте PNG или WebP. Замеры: docs/output-formats.md.',
            convertXpm: 'Преобразовать XPM',
            convertBmp: 'Преобразовать BMP / DIB',
            convertSvg: 'Преобразовать SVG',
            convertIco: 'Преобразовать ICO / CUR',
            logConversions: 'Логировать преобразования в консоли',
            reset: 'Восстановить значения по умолчанию',
            resetConfirm: 'Нажмите ещё раз для подтверждения',
            saved: 'Сохранено',
            saveFailed: 'Не удалось сохранить',
            note: 'Изменения вступают в силу сразу и сохраняются только в этом браузере.',
            starPrompt: 'Если плагин оказался полезным, поставьте ему звезду на GitHub ⭐',
            starLink: 'Поставить звезду dsh-paste-image на GitHub',
            formatPngHint:
              'Без потерь; лучше всего для скриншотов, пиксель-арта и прозрачности. Фото обычно тяжелее, чем в JPEG/WebP.',
            formatJpegHint: 'С потерями, но компактно; лучший выбор для фото. Без прозрачности.',
            formatWebpHint: 'Компактно и с прозрачностью; подходит для фото и скриншотов. Рекомендуется по умолчанию.',
            resetDone: 'Значения по умолчанию восстановлены',
            customized: 'Изменено',
            lossless: 'Без потерь',
            pngLossless: 'Формат без потерь — качество настраивать не нужно.',
          },
          pt: {
            'section.title': 'Colar qualquer imagem',
            summary: 'Conversão de imagens coladas',
            summaryEnabled: 'ativado',
            summaryDisabled: 'desativado',
            groupLimits: 'Quantidade e limites',
            groupAdvanced: 'Avançado',
            groupOutput: 'Formato e qualidade de saída',
            groupConvert: 'Conversão de formato',
            groupSystem: 'Sistema',
            enabled: 'Ativar o plugin',
            maxFiles: 'Máx. de arquivos por colagem',
            maxSide: 'Limite do lado maior (px)',
            outputFormat: 'Formato de saída',
            quality: 'Qualidade',
            qualityHint: 'Valores mais altos melhoram a qualidade e aumentam o tamanho do arquivo.',
            moreHints: 'Detalhes',
            lessHints: 'Ocultar',
            formatHint:
              'Fotos em JPEG/WebP costumam ser ~80 % menores que em PNG; capturas e pixel art costumam ser menores em PNG; para transparência, use PNG ou WebP. Medições: docs/output-formats.md.',
            convertXpm: 'Converter XPM',
            convertBmp: 'Converter BMP / DIB',
            convertSvg: 'Converter SVG',
            convertIco: 'Converter ICO / CUR',
            logConversions: 'Registrar conversões no console',
            reset: 'Restaurar padrões',
            resetConfirm: 'Clique novamente para confirmar',
            saved: 'Salvo',
            saveFailed: 'Falha ao salvar',
            note: 'As alterações entram em vigor na hora e ficam salvas apenas neste navegador.',
            starPrompt: 'Se este plugin foi útil, dê uma estrela no GitHub ⭐',
            starLink: 'Dar uma estrela ao dsh-paste-image no GitHub',
            formatPngHint:
              'Sem perdas; ideal para capturas, pixel art e transparência. Fotos costumam ficar maiores que em JPEG/WebP.',
            formatJpegHint: 'Com perdas, mas leve; ideal para fotos. Sem transparência.',
            formatWebpHint: 'Leve e com transparência; bom para fotos e capturas. Opção recomendada.',
            resetDone: 'Padrões restaurados',
            customized: 'Personalizado',
            lossless: 'Sem perdas',
            pngLossless: 'Formato sem perdas — não há qualidade a ajustar.',
          },
        }

        function createPage() {
          // 所有取色与圆角都走 DSH 令牌，不硬编码颜色、不引入依赖。
          var STYLE_TEXT = [
            '.dsh-pi-page{display:flex;flex-direction:column;box-sizing:border-box;width:100%;padding:16px 18px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
            '.dsh-pi-header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding-bottom:10px}',
            '.dsh-pi-header-text{display:flex;flex-direction:column;gap:2px;min-width:0}',
            '.dsh-pi-title{font-size:15px;font-weight:600;line-height:22px}',
            '.dsh-pi-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums}',
            '.dsh-pi-summary{color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}',
            '.dsh-pi-switch{position:relative;display:inline-flex;align-items:center;gap:8px;flex-shrink:0;cursor:pointer;user-select:none;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
            '.dsh-pi-switch-input{position:absolute;width:1px;height:1px;margin:0;opacity:0;pointer-events:none}',
            '.dsh-pi-track{position:relative;display:inline-flex;align-items:center;width:34px;height:20px;flex-shrink:0;border-radius:999px;background:var(--dsw-alias-border-l2);transition:background 160ms ease}',
            '.dsh-pi-thumb{position:absolute;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-layer-1);transition:transform 160ms ease}',
            '.dsh-pi-switch-input:checked+.dsh-pi-track{background:var(--dsw-alias-brand-primary)}',
            '.dsh-pi-switch-input:checked+.dsh-pi-track .dsh-pi-thumb{transform:translateX(14px)}',
            '.dsh-pi-switch-input:focus-visible+.dsh-pi-track{box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1),0 0 0 4px var(--dsw-alias-brand-primary)}',
            '.dsh-pi-section{display:flex;flex-direction:column;gap:8px;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1)}',
            '.dsh-pi-section-title{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:600;line-height:16px;letter-spacing:.06em;text-transform:uppercase}',
            '.dsh-pi-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;min-height:28px}',
            '.dsh-pi-label{flex-shrink:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}',
            '.dsh-pi-control{display:inline-flex;align-items:center;gap:8px;margin-left:auto}',
            '.dsh-pi-tip{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
            '.dsh-pi-hint{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}',
            '.dsh-pi-control>.dsh-pi-hint{min-width:56px}',
            '.dsh-pi-seg{display:inline-flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2)}',
            '.dsh-pi-seg-opt{appearance:none;border:none;padding:4px 16px;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;transition:background 140ms ease,color 140ms ease}',
            '.dsh-pi-seg-opt:hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-primary)}',
            '.dsh-pi-seg-opt[aria-checked="true"]{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}',
            '.dsh-pi-seg-opt[aria-checked="true"]:hover{background:var(--dsw-alias-button-primary-hover);color:var(--dsw-alias-label-primary-foreground)}',
            '.dsh-pi-seg-opt:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
            '.dsh-pi-range{width:160px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
            '.dsh-pi-readout{min-width:36px;text-align:right;color:var(--dsw-alias-label-secondary);font-size:12px;font-variant-numeric:tabular-nums}',
            '.dsh-pi-input{box-sizing:border-box;padding:5px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:18px;outline:none;transition:border-color 140ms ease,box-shadow 140ms ease}',
            '.dsh-pi-input:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
            '.dsh-pi-number{width:88px;text-align:right;font-variant-numeric:tabular-nums;appearance:textfield;-moz-appearance:textfield}',
            '.dsh-pi-number::-webkit-inner-spin-button,.dsh-pi-number::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}',
            '.dsh-pi-adv{padding-top:4px;border-top:1px solid var(--dsw-alias-border-l1)}',
            '.dsh-pi-adv-toggle{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;box-sizing:border-box;padding:8px 4px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer;transition:background 140ms ease}',
            '.dsh-pi-adv-toggle:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}',
            '.dsh-pi-adv-toggle:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
            '.dsh-pi-adv-title{display:inline-flex;align-items:center;gap:8px;font-weight:600}',
            '.dsh-pi-badge{display:inline-flex;align-items:center;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:14px;font-weight:500}',
            '.dsh-pi-adv-more{display:inline-flex;align-items:center;gap:6px;font-size:11px}',
            '.dsh-pi-adv-more::after{content:"";width:5px;height:5px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:translateY(-1px) rotate(45deg);transition:transform 160ms ease}',
            '.dsh-pi-adv-toggle[aria-expanded="true"] .dsh-pi-adv-more::after{transform:translateY(1px) rotate(-135deg)}',
            '.dsh-pi-adv-body{display:flex;flex-direction:column;gap:6px;padding:2px 4px 6px}',
            '.dsh-pi-subhead{padding-top:4px;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;font-weight:600;letter-spacing:.04em}',
            '.dsh-pi-checks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 12px}',
            '.dsh-pi-check-row{position:relative;display:flex;align-items:center;gap:7px;min-width:0;cursor:pointer;font-size:12px;line-height:18px}',
            '.dsh-pi-check-input{position:absolute;width:1px;height:1px;margin:0;opacity:0;pointer-events:none}',
            '.dsh-pi-check-box{display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;flex-shrink:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-1);transition:background 120ms ease,border-color 120ms ease}',
            '.dsh-pi-check-box::after{content:"";width:4px;height:8px;border-right:1.5px solid var(--dsw-alias-label-primary-foreground);border-bottom:1.5px solid var(--dsw-alias-label-primary-foreground);opacity:0;transform:translateY(-1px) rotate(40deg);transition:opacity 120ms ease}',
            '.dsh-pi-check-input:checked+.dsh-pi-check-box{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
            '.dsh-pi-check-input:checked+.dsh-pi-check-box::after{opacity:1}',
            '.dsh-pi-check-input:focus-visible+.dsh-pi-check-box{box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
            '.dsh-pi-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1)}',
            '.dsh-pi-footer-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}',
            '.dsh-pi-footer-note.is-ok{color:var(--dsw-alias-state-success-primary)}',
            '.dsh-pi-footer-note.is-error{color:var(--dsw-alias-state-error-primary)}',
            '.dsh-pi-btn{appearance:none;padding:5px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;transition:background 140ms ease,border-color 140ms ease,color 140ms ease}',
            '.dsh-pi-btn:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}',
            '.dsh-pi-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-brand-primary)}',
            '.dsh-pi-btn[data-armed="true"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-1)}',
            '.dsh-pi-star{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-top:10px;margin-top:10px;border-top:1px solid var(--dsw-alias-border-l1)}',
            '.dsh-pi-star-prompt{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}',
            '.dsh-pi-star-link{color:var(--dsw-alias-brand-primary);font-size:11px;text-decoration:none;cursor:pointer}',
            '.dsh-pi-star-link:hover{text-decoration:underline}',
            '@media (prefers-reduced-motion: reduce){.dsh-pi-page *{transition:none!important}}',
          ].join('')
          var ADVANCED_KEYS = ['convertXpm', 'convertBmp', 'convertSvg', 'convertIco', 'logConversions']
          var FORMAT_OPTIONS = [
            { value: 'png', label: 'PNG' },
            { value: 'jpeg', label: 'JPEG' },
            { value: 'webp', label: 'WebP' },
          ]

          function formatLabel(value) {
            return value === 'jpeg' ? 'JPEG' : value === 'webp' ? 'WebP' : 'PNG'
          }

          // 每种输出格式一句人话建议：随选择即时切换，不写死某一个格式的说明。
          function formatTipKey(value) {
            return value === 'png' ? 'formatPngHint' : value === 'jpeg' ? 'formatJpegHint' : 'formatWebpHint'
          }

          function fallbackText(key) {
            return key
          }

          function hasAdvancedCustom(value) {
            return ADVANCED_KEYS.some(function (key) {
              return value[key] !== SETTINGS_DEFAULTS[key]
            })
          }

          // 头部与插件行共用一行摘要；PNG 无损，没有质量百分比。
          function summaryText(value, t) {
            var detail =
              value.outputFormat === 'png' ? t('lossless') : t('quality') + ' ' + Math.round(value.quality * 100) + '%'
            return (
              t(value.enabled ? 'summaryEnabled' : 'summaryDisabled') +
              ' · ' +
              formatLabel(value.outputFormat) +
              ' · ' +
              detail
            )
          }

          function Section(props) {
            return React.createElement(
              'div',
              { className: 'dsh-pi-section' },
              React.createElement('div', { className: 'dsh-pi-section-title' }, props.title),
              props.children,
            )
          }

          function Hint(props) {
            return React.createElement(
              'div',
              { className: props.tone === 'strong' ? 'dsh-pi-tip' : 'dsh-pi-hint' },
              props.children,
            )
          }

          function CheckRow(props) {
            return React.createElement(
              'label',
              { className: 'dsh-pi-check-row' },
              React.createElement('input', {
                type: 'checkbox',
                className: 'dsh-pi-check-input',
                checked: props.checked === true,
                onChange: props.onChange,
              }),
              React.createElement('span', { className: 'dsh-pi-check-box', 'aria-hidden': true }),
              React.createElement('span', null, props.label),
            )
          }

          // 数字框保留本地文本：输入中途不夹紧，失焦或回车才提交并规范化成合法值。
          function NumberField(props) {
            var textState = React.useState(function () {
              return String(props.value)
            })
            var text = textState[0]
            var setText = textState[1]
            React.useEffect(
              function () {
                setText(String(props.value))
              },
              [props.value],
            )
            var commit = function () {
              var raw = text.trim()
              var parsed = Number(raw)
              if (raw === '' || !Number.isFinite(parsed)) {
                setText(String(props.value))
                return
              }
              var applied = props.onCommit(parsed)
              setText(String(typeof applied === 'number' ? applied : props.value))
            }
            return React.createElement(
              'label',
              { className: 'dsh-pi-row' },
              React.createElement('span', { className: 'dsh-pi-label' }, props.label),
              React.createElement(
                'span',
                { className: 'dsh-pi-control' },
                React.createElement('input', {
                  type: 'number',
                  className: 'dsh-pi-input dsh-pi-number',
                  min: props.min,
                  max: props.max,
                  step: props.step,
                  value: text,
                  title: props.hint,
                  onChange: function (event) {
                    setText(event.target.value)
                  },
                  onBlur: commit,
                  onKeyDown: function (event) {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commit()
                    } else if (event.key === 'Escape') {
                      setText(String(props.value))
                    }
                  },
                }),
                React.createElement('span', { className: 'dsh-pi-hint' }, props.hint),
              ),
            )
          }

          function SettingsForm(props) {
            var t = props && typeof props.t === 'function' ? props.t : fallbackText

            var currentState = React.useState(function () {
              return api.getSettings()
            })
            var current = currentState[0]
            var setCurrent = currentState[1]

            var statusState = React.useState('')
            var status = statusState[0]
            var setStatus = statusState[1]

            // 高级设置里有已改过的项就默认展开，回到页面就能看到改动。
            var advancedState = React.useState(function () {
              return hasAdvancedCustom(api.getSettings())
            })
            var advancedOpen = advancedState[0]
            var setAdvancedOpen = advancedState[1]

            var resetArmedState = React.useState(false)
            var resetArmed = resetArmedState[0]
            var setResetArmed = resetArmedState[1]
            var resetArmedRef = React.useRef(false)

            // 其它标签页更改设置时同步：即时生效模式下没有草稿，直接采纳。
            React.useEffect(function () {
              return api.subscribeExternalSettings(function (next) {
                resetArmedRef.current = false
                setResetArmed(false)
                setCurrent(next)
                setStatus('')
              })
            }, [])

            // 二次确认只保持四秒，避免下次点「恢复默认」直接误删。
            React.useEffect(
              function () {
                if (!resetArmed || typeof window === 'undefined' || typeof window.setTimeout !== 'function') {
                  return undefined
                }
                var timer = window.setTimeout(function () {
                  resetArmedRef.current = false
                  setResetArmed(false)
                }, 4000)
                return function () {
                  window.clearTimeout(timer)
                }
              },
              [resetArmed],
            )

            // 所有控件即改即存：不再有草稿/保存两套状态。
            var applyPatch = function (patch) {
              try {
                var next = api.applySettings(patch)
                setCurrent(next)
                setStatus('saved')
                if (resetArmedRef.current) {
                  resetArmedRef.current = false
                  setResetArmed(false)
                }
                return next
              } catch (error) {
                setStatus('saveFailed')
                return current
              }
            }

            var handleReset = function () {
              if (!resetArmedRef.current) {
                resetArmedRef.current = true
                setResetArmed(true)
                return
              }
              resetArmedRef.current = false
              setResetArmed(false)
              try {
                var next = api.resetSettings()
                setCurrent(next)
                setStatus('resetDone')
              } catch (error) {
                setStatus('saveFailed')
              }
            }

            var isPng = current.outputFormat === 'png'
            var advancedCustom = hasAdvancedCustom(current)
            var statusText = { saved: t('saved'), resetDone: t('resetDone'), saveFailed: t('saveFailed') }
            var footerText = statusText[status] || t('note')
            var statusTone =
              status === 'saveFailed' ? ' is-error' : status === 'saved' || status === 'resetDone' ? ' is-ok' : ''

            var enableSwitch = React.createElement(
              'label',
              { className: 'dsh-pi-switch' },
              React.createElement('input', {
                type: 'checkbox',
                className: 'dsh-pi-switch-input',
                checked: current.enabled === true,
                onChange: function (event) {
                  applyPatch({ enabled: event.target.checked })
                },
              }),
              React.createElement(
                'span',
                { className: 'dsh-pi-track', 'aria-hidden': true },
                React.createElement('span', { className: 'dsh-pi-thumb' }),
              ),
              React.createElement('span', null, t('enabled')),
            )

            var formatSwitch = React.createElement(
              'div',
              { className: 'dsh-pi-seg', role: 'radiogroup', 'aria-label': t('outputFormat') },
              FORMAT_OPTIONS.map(function (option) {
                return React.createElement(
                  'button',
                  {
                    key: option.value,
                    type: 'button',
                    role: 'radio',
                    className: 'dsh-pi-seg-opt',
                    'aria-checked': current.outputFormat === option.value,
                    onClick: function () {
                      if (current.outputFormat !== option.value) applyPatch({ outputFormat: option.value })
                    },
                  },
                  option.label,
                )
              }),
            )

            var qualityRow = isPng
              ? React.createElement(Hint, { key: 'pngLossless' }, t('pngLossless'))
              : [
                  React.createElement(
                    'div',
                    { key: 'qualityRow', className: 'dsh-pi-row' },
                    React.createElement('span', { className: 'dsh-pi-label' }, t('quality')),
                    React.createElement(
                      'span',
                      { className: 'dsh-pi-control' },
                      React.createElement('input', {
                        type: 'range',
                        className: 'dsh-pi-range',
                        min: 0.1,
                        max: 1,
                        step: 0.01,
                        value: current.quality,
                        'aria-label': t('quality'),
                        onChange: function (event) {
                          applyPatch({ quality: Number(event.target.value) })
                        },
                      }),
                      React.createElement(
                        'span',
                        { className: 'dsh-pi-readout' },
                        Math.round(current.quality * 100) + '%',
                      ),
                    ),
                  ),
                  React.createElement(Hint, { key: 'qualityHint' }, t('qualityHint')),
                ]

            var advancedBody = advancedOpen
              ? React.createElement(
                  'div',
                  { className: 'dsh-pi-adv-body' },
                  React.createElement('div', { className: 'dsh-pi-subhead' }, t('groupConvert')),
                  React.createElement(
                    'div',
                    { className: 'dsh-pi-checks' },
                    ['convertXpm', 'convertBmp', 'convertSvg', 'convertIco'].map(function (key) {
                      return React.createElement(CheckRow, {
                        key: key,
                        label: t(key),
                        checked: current[key] === true,
                        onChange: function (event) {
                          var patch = {}
                          patch[key] = event.target.checked
                          applyPatch(patch)
                        },
                      })
                    }),
                  ),
                  React.createElement('div', { className: 'dsh-pi-subhead' }, t('groupSystem')),
                  React.createElement(CheckRow, {
                    key: 'logConversions',
                    label: t('logConversions'),
                    checked: current.logConversions === true,
                    onChange: function (event) {
                      applyPatch({ logConversions: event.target.checked })
                    },
                  }),
                  React.createElement(Hint, { key: 'formatHint', tone: 'strong' }, t('formatHint')),
                )
              : null

            return React.createElement(
              'div',
              { className: 'dsh-pi-page' },
              React.createElement('style', { key: 'styles' }, STYLE_TEXT),
              React.createElement(
                'div',
                { key: 'header', className: 'dsh-pi-header' },
                React.createElement(
                  'div',
                  { className: 'dsh-pi-header-text' },
                  React.createElement('div', { className: 'dsh-pi-title' }, t('section.title')),
                  React.createElement('div', { className: 'dsh-pi-meta' }, summaryText(current, t)),
                ),
                enableSwitch,
              ),
              React.createElement(
                Section,
                { key: 'output', title: t('groupOutput') },
                React.createElement(
                  'div',
                  { className: 'dsh-pi-row' },
                  React.createElement('span', { className: 'dsh-pi-label' }, t('outputFormat')),
                  React.createElement('span', { className: 'dsh-pi-control' }, formatSwitch),
                ),
                React.createElement(Hint, { key: 'formatTip', tone: 'strong' }, t(formatTipKey(current.outputFormat))),
                qualityRow,
              ),
              React.createElement(
                Section,
                { key: 'limits', title: t('groupLimits') },
                React.createElement(NumberField, {
                  key: 'maxFiles',
                  label: t('maxFiles'),
                  value: current.maxFiles,
                  min: 1,
                  max: 8,
                  step: 1,
                  hint: '1–8',
                  onCommit: function (value) {
                    return applyPatch({ maxFiles: value }).maxFiles
                  },
                }),
                React.createElement(NumberField, {
                  key: 'maxSide',
                  label: t('maxSide'),
                  value: current.maxSide,
                  min: 512,
                  max: 8192,
                  step: 256,
                  hint: '512–8192',
                  onCommit: function (value) {
                    return applyPatch({ maxSide: value }).maxSide
                  },
                }),
              ),
              React.createElement(
                'div',
                { key: 'advanced', className: 'dsh-pi-adv' },
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pi-adv-toggle',
                    'aria-expanded': advancedOpen,
                    onClick: function () {
                      setAdvancedOpen(!advancedOpen)
                    },
                  },
                  React.createElement(
                    'span',
                    { className: 'dsh-pi-adv-title' },
                    t('groupAdvanced'),
                    advancedCustom ? React.createElement('span', { className: 'dsh-pi-badge' }, t('customized')) : null,
                  ),
                  React.createElement(
                    'span',
                    { className: 'dsh-pi-adv-more' },
                    advancedOpen ? t('lessHints') : t('moreHints'),
                  ),
                ),
                advancedBody,
              ),
              React.createElement(
                'div',
                { key: 'footer', className: 'dsh-pi-footer' },
                React.createElement(
                  'span',
                  {
                    role: 'status',
                    'aria-live': 'polite',
                    className: 'dsh-pi-footer-note' + statusTone,
                  },
                  footerText,
                ),
                React.createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'dsh-pi-btn',
                    'data-armed': resetArmed ? 'true' : undefined,
                    title: t('reset'),
                    onClick: handleReset,
                  },
                  resetArmed ? t('resetConfirm') : t('reset'),
                ),
              ),
              React.createElement(
                'div',
                { key: 'star', className: 'dsh-pi-star' },
                React.createElement('span', { className: 'dsh-pi-star-prompt' }, t('starPrompt')),
                React.createElement(
                  'a',
                  {
                    href: REPO_URL,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: 'dsh-pi-star-link',
                  },
                  t('starLink'),
                ),
              ),
            )
          }

          // view/t 都可能缺：summary 给插件行卡片用，其余（含 undefined）按完整表单渲染。
          return function Page(props) {
            var t = props && typeof props.t === 'function' ? props.t : fallbackText
            var view = props && props.view
            if (view === 'summary') {
              var effective = api.getSettings()
              return React.createElement(
                'div',
                { className: 'dsh-pi-summary' },
                t('summary') + ' · ' + summaryText(effective, t),
              )
            }
            return React.createElement(SettingsForm, { t: t })
          }
        }

        var Page = React ? createPage() : null

        // 配置页是可选能力：slots/locale 未就绪也不能阻塞粘贴链路。
        // 注册只做一次，由 pageRegistered 保证幂等。
        var pageRegistered = false

        // 失败只留一行 debug：既不刷屏也不静默，方便下次诊断宿主服务是否就绪。
        function debugUnavailable(error) {
          var msg = error && error.message ? error.message : String(error)
          console.debug('[dsh-paste-image] settings page unavailable: ' + msg)
        }

        function hasPageServices(slots, locale) {
          return Boolean(
            Page &&
            slots &&
            typeof slots.inject === 'function' &&
            typeof slots.register === 'function' &&
            locale &&
            typeof locale.register === 'function',
          )
        }

        function registerSettingsPage(slots, locale, effect) {
          if (pageRegistered || !hasPageServices(slots, locale)) return false
          pageRegistered = true
          var run = function (callback, label) {
            if (typeof effect === 'function') effect(callback, label)
            else callback()
          }
          run(function () {
            return locale.register(NS, DICTIONARIES)
          }, 'paste-image: settings dictionaries')
          // 设置侧栏主入口：与快捷短语等同一层，宿主只传 close，Page 无 view 时渲染完整表单。
          slots.inject('settings.section', function () {
            return slots.register(
              {
                name: 'settings.section',
                id: SECTION_ID,
                order: SECTION_ORDER,
                locale: NS,
                label: function () {
                  return locale.bind(NS)('section.title')
                },
              },
              Page,
            )
          })
          // 插件页行配置备用入口，保留原有注册。
          slots.inject('plugins.row.config', function () {
            return slots.register({ name: 'plugins.row.config', key: SECTION_ID, locale: NS }, Page)
          })
          return true
        }

        return {
          // cordis guard 只放行 inject 列表里的服务读取：配置页要读 ctx.locale，必须一并声明。
          // 包依赖里已经有 locale（package.json 的 dsh.client.inject），这里是服务名声明，不是重复依赖。
          inject: ['slots', 'locale'],
          apply: function (ctx) {
            if (!ctx || typeof ctx.effect !== 'function') {
              install()
              return
            }
            // 先挂监听：粘贴/拖放绝不等待可选的配置页服务。开关交给 settings.enabled 在 handle 里判断。
            ctx.effect(install, 'paste-image')
            if (!Page) return
            var slots = ctx.slots
            var locale = ctx.locale
            if (!hasPageServices(slots, locale)) {
              debugUnavailable(new Error('slots/locale service unavailable'))
              return
            }
            // 服务已就绪，直接注册；pageRegistered 保证幂等。注册失败只影响配置页，不动粘贴链路。
            try {
              registerSettingsPage(slots, locale, ctx.effect)
            } catch (error) {
              debugUnavailable(error)
            }
          },
        }
      },
    })
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = api
})()
