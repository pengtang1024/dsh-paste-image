import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createDocument } from './helpers/dom.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'client.js')
const source = readFileSync(clientPath, 'utf8')

// Node vm 里没有 createImageBitmap，normalize() 对 TIFF 会走 decodeTiff 回退路径。
function load(globals = {}) {
  const sandbox = {
    module: { exports: {} },
    document: createDocument(),
    TextDecoder,
    Blob,
    File,
    Uint8Array,
    Uint8ClampedArray,
    DataView,
    Set,
    Map,
    Promise,
    console,
    ...globals,
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(source, context, { filename: 'client.js' })
  return context.module.exports
}

const api = load()

// ---------- 夹具构造器 ----------

const TYPE_SIZE = { 1: 1, 3: 2, 4: 4 }
const TAG = {
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  Photometric: 262,
  StripOffsets: 273,
  Orientation: 274,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripByteCounts: 279,
  PlanarConfiguration: 284,
  ColorMap: 320,
  TileWidth: 322,
  ExtraSamples: 338,
  SampleFormat: 339,
}

// TIFF 的 PackBits：0..127 复制 n+1 字节；-127..-1 重复下一字节 1-n 次；-128 空操作。
function packBitsEncode(input) {
  const out = []
  let i = 0
  while (i < input.length) {
    let run = 1
    while (i + run < input.length && run < 128 && input[i + run] === input[i]) run++
    if (run >= 3) {
      out.push(257 - run, input[i])
      i += run
      continue
    }
    const start = i
    let literal = 0
    while (i < input.length && literal < 128) {
      let ahead = 1
      while (i + ahead < input.length && ahead < 3 && input[i + ahead] === input[i]) ahead++
      if (ahead >= 3) break
      i++
      literal++
    }
    out.push(literal - 1)
    for (let k = 0; k < literal; k++) out.push(input[start + k])
  }
  return Uint8Array.from(out)
}

// TIFF 编码端：MSB 优先；与解码端对应，nextCode 达到 2^bits 时升宽（即解码端 early change 的下一码）。
function lzwEncode(input) {
  const out = []
  let bitBuf = 0
  let bitCount = 0
  const write = (code, bits) => {
    bitBuf = ((bitBuf << bits) | code) & 0xffffff
    bitCount += bits
    while (bitCount >= 8) {
      bitCount -= 8
      out.push((bitBuf >> bitCount) & 0xff)
    }
    bitBuf &= (1 << bitCount) - 1
  }
  let bits = 9
  let nextCode = 258
  let dict = new Map()
  const reset = () => {
    bits = 9
    nextCode = 258
    dict = new Map()
  }
  const add = (prefix, byte) => {
    if (nextCode >= 4096) return
    dict.set(prefix * 256 + byte, nextCode)
    nextCode += 1
    if (bits < 12 && nextCode === 1 << bits) bits += 1
  }
  reset()
  write(256, bits)
  if (input.length) {
    let current = input[0]
    for (let i = 1; i < input.length; i++) {
      const byte = input[i]
      const code = dict.get(current * 256 + byte)
      if (code !== undefined) {
        current = code
        continue
      }
      write(current, bits)
      add(current, byte)
      if (nextCode >= 4096) {
        write(256, bits)
        reset()
      }
      current = byte
    }
    write(current, bits)
  }
  write(257, bits)
  if (bitCount > 0) out.push((bitBuf << (8 - bitCount)) & 0xff)
  return Uint8Array.from(out)
}

function writeField(view, at, type, values, little) {
  for (let i = 0; i < values.length; i++) {
    if (type === 1) view.setUint8(at + i, values[i])
    else if (type === 3) view.setUint16(at + i * 2, values[i], little)
    else if (type === 4) view.setUint32(at + i * 4, values[i], little)
    else throw new Error('test builder unsupported type ' + type)
  }
}

function buildTiff(options = {}) {
  const little = options.little !== false
  const width = options.width
  const height = options.height
  const photometric = options.photometric ?? 1
  const samples = options.samplesPerPixel ?? (photometric === 2 ? 3 : 1)
  const bits = options.bitsPerSample ?? Array(samples).fill(8)
  const compression = options.compression ?? 1
  const rowsPerStrip = options.rowsPerStrip ?? height
  const orientation = options.orientation ?? 1
  const planar = options.planarConfiguration ?? 1
  const omit = new Set(options.omit || [])

  let strips = options.strips
  if (!strips) {
    const raw = options.pixels
    assert.ok(raw, 'buildTiff 需要 pixels 或 strips')
    const bytesPerSample = Math.ceil(bits[0] / 8)
    const rowBytes = width * samples * bytesPerSample
    assert.equal(raw.length, rowBytes * height, 'pixels 长度必须匹配尺寸')
    strips = []
    for (let start = 0; start < height; start += rowsPerStrip) {
      const rows = Math.min(rowsPerStrip, height - start)
      const chunk = raw.subarray(start * rowBytes, (start + rows) * rowBytes)
      if (compression === 5) strips.push(lzwEncode(chunk))
      else if (compression === 32773) strips.push(packBitsEncode(chunk))
      else strips.push(chunk.slice())
    }
  }

  const tags = []
  const add = (tag, type, values) => {
    if (!omit.has(tag)) tags.push({ tag, type, values: Array.isArray(values) ? values.slice() : [values] })
  }
  add(TAG.ImageWidth, 4, width)
  add(TAG.ImageLength, 4, height)
  add(TAG.BitsPerSample, 3, bits)
  add(TAG.Compression, 3, compression)
  add(TAG.Photometric, 3, photometric)
  add(TAG.StripOffsets, options.offsetType || 4, new Array(strips.length).fill(0))
  add(TAG.Orientation, 3, orientation)
  add(TAG.SamplesPerPixel, 3, samples)
  add(TAG.RowsPerStrip, 4, rowsPerStrip)
  add(TAG.StripByteCounts, options.byteCountType || 4, new Array(strips.length).fill(0))
  add(TAG.PlanarConfiguration, 3, planar)
  if (options.colorMap) add(TAG.ColorMap, 3, options.colorMap)
  if (options.sampleFormat !== undefined) add(TAG.SampleFormat, 3, options.sampleFormat)
  for (const entry of options.extraTags || []) {
    if (!omit.has(entry.tag)) tags.push({ tag: entry.tag, type: entry.type || 3, values: entry.values })
  }
  tags.sort((a, b) => a.tag - b.tag)

  const extraStart = 8 + 2 + tags.length * 12 + 4
  let extraSize = 0
  for (const tag of tags) {
    tag.size = tag.values.length * TYPE_SIZE[tag.type]
    if (tag.size > 4) {
      tag.extraOffset = extraStart + extraSize
      extraSize += tag.size + (tag.size & 1)
    }
  }
  const stripBase = extraStart + extraSize
  const offsets = []
  let cursor = stripBase
  for (const strip of strips) {
    offsets.push(cursor)
    cursor += strip.length
  }
  for (const tag of tags) {
    if (tag.tag === TAG.StripOffsets) tag.values = offsets
    if (tag.tag === TAG.StripByteCounts) tag.values = strips.map((strip) => strip.length)
  }

  const bytes = new Uint8Array(cursor)
  const view = new DataView(bytes.buffer)
  bytes[0] = little ? 0x49 : 0x4d
  bytes[1] = little ? 0x49 : 0x4d
  view.setUint16(2, 42, little)
  view.setUint32(4, 8, little)
  view.setUint16(8, tags.length, little)
  tags.forEach((tag, index) => {
    const at = 10 + index * 12
    view.setUint16(at, tag.tag, little)
    view.setUint16(at + 2, tag.type, little)
    view.setUint32(at + 4, tag.values.length, little)
    if (tag.size <= 4) writeField(view, at + 8, tag.type, tag.values, little)
    else {
      view.setUint32(at + 8, tag.extraOffset, little)
      writeField(view, tag.extraOffset, tag.type, tag.values, little)
    }
  })
  view.setUint32(10 + tags.length * 12, 0, little)
  strips.forEach((strip, index) => bytes.set(strip, offsets[index]))
  return bytes
}

function rgba(canvas) {
  return Array.from(canvas._image.data)
}

function tiffError(bytes) {
  try {
    api.decodeTiff(bytes)
    return null
  } catch (error) {
    return error && error.message
  }
}

function assertTiffRejects(bytes, pattern) {
  const message = tiffError(bytes)
  assert.equal(typeof message, 'string', '必须抛出 tiff: 错误')
  assert.match(message, /^tiff: /)
  if (pattern) assert.match(message, pattern)
}

function sequential(length, start = 0) {
  return Uint8Array.from({ length }, (_, i) => (start + i) & 0xff)
}

// ---------- 正常路径 ----------

test('decodeTiff 解 8 位 BlackIsZero 灰度并逐像素输出 RGBA', () => {
  const bytes = buildTiff({
    width: 3,
    height: 2,
    photometric: 1,
    pixels: Uint8Array.from([0, 128, 255, 10, 20, 30]),
  })
  const canvas = api.decodeTiff(bytes)
  assert.equal(canvas.width, 3)
  assert.equal(canvas.height, 2)
  assert.deepEqual(
    rgba(canvas),
    [0, 0, 0, 255, 128, 128, 128, 255, 255, 255, 255, 255, 10, 10, 10, 255, 20, 20, 20, 255, 30, 30, 30, 255],
  )
})

test('decodeTiff 对 WhiteIsZero 灰度取反', () => {
  const bytes = buildTiff({
    width: 2,
    height: 1,
    photometric: 0,
    pixels: Uint8Array.from([0, 255]),
  })
  const canvas = api.decodeTiff(bytes)
  assert.deepEqual(rgba(canvas), [255, 255, 255, 255, 0, 0, 0, 255])
})

test('decodeTiff 解 RGB 并按 R、G、B 顺序输出', () => {
  const bytes = buildTiff({
    width: 2,
    height: 1,
    photometric: 2,
    samplesPerPixel: 3,
    bitsPerSample: [8, 8, 8],
    pixels: Uint8Array.from([255, 0, 0, 0, 128, 255]),
  })
  const canvas = api.decodeTiff(bytes)
  assert.deepEqual(rgba(canvas), [255, 0, 0, 255, 0, 128, 255, 255])
})

test('decodeTiff 解调色板取 ColorMap 高 8 位且 alpha=255', () => {
  const colorMap = new Array(768).fill(0)
  colorMap[0] = 0x1200
  colorMap[1] = 0xff00
  colorMap[2] = 0x3400
  colorMap[256] = 0x5600
  colorMap[257] = 0x7800
  colorMap[258] = 0
  colorMap[512] = 0x9a00
  colorMap[513] = 0xbc00
  colorMap[514] = 0xde00
  const bytes = buildTiff({
    width: 3,
    height: 1,
    photometric: 3,
    samplesPerPixel: 1,
    pixels: Uint8Array.from([0, 1, 2]),
    colorMap,
  })
  const canvas = api.decodeTiff(bytes)
  assert.deepEqual(rgba(canvas), [0x12, 0x56, 0x9a, 255, 0xff, 0x78, 0xbc, 255, 0x34, 0x00, 0xde, 255])
})

test('decodeTiff 支持大端 MM、多 strip 与 SHORT 类型的 offsets/byteCounts', () => {
  const bytes = buildTiff({
    little: false,
    width: 2,
    height: 2,
    photometric: 2,
    samplesPerPixel: 3,
    bitsPerSample: [8, 8, 8],
    rowsPerStrip: 1,
    offsetType: 3,
    byteCountType: 3,
    pixels: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  })
  const canvas = api.decodeTiff(bytes)
  assert.equal(canvas.width, 2)
  assert.equal(canvas.height, 2)
  assert.deepEqual(rgba(canvas), [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255])
})

test('decodeTiff 解 PackBits 压缩的多 strip 灰度', () => {
  const pixels = Uint8Array.from([7, 7, 7, 7, 1, 2, 3, 4])
  const bytes = buildTiff({
    width: 4,
    height: 2,
    photometric: 1,
    compression: 32773,
    rowsPerStrip: 1,
    pixels,
  })
  const canvas = api.decodeTiff(bytes)
  assert.deepEqual(
    rgba(canvas),
    [7, 7, 7, 255, 7, 7, 7, 255, 7, 7, 7, 255, 7, 7, 7, 255, 1, 1, 1, 255, 2, 2, 2, 255, 3, 3, 3, 255, 4, 4, 4, 255],
  )
})

test('decodeTiff 解 LZW 压缩并在位宽切换后仍逐字节还原', () => {
  // 伪随机数据让 LZW 字典跨越 9→10 位（乃至更宽）的切换点。
  let seed = 12345
  const randomByte = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return (seed >> 16) & 0xff
  }
  const pixels = Uint8Array.from({ length: 64 * 64 }, randomByte)
  const bytes = buildTiff({
    width: 64,
    height: 64,
    photometric: 1,
    compression: 5,
    pixels,
  })
  const canvas = api.decodeTiff(bytes)
  assert.equal(canvas.width, 64)
  assert.equal(canvas.height, 64)
  const data = canvas._image.data
  for (let i = 0; i < pixels.length; i++) {
    if (data[i * 4] !== pixels[i]) assert.fail(`像素 ${i} 不匹配`)
    assert.equal(data[i * 4 + 3], 255)
  }
})

