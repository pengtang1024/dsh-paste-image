import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createDocument, createEventDocument, makeBmp } from './helpers/dom.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'client.js')
const source = readFileSync(clientPath, 'utf8')

const SETTINGS_KEY = 'dsh-paste-image.settings.v1'

// 插件提供本地化的七语（locale/*.json 的文件集合，ja 未提供译文，按 DSH fallback 处理）。
const SUPPORTED_LOCALES = ['zh', 'en', 'es', 'fr', 'de', 'ru', 'pt']
const NS = 'dsh-paste-image:settings'

// 默认值必须等于引入配置页之前的硬编码行为（见 client.js 里的 SETTINGS_DEFAULTS）。
const DEFAULTS = {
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

// vm 里创建的对象属于另一个 realm，deepEqual 前先转成当前 realm 的纯 JSON。
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

function createStorage(seed = {}) {
  const data = new Map(Object.entries(seed))
  const writes = []
  return {
    writes,
    getItem(key) {
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      const text = String(value)
      data.set(key, text)
      writes.push({ key, value: text })
    },
    removeItem(key) {
      data.delete(key)
    },
  }
}

// 最小 window 事件目标：只实现 storage 同步用到的三个方法。
function createWindowTarget() {
  const listeners = new Map()
  return {
    listeners,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(listener)
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type) || []
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    },
    dispatch(type, event) {
      for (const listener of [...(listeners.get(type) || [])]) listener(event)
    },
  }
}

function load(options = {}) {
  const logs = []
  const record = (...args) => {
    logs.push(args.join(' '))
  }
  const sandbox = {
    module: { exports: {} },
    document: options.document || createDocument(),
    AbortController,
    TextDecoder,
    Blob,
    File,
    Uint8Array,
    Uint8ClampedArray,
    DataView,
    Set,
    Map,
    Promise,
    console: { debug: record, log: record, warn: record, error: record, info: record },
  }
  if (options.localStorage !== undefined) sandbox.localStorage = options.localStorage
  if (options.window !== undefined) sandbox.window = options.window
  if (options.DataTransfer !== undefined) sandbox.DataTransfer = options.DataTransfer
  if (options.DragEvent !== undefined) sandbox.DragEvent = options.DragEvent
  if (options.Event !== undefined) sandbox.Event = options.Event
  if (options.ClipboardEvent !== undefined) sandbox.ClipboardEvent = options.ClipboardEvent
  const context = vm.createContext(sandbox)
  vm.runInContext(source, context, { filename: 'client.js' })
  return { api: context.module.exports, context, logs }
}

function pngBytes() {
  return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
}

function pngFile(name) {
  return new File([pngBytes()], name, { type: 'image/png' })
}

// 格式转换专用文档桩：记录 canvas 创建顺序与 toBlob 的实参，并可按请求的 MIME 返回 blob。
function createFormatDocument(options = {}) {
  const canvases = []
  const blobCalls = []
  const document = {
    canvases,
    blobCalls,
    createElement(tag) {
      if (tag !== 'canvas') return {}
      const canvas = {
        width: 0,
        height: 0,
        _image: null,
        getContext() {
          return {
            createImageData(w, h) {
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
            },
            putImageData(image) {
              canvas._image = image
            },
            drawImage() {},
            getImageData() {
              return { data: new Uint8ClampedArray([0, 0, 0, 255]) }
            },
            clearRect() {},
            fillRect() {},
            set fillStyle(value) {
              this._fill = value
            },
            get fillStyle() {
              return this._fill === undefined ? '#000000' : this._fill
            },
          }
        },
        toBlob(callback, type, quality) {
          blobCalls.push({ type, quality, argCount: arguments.length })
          const actual = options.actualType ? options.actualType(type) : type || 'image/png'
          callback(new Blob([pngBytes()], { type: actual }))
        },
      }
      canvases.push(canvas)
      return canvas
    },
  }
  return document
}

function bmpFile(name = 'wechat.png') {
  const bmp = makeBmp(2, 2, [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 255],
  ])
  return new File([bmp], name, { type: 'image/png' })
}

async function convertBmpWith(patch, options = {}) {
  const formatDocument = createFormatDocument(options)
  const { api } = load({ document: formatDocument })
  api.applySettings(patch)
  const out = await api.normalize(bmpFile(options.fileName))
  return { out, formatDocument, api }
}

// ---------- 设置读写 ----------

test('getSettings 返回引入配置页之前的默认值', () => {
  const { api } = load()
  assert.deepEqual(plain(api.getSettings()), DEFAULTS)
})

test('applySettings 把 maxFiles 夹到 1..8', () => {
  const { api } = load()
  assert.equal(api.applySettings({ maxFiles: 0 }).maxFiles, 1)
  assert.equal(api.applySettings({ maxFiles: 99 }).maxFiles, 8)
  assert.equal(api.applySettings({ maxFiles: 5 }).maxFiles, 5)
})

test('applySettings 把 maxSide 夹到 512..8192', () => {
  const { api } = load()
  assert.equal(api.applySettings({ maxSide: 100 }).maxSide, 512)
  assert.equal(api.applySettings({ maxSide: 999999 }).maxSide, 8192)
  assert.equal(api.applySettings({ maxSide: 2048 }).maxSide, 2048)
})

test('applySettings 对小数先取整再夹区间', () => {
  const { api } = load()
  assert.equal(api.applySettings({ maxFiles: 2.6 }).maxFiles, 3)
  assert.equal(api.applySettings({ maxFiles: 2.4 }).maxFiles, 2)
  assert.equal(api.applySettings({ maxSide: 700.6 }).maxSide, 701)
  assert.equal(api.applySettings({ maxSide: 700.4 }).maxSide, 700)
})

test('applySettings 把布尔字段强转成布尔值', () => {
  const { api } = load()
  const next = api.applySettings({
    enabled: 0,
    convertXpm: '',
    convertBmp: 1,
    convertSvg: 'yes',
    logConversions: 0,
  })
  assert.equal(next.enabled, false)
  assert.equal(next.convertXpm, false)
  assert.equal(next.convertBmp, true)
  assert.equal(next.convertSvg, true)
  assert.equal(next.logConversions, false)
  for (const key of ['enabled', 'convertXpm', 'convertBmp', 'convertSvg', 'logConversions']) {
    assert.equal(typeof next[key], 'boolean')
  }
})

test('applySettings 局部更新保留其他字段（含 outputFormat/quality）', () => {
  const { api } = load()
  api.applySettings({ maxSide: 2048, convertSvg: false, outputFormat: 'jpeg', quality: 0.5 })
  const expected = {
    ...DEFAULTS,
    maxSide: 2048,
    convertSvg: false,
    outputFormat: 'jpeg',
    quality: 0.5,
    maxFiles: 2,
  }
  assert.deepEqual(plain(api.applySettings({ maxFiles: 2 })), expected)
  assert.deepEqual(plain(api.getSettings()), expected)

  // 再改一个字段，outputFormat/quality 仍应原样保留。
  const kept = plain(api.applySettings({ quality: 0.75 }))
  assert.equal(kept.outputFormat, 'jpeg')
  assert.equal(kept.quality, 0.75)
})

test('applySettings 写入固定 key，新实例从 localStorage 读回同一份设置', () => {
  const storage = createStorage()
  const first = load({ localStorage: storage })
  const expected = {
    ...DEFAULTS,
    maxFiles: 3,
    maxSide: 2048,
    outputFormat: 'webp',
    quality: 0.7,
    convertSvg: false,
    logConversions: false,
  }
  first.api.applySettings({
    maxFiles: 3,
    maxSide: 2048,
    outputFormat: 'webp',
    quality: 0.7,
    convertSvg: false,
    logConversions: false,
  })

  const write = storage.writes.find((entry) => entry.key === SETTINGS_KEY)
  assert.ok(write, `必须写入 ${SETTINGS_KEY}`)
  assert.deepEqual(JSON.parse(write.value), expected)

  const second = load({ localStorage: storage })
  assert.deepEqual(plain(second.api.getSettings()), expected)
})

test('损坏的 JSON 与越界的历史值都回退到安全默认', () => {
  const broken = load({ localStorage: createStorage({ [SETTINGS_KEY]: '{"maxFiles":' }) })
  const brokenSettings = plain(broken.api.getSettings())
  assert.deepEqual(brokenSettings, DEFAULTS)
  assert.equal(brokenSettings.outputFormat, 'webp')
  assert.equal(brokenSettings.quality, 0.92)

  const stale = load({
    localStorage: createStorage({ [SETTINGS_KEY]: JSON.stringify({ maxFiles: 99, enabled: false }) }),
  })
  assert.deepEqual(plain(stale.api.getSettings()), { ...DEFAULTS, maxFiles: 8, enabled: false })
})

test('旧版 localStorage 只有 enabled/maxFiles 时补齐 outputFormat 与 quality 默认值', () => {
  const legacy = load({
    localStorage: createStorage({ [SETTINGS_KEY]: JSON.stringify({ enabled: false, maxFiles: 3 }) }),
  })
  const settings = plain(legacy.api.getSettings())
  assert.deepEqual(settings, { ...DEFAULTS, enabled: false, maxFiles: 3 })
  assert.equal(settings.outputFormat, 'webp')
  assert.equal(settings.quality, 0.92)
})

