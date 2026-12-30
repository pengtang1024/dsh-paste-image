#!/usr/bin/env node
// 零依赖真实浏览器冒烟：用 CDP 驱动本机 Edge/Chrome headless 打开 harness.html，读取 window.__SMOKE__。
import { spawn } from 'node:child_process'
import { accessSync, chmodSync, constants, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const HARNESS_URL = pathToFileURL(join(HERE, 'harness.html')).href
const SMOKE_TIMEOUT_MS = 30_000
const LAUNCH_TIMEOUT_MS = 15_000
const BROWSER_NAMES = [
  'microsoft-edge',
  'microsoft-edge-stable',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

function resolveFromPath(name) {
  if (isAbsolute(name) || name.includes('/')) return isExecutable(name) ? name : null
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

function findBrowser() {
  const fromEnv = process.env.CHROME_BIN
  if (fromEnv) {
    const resolved = resolveFromPath(fromEnv)
    if (!resolved) {
      console.error(`CHROME_BIN 指向的浏览器不可执行: ${fromEnv}`)
      process.exit(1)
    }
    return resolved
  }
  for (const name of BROWSER_NAMES) {
    const resolved = resolveFromPath(name)
    if (resolved) return resolved
  }
  console.error('找不到浏览器：请安装 Microsoft Edge 或 Google Chrome/Chromium，或用 CHROME_BIN 指定可执行文件。')
  console.error(`已尝试: CHROME_BIN, ${BROWSER_NAMES.join(', ')}`)
  process.exit(1)
}

function launchBrowser(browser) {
  const profileDir = mkdtempSync(join(tmpdir(), 'dsh-paste-image-smoke-'))
  // 浏览器连同 crashpad/dconf 的 XDG 目录一起收进临时 profile，既隔离用户配置也方便清理。
  const xdg = {
    config: join(profileDir, 'xdg-config'),
    cache: join(profileDir, 'xdg-cache'),
    runtime: join(profileDir, 'xdg-runtime'),
  }
  mkdirSync(xdg.config)
  mkdirSync(xdg.cache)
  mkdirSync(xdg.runtime)
  chmodSync(xdg.runtime, 0o700)
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ]
  const child = spawn(browser, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XDG_CONFIG_HOME: xdg.config, XDG_CACHE_HOME: xdg.cache, XDG_RUNTIME_DIR: xdg.runtime },
  })
  const state = { stderr: '', devtoolsWs: null, spawnError: null }
  child.on('error', (error) => {
    state.spawnError = error
  })
  if (child.stderr) {
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      state.stderr = (state.stderr + chunk).slice(-128_000)
      if (!state.devtoolsWs) {
        const match = state.stderr.match(/DevTools listening on (ws:\/\/\S+)/)
        if (match) state.devtoolsWs = match[1]
      }
    })
  }
  return { child, profileDir, state }
}

function waitForDevTools(launched) {
  const { child, state } = launched
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stderr.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      fn(value)
    }
    const check = () => {
      if (state.devtoolsWs) finish(resolve, state.devtoolsWs)
    }
    const onData = () => check()
    const onError = (error) => {
      finish(reject, new Error(`浏览器启动失败: ${error.message}`))
    }
    const onExit = (code, signal) => {
      finish(
        reject,
        new Error(`浏览器在 DevTools 就绪前退出（code=${code}, signal=${signal}）\n${state.stderr.trim()}`),
      )
    }
    const timer = setTimeout(() => {
      finish(reject, new Error(`等待 DevTools listening 超时（${LAUNCH_TIMEOUT_MS}ms）\n${state.stderr.trim()}`))
    }, LAUNCH_TIMEOUT_MS)
    child.stderr.on('data', onData)
    child.on('exit', onExit)
    child.on('error', onError)
    if (state.spawnError) {
      onError(state.spawnError)
      return
    }
    check()
  })
}