// ---------- 拒绝与边界 ----------

test('decodeTiff 拒绝 16 位、CMYK/YCbCr、4 取样与不支持的压缩/格式标签', () => {
  assertTiffRejects(
    buildTiff({ width: 1, height: 1, photometric: 1, bitsPerSample: [16], pixels: new Uint8Array(2) }),
    /bits per sample/,
  )
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 2,
      samplesPerPixel: 3,
      bitsPerSample: [16, 16, 16],
      pixels: new Uint8Array(6),
    }),
    /bits per sample/,
  )
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 5,
      samplesPerPixel: 4,
      bitsPerSample: [8, 8, 8, 8],
      pixels: new Uint8Array(4),
    }),
    /photometric 5/,
  )
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 6,
      samplesPerPixel: 3,
      bitsPerSample: [8, 8, 8],
      pixels: new Uint8Array(3),
    }),
    /photometric 6/,
  )
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 1,
      samplesPerPixel: 4,
      bitsPerSample: [8, 8, 8, 8],
      pixels: new Uint8Array(4),
    }),
    /samples 4/,
  )
  assertTiffRejects(
    buildTiff({ width: 1, height: 1, photometric: 1, compression: 7, pixels: new Uint8Array(1) }),
    /compression 7/,
  )
  assertTiffRejects(
    buildTiff({ width: 1, height: 1, photometric: 1, orientation: 2, pixels: new Uint8Array(1) }),
    /orientation/,
  )
  assertTiffRejects(
    buildTiff({ width: 1, height: 1, photometric: 1, planarConfiguration: 2, pixels: new Uint8Array(1) }),
    /planar/,
  )
  assertTiffRejects(
    buildTiff({ width: 1, height: 1, photometric: 1, sampleFormat: [3], pixels: new Uint8Array(1) }),
    /sample format/,
  )
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 1,
      pixels: new Uint8Array(1),
      extraTags: [{ tag: 338, values: [2] }],
    }),
    /extra samples/,
  )
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 1,
      pixels: new Uint8Array(1),
      extraTags: [{ tag: 322, type: 4, values: [16] }],
    }),
    /tiled/,
  )
})