test('localStorage 抛错时退回内存设置且不崩溃', () => {
  const throwing = {
    getItem() {
      throw new Error('blocked')
    },
    setItem() {
      throw new Error('blocked')
    },
    removeItem() {
      throw new Error('blocked')
    },
  }
  const first = load({ localStorage: throwing })
  const defaults = plain(first.api.getSettings())
  assert.deepEqual(defaults, DEFAULTS)
  assert.equal(defaults.outputFormat, 'webp')
  assert.equal(defaults.quality, 0.92)
  assert.equal(first.api.applySettings({ maxSide: 2048 }).maxSide, 2048)
  assert.deepEqual(plain(first.api.getSettings()), { ...DEFAULTS, maxSide: 2048 })

  const second = load({ localStorage: throwing })
  assert.deepEqual(plain(second.api.getSettings()), DEFAULTS)
})

test('resetSettings 恢复全部默认值（含 outputFormat/quality）并写回 storage', () => {
  const storage = createStorage()
  const { api } = load({ localStorage: storage })
  api.applySettings({
    enabled: false,
    maxFiles: 2,
    maxSide: 1024,
    outputFormat: 'webp',
    quality: 0.3,
    convertBmp: false,
    convertSvg: false,
    convertIco: false,
    logConversions: false,
  })

  const reset = plain(api.resetSettings())
  assert.deepEqual(reset, DEFAULTS)
  assert.equal(reset.outputFormat, 'webp')
  assert.equal(reset.quality, 0.92)
  assert.deepEqual(plain(api.getSettings()), DEFAULTS)

  const write = storage.writes[storage.writes.length - 1]
  assert.equal(write.key, SETTINGS_KEY)
  assert.deepEqual(JSON.parse(write.value), DEFAULTS)
})

// ---------- 输出格式与质量 ----------

test('非法 outputFormat 回退 webp，枚举值大小写归一', () => {
  const { api } = load()
  assert.equal(api.applySettings({ outputFormat: 'gif' }).outputFormat, 'webp')
  assert.equal(api.applySettings({ outputFormat: 42 }).outputFormat, 'webp')
  assert.equal(api.applySettings({ outputFormat: 'WEBP' }).outputFormat, 'webp')
  assert.equal(api.applySettings({ outputFormat: 'JPEG' }).outputFormat, 'jpeg')
})

test('quality 先按两位小数取整再夹到 0.1..1', () => {
  const { api } = load()
  assert.equal(api.applySettings({ quality: 0 }).quality, 0.1)
  assert.equal(api.applySettings({ quality: 2 }).quality, 1)
  assert.equal(api.applySettings({ quality: 0.456 }).quality, 0.46)
  assert.equal(api.applySettings({ quality: 0.923 }).quality, 0.92)
})

test('outputFormat=jpeg 时 BMP 冒充 PNG 转成 JPEG，quality 传给 toBlob', async () => {
  const { out, formatDocument } = await convertBmpWith({ outputFormat: 'jpeg', quality: 0.5 })
  assert.ok(out)
  assert.equal(out.file.type, 'image/jpeg')
  assert.equal(out.file.name.endsWith('.jpg'), true)
  assert.equal(out.to, 'image/jpeg')
  assert.equal(formatDocument.blobCalls.length, 1)
  assert.deepEqual(formatDocument.blobCalls[0], { type: 'image/jpeg', quality: 0.5, argCount: 3 })
})

test('outputFormat=webp 时 BMP 冒充 PNG 转成 WebP，quality 传给 toBlob', async () => {
  const { out, formatDocument } = await convertBmpWith({ outputFormat: 'webp', quality: 0.5 })
  assert.ok(out)
  assert.equal(out.file.type, 'image/webp')
  assert.equal(out.file.name.endsWith('.webp'), true)
  assert.equal(out.to, 'image/webp')
  assert.equal(formatDocument.blobCalls.length, 1)
  assert.deepEqual(formatDocument.blobCalls[0], { type: 'image/webp', quality: 0.5, argCount: 3 })
})

test('默认 outputFormat=webp 时输出 WebP，toBlob 带上默认 quality', async () => {
  const { out, formatDocument } = await convertBmpWith({})
  assert.ok(out)
  assert.equal(out.file.type, 'image/webp')
  assert.equal(out.file.name.endsWith('.webp'), true)
  assert.equal(out.to, 'image/webp')
  assert.equal(formatDocument.blobCalls.length, 1)
  assert.deepEqual(formatDocument.blobCalls[0], { type: 'image/webp', quality: 0.92, argCount: 3 })
})

test('请求 jpeg 但 canvas 实际返回 PNG 时以实际类型为准回退 .png', async () => {
  const { out, formatDocument } = await convertBmpWith(
    { outputFormat: 'jpeg', quality: 0.5 },
    { actualType: () => 'image/png' },
  )
  assert.ok(out)
  assert.equal(formatDocument.blobCalls[0].type, 'image/jpeg')
  assert.equal(out.file.type, 'image/png')
  assert.equal(out.file.name.endsWith('.png'), true)
  assert.equal(out.to, 'image/png')
})

test('JPEG 转换多建一张白底画布，PNG/WebP 不额外建', async () => {
  const png = await convertBmpWith({ outputFormat: 'png' })
  const jpeg = await convertBmpWith({ outputFormat: 'jpeg' })
  const webp = await convertBmpWith({ outputFormat: 'webp' })
  assert.equal(png.formatDocument.canvases.length, 2)
  assert.equal(jpeg.formatDocument.canvases.length, png.formatDocument.canvases.length + 1)
  assert.equal(webp.formatDocument.canvases.length, png.formatDocument.canvases.length)
})

// ---------- 行为接线 ----------

class FakeDataTransfer {
  constructor() {
    this.items = {
      list: [],
      add(file) {
        this.list.push(file)
      },
    }
    this.files = this.items.list
    this.data = new Map()
  }
  setData(type, value) {
    this.data.set(type, String(value))
  }
  getData(type) {
    return this.data.get(type) || ''
  }
}

class FakeDragEvent {
  constructor(type, init = {}) {
    this.type = type
    this.bubbles = Boolean(init.bubbles)
    this.cancelable = Boolean(init.cancelable)
    this.composed = Boolean(init.composed)
    this.dataTransfer = init.dataTransfer || null
  }
}