async function fetchPageTarget(devtoolsWs) {
  const endpoint = new URL(devtoolsWs)
  const listUrl = `http://${endpoint.host}/json/list`
  let lastError = null
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(listUrl)
      if (!response.ok) {
        lastError = new Error(`/json/list 返回 HTTP ${response.status}`)
      } else {
        const targets = await response.json()
        const pages = targets.filter((target) => target.type === 'page' && target.webSocketDebuggerUrl)
        const page = pages.find((target) => target.url === 'about:blank') || pages[0]
        if (page) return page
        lastError = new Error('/json/list 中没有 page target')
      }
    } catch (error) {
      lastError = error
    }
    await sleep(100)
  }
  throw new Error(`获取页面 target 失败：${lastError ? lastError.message : '超时'}`)
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.consoleLines = []
    this.exceptions = []
    socket.addEventListener('message', (event) => this.onMessage(event))
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('CDP WebSocket 已关闭'))
      this.pending.clear()
    })
  }

  static async connect(url, timeoutMs = 10_000) {
    const socket = new WebSocket(url)
    await new Promise((resolve, reject) => {
      let timer = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
      }
      const onOpen = () => {
        cleanup()
        resolve()
      }
      const onError = () => {
        cleanup()
        reject(new Error('CDP WebSocket 连接失败'))
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('error', onError)
      timer = setTimeout(() => {
        cleanup()
        try {
          socket.close()
        } catch {
          // 已经关闭
        }
        reject(new Error(`CDP WebSocket 连接超时（${timeoutMs}ms）`))
      }, timeoutMs)
    })
    return new Cdp(socket)
  }

  onMessage(event) {
    let message
    try {
      message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    } catch {
      return
    }
    if (message.id) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${entry.method} 失败: ${message.error.message}`))
      else entry.resolve(message.result)
      return
    }
    if (message.method === 'Runtime.consoleAPICalled') {
      const text = (message.params.args || [])
        .map((arg) => (arg.value !== undefined ? String(arg.value) : arg.description || arg.type || ''))
        .join(' ')
      this.consoleLines.push(`[${message.params.type}] ${text}`)
      if (this.consoleLines.length > 200) this.consoleLines.shift()
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails
      const description = (details.exception && details.exception.description) || details.text || 'unknown exception'
      this.exceptions.push(description)
    }
  }

  send(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`${method} 响应超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this.pending.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      try {
        this.socket.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  close() {
    try {
      this.socket.close()
    } catch {
      // 已经关闭
    }
  }
}

function stopBrowser(launched) {
  const child = launched && launched.child
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const done = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    child.once('exit', done)
    try {
      child.kill('SIGTERM')
    } catch {
      done()
      return
    }
    timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL')
        } catch {
          // 进程可能刚好退出
        }
      }
      setTimeout(done, 200)
    }, 1500)
  })
}

// 浏览器进程退出后，其子进程可能还在写 profile 目录；重试删除并在仍失败时只告警，
// 不让临时目录清理掩盖真正的用例结果。
function removeProfileDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (error) {
    console.error(`清理临时浏览器目录失败（不影响冒烟结果）: ${error.message}`)
  }
}

async function run() {
  if (typeof WebSocket !== 'function' || typeof fetch !== 'function') {
    console.error('需要 Node 22+：当前运行时缺少全局 WebSocket/fetch')
    return 1
  }
  const browser = findBrowser()
  console.log(`浏览器: ${browser}`)
  console.log(`页面: ${HARNESS_URL}`)
  const launched = launchBrowser(browser)
  let cdp = null
  try {
    const devtoolsWs = await waitForDevTools(launched)
    const page = await fetchPageTarget(devtoolsWs)
    cdp = await Cdp.connect(page.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')
    await cdp.send('Page.enable')
    await cdp.send('Page.navigate', { url: HARNESS_URL })

    const deadline = Date.now() + SMOKE_TIMEOUT_MS
    let smoke = null
    let lastError = null
    while (Date.now() < deadline) {
      try {
        const result = await cdp.send(
          'Runtime.evaluate',
          {
            expression:
              'window.__SMOKE__ ? { ok: window.__SMOKE__.ok, passed: window.__SMOKE__.passed, failed: window.__SMOKE__.failed } : null',
            awaitPromise: true,
            returnByValue: true,
          },
          Math.max(deadline - Date.now(), 1000),
        )
        if (result.exceptionDetails) {
          lastError = new Error(result.exceptionDetails.text || 'Runtime.evaluate 异常')
        } else if (result.result && result.result.value) {
          smoke = result.result.value
          break
        }
      } catch (error) {
        lastError = error
      }
      await sleep(100)
    }
    if (!smoke) {
      throw new Error(
        `等待 window.__SMOKE__ 超时（${SMOKE_TIMEOUT_MS}ms）` + (lastError ? `，最后错误: ${lastError.message}` : ''),
      )
    }
    const passed = Array.isArray(smoke.passed) ? smoke.passed : []
    const failed = Array.isArray(smoke.failed) ? smoke.failed : []
    for (const name of passed) console.log(`  PASS  ${name}`)
    for (const item of failed) console.log(`  FAIL  ${item}`)
    console.log(`通过 ${passed.length}，失败 ${failed.length}（共 ${passed.length + failed.length} 个用例）`)
    return smoke.ok === true && failed.length === 0 ? 0 : 1
  } catch (error) {
    console.error(`browser smoke 执行失败：${error && error.stack ? error.stack : error}`)
    if (cdp) {
      for (const exception of cdp.exceptions) console.error(`  页面异常: ${exception}`)
      for (const line of cdp.consoleLines.slice(-30)) console.error(`  页面日志: ${line}`)
    }
    return 1
  } finally {
    if (cdp) cdp.close()
    await stopBrowser(launched)
    removeProfileDir(launched.profileDir)
  }
}

const code = await run()
process.exitCode = code
