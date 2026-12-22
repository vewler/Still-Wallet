import type { TorEngine } from './torEngine'
import { torState } from './torState'
import { scoped } from './scope'

/**
 * Tor mode (Settings > Privacy). Off by default.
 *
 * When it's on, every request the app makes (gateway, custom RPCs, prices, swaps, the Monero worker)
 * goes through a Tor client that runs in this tab (echalote, see torEngine.ts). The tab reaches
 * the Tor network through a public Snowflake bridge, which only ever sees encrypted Tor traffic.
 * It fails closed: if Tor can't connect, requests fail, they never fall back to a direct connection.
 * WebSockets have no Tor path here, so they're blocked while it's on (that pauses connected apps).
 * The block sits in the WebSocket class itself, installed at startup, so code that keeps its own
 * reference to WebSocket (WalletConnect does) is blocked too, even when Tor is turned on mid visit.
 */

// Same-origin paths that reach the network through our worker. Everything else same-origin is the app's own files.
const gatewayPath = /^\/(api\/|get_|json_rpc$|getheight$|getinfo$|gettransactions$|send_raw_transaction$|sendrawtransaction$|is_key_image_spent$)|\.bin$/
// Tor can't reach this device, so local dev sends gateway calls to the live site instead.
const localHost = /^(localhost|127\.0\.0\.1|\[::1\])$/
const gatewayOrigin = localHost.test(location.hostname) || /^192\.168\./.test(location.hostname) ? 'https://stillwallet.net' : location.origin

export type TorStatus = 'off' | 'connecting' | 'on' | 'failed'

export const TOR_KEY = 'still.tor.v1'
let enabled = false
let status: TorStatus = 'off'
let client: Promise<TorEngine> | undefined
const listeners = new Set<() => void>()
const nativeFetch = globalThis.fetch.bind(globalThis)
const NativeWebSocket = globalThis.WebSocket

function setStatus(next: TorStatus) {
  status = next
  listeners.forEach((listener) => listener())
}

export const torOn = () => enabled
export const torStatus = () => status
export function subscribeTor(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

let attempts = 0

function torClient() {
  if (client) return client
  const attempt = ++attempts
  const starting: Promise<TorEngine> = client = (async () => {
    setStatus('connecting')
    const { startTor } = await import('./torEngine')
    // A bridge that never finishes counts as failed, so waiting requests give up and the next one tries again.
    let timer = 0
    const created = await Promise.race([startTor(NativeWebSocket), new Promise<never>((_, reject) => { timer = window.setTimeout(() => reject(new Error('Tor took too long to connect.')), 120_000) })])
      .finally(() => window.clearTimeout(timer))
    if (!enabled || attempt !== attempts) { created.close(); throw new Error('Tor was turned off.') }
    setStatus('on')
    return created
  })()
  starting.catch(() => {
    // Only the latest attempt: Tor may have been turned off and on again meanwhile.
    if (attempt !== attempts) return
    client = undefined
    if (enabled) setStatus('failed')
  })
  return starting
}

/** Where a request really goes, or undefined when it stays on this device (the app's own files, a local node). */
function torTarget(url: URL) {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return
  if (url.origin === location.origin) return gatewayPath.test(url.pathname) ? new URL(url.pathname + url.search, gatewayOrigin) : undefined
  // A node on this device: nothing leaves the device, and Tor couldn't reach it anyway.
  if (localHost.test(url.hostname)) return
  return url
}

async function bodyBytes(request: Request) {
  if (request.method === 'GET' || request.method === 'HEAD') return
  return new Uint8Array(await request.arrayBuffer())
}

/** fetch() through Tor. Throws when Tor isn't connected, never goes direct. */
export async function torFetch(target: URL, request: Request) {
  const { signal } = request
  // A request given up on stops waiting for Tor to connect too.
  const tor = await new Promise<TorEngine>((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    torClient().then(resolve, () => reject(new TypeError('Couldn’t reach the server through Tor.'))).finally(() => signal.removeEventListener('abort', stop))
  })
  try {
    return await tor.fetch(target, { method: request.method, headers: request.headers, body: await bodyBytes(request), signal })
  } catch (problem) {
    if (signal.aborted) throw signal.reason ?? problem
    throw new TypeError('Couldn’t reach the server through Tor.')
  }
}

const routedFetch: typeof fetch = (input, init) => {
  if (!enabled) return nativeFetch(input, init)
  const request = new Request(input, init)
  const target = torTarget(new URL(request.url))
  return target ? torFetch(target, request) : nativeFetch(input, init)
}

let socketsPaused = false
/** Network requests paused: no new WebSockets either. */
export function pauseSockets(on: boolean) { socketsPaused = on }

const GuardedWebSocket = NativeWebSocket && class extends NativeWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    if (enabled) throw new DOMException('WebSockets are off while Tor is on.', 'SecurityError')
    if (socketsPaused) throw new DOMException('Network requests are paused.', 'SecurityError')
    super(url, protocols)
  }
}

/** Called once at startup, before anything else can make a request. */
export function installTor() {
  try { enabled = localStorage.getItem(TOR_KEY) === '1' } catch { enabled = false }
  torState.on = enabled
  globalThis.fetch = routedFetch
  if (GuardedWebSocket) globalThis.WebSocket = GuardedWebSocket
  if (enabled) applyTor()
}

function applyTor() {
  if (enabled) {
    void torClient().catch(() => {})
  } else {
    const open = client
    client = undefined
    attempts++
    void open?.then((tor) => tor.close()).catch(() => {})
    setStatus('off')
  }
}

/** What's saved, which another tab or something outside the app may have changed since this page loaded. */
export function torSaved() {
  try { return localStorage.getItem(scoped(TOR_KEY)) === '1' } catch { return enabled }
}

export function setTor(on: boolean) {
  try { if (on) localStorage.setItem(scoped(TOR_KEY), '1'); else localStorage.removeItem(scoped(TOR_KEY)) } catch { return false }
  if (on === enabled) return true
  enabled = on
  torState.on = on
  applyTor()
  return true
}

/** Requests from the Monero worker, which can't run Tor itself, go through the page. */
export async function workerFetch(message: { url: string; method: string; headers: [string, string][]; body?: ArrayBuffer }) {
  const request = new Request(message.url, { method: message.method, headers: message.headers, body: message.body })
  const target = enabled ? torTarget(new URL(request.url)) : undefined
  const response = target ? await torFetch(target, request) : await nativeFetch(request)
  return { status: response.status, statusText: response.statusText, headers: [...response.headers] as [string, string][], body: await response.arrayBuffer() }
}