test('decodeTiff 拒绝缺少必要字段、截断与超出像素上限的文件', () => {
  const base = () => buildTiff({ width: 2, height: 1, photometric: 1, pixels: Uint8Array.from([1, 2]) })
  assertTiffRejects(base().slice(0, 4), /truncated header/)
  assertTiffRejects(base().slice(0, 12), /ifd|field|strip/)
  assertTiffRejects(base().slice(0, base().length - 1), /strip out of bounds/)
  assertTiffRejects(
    buildTiff({ width: 2, height: 1, photometric: 1, pixels: Uint8Array.from([1, 2]), omit: [262] }),
    /missing tag 262/,
  )
  assertTiffRejects(
    buildTiff({ width: 2, height: 1, photometric: 1, pixels: Uint8Array.from([1, 2]), omit: [273] }),
    /missing tag 273/,
  )
  assertTiffRejects(
    buildTiff({ width: 2, height: 1, photometric: 1, pixels: Uint8Array.from([1, 2]), omit: [279] }),
    /missing tag 279/,
  )
  assertTiffRejects(
    buildTiff({ width: 2, height: 1, photometric: 1, pixels: Uint8Array.from([1, 2]), omit: [256] }),
    /missing tag 256/,
  )
  assertTiffRejects(
    buildTiff({ width: 2, height: 1, photometric: 3, pixels: Uint8Array.from([0, 1]) }),
    /missing tag 320/,
  )

  // 只建 IFD 尺寸信息，不分配真正的像素数据。
  assertTiffRejects(buildTiff({ width: 8192, height: 8193, photometric: 1, strips: [] }), /too large/)
  assertTiffRejects(buildTiff({ width: 0, height: 1, photometric: 1, strips: [] }), /bad dimensions/)
  // 一个 strip 都不给时也要报错，不能读到空数组就算成功。
  assertTiffRejects(
    buildTiff({ width: 2, height: 2, photometric: 1, pixels: Uint8Array.from([1, 2, 3, 4]), omit: [273] }),
    /missing tag 273/,
  )
})

