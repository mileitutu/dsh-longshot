/**
 * Chromium control for full-page HTML capture.
 *
 * Launches an installed Chromium-based browser headlessly, measures the real
 * document height over the DevTools Protocol, captures the full viewport, and
 * writes the PNG. Measuring first is what makes this a long screenshot: a
 * `--screenshot` launch alone captures only the window it was given.
 *
 * @module dsh-longshot/chromium
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Filesystem locations checked for a Chromium-based browser, in preference order. */
const WINDOWS_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]

/** Candidate executables of the current platform. */
function candidates() {
  if (process.platform === 'win32') return WINDOWS_CANDIDATES
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
}

/**
 * Find a usable Chromium-based browser.
 * @param {string} [explicit] - configured executable path that wins over discovery.
 * @returns {string | undefined} the executable path, or undefined when none is installed.
 */
export function findBrowser(explicit) {
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  return candidates().find(candidate => existsSync(candidate))
}

/** Maximum time to wait for one DevTools answer. */
const CDP_TIMEOUT_MS = 30_000

/**
 * A tiny DevTools Protocol client over the browser-level WebSocket.
 *
 * The browser endpoint is used rather than a page endpoint because it also
 * reports the browser version, which identifies whether the endpoint has
 * finished starting.
 */
class DevTools {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    socket.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)) } catch { return }
      if (message.id === undefined) return
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      if (message.error !== undefined) entry.reject(new Error(message.error.message ?? 'DevTools call failed'))
      else entry.resolve(message.result)
    })
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('the browser closed the DevTools connection'))
      this.pending.clear()
    })
  }

  /**
   * Send one DevTools command and await its result.
   * @param {string} method - protocol method name.
   * @param {object} [params] - method parameters.
   * @param {string} [sessionId] - target session for page-scoped commands.
   * @returns {Promise<any>} the command result.
   */
  call(method, params = {}, sessionId) {
    const id = this.nextId++
    const message = { id, method, params }
    if (sessionId !== undefined) message.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timed out waiting for ${method}`))
      }, CDP_TIMEOUT_MS)
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value) },
        reject: error => { clearTimeout(timer); reject(error) },
      })
      try {
        this.socket.send(JSON.stringify(message))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  /** Close the socket. */
  close() {
    try { this.socket.close() } catch { /* already closed */ }
  }
}

/**
 * Wait for a URL to accept connections.
 * @param {string} url - URL to poll.
 * @param {AbortSignal} signal - cancels the wait.
 * @param {number} timeoutMs - deadline.
 * @returns {Promise<void>} resolves when a request succeeds.
 */
async function waitForEndpoint(url, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    try {
      const response = await fetch(url, { signal })
      if (response.ok) return
    } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`the browser did not expose its DevTools endpoint at ${url} within ${timeoutMs}ms`)
}

/**
 * Capture one HTML document as a full-page PNG.
 *
 * @param {object} options - capture settings.
 * @param {string} options.executable - browser executable.
 * @param {string} options.htmlPath - local HTML file to open.
 * @param {number} options.width - viewport width in CSS pixels.
 * @param {number} options.height - initial viewport height in CSS pixels.
 * @param {number} options.scale - device scale factor.
 * @param {boolean} options.background - whether to paint an opaque white page background.
 * @param {number} options.settleMs - extra wait after load for fonts and layout.
 * @param {number} options.maxHeight - tallest document height in CSS pixels before refusing the capture.
 * @param {AbortSignal} options.signal - cancels the capture.
 * @returns {Promise<{ png: Buffer, width: number, height: number, documentHeight: number }>} captured image and CSS sizes.
 */
export async function captureHtml(options) {
  const { executable, htmlPath, width, height, scale, background, settleMs, maxHeight, signal } = options
  const profile = await mkdtemp(join(tmpdir(), 'dsh-longshot-'))
  const browser = spawn(executable, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=1,1',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })

  const exited = new Promise((resolve) => {
    browser.once('exit', code => resolve(code))
    browser.once('error', error => resolve(error))
  })

  try {
    const endpoint = await readEndpoint(profile, exited, signal)
    const socket = await openSocket(endpoint, signal)
    const devtools = new DevTools(socket)
    try {
      return await captureOnPage(devtools, { htmlPath, width, height, scale, background, settleMs, maxHeight, signal })
    } finally {
      // Ask the browser to shut down cleanly so the profile directory is not
      // left with locked files; killing it is only the fallback.
      await devtools.call('Browser.close').catch(() => {})
      devtools.close()
    }
  } finally {
    const stopped = await Promise.race([
      exited.then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 3000)),
    ])
    if (stopped !== true && browser.exitCode === null) {
      browser.kill()
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 3000))])
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}

/**
 * Read the DevTools port a headless browser wrote into its profile.
 * @param {string} profile - user data directory given to the browser.
 * @param {Promise<unknown>} exited - settles when the process ends.
 * @param {AbortSignal} signal - cancels the wait.
 * @returns {Promise<string>} the WebSocket endpoint URL.
 */
async function readEndpoint(profile, exited, signal) {
  const file = join(profile, 'DevToolsActivePort')
  const deadline = Date.now() + 30_000
  let failure
  exited.then((value) => { failure = value }, () => {})
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    if (failure !== undefined) {
      const reason = failure instanceof Error ? failure.message : `exit code ${String(failure)}`
      throw new Error(`the browser exited before it was ready (${reason})`)
    }
    if (existsSync(file)) {
      const contents = await readFile(file, 'utf8').catch(() => '')
      const [port, path] = contents.trim().split(/\r?\n/u)
      if (port && path) return `ws://127.0.0.1:${port}${path}`
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`the browser did not write its DevTools endpoint within 30000ms; check that ${profile} is writable and that the browser can launch`)
}

