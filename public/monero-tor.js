// Runs the Monero wallet worker with Tor on. The worker can't run Tor itself, so its network
// requests go to the page (moneroWallet.ts), which sends them through Tor and posts the answer back.
'use strict'
;(() => {
  const nativeFetch = self.fetch.bind(self)
  const calls = new Map()
  let next = 0
  // The gateway paths, as in src/tor.ts. Anything else same-origin is the wallet's own files.
  const gatewayPath = /^\/(api\/|get_|json_rpc$|getheight$|getinfo$|gettransactions$|send_raw_transaction$|sendrawtransaction$|is_key_image_spent$)|\.bin$/

  // Runs before the wallet's own handler, so Tor answers never reach it.
  self.addEventListener('message', (event) => {
    const data = event.data
    if (!Array.isArray(data) || data[0] !== 'still-tor') return
    event.stopImmediatePropagation()
    const call = calls.get(data[1])
    if (!call) return
    calls.delete(data[1])
    const reply = data[2]
    if (reply.error) call.reject(new TypeError(reply.error))
    else call.resolve(new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers: reply.headers }))
  })

  self.fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin === location.origin && !gatewayPath.test(url.pathname)) return nativeFetch(request)
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
    const id = ++next
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject })
      const headers = []
      request.headers.forEach((value, key) => headers.push([key, value]))
      self.postMessage(['still-tor', id, { url: request.url, method: request.method, headers, body }], body ? [body] : [])
    })
  }

  // The wallet's HTTP client (axios) prefers XMLHttpRequest over fetch and picks once, when it loads.
  // Hide it while the wallet loads so every call takes fetch above, then only allow the app's own files.
  const NativeXHR = self.XMLHttpRequest
  try { delete self.XMLHttpRequest } catch { /* Not deletable here. */ }
  if (typeof self.XMLHttpRequest !== 'undefined') self.XMLHttpRequest = undefined

  // Only the app's own wallet worker.
  const script = new URL(new URL(location.href).searchParams.get('worker') || '', location.origin)
  if (script.origin !== location.origin || !/^\/(assets|node_modules)\/.*monero\.worker[^/]*\.js$/.test(script.pathname)) throw new Error('Unknown worker.')
  importScripts(script.href)

  if (NativeXHR) {
    self.XMLHttpRequest = class extends NativeXHR {
      open(method, url, ...rest) {
        const target = new URL(url, location.href)
        if (target.origin !== location.origin || gatewayPath.test(target.pathname)) throw new DOMException('Requests go through Tor.', 'SecurityError')
        return super.open(method, url, ...rest)
      }
    }
  }
})()