test('decodeTiff 拒绝 PackBits/LZW 输出越界与条带不足', () => {
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 1,
      compression: 32773,
      pixels: new Uint8Array(1),
      strips: [Uint8Array.from([0x01, 1, 2])],
    }),
    /packbits overflow/,
  )
  assertTiffRejects(
    buildTiff({
      width: 2,
      height: 1,
      photometric: 1,
      compression: 32773,
      pixels: new Uint8Array(2),
      strips: [Uint8Array.from([0x00, 1])],
    }),
    /short strip/,
  )
  // 编码的是 4 字节，但图像只有 2 字节：解码必须发现越界。
  assertTiffRejects(
    buildTiff({
      width: 2,
      height: 1,
      photometric: 1,
      compression: 5,
      pixels: new Uint8Array(2),
      strips: [lzwEncode(Uint8Array.from([1, 2, 3, 4]))],
    }),
    /lzw overflow/,
  )
  // 解码输出不足整条 strip。
  assertTiffRejects(
    buildTiff({
      width: 2,
      height: 1,
      photometric: 1,
      compression: 5,
      pixels: new Uint8Array(2),
      strips: [lzwEncode(Uint8Array.from([1]))],
    }),
    /short strip/,
  )
  // 截断的 PackBits 字面量。
  assertTiffRejects(
    buildTiff({
      width: 1,
      height: 1,
      photometric: 1,
      compression: 32773,
      pixels: new Uint8Array(1),
      strips: [Uint8Array.from([0x03, 1, 2])],
    }),
    /truncated packbits/,
  )
  // strip 索引指向文件外。
  const stray = buildTiff({ width: 1, height: 1, photometric: 1, pixels: Uint8Array.from([1]) })
  const strayView = new DataView(stray.buffer)
  const entryCount = strayView.getUint16(8, true)
  for (let i = 0; i < entryCount; i++) {
    const at = 10 + i * 12
    if (strayView.getUint16(at, true) === 273) strayView.setUint32(at + 8, stray.length + 10, true)
  }
  assertTiffRejects(stray, /^(tiff: )/)
})