function createDropSink(document) {
  const drops = []
  const waiters = []
  // client.js 只认真正的合成器卡片，并把 drop 派发到该元素；body 只是兜底陷阱。
  const card = {
    dispatchEvent(event) {
      drops.push(event)
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]()) waiters.splice(i, 1)
      }
      return true
    },
  }
  document.querySelector = (selector) => (selector === '[data-composer-card]' ? card : null)
  document.body.dispatchEvent = () => {
    throw new Error('reroute 必须派发到 composer card，不得落到 document.body')
  }
  return {
    card,
    drops,
    wait(count = 1, timeout = 2000) {
      if (drops.length >= count) return Promise.resolve(drops[count - 1])
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待第 ${count} 次重路由超时`)), timeout)
        waiters.push(() => {
          if (drops.length < count) return false
          clearTimeout(timer)
          resolve(drops[count - 1])
          return true
        })
      })
    },
  }
}

async function settle(rounds = 4) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve))
}

function loadBridge(options = {}) {
  const document = createEventDocument()
  // 事件桩只负责监听器；转换路径（BMP -> canvas -> WebP）还需要 createElement。
  document.createElement = createDocument().createElement
  const sink = createDropSink(document)
  const loaded = load({
    document,
    DataTransfer: FakeDataTransfer,
    DragEvent: FakeDragEvent,
    Event: options.Event,
    ClipboardEvent: options.ClipboardEvent,
  })
  const release = loaded.api.install()
  const paste = document.listeners.find((entry) => entry.type === 'paste')
  assert.ok(paste, 'install() 必须注册 paste 监听')
  return { ...loaded, document, sink, paste, release }
}

function pasteEvent(files) {
  return {
    clipboardData: { files },
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true
    },
    stopPropagation() {
      this.stopped = true
    },
  }
}

test('maxFiles=1 时两文件粘贴不 claim 也不 preventDefault', async () => {
  const bridge = loadBridge()
  bridge.api.resetSettings()
  bridge.api.applySettings({ maxFiles: 1 })

  const event = pasteEvent([pngFile('a.png'), pngFile('b.png')])
  bridge.paste.listener(event)
  await settle()

  assert.equal(event.__dshPasteImageHandled, undefined)
  assert.equal(event.prevented, false)
  assert.equal(bridge.sink.drops.length, 0)
  assert.equal(bridge.api.getSettings().maxFiles, 1)
  bridge.release()
})

test('enabled=false 时普通粘贴不被接管，enabled=true 时接管并重路由', async () => {
  const bridge = loadBridge()

  bridge.api.applySettings({ enabled: false })
  const ignored = pasteEvent([pngFile('shot.png')])
  bridge.paste.listener(ignored)
  await settle()
  assert.equal(ignored.__dshPasteImageHandled, undefined)
  assert.equal(ignored.prevented, false)
  assert.equal(bridge.sink.drops.length, 0)

  bridge.api.applySettings({ enabled: true })
  const claimed = pasteEvent([pngFile('shot.png')])
  bridge.paste.listener(claimed)
  const drop = await bridge.sink.wait(1)
  assert.equal(claimed.__dshPasteImageHandled, true)
  assert.equal(claimed.prevented, true)
  assert.equal(claimed.stopped, true)
  assert.equal(drop.type, 'drop')
  assert.equal(drop.dataTransfer.files.length, 1)
  assert.equal(drop.dataTransfer.files[0].name, 'shot.png')
  bridge.release()
})

test('convertBmp=false 时 BMP 冒充 PNG 原样保留，true 时转成默认 WebP', async () => {
  const { api } = load()
  const bmp = makeBmp(2, 2, [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 255],
  ])

  api.applySettings({ convertBmp: false })
  assert.equal(await api.normalize(new File([bmp], 'wechat.png', { type: 'image/png' })), null)

  api.applySettings({ convertBmp: true })
  const out = await api.normalize(new File([bmp], 'wechat.png', { type: 'image/png' }))
  assert.ok(out)
  assert.equal(out.file.type, 'image/webp')
  assert.equal(api.sniff(new Uint8Array(await out.file.arrayBuffer())), 'image/png')
})

test('maxSide=512 时长边 1024 的 BMP 输出 512 宽', async () => {
  const { api } = load()
  const pixels = Array.from({ length: 1024 * 4 }, (_, i) => [i & 0xff, (i * 3) & 0xff, (i * 5) & 0xff])
  const bmp = makeBmp(1024, 4, pixels)

  api.applySettings({ maxSide: 512 })
  const out = await api.normalize(new File([bmp], 'wide.png', { type: 'image/png' }))
  assert.ok(out)
  assert.equal(out.width, 512)
  assert.equal(out.height, 2)
  assert.equal(out.file.type, 'image/webp')
})

test('logConversions=false 时不打调试日志，true 时打一条', async () => {
  const bridge = loadBridge()
  const bmp = makeBmp(2, 2, [
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
    [255, 255, 255],
  ])

  bridge.api.applySettings({ logConversions: false })
  bridge.paste.listener(pasteEvent([new File([bmp], 'wechat.png', { type: 'image/png' })]))
  await bridge.sink.wait(1)
  assert.equal(bridge.logs.length, 0)

  bridge.api.applySettings({ logConversions: true })
  bridge.paste.listener(pasteEvent([new File([bmp], 'wechat.png', { type: 'image/png' })]))
  await bridge.sink.wait(2)
  assert.equal(bridge.logs.length, 1)
  assert.match(bridge.logs[0], /^\[dsh-paste-image\] image\/png -> image\/webp 2x2$/)
  bridge.release()
})

// ---------- 页面注册契约 ----------

function createReactStub() {
  return {
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children } }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useMemo(factory) {
      return factory()
    },
    useRef(initial) {
      return { current: initial }
    },
    useCallback(callback) {
      return callback
    },
  }
}

function renderTree(node) {
  if (Array.isArray(node)) return node.map(renderTree)
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') return renderTree(node.type(node.props))
  const children = Array.isArray(node.props.children) ? node.props.children.map(renderTree) : []
  return { type: node.type, props: { ...node.props, children } }
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit))
    return
  }
  if (node === null || node === undefined || typeof node !== 'object') return
  visit(node)
  walk(node.props.children, visit)
}

function flattenText(node) {
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(flattenText).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node === 'object') return flattenText(node.props.children)
  return ''
}

function loadPlugin() {
  let definition = null
  const document = createEventDocument()
  const loaded = load({
    document,
    window: {
      __ModuleLoader__: {
        load(value) {
          definition = value
        },
      },
    },
  })
  assert.ok(definition, 'client.js 必须调用 window.__ModuleLoader__.load')
  return { ...loaded, document, definition }
}

function applyPlugin(definition, react, options = {}) {
  const effects = []
  const injections = []
  const registrations = []
  const locales = []
  // 模拟 DSH locale 服务：bind() 返回的函数始终按当前 active locale 解析，
  // 与真实服务一致——切换语言后无需重新 bind，同一个 t 就能取到新文案。
  const localeState = { active: options.activeLocale || 'zh' }
  const setLocale = (lang) => {
    localeState.active = lang
  }
  const ctx = {
    effect(callback, label) {
      effects.push(label)
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    slots: {
      inject(name, factory) {
        injections.push({ name, factory })
      },
      register(meta, component) {
        registrations.push({ meta, component })
        return () => {}
      },
    },
    locale: {
      register(namespace, dictionaries) {
        locales.push({ namespace, dictionaries })
        return () => {}
      },
      bind(namespace) {
        // 真实 locale.bind 按 active locale + fallback chain 解析；这里复刻同一语义：
        // 缺失的语言/键回退到 en，仍缺则回退到 key 本身。每次调用都读当前 active。
        return (key) => {
          const entry = locales.find((item) => item.namespace === namespace)
          const dictionaries = entry ? entry.dictionaries : {}
          const active = dictionaries[localeState.active] || {}
          const fallback = dictionaries.en || {}
          return active[key] || fallback[key] || key
        }
      },
    },
  }
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  plugin.apply(ctx)
  return { ctx, effects, injections, registrations, locales, plugin, setLocale, localeState }
}

test('模块加载器保留 plugins.row.config 行配置入口，key 与 locale 固定', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())

  assert.deepEqual(applied.effects, ['paste-image', 'paste-image: settings dictionaries'])
  assert.equal(applied.locales.length, 1)
  assert.equal(applied.locales[0].namespace, 'dsh-paste-image:settings')
  assert.ok(applied.locales[0].dictionaries.zh.summary, 'zh 词典必须带 summary')
  assert.ok(applied.locales[0].dictionaries.en.summary, 'en 词典必须带 summary')

  const rowInjection = applied.injections.find((entry) => entry.name === 'plugins.row.config')
  assert.ok(rowInjection, '必须保留 plugins.row.config 注入')
  const disposer = rowInjection.factory()
  assert.equal(typeof disposer, 'function')

  const rowRegistration = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config')
  assert.ok(rowRegistration, '必须保留插件页行配置注册')
  const { meta, component } = rowRegistration
  assert.deepEqual(plain(meta), {
    name: 'plugins.row.config',
    key: 'dsh-paste-image#paste-image',
    locale: 'dsh-paste-image:settings',
  })
  assert.equal(typeof component, 'function')
})

test('模块加载器把设置侧栏入口注册到 settings.section，label 本地化且复用表单', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())

  const dictionaries = applied.locales[0].dictionaries
  assert.equal(dictionaries.zh['section.title'], '粘贴任意图片')
  assert.equal(dictionaries.en['section.title'], 'Paste any image')

  const sectionInjection = applied.injections.find((entry) => entry.name === 'settings.section')
  assert.ok(sectionInjection, '必须注入 settings.section 槽位')
  sectionInjection.factory()
  const section = applied.registrations.find((entry) => entry.meta.name === 'settings.section')
  assert.ok(section, '必须注册 settings.section 条目')
  assert.deepEqual(plain(section.meta), {
    name: 'settings.section',
    id: 'dsh-paste-image#paste-image',
    order: 27,
    locale: 'dsh-paste-image:settings',
  })
  assert.equal(typeof section.meta.label, 'function')
  assert.equal(section.meta.label(), '粘贴任意图片')

  // 宿主只传 close，不传 view：Page 必须直接渲染完整表单。
  const elements = []
  walk(renderTree(section.component({ close() {} })), (node) => elements.push(node))
  assert.equal(elements.filter((node) => node.type === 'input' && node.props.type === 'number').length, 2)
  assert.equal(elements.filter((node) => node.type === 'input' && node.props.type === 'range').length, 1)
  assert.equal(elements.filter((node) => node.type === 'select').length, 0, '输出格式改为分段选择，不再有下拉框')
  const radios = elements.filter((node) => node.type === 'button' && node.props.role === 'radio')
  assert.equal(radios.length, 3)
  assert.equal(radios.filter((node) => node.props['aria-checked'] === true).length, 1)
  assert.equal(elements.filter((node) => node.type === 'button').length, 5)
  assert.ok(!elements.some((node) => node.type === 'button' && node.props.key === 'save'), '不再渲染保存按钮')
})

test('分组标题经过 t() 本地化，不显示原始 group* key', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const dictionaries = applied.locales[0].dictionaries

  for (const [lang, visible, advanced] of [
    ['zh', ['输出格式与质量', '数量与上限', '高级设置'], ['格式转换', '系统']],
    ['en', ['Output format & quality', 'Count & limits', 'Advanced'], ['Format conversion', 'System']],
  ]) {
    const dict = dictionaries[lang]
    const t = (key) => dict[key] || key
    loaded.api.resetSettings()
    const collapsed = textLeaves(renderTree(Page({ view: 'page', t })))
    for (const title of visible) assert.ok(collapsed.includes(title), `${lang} 必须显示分组标题 ${title}`)
    for (const title of advanced) assert.ok(!collapsed.includes(title), `${lang} 高级设置收起时不显示 ${title}`)

    // 有高级项偏离默认时自动展开，标题与子分节随之出现。
    loaded.api.applySettings({ convertSvg: false })
    const expanded = textLeaves(renderTree(Page({ view: 'page', t })))
    for (const title of advanced) assert.ok(expanded.includes(title), `${lang} 展开后必须显示 ${title}`)

    for (const key of ['groupLimits', 'groupOutput', 'groupAdvanced', 'groupConvert', 'groupSystem']) {
      assert.ok(!collapsed.includes(key) && !expanded.includes(key), `${lang} 分组标题不得出现原始 key ${key}`)
    }
  }
  loaded.api.resetSettings()
})

test('样式全部使用 DSH 令牌且没有硬编码颜色，分段选择有选中态', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const elements = []
  walk(renderTree(Page({ view: 'page', t: (key) => key })), (node) => elements.push(node))

  const styleNode = elements.find((node) => node.type === 'style')
  assert.ok(styleNode, '设置页必须自带作用域样式')
  const css = flattenText(styleNode)
  assert.ok(css.length > 500, '样式表必须包含完整设置页规则')
  for (const token of [
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-brand-primary',
    '--dsw-alias-button-primary-fill',
    '--dsw-alias-label-primary-foreground',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-radius-md',
    '--dsw-radius-sm',
  ]) {
    assert.ok(css.includes('var(' + token + ')'), '样式必须使用 DSH 令牌 ' + token)
  }
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, '样式不得硬编码十六进制颜色')
  assert.doesNotMatch(css, /\b(?:rgb|rgba|hsl|hsla)\(/i, '样式不得硬编码 rgb/hsl 颜色')
  assert.ok(
    css.includes('.dsh-pi-seg-opt[aria-checked="true"]{background:var(--dsw-alias-button-primary-fill)'),
    '选中态使用主按钮填充令牌',
  )

  const radios = elements.filter((node) => node.type === 'button' && node.props.role === 'radio')
  assert.deepEqual(
    radios.map((node) => node.props.children[0]),
    ['PNG', 'JPEG', 'WebP'],
  )
  assert.deepEqual(
    radios.map((node) => node.props['aria-checked']),
    [false, false, true],
  )
  assert.equal(radios[2].props.className, 'dsh-pi-seg-opt')
})

test('summary 视图输出单行状态字符串并带上输出格式', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const t = (key) =>
    ({ summary: 'Image paste conversion', summaryEnabled: 'enabled', summaryDisabled: 'disabled' })[key] || key

  loaded.api.resetSettings()
  const enabled = flattenText(renderTree(Page({ view: 'summary', t })))
  assert.equal(typeof enabled, 'string')
  assert.ok(!enabled.includes('\n'), 'summary 必须是单行')
  assert.match(enabled, /WebP/)
  assert.match(enabled, /enabled/)

  loaded.api.applySettings({ enabled: false })
  const disabled = flattenText(renderTree(Page({ view: 'summary', t })))
  assert.equal(typeof disabled, 'string')
  assert.match(disabled, /disabled/)
  assert.match(disabled, /WebP/)

  loaded.api.applySettings({ outputFormat: 'jpeg' })
  const jpeg = flattenText(renderTree(Page({ view: 'summary', t })))
  assert.equal(typeof jpeg, 'string')
  assert.ok(!jpeg.includes('\n'), 'summary 必须是单行')
  assert.match(jpeg, /JPEG/)
  assert.doesNotMatch(jpeg, /WebP/)

  loaded.api.applySettings({ outputFormat: 'png' })
  const png = flattenText(renderTree(Page({ view: 'summary', t })))
  assert.match(png, /PNG/)
  assert.match(png, /lossless/, 'PNG 摘要显示无损而不是质量百分比')
  assert.doesNotMatch(png, /%/, 'PNG 摘要不带质量百分比')
  loaded.api.resetSettings()
})

test('page 视图默认渲染主开关、2 个数字、格式分段与质量滑杆，高级设置默认收起', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const t = (key) => key

  loaded.api.resetSettings()
  const collect = () => {
    const nodes = []
    walk(renderTree(Page({ view: 'page', t })), (node) => nodes.push(node))
    return nodes
  }
  const elements = collect()
  const inputsOf = (nodes, type) => nodes.filter((node) => node.type === 'input' && node.props.type === type)
  const checkboxes = inputsOf(elements, 'checkbox')
  const numbers = inputsOf(elements, 'number')
  const ranges = inputsOf(elements, 'range')
  const buttons = elements.filter((node) => node.type === 'button')

  // 高级设置默认收起：主开关是唯一默认可见的复选框。
  assert.equal(checkboxes.length, 1)
  assert.equal(checkboxes[0].props.checked, true)
  assert.equal(numbers.length, 2)
  assert.equal(ranges.length, 1)
  assert.equal(elements.filter((node) => node.type === 'select').length, 0)
  assert.equal(buttons.length, 5)

  assert.deepEqual(
    numbers.map((node) => node.props.value),
    ['8', '4096'],
  )
  assert.deepEqual(
    numbers.map((node) => node.props.min),
    [1, 512],
  )
  assert.deepEqual(
    numbers.map((node) => node.props.max),
    [8, 8192],
  )
  assert.deepEqual(
    numbers.map((node) => node.props.step),
    [1, 256],
  )
  assert.deepEqual(
    numbers.map((node) => node.props.title),
    ['1–8', '512–8192'],
  )
  assert.equal(typeof numbers[0].props.onBlur, 'function', '数字框失焦提交')
  assert.equal(typeof numbers[0].props.onKeyDown, 'function', '数字框回车提交')

  // 保存按钮已移除：所有按钮都是 type=button，没有 key=save。
  assert.ok(!buttons.some((node) => node.props.key === 'save'), '不再渲染保存按钮')
  assert.ok(
    buttons.every((node) => node.props.type === 'button'),
    '所有按钮显式声明 type=button',
  )
  const radios = buttons.filter((node) => node.props.role === 'radio')
  assert.equal(radios.length, 3)
  assert.deepEqual(
    radios.map((node) => node.props['aria-checked']),
    [false, false, true],
  )

  // 质量走滑杆：默认 WebP 可编辑并显示百分比。
  assert.equal(ranges[0].props.value, 0.92)
  assert.equal(ranges[0].props.min, 0.1)
  assert.equal(ranges[0].props.max, 1)
  assert.equal(ranges[0].props.step, 0.01)
  assert.equal(ranges[0].props.disabled, undefined, 'WebP 质量滑杆不应被禁用')
  const readout = elements.find((node) => node.props && node.props.className === 'dsh-pi-readout')
  assert.equal(flattenText(readout), '92%')

  // PNG 无损：不渲染被禁用的质量滑杆，改为一句无损说明。
  loaded.api.applySettings({ outputFormat: 'png' })
  const pngElements = collect()
  assert.equal(inputsOf(pngElements, 'range').length, 0, 'PNG 无损时不渲染质量滑杆')
  const pngLeaves = textLeaves(pngElements)
  assert.ok(pngLeaves.includes('pngLossless'), 'PNG 下显示无损说明')
  assert.ok(!pngLeaves.includes('qualityHint'), 'PNG 下不显示质量滑杆文案')
  assert.equal(
    pngElements.find((node) => node.props && node.props.className === 'dsh-pi-readout'),
    undefined,
  )

  // JPEG/WebP 都重新显示质量滑杆，且不被禁用。
  for (const format of ['jpeg', 'webp']) {
    loaded.api.applySettings({ outputFormat: format })
    const nodes = collect()
    assert.equal(inputsOf(nodes, 'range').length, 1, format + ' 必须显示质量滑杆')
    assert.equal(inputsOf(nodes, 'range')[0].props.disabled, undefined, format + ' 质量滑杆不得被禁用')
    assert.ok(textLeaves(nodes).includes('qualityHint'), format + ' 显示质量说明')
  }

  // 高级设置默认收起；只要有高级项偏离默认，就默认展开并标出「已自定义」。
  loaded.api.applySettings({ outputFormat: 'webp', convertSvg: false })
  const openElements = collect()
  const openCheckboxes = inputsOf(openElements, 'checkbox')
  assert.equal(openCheckboxes.length, 6, '展开后 6 个复选框')
  assert.equal(openCheckboxes.filter((node) => node.props.checked).length, 5, 'convertSvg 关闭后其余保持开启')
  const toggle = openElements.find((node) => node.type === 'button' && node.props.className === 'dsh-pi-adv-toggle')
  assert.equal(toggle.props['aria-expanded'], true)
  assert.ok(textLeaves(openElements).includes('customized'))
  assert.ok(textLeaves(openElements).includes('formatHint'))
  loaded.api.resetSettings()
})

test('zh/en 字典包含求 star 文案，页面从字典取词而非显示原始 key', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const dictionaries = applied.locales[0].dictionaries

  const expected = {
    zh: { prompt: '如果这款插件帮到了你，欢迎到 GitHub 点个 star ⭐', link: '去 dsh-paste-image 点个 star' },
    en: {
      prompt: 'If this plugin has been useful, give it a star on GitHub ⭐',
      link: 'Star dsh-paste-image on GitHub',
    },
  }
  for (const [lang, texts] of Object.entries(expected)) {
    const dict = dictionaries[lang]
    assert.equal(dict.starPrompt, texts.prompt, lang + ' 字典必须提供 starPrompt 文案')
    assert.equal(dict.starLink, texts.link, lang + ' 字典必须提供 starLink 文案')

    const t = (key) => dict[key] || key
    const elements = []
    walk(renderTree(Page({ view: 'page', t })), (node) => elements.push(node))
    const starNodes = elements.filter((node) => node.props && node.props.key === 'star')
    assert.equal(starNodes.length, 1, lang + ' 页面必须恰好渲染一个 star 行')
    const textsInTree = JSON.stringify(starNodes[0])
    assert.ok(textsInTree.includes(texts.prompt), lang + ' star 引导语必须来自字典，不得是原始 key')
    assert.ok(textsInTree.includes(texts.link), lang + ' star 链接文字必须来自字典，不得是原始 key')
    assert.ok(!textsInTree.includes('starPrompt'), lang + ' 不得出现原始 key starPrompt')
    assert.ok(!textsInTree.includes('starLink'), lang + ' 不得出现原始 key starLink')
  }
})

test('求 star 外链指向仓库，target/rel 正确且位于页尾', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const elements = []
  walk(renderTree(Page({ view: 'page', t: (key) => key })), (node) => elements.push(node))

  const links = elements.filter((node) => node.type === 'a')
  assert.equal(links.length, 1, '页面必须恰好渲染一个外链')
  assert.equal(links[0].props.href, 'https://github.com/pengtang1024/dsh-paste-image')
  assert.equal(links[0].props.target, '_blank')
  assert.equal(links[0].props.rel, 'noopener noreferrer')

  // 求 star 入口只用 span/a，不引入任何新控件。
  assert.equal(elements.filter((node) => node.type === 'input' && node.props.type === 'checkbox').length, 1)
  assert.equal(elements.filter((node) => node.type === 'input' && node.props.type === 'number').length, 2)
  assert.equal(elements.filter((node) => node.type === 'input' && node.props.type === 'range').length, 1)
  assert.equal(elements.filter((node) => node.type === 'select').length, 0)
  assert.equal(elements.filter((node) => node.type === 'button').length, 5)
})

test('高级设置默认收起，展开后长说明与格式转换全部可达', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const dictionaries = applied.locales[0].dictionaries

  for (const lang of ['zh', 'en']) {
    const dict = dictionaries[lang]
    const t = (key) => dict[key] || key
    loaded.api.resetSettings()
    const collapsed = []
    walk(renderTree(Page({ view: 'page', t })), (node) => collapsed.push(node))
    const collapsedJson = JSON.stringify(collapsed)

    // 长说明与格式转换收进高级设置；质量说明与滑杆直接相关，保持常驻。
    assert.ok(!collapsedJson.includes(dict.formatHint), lang + ' 默认不应常驻 formatHint 全文')
    assert.ok(!collapsedJson.includes(dict.convertXpm), lang + ' 默认不应常驻格式转换开关')
    assert.ok(collapsedJson.includes(dict.qualityHint), lang + ' 质量说明应常驻在滑杆旁')

    const toggle = collapsed.find((node) => node.type === 'button' && node.props.className === 'dsh-pi-adv-toggle')
    assert.ok(toggle, lang + ' 必须有一个高级设置展开入口')
    assert.equal(toggle.props['aria-expanded'], false, lang + ' 默认必须收起')
    assert.ok(flattenText(toggle).includes(dict.moreHints), lang + ' 收起时显示详情文案')

    loaded.api.applySettings({ convertIco: false })
    const expanded = []
    walk(renderTree(Page({ view: 'page', t })), (node) => expanded.push(node))
    const full = JSON.stringify(expanded)
    for (const key of ['formatHint', 'convertXpm', 'convertBmp', 'convertSvg', 'convertIco', 'logConversions']) {
      assert.ok(full.includes(dict[key]), lang + ' 展开后必须保留 ' + key + ' 文案')
    }
    const openToggle = expanded.find((node) => node.type === 'button' && node.props.className === 'dsh-pi-adv-toggle')
    assert.equal(openToggle.props['aria-expanded'], true, lang + ' 展开后 aria-expanded 必须为 true')
    assert.ok(flattenText(openToggle).includes(dict.lessHints), lang + ' 展开后应显示收起')
    assert.ok(full.includes(dict.customized), lang + ' 有高级项被改动后显示已自定义标记')
  }
  loaded.api.resetSettings()
})

test('布局契约：样式注入、分区发丝线、主开关轨道、范围标注与页尾结构', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const elements = []
  walk(renderTree(Page({ view: 'page', t: (key) => key })), (node) => elements.push(node))

  const page = elements.find((node) => node.props && node.props.className === 'dsh-pi-page')
  assert.ok(page, '外层容器使用 dsh-pi-page 样式')
  const css = flattenText(elements.find((node) => node.type === 'style'))
  assert.ok(/\.dsh-pi-page\{[^}]*padding:16px 18px 12px/.test(css), '卡片保留紧凑内边距')
  assert.ok(/\.dsh-pi-section\{[^}]*border-top:1px solid var\(--dsw-alias-border-l1\)/.test(css), '分区顶部使用发丝线')
  assert.ok(/\.dsh-pi-row\{[^}]*min-height:28px/.test(css), '行高保持 28px')
  assert.ok(/\.dsh-pi-track\{[^}]*width:34px/.test(css), '主开关轨道宽 34px')
  assert.ok(/\.dsh-pi-range\{[^}]*accent-color:var\(--dsw-alias-brand-primary\)/.test(css), '滑杆沿用品牌色')
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), '尊重减少动效偏好')

  const starRow = elements.find((node) => node.props && node.props.key === 'star')
  assert.ok(starRow, 'star 行保留')
  assert.equal(starRow.props.className, 'dsh-pi-star')
  assert.ok(/\.dsh-pi-star\{[^}]*border-top:1px solid var\(--dsw-alias-border-l1\)/.test(css), 'star 行上方有发丝线')
  const link = elements.find((node) => node.type === 'a')
  assert.equal(link.props.className, 'dsh-pi-star-link')
  assert.ok(/\.dsh-pi-star-link\{[^}]*cursor:pointer/.test(css), 'star 外链保持可点击光标')
  assert.ok(/\.dsh-pi-star-link:hover\{[^}]*text-decoration:underline/.test(css))

  const leaves = textLeaves(renderTree(Page({ view: 'page', t: (key) => key })))
  for (const range of ['1–8', '512–8192']) assert.ok(leaves.includes(range), '数字输入必须标注可调范围 ' + range)
  assert.ok(
    elements.some((node) => node.props && node.props.className === 'dsh-pi-switch'),
    '主开关使用 dsh-pi-switch',
  )
  assert.ok(elements.some((node) => node.props && node.props.className === 'dsh-pi-track'))
  const footer = elements.find((node) => node.props && node.props.className === 'dsh-pi-footer')
  assert.ok(footer, '页脚操作行保留')
  const status = elements.find((node) => node.props && node.props.role === 'status')
  assert.ok(status, '页脚必须有 status 区域')
  assert.equal(status.props['aria-live'], 'polite')
})

test('apply(ctx) 在没有 slots/locale 时仍立即安装 paste/drop 监听', () => {
  const loaded = loadPlugin()
  const effects = []
  const disposers = []
  const ctx = {
    effect(callback, label) {
      effects.push(label)
      const disposer = callback()
      disposers.push(typeof disposer === 'function' ? disposer : () => {})
      return disposer
    },
  }
  const plugin = loaded.definition.factory((name) => {
    assert.equal(name, 'react')
    return createReactStub()
  })
  // module-level inject 必须同时声明 slots/locale：cordis guard 只放行声明过的服务读取。
  assert.deepEqual(Object.keys(plugin), ['inject', 'apply'])
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale'])

  plugin.apply(ctx)

  // 配置页服务缺失只留一行 debug（load() 的 vm console 统一记入 logs），不阻塞粘贴链路。
  const debugLines = loaded.logs.filter((line) => line.startsWith('[dsh-paste-image] settings page unavailable: '))
  assert.equal(debugLines.length, 1)
  assert.match(debugLines[0], /^\[dsh-paste-image\] settings page unavailable: /)

  assert.deepEqual(
    loaded.document.listeners.map((entry) => entry.type),
    ['paste', 'drop'],
  )
  assert.deepEqual(effects, ['paste-image'])
  disposers[0]()
  assert.equal(loaded.document.listeners.length, 0)
})

// 复刻 cordis 的 guard：只有 factory 声明过 inject 的服务名才可以读取，否则抛错。
// effect 是 ctx 内建方法（reflect.ts 的 isSpecialProperty），不走 inject 白名单。
// 对应 reflect.ts:152 `cannot get property ... without inject` / :172 `prop in fiber.inject` 放行。
const GUARD_BUILTINS = ['effect']
function guardedContext(target, declared) {
  const allowed = [...declared, ...GUARD_BUILTINS]
  return new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'string' && !allowed.includes(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return Reflect.get(object, prop, receiver)
    },
  })
}

test('guard 语义回归：factory 必须声明 locale，声明后 ctx.locale 可读且配置页直接注册', () => {
  const loaded = loadPlugin()
  const plugin = loaded.definition.factory((name) => {
    assert.equal(name, 'react')
    return createReactStub()
  })
  assert.ok(plugin.inject.includes('slots'), 'factory 必须声明 slots')
  assert.ok(plugin.inject.includes('locale'), 'factory 必须声明 locale（否则 ctx.locale 被 guard 拦截）')

  // 反证：按旧的 inject: ['slots'] 构造 guard，读 ctx.locale 必抛错。
  const oldGuard = guardedContext({ slots: {}, locale: {} }, ['slots'])
  assert.throws(() => oldGuard.locale, /cannot get property "locale" without inject/)

  const effects = []
  const slotInjections = []
  const registrations = []
  const locales = []
  const target = {
    effect(callback, label) {
      effects.push(label)
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    slots: {
      inject(name, factory) {
        slotInjections.push({ name, factory })
      },
      register(meta, component) {
        registrations.push({ meta, component })
        return () => {}
      },
    },
    locale: {
      register(namespace, dictionaries) {
        locales.push({ namespace, dictionaries })
        return () => {}
      },
      bind(namespace) {
        return (key) => key
      },
    },
  }
  const ctx = guardedContext(target, Array.from(plugin.inject))
  // 新声明下两个服务都可读；这正是 0.4.2 缺失的一环。
  assert.equal(ctx.locale, target.locale)
  assert.equal(ctx.slots, target.slots)

  plugin.apply(ctx)
  assert.deepEqual(effects, ['paste-image', 'paste-image: settings dictionaries'])
  assert.equal(locales.length, 1)
  assert.equal(locales[0].namespace, 'dsh-paste-image:settings')
  assert.equal(slotInjections.length, 2)
  assert.deepEqual(
    slotInjections.map((entry) => entry.name),
    ['settings.section', 'plugins.row.config'],
  )
  const rowInjection = slotInjections.find((entry) => entry.name === 'plugins.row.config')
  rowInjection.factory()
  assert.equal(registrations.length, 1)
  slotInjections.find((entry) => entry.name === 'settings.section').factory()
  assert.equal(registrations.length, 2)
  assert.deepEqual(plain(registrations.find((entry) => entry.meta.name === 'plugins.row.config').meta), {
    name: 'plugins.row.config',
    key: 'dsh-paste-image#paste-image',
    locale: 'dsh-paste-image:settings',
  })

  // pageRegistered 幂等：重复 apply 不重复注册词典/槽位。
  plugin.apply(ctx)
  assert.equal(locales.length, 1)
  assert.equal(slotInjections.length, 2)
  assert.equal(registrations.length, 2)
  assert.deepEqual(effects, ['paste-image', 'paste-image: settings dictionaries', 'paste-image'])

  const debugLines = loaded.logs.filter((line) => line.startsWith('[dsh-paste-image] settings page unavailable: '))
  assert.equal(debugLines.length, 0)
})

// ---------- 多语跟随：设置页文案跟随 DSH 当前语言 ----------

// 宿主是通过 locale.bind(NS) 把 t 传给 Page 的；测试也走同一路径，才能验证真实跟随语义。
function boundPage(applied, react) {
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  return { Page, t: applied.ctx.locale.bind(NS) }
}

// 只收集文本叶子，不把 React 节点的 props.key 元数据误判成「原始 key 泄漏」。
// 作用域样式表（<style>）不是界面文案，整段跳过。
function textLeaves(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    node.forEach((child) => textLeaves(child, out))
    return out
  }
  if (typeof node === 'object' && node.props) {
    if (node.type === 'style') return out
    textLeaves(node.props.children, out)
  }
  return out
}

test('设置页字典覆盖插件全部七语，各语 key 集合一致、无空缺、无原始 key', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  const dictionaries = applied.locales[0].dictionaries

  assert.deepEqual(Object.keys(dictionaries).sort(), [...SUPPORTED_LOCALES].sort(), '字典必须恰好覆盖七语')
  assert.ok(!('ja' in dictionaries), 'ja 没有插件译文，不得编造低质字典，交由 DSH fallback')

  const zhKeys = Object.keys(dictionaries.zh).sort()
  assert.ok(zhKeys.length >= 30, 'zh 字典必须含设置页全部文案 key')
  for (const lang of SUPPORTED_LOCALES) {
    assert.deepEqual(Object.keys(dictionaries[lang]).sort(), zhKeys, lang + ' 字典 key 集合必须与 zh 一致')
    for (const key of zhKeys) {
      const value = dictionaries[lang][key]
      assert.equal(typeof value, 'string', lang + '.' + key + ' 必须是字符串')
      assert.ok(value.trim().length > 0, lang + '.' + key + ' 不得为空')
      assert.notEqual(value, key, lang + '.' + key + ' 不得把原始 key 当文案')
    }
  }
  // 每语与 zh 至少在若干核心文案上确实不同，防止「复制英文了事」。
  for (const lang of SUPPORTED_LOCALES.filter((code) => code !== 'zh')) {
    const diffs = ['groupOutput', 'enabled', 'reset', 'starPrompt'].filter(
      (key) => dictionaries[lang][key] !== dictionaries.zh[key],
    )
    assert.equal(diffs.length, 4, lang + ' 核心文案必须与 zh 有实际差异')
  }
  // 即时生效改版新增的文案七语齐备，已下线的保存/草稿文案清理干净。
  for (const key of ['resetConfirm', 'customized', 'lossless', 'pngLossless']) {
    assert.ok(key in dictionaries.zh, 'zh 字典必须提供新文案 key ' + key)
  }
  for (const removed of ['save', 'unsaved', 'groupActions']) {
    for (const lang of SUPPORTED_LOCALES) {
      assert.ok(!(removed in dictionaries[lang]), lang + ' 字典不得残留已下线 key ' + removed)
    }
  }
})

test('同一个 bind 的 t 随 DSH active locale 切换取到对应语言文案，ja 走 fallback', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  const dictionaries = applied.locales[0].dictionaries
  const t = applied.ctx.locale.bind(NS)
  const keys = ['section.title', 'groupOutput', 'enabled', 'formatHint', 'starPrompt', 'summary']

  // zh/en 之外逐语验证：同一个 t，切换 active locale 后立即取到新语言。
  for (const lang of ['zh', 'es', 'fr', 'de', 'ru', 'pt']) {
    applied.setLocale(lang)
    for (const key of keys) assert.equal(t(key), dictionaries[lang][key], lang + '.' + key + ' 必须取到当前语言文案')
  }
  applied.setLocale('en')
  for (const key of keys) assert.equal(t(key), dictionaries.en[key], 'en.' + key + ' 必须取到英文文案')

  // ja 未注册译文，按 DSH fallback chain 回退到 en，而不是原始 key 或中文。
  applied.setLocale('ja')
  for (const key of keys) assert.equal(t(key), dictionaries.en[key], 'ja.' + key + ' 应回退到 en')
})

test('侧栏入口 label 跟随 active locale 切换，无需手动选语言', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  const dictionaries = applied.locales[0].dictionaries
  applied.injections.find((entry) => entry.name === 'settings.section').factory()
  const section = applied.registrations.find((entry) => entry.meta.name === 'settings.section')
  assert.equal(typeof section.meta.label, 'function', 'label 必须是函数，才能随语言切换重算')

  for (const lang of ['zh', 'es', 'de', 'ru']) {
    applied.setLocale(lang)
    assert.equal(section.meta.label(), dictionaries[lang]['section.title'], lang + ' 侧栏 label 必须跟随')
  }
})

test('多语页面渲染：文案全部来自当前语言字典，无原始 key 泄漏', () => {
  for (const lang of ['es', 'fr', 'de', 'ru', 'pt']) {
    const loaded = loadPlugin()
    const applied = applyPlugin(loaded.definition, createReactStub(), { activeLocale: lang })
    const page = boundPage(applied)
    applied.setLocale(lang)
    const dict = applied.locales[0].dictionaries[lang]
    const leaves = textLeaves(renderTree(page.Page({ view: 'page', t: page.t })))

    // 制造一个偏离默认的高级项，触发展开以覆盖 formatHint / 格式转换等全部文案。
    loaded.api.applySettings({ convertSvg: false })
    const openLeaves = textLeaves(renderTree(page.Page({ view: 'page', t: page.t })))
    const all = [...leaves, ...openLeaves]

    for (const key of [
      'section.title',
      'groupLimits',
      'groupOutput',
      'groupAdvanced',
      'groupConvert',
      'groupSystem',
      'enabled',
      'maxFiles',
      'maxSide',
      'outputFormat',
      'quality',
      'moreHints',
      'lessHints',
      'formatHint',
      'formatWebpHint',
      'qualityHint',
      'convertXpm',
      'convertBmp',
      'convertSvg',
      'convertIco',
      'logConversions',
      'reset',
      'note',
      'starPrompt',
      'starLink',
      'customized',
    ]) {
      assert.ok(all.includes(dict[key]), lang + ' 页面必须显示 ' + key + ' 的本地化文案')
    }
    // 文本叶子不得恰好等于任何字典 key（key 泄漏的唯一可靠判据）。
    const keySet = new Set(Object.keys(dict))
    for (const leaf of all) assert.ok(!keySet.has(leaf), lang + ' 文本叶子不得泄漏原始 key：' + leaf)
  }
})

test('summary 单行在多语下跟随 active locale，enabled/disabled 与格式分支不退化', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  const page = boundPage(applied)
  const dictionaries = applied.locales[0].dictionaries

  for (const lang of ['zh', 'fr', 'ru']) {
    applied.setLocale(lang)
    const dict = dictionaries[lang]
    loaded.api.resetSettings()
    const enabled = flattenText(renderTree(page.Page({ view: 'summary', t: page.t })))
    assert.equal(typeof enabled, 'string')
    assert.ok(!enabled.includes('\n'), lang + ' summary 必须单行')
    assert.ok(enabled.includes(dict.summary), lang + ' summary 前缀须跟随语言')
    assert.ok(enabled.includes(dict.summaryEnabled), lang + ' 启用态须跟随语言')
    assert.match(enabled, /WebP/)

    loaded.api.applySettings({ enabled: false, outputFormat: 'webp' })
    const disabled = flattenText(renderTree(page.Page({ view: 'summary', t: page.t })))
    assert.ok(!disabled.includes('\n'), lang + ' summary 必须单行')
    assert.ok(disabled.includes(dict.summaryDisabled), lang + ' 停用态须跟随语言')
    assert.match(disabled, /WebP/)
    assert.doesNotMatch(disabled, /PNG/)
  }
  loaded.api.resetSettings()
})

test('切换 active locale 后控件结构、取值与状态零退化', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  const page = boundPage(applied)
  loaded.api.resetSettings()

  const snapshot = () => {
    const elements = []
    walk(renderTree(page.Page({ view: 'page', t: page.t })), (node) => elements.push(node))
    return {
      checkboxes: elements.filter((n) => n.type === 'input' && n.props.type === 'checkbox').length,
      numbers: elements
        .filter((n) => n.type === 'input' && n.props.type === 'number')
        .map((n) => [n.props.value, n.props.min, n.props.max, n.props.step, n.props.disabled]),
      ranges: elements
        .filter((n) => n.type === 'input' && n.props.type === 'range')
        .map((n) => [String(n.props.value), n.props.min, n.props.max, n.props.step, n.props.disabled]),
      radios: elements
        .filter((n) => n.type === 'button' && n.props.role === 'radio')
        .map((n) => [n.props.children[0], n.props['aria-checked']]),
      buttons: elements.filter((n) => n.type === 'button').length,
      links: elements.filter((n) => n.type === 'a').map((n) => [n.props.href, n.props.target, n.props.rel]),
    }
  }
  const zh = snapshot()
  assert.deepEqual(
    zh.numbers.map((n) => n[0]),
    ['8', '4096'],
  )
  assert.deepEqual(zh.ranges, [['0.92', 0.1, 1, 0.01, undefined]], '默认 WebP 时质量滑杆应可编辑')
  assert.equal(zh.checkboxes, 1)
  assert.equal(zh.buttons, 5)
  assert.deepEqual(zh.radios, [
    ['PNG', false],
    ['JPEG', false],
    ['WebP', true],
  ])

  for (const lang of ['es', 'de', 'ru']) {
    applied.setLocale(lang)
    assert.deepEqual(snapshot(), zh, lang + ' 下功能结构不得随语言变化')
  }
  loaded.api.resetSettings()
})

test('服务就绪时同步注册配置页，不再走 ctx.inject 延迟兜底', () => {
  const loaded = loadPlugin()
  const injectCalls = []
  const ctx = {
    effect(callback, label) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject(names, callback) {
      injectCalls.push({ names, callback })
    },
    slots: {
      inject() {},
      register() {
        return () => {}
      },
    },
    locale: {
      register() {
        return () => {}
      },
    },
  }
  const plugin = loaded.definition.factory((name) => {
    assert.equal(name, 'react')
    return createReactStub()
  })
  plugin.apply(ctx)
  assert.equal(injectCalls.length, 0, "不得再调用 ctx.inject(['slots','locale'], cb) 兜底")
  const debugLines = loaded.logs.filter((line) => line.startsWith('[dsh-paste-image] settings page unavailable: '))
  assert.equal(debugLines.length, 0)
})

test('输出格式建议随选择切换，且与当前格式一一对应', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const dict = applied.locales[0].dictionaries.zh
  const t = (key) => dict[key] || key
  const allTips = ['formatPngHint', 'formatJpegHint', 'formatWebpHint']

  for (const [format, key] of [
    ['png', 'formatPngHint'],
    ['jpeg', 'formatJpegHint'],
    ['webp', 'formatWebpHint'],
  ]) {
    loaded.api.applySettings({ outputFormat: format })
    const leaves = textLeaves(renderTree(Page({ view: 'page', t })))
    assert.ok(leaves.includes(dict[key]), format + ' 必须显示对应建议 ' + key)
    for (const other of allTips.filter((item) => item !== key)) {
      assert.ok(!leaves.includes(dict[other]), format + ' 不应显示其它格式的建议 ' + other)
    }
  }
  loaded.api.resetSettings()
})

test('控件即改即存：格式、质量、开关与高级项都直接写入设置，无需保存按钮', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const dict = applied.locales[0].dictionaries.zh
  const t = (key) => dict[key] || key
  const collect = () => {
    const nodes = []
    walk(renderTree(Page({ view: 'page', t })), (node) => nodes.push(node))
    return nodes
  }
  const buttonWithText = (nodes, text) => nodes.find((node) => node.type === 'button' && flattenText(node) === text)
  loaded.api.resetSettings()

  // 分段选择：点击 JPEG 立即写入设置，重新渲染后出现对应建议。
  const radios = collect().filter((node) => node.type === 'button' && node.props.role === 'radio')
  const jpegButton = buttonWithText(radios, 'JPEG')
  assert.ok(jpegButton, '必须有 JPEG 分段按钮')
  assert.equal(jpegButton.props['aria-checked'], false)
  jpegButton.props.onClick()
  assert.equal(loaded.api.getSettings().outputFormat, 'jpeg', '点选 JPEG 后设置立即生效')
  assert.ok(textLeaves(collect()).includes(dict.formatJpegHint), '重新渲染后显示 JPEG 建议')

  // 质量滑杆：onChange 立即写入并保留两位小数。
  const range = collect().find((node) => node.type === 'input' && node.props.type === 'range')
  range.props.onChange({ target: { value: '0.5' } })
  assert.equal(loaded.api.getSettings().quality, 0.5, '拖动滑杆立即保存质量')

  // 主开关：切换立即停用插件。
  const switchInput = collect().find((node) => node.type === 'input' && node.props.className === 'dsh-pi-switch-input')
  switchInput.props.onChange({ target: { checked: false } })
  assert.equal(loaded.api.getSettings().enabled, false, '主开关立即生效')

  // 高级设置：关掉一项后自动展开，勾选复选框立即写回。
  loaded.api.applySettings({ convertBmp: false })
  const openNodes = collect()
  const checkboxes = openNodes.filter((node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(checkboxes.length, 6)
  const bmpBox = checkboxes[2]
  assert.equal(bmpBox.props.checked, false)
  bmpBox.props.onChange({ target: { checked: true } })
  assert.equal(loaded.api.getSettings().convertBmp, true, '勾选格式转换立即生效')

  // 不再有任何保存按钮，页脚状态区默认说明即时生效。
  assert.equal(buttonWithText(openNodes, dict.save), undefined, '页面不得再出现保存按钮')
  const status = openNodes.find((node) => node.props && node.props.role === 'status')
  assert.ok(status, '页脚保留 status 区域')
  assert.equal(flattenText(status), dict.note)
  assert.ok(!('save' in dict), '词典也已移除保存按钮文案')
  loaded.api.resetSettings()
})

test('恢复默认需要二次点击确认，确认后立即写回默认值', () => {
  const loaded = loadPlugin()
  const applied = applyPlugin(loaded.definition, createReactStub())
  applied.injections.find((entry) => entry.name === 'plugins.row.config').factory()
  const Page = applied.registrations.find((entry) => entry.meta.name === 'plugins.row.config').component
  const dict = applied.locales[0].dictionaries.zh
  const t = (key) => dict[key] || key

  loaded.api.applySettings({
    enabled: false,
    maxFiles: 2,
    maxSide: 1024,
    outputFormat: 'png',
    quality: 0.4,
    convertSvg: false,
    logConversions: false,
  })
  const changed = plain(loaded.api.getSettings())
  const nodes = []
  walk(renderTree(Page({ view: 'page', t })), (node) => nodes.push(node))
  const reset = nodes.find((node) => node.type === 'button' && node.props.className === 'dsh-pi-btn')
  assert.ok(reset, '必须提供恢复默认按钮')
  assert.equal(flattenText(reset), dict.reset)
  assert.equal(reset.props['data-armed'], undefined)

  reset.props.onClick()
  assert.deepEqual(plain(loaded.api.getSettings()), changed, '第一次点击只进入待确认，不改设置')
  reset.props.onClick()
  assert.deepEqual(plain(loaded.api.getSettings()), DEFAULTS, '第二次点击立即恢复默认值')
  assert.ok(dict.resetConfirm.trim().length > 0, '待确认态必须有本地化文案')
})

test('其它标签页改写设置时同步内存值并通知订阅者，卸载后移除监听', () => {
  const storage = createStorage()
  const win = createWindowTarget()
  const { api } = load({ document: createEventDocument(), localStorage: storage, window: win })
  const release = api.install()
  assert.equal(win.listeners.get('storage').length, 1)

  const seen = []
  const unsubscribe = api.subscribeExternalSettings((next) => seen.push(next))
  storage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULTS, maxFiles: 3, outputFormat: 'png' }))
  win.dispatch('storage', { key: SETTINGS_KEY })
  assert.equal(api.getSettings().maxFiles, 3)
  assert.equal(api.getSettings().outputFormat, 'png')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].maxFiles, 3)

  // 无关 key 不触发同步。
  win.dispatch('storage', { key: 'other' })
  assert.equal(seen.length, 1)

  // 一个订阅者抛错必须被隔离，不能挡住后面的订阅者。
  const offBoom = api.subscribeExternalSettings(() => {
    throw new Error('boom')
  })
  const second = []
  const offSecond = api.subscribeExternalSettings((next) => second.push(next.maxFiles))
  storage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULTS, maxFiles: 5 }))
  win.dispatch('storage', { key: SETTINGS_KEY })
  assert.deepEqual(second, [5])

  unsubscribe()
  offBoom()
  offSecond()
  const seenBeforeFinalEvent = seen.length
  storage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULTS, maxFiles: 6 }))
  win.dispatch('storage', { key: SETTINGS_KEY })
  assert.equal(seen.length, seenBeforeFinalEvent, '退订后不得再收到通知')
  assert.equal(api.getSettings().maxFiles, 6, '内存值仍应同步')

  release()
  assert.equal(win.listeners.get('storage').length, 0, '释放后必须移除 storage 监听')
})

// ---------- 多 composer 投递目标 ----------

function makeComposerCard() {
  const card = {
    drops: [],
    inert: false,
    hidden: false,
    closest(selector) {
      if (selector === '[data-composer-card]') return card
      if (selector === '[inert], [hidden]') return card.inert || card.hidden ? card : null
      return null
    },
    dispatchEvent(event) {
      card.drops.push(event)
      return true
    },
  }
  return card
}

// 卡片内部的子节点：closest 只负责把事件目标映射回所属卡片。
function targetInCard(card) {
  return { closest: (selector) => (selector === '[data-composer-card]' ? card : null) }
}

function createComposerDocument(cards, options = {}) {
  const document = createEventDocument()
  document.createElement = createDocument().createElement
  document.querySelectorAll = (selector) => (selector === '[data-composer-card]' ? cards : [])
  document.querySelector = (selector) => {
    if (selector !== '[data-composer-card]') return null
    if (options.legacyCard !== undefined) return options.legacyCard
    return cards.find((card) => !card.inert && !card.hidden) || null
  }
  if (options.activeElement !== undefined) document.activeElement = options.activeElement
  return document
}

function loadComposerBridge(options = {}) {
  const document = createComposerDocument(options.cards || [], options)
  const loaded = load({ document, DataTransfer: FakeDataTransfer, DragEvent: FakeDragEvent })
  const release = loaded.api.install()
  const paste = document.listeners.find((entry) => entry.type === 'paste')
  assert.ok(paste, 'install() 必须注册 paste 监听')
  return { ...loaded, document, paste, release }
}

test('多 composer：粘贴事件目标所在卡片优先于第一张卡片', async () => {
  const first = makeComposerCard()
  const second = makeComposerCard()
  const bridge = loadComposerBridge({ cards: [first, second] })

  const event = pasteEvent([pngFile('target.png')])
  event.target = targetInCard(second)
  bridge.paste.listener(event)
  await settle()

  assert.equal(first.drops.length, 0)
  assert.equal(second.drops.length, 1)
  assert.equal(second.drops[0].dataTransfer.files[0].name, 'target.png')
  assert.equal(event.__dshPasteImageHandled, true)
  assert.equal(event.prevented, true)
  bridge.release()
})

test('多 composer：无事件目标时按 activeElement 所在卡片投递', async () => {
  const first = makeComposerCard()
  const second = makeComposerCard()
  const bridge = loadComposerBridge({ cards: [first, second], activeElement: targetInCard(second) })

  const event = pasteEvent([pngFile('focus.png')])
  bridge.paste.listener(event)
  await settle()

  assert.equal(first.drops.length, 0)
  assert.equal(second.drops.length, 1)
  assert.equal(second.drops[0].dataTransfer.files[0].name, 'focus.png')
  assert.equal(event.prevented, true)
  bridge.release()
})

test('多 composer：事件目标与焦点都不在卡片时回退第一张', async () => {
  const first = makeComposerCard()
  const second = makeComposerCard()
  const outside = { closest: () => null }
  const bridge = loadComposerBridge({ cards: [first, second], activeElement: outside })

  const event = pasteEvent([pngFile('fallback.png')])
  event.target = outside
  bridge.paste.listener(event)
  await settle()

  assert.equal(first.drops.length, 1)
  assert.equal(second.drops.length, 0)
  assert.equal(first.drops[0].dataTransfer.files[0].name, 'fallback.png')
  bridge.release()
})

test('多 composer：跳过 inert/hidden 卡片，全部不可用时既不 claim 也不 preventDefault', async () => {
  const hidden = makeComposerCard()
  hidden.hidden = true
  const inert = makeComposerCard()
  inert.inert = true
  const usable = makeComposerCard()
  const bridge = loadComposerBridge({ cards: [hidden, inert, usable] })

  const event = pasteEvent([pngFile('usable.png')])
  event.target = targetInCard(hidden)
  bridge.paste.listener(event)
  await settle()
  assert.equal(hidden.drops.length, 0)
  assert.equal(inert.drops.length, 0)
  assert.equal(usable.drops.length, 1)
  assert.equal(usable.drops[0].dataTransfer.files[0].name, 'usable.png')
  bridge.release()

  // querySelector 仍能拿到隐藏卡片也不能兜底投进去。
  const onlyHidden = makeComposerCard()
  onlyHidden.hidden = true
  const blocked = loadComposerBridge({ cards: [onlyHidden], legacyCard: onlyHidden })
  const ignored = pasteEvent([pngFile('blocked.png')])
  blocked.paste.listener(ignored)
  await settle()
  assert.equal(onlyHidden.drops.length, 0)
  assert.equal(ignored.__dshPasteImageHandled, undefined)
  assert.equal(ignored.prevented, false)
  blocked.release()
})

test('多 composer：宿主没有 querySelectorAll 时沿用 querySelector 单卡路径', async () => {
  // loadBridge 的事件文档桩没有 querySelectorAll，卡片也缺 closest。
  const bridge = loadBridge()
  const event = pasteEvent([pngFile('legacy.png')])
  event.target = { closest: () => null }
  bridge.paste.listener(event)
  const drop = await bridge.sink.wait(1)
  assert.equal(drop.dataTransfer.files[0].name, 'legacy.png')
  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(event.prevented, true)
  bridge.release()
})

// ---------- 混合剪贴板 text/plain 重放 ----------

class FakeClipboardEvent extends Event {
  constructor(type, init = {}) {
    super(type, init)
    this.clipboardData = init.clipboardData || null
  }
}

class ThrowingClipboardEvent {
  constructor() {
    throw new Error('clipboard event unavailable')
  }
}

function makeReplayTarget(options = {}) {
  const events = []
  return {
    events,
    isConnected: options.isConnected !== undefined ? options.isConnected : true,
    dispatchEvent(event) {
      events.push(event)
      if (options.throwOnDispatch) throw new Error('dispatch boom')
      return true
    },
  }
}

function makeMixedPasteEvent(files, { text = '', html = '' } = {}) {
  const event = pasteEvent(files)
  event.type = 'paste'
  event.clipboardData.getData = (type) => {
    if (type === 'text/plain') return text
    if (type === 'text/html') return html
    return ''
  }
  return event
}

test('混合剪贴板：重投文件后再向原目标重放一次只含 text/plain 的合成 paste', async () => {
  const bridge = loadBridge({ Event, ClipboardEvent: FakeClipboardEvent })
  const target = makeReplayTarget()
  const event = makeMixedPasteEvent([pngFile('mixed.png')], { text: 'hello 世界', html: '<b>hello</b>' })
  event.target = target
  bridge.paste.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1, '文件 drop 必须仍然只有一次')
  assert.equal(event.prevented, true)
  assert.equal(target.events.length, 1, '合成 paste 必须恰好派发一次')
  const replay = target.events[0]
  assert.ok(replay instanceof FakeClipboardEvent)
  assert.equal(replay.type, 'paste')
  assert.equal(replay.bubbles, true)
  assert.equal(replay.cancelable, true)
  assert.equal(replay.clipboardData.getData('text/plain'), 'hello 世界')
  assert.equal(replay.clipboardData.getData('text/html'), '', '不得转发 text/html')
  assert.equal(replay.clipboardData.files.length, 0, '合成 paste 只带文字，不重复携带文件')
  assert.equal(replay.__dshPasteImageRerouted, true)

  // 合成 paste 冒泡到插件的捕获监听器时必须被 REROUTED 标记忽略，不 claim、不二次转发。
  bridge.paste.listener(replay)
  await settle()
  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(replay.__dshPasteImageHandled, undefined)
  assert.equal(replay.defaultPrevented, false)
  bridge.release()
})

test('混合剪贴板：没有 text/plain 时不重放合成 paste', async () => {
  const bridge = loadBridge({ Event, ClipboardEvent: FakeClipboardEvent })
  const target = makeReplayTarget()
  const event = makeMixedPasteEvent([pngFile('only-image.png')], { text: '', html: '<b>only html</b>' })
  event.target = target
  bridge.paste.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(target.events.length, 0)
  bridge.release()
})

test('混合剪贴板：ClipboardEvent 缺失时用 Event + defineProperty 回退', async () => {
  const bridge = loadBridge({ Event })
  const target = makeReplayTarget()
  const event = makeMixedPasteEvent([pngFile('fallback.png')], { text: 'plain only' })
  event.target = target
  bridge.paste.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(target.events.length, 1)
  const replay = target.events[0]
  assert.equal(replay instanceof FakeClipboardEvent, false)
  assert.equal(replay.type, 'paste')
  assert.equal(replay.bubbles, true)
  assert.equal(replay.cancelable, true)
  assert.equal(replay.clipboardData.getData('text/plain'), 'plain only')
  assert.equal(replay.__dshPasteImageRerouted, true)
  bridge.release()
})

test('混合剪贴板：ClipboardEvent 构造失败时也退回 Event 重放', async () => {
  const bridge = loadBridge({ Event, ClipboardEvent: ThrowingClipboardEvent })
  const target = makeReplayTarget()
  const event = makeMixedPasteEvent([pngFile('throwing.png')], { text: 'still works' })
  event.target = target
  bridge.paste.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(target.events.length, 1)
  assert.equal(target.events[0].clipboardData.getData('text/plain'), 'still works')
  assert.equal(target.events[0].__dshPasteImageRerouted, true)
  bridge.release()
})

test('混合剪贴板：文字重放抛错不影响已完成的文件 drop，只落 debug 日志', async () => {
  const bridge = loadBridge({ Event, ClipboardEvent: FakeClipboardEvent })
  const target = makeReplayTarget({ throwOnDispatch: true })
  const event = makeMixedPasteEvent([pngFile('boom.png')], { text: 'will fail' })
  event.target = target
  bridge.paste.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(target.events.length, 1)
  assert.ok(
    bridge.logs.some((line) => line.includes('[dsh-paste-image] text replay failed: dispatch boom')),
    '重放失败应只输出一行 debug 日志',
  )
  bridge.release()
})

test('混合剪贴板：目标已断开连接时不派发合成 paste', async () => {
  const bridge = loadBridge({ Event, ClipboardEvent: FakeClipboardEvent })
  const target = makeReplayTarget({ isConnected: false })
  const event = makeMixedPasteEvent([pngFile('gone.png')], { text: 'detached' })
  event.target = target
  bridge.paste.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(target.events.length, 0)
  bridge.release()
})

test('拖拽路径不重放文本：drop 携带 text/plain 也不派发合成 paste', async () => {
  const bridge = loadBridge({ Event, ClipboardEvent: FakeClipboardEvent })
  const drop = bridge.document.listeners.find((entry) => entry.type === 'drop')
  assert.ok(drop, 'install() 必须注册 drop 监听')
  const target = makeReplayTarget()
  const dataTransfer = new FakeDataTransfer()
  dataTransfer.items.add(pngFile('dragged.png'))
  dataTransfer.setData('text/plain', 'drag text')
  const event = {
    type: 'drop',
    target,
    dataTransfer,
    prevented: false,
    preventDefault() {
      this.prevented = true
    },
    stopPropagation() {},
  }
  drop.listener(event)
  await settle()

  assert.equal(bridge.sink.drops.length, 1)
  assert.equal(target.events.length, 0)
  bridge.release()
})