/**
 * Open the browser-level DevTools WebSocket.
 * @param {string} endpoint - WebSocket URL.
 * @param {AbortSignal} signal - cancels the attempt.
 * @returns {Promise<WebSocket>} the opened socket.
 */
async function openSocket(endpoint, signal) {
  // The endpoint file appears before the listener is ready to accept sockets.
  await waitForEndpoint(endpoint.replace(/^ws:/u, 'http:').replace(/\/devtools\/browser\/.*$/u, '/json/version'), signal, 20_000)
  const socket = new WebSocket(endpoint)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out opening the DevTools connection')), 15_000)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('the browser refused the DevTools connection')) }, { once: true })
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('capture cancelled')) }, { once: true })
  })
  return socket
}

/**
 * Create a page target, measure the document, and capture it.
 * @param {DevTools} devtools - connected client.
 * @param {object} options - capture settings.
 * @returns {Promise<{ png: Buffer, width: number, height: number, documentHeight: number }>} the captured image.
 */
async function captureOnPage(devtools, options) {
  const { htmlPath, width, height, scale, background, settleMs, maxHeight, signal } = options
  // Size is set later with `Emulation.setDeviceMetricsOverride`: `width` and
  // `height` on `Target.createTarget` are rejected unless a new window is asked for.
  const { targetId } = await devtools.call('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await devtools.call('Target.attachToTarget', { targetId, flatten: true })
  const page = (method, params) => devtools.call(method, params, sessionId)

  await page('Page.enable')
  await page('Runtime.enable')
  // `Page.navigate` resolves before subresources and layout settle, so the
  // load event is awaited by polling `document.readyState` instead.
  await page('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: scale, mobile: false,
  })
  if (background) await page('Emulation.setDefaultBackgroundColorOverride', { color: { r: 255, g: 255, b: 255, a: 1 } })

  const url = pathToFileURL(htmlPath).href
  await page('Page.navigate', { url })

  const deadline = Date.now() + 45_000
  for (;;) {
    signal.throwIfAborted()
    if (Date.now() > deadline) throw new Error('the page did not finish loading within 45000ms')
    const { result } = await page('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
    })
    if (result.value === 'complete') break
    await new Promise(resolve => setTimeout(resolve, 50))
  }

  if (settleMs > 0) await new Promise(resolve => setTimeout(resolve, settleMs))

  const measured = await page('Runtime.evaluate', {
    expression: `(() => {
      const root = document.documentElement
      const body = document.body
      const height = Math.max(
        root ? root.scrollHeight : 0,
        body ? body.scrollHeight : 0,
        root ? root.offsetHeight : 0,
        body ? body.offsetHeight : 0,
        root ? root.clientHeight : 0,
      )
      return { height: Math.ceil(height), width: Math.ceil(Math.max(root ? root.scrollWidth : 0, body ? body.scrollWidth : 0)) }
    })()`,
    returnByValue: true,
  })
  const documentHeight = Math.max(1, Math.ceil(measured.result.value.height))
  const documentWidth = Math.max(width, Math.min(Math.ceil(measured.result.value.width), 20_000))
  if (documentHeight > maxHeight) {
    throw new Error(`the document is ${documentHeight} CSS px tall, above the ${maxHeight}px capture limit; `
      + 'raise config.maxHeight on the "longshot" plugin row, or shorten the document')
  }

  await page('Emulation.setDeviceMetricsOverride', {
    width: documentWidth, height: documentHeight, deviceScaleFactor: scale, mobile: false,
  })
  // Give the browser frames at the new size so fixed elements and
  // percentage-based layout settle before the capture.
  await page('Runtime.evaluate', {
    expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
    awaitPromise: true,
  })

  // `clip` states the exact region to capture. Without it the capture is
  // limited by the compositor's viewport, so a tall page would come back cut.
  const { data } = await page('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    fromSurface: true,
    clip: {
      x: 0,
      y: 0,
      width: documentWidth,
      height: documentHeight,
      scale: 1,
    },
  })
  const png = Buffer.from(data, 'base64')
  return { png, width: documentWidth, height: documentHeight, documentHeight }
}