// ---------- normalize 接入 ----------

test('normalize 把 TIFF 默认转成 WebP，尺寸与类型自洽', async () => {
  const bytes = buildTiff({
    width: 2,
    height: 2,
    photometric: 2,
    samplesPerPixel: 3,
    bitsPerSample: [8, 8, 8],
    pixels: sequential(12),
  })
  const out = await api.normalize(new File([bytes], 'photo.tiff', { type: 'image/tiff' }))
  assert.ok(out)
  assert.equal(out.from, 'image/tiff')
  assert.equal(out.to, 'image/webp')
  assert.equal(out.file.type, 'image/webp')
  assert.equal(out.file.name, 'photo.webp')
  assert.equal(out.width, 2)
  assert.equal(out.height, 2)
})

test('normalize 对不支持的 TIFF 变体抛错，由调用方保留原文件', async () => {
  const bytes = buildTiff({
    width: 1,
    height: 1,
    photometric: 5,
    samplesPerPixel: 4,
    bitsPerSample: [8, 8, 8, 8],
    pixels: new Uint8Array(4),
  })
  const file = new File([bytes], 'cmyk.tiff', { type: 'image/tiff' })
  await assert.rejects(
    () => api.normalize(file),
    (error) => {
      assert.match(error.message, /^tiff: /)
      return true
    },
  )
  assert.equal(file.type, 'image/tiff')
  assert.equal(file.name, 'cmyk.tiff')
})

test('TIFF 先试 createImageBitmap，失败才回退 decodeTiff', async () => {
  const calls = []
  const fallback = load({
    createImageBitmap: async (blob) => {
      calls.push(blob.type)
      throw new Error('native tiff decoder unavailable')
    },
  })
  const bytes = buildTiff({
    width: 2,
    height: 1,
    photometric: 1,
    pixels: Uint8Array.from([1, 2]),
  })
  const out = await fallback.normalize(new File([bytes], 'shot.tiff', { type: 'image/tiff' }))
  assert.deepEqual(calls, ['image/tiff'])
  assert.ok(out)
  assert.equal(out.file.type, 'image/webp')
})
