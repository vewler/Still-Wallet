import { createServer } from 'node:http'
import { httpServerHandler } from 'cloudflare:node'
import { env as bindings } from 'cloudflare:workers'
import { createHmac, randomBytes } from 'node:crypto'
import { clientId, createGateway } from './gateway.ts'
import { isMoneroPath, moneroProxy, moneroUpstream } from './monero.ts'
import { networks } from '../src/networks.ts'
import { pageHeadOf } from '../src/pageMeta.ts'

// Wrong debug passcodes, kept in this location's edge cache (no write limits, gone by itself after the wait) so a block
// holds across worker instances and restarts. The key is the scrambled client ID, never an address.
function debugLocks() {
  const url = (client) => `https://stillwallet.net/__still/debug-lock/${client}`
  return {
    async get(client) {
      const hit = await caches.default.match(url(client))
      const lock = hit ? await hit.json() : undefined
      return lock && typeof lock.wrong === 'number' && typeof lock.last === 'number' && typeof lock.until === 'number' ? lock : undefined
    },
    async set(client, lock) {
      if (!lock) { await caches.default.delete(url(client)); return }
      const seconds = Math.ceil((Math.max(lock.until, lock.last + 600_000) - Date.now()) / 1000)
      await caches.default.put(url(client), new Response(JSON.stringify(lock), { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${Math.max(1, seconds)}` } }))
    },
  }
}

const gateway = createGateway(
  { ...process.env, STILL_TRUST_PROXY: '1' },
  // Workers accepts manual redirects. The gateway rejects the resulting 3xx without following it.
  // Cache market data at the edge so CoinGecko sees a few calls total, not one per instance
  // (it rate-limits Cloudflare IPs fast).
  (input, options) => globalThis.fetch(input, {
    ...options, redirect: 'manual',
    ...(String(input).includes('coingecko.com') ? { cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': coingeckoTtl(String(input)), '400-599': 0 } } } : {}),
    // Token lists for discovery: short edge cache, these APIs rate-limit shared IPs too.
    ...(/blockscout\.com|routescan\.io|trongrid\.io|pancakeswap\.finance|tokens\.uniswap\.org/.test(String(input)) ? { cf: { cacheEverything: true, cacheTtl: 60, cacheTtlByStatus: { '200-299': 60, '400-599': 0 } } } : {}),
  }),  // Landing market lists, picked once a day and kept in KV so every location shows the same ones.
  bindings.MARKET_PICKS,
  debugLocks(),
)
const monero = moneroUpstream(process.env, networks['monero-main'].rpc)
// Edge cache as long as the data stays useful: charts barely move, spot prices do.
function coingeckoTtl(url) {
  if (url.includes('/coins/markets')) return 900
  const days = /[?&]days=(\d+)/.exec(url)?.[1]
  if (days) return days === '1' ? 300 : days === '7' ? 900 : 3600
  return 120
}

// Rate limits need to tell clients apart, nothing more. They count by a scramble of the IP address (see clientId), keyed
// with the worker's secrets and the UTC date: every instance gets the same ID for the same address on the same day, the ID
// changes at midnight, and without the secrets it can't be matched to an address. The address is not kept or passed on.
const limitSecrets = ['STILL_LIMIT_KEY', 'STILL_RPC_SOLANA', 'STILL_COINGECKO_DEMO_KEY', 'STILL_COINGECKO_PRO_KEY', 'STILL_ONECLICK_JWT', 'STILL_TONCENTER_KEY', 'STILL_BLOCKCHAIR_KEY']
let limitBase
let limitDay = ''
let limitKey
function scrambled(ip) {
  // No secrets set (a test deploy): a random key, made on the first request, that only this instance knows.
  limitBase ??= limitSecrets.some((name) => process.env[name]) ? limitSecrets.map((name) => process.env[name] ?? '').join('\n') : randomBytes(32)
  const day = new Date().toISOString().slice(0, 10)
  if (day !== limitDay) { limitKey = createHmac('sha256', limitBase).update('still/limit/1 ' + day).digest(); limitDay = day }
  return clientId(ip ?? 'unknown', limitKey)
}
// Headers that carry where the request came from. The gateway never reads them, so it doesn't get them.
const originHeaders = ['cf-connecting-ip', 'cf-connecting-ipv6', 'cf-pseudo-ipv4', 'true-client-ip', 'x-real-ip', 'cf-ipcountry', 'cf-ipcity', 'cf-iplatitude', 'cf-iplongitude', 'cf-region', 'cf-region-code', 'cf-postal-code', 'cf-timezone', 'cf-metro-code', 'cf-ipcontinent']

const node = httpServerHandler(createServer((request, response) => {
  // Cloudflare's client IP (not X-Forwarded-For, which the sender can write), as the scrambled ID only.
  request.headers['x-forwarded-for'] = scrambled(request.headers['cf-connecting-ip'])
  for (const name of originHeaders) delete request.headers[name]
  void gateway(request, response, () => response.writeHead(404).end())
}))

const home = 'https://stillwallet.net'
const homeHosts = new Set(['stillwallet.net', 'www.stillwallet.net'])
// Paths the worker answers itself, everything else is a static asset.
const workerPath = /^\/(api\/|get_|json_rpc$|getheight$|getinfo$|gettransactions$|send_raw_transaction$|sendrawtransaction$|is_key_image_spent$)|\.bin$/
// Replaces the old PWA's worker on the retired host: wipe caches, drop itself, send open windows home.
const retireWorker = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) await caches.delete(key)
  await self.clients.claim()
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  await self.registration.unregister()
  for (const client of windows) {
    const url = new URL(client.url)
    client.navigate('${home}' + url.pathname + url.search).catch(() => {})
  }
})()))
`

// Per-IP budgets in Cloudflare's shared rate limiter. Imported-token prices each cost a CoinGecko call, so they get a tight one.
// So do rates and new swaps with Monero: each one is a call to Exolix, and a real swap takes two.
// Debug mode passcode tries get the tightest: a few a minute, so it can't be guessed.
// Same numbers as wrangler.jsonc, used per isolate when the shared limiter errors.
const limits = { MONERO_LIMIT: 600, PRICE_LIMIT: 30, XMR_SWAP_LIMIT: 20, DEBUG_LIMIT: 5, DEBUG_ALL_LIMIT: 30, API_LIMIT: 1200 }
const fallback = new Map()
function overFallback(name, client) {
  const now = Date.now()
  if (fallback.size > 10_000) for (const [key, entry] of fallback) if (entry.reset <= now) fallback.delete(key)
  const key = `${name} ${client}`
  const entry = fallback.get(key)
  if (!entry || entry.reset <= now) { fallback.set(key, { count: 1, reset: now + 60_000 }); return false }
  return ++entry.count > limits[name]
}
async function overLimit(request, env, url) {
  // IPv6 counted per /64, one user's block.
  const client = scrambled(request.headers.get('cf-connecting-ip'))
  const name = isMoneroPath(url.pathname) ? 'MONERO_LIMIT' : url.pathname === '/api/market/token-prices' ? 'PRICE_LIMIT'
    : /^\/api\/swap\/xmr\/exolix\/(?:rate|trade)$/.test(url.pathname) ? 'XMR_SWAP_LIMIT' : url.pathname === '/api/debug/unlock' ? 'DEBUG_LIMIT' : 'API_LIMIT'
  // Passcode tries also share one budget for everyone, so many addresses (an IPv6 block) can't guess faster together.
  if (name === 'DEBUG_LIMIT' && await over(env, 'DEBUG_ALL_LIMIT', 'all')) return true
  return over(env, name, client)
}
async function over(env, name, client) {
  const limiter = env[name]
  if (!limiter) return overFallback(name, client)
  try { return !(await limiter.limit({ key: client })).success } catch { return overFallback(name, client) }
}
const tooMany = () => new Response('{"error":"RPC request rejected"}', {
  status: 429, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '60', 'X-Content-Type-Options': 'nosniff' },
})

// Same value as public/_headers, which only reaches static files. API replies and errors get it here.
const hsts = 'max-age=63072000; includeSubDomains; preload'

const gone = () => new Response('Not found', {
  status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Strict-Transport-Security': hsts },
})

// Paths that can only be a file of the build, never a page: the assets folder however it is spelled (no slash, capitals, doubled
// slashes, an encoded slash), and scripts, styles, WASM and source maps anywhere. No page of the app has a name like that.
export function isBuildFile(pathname) {
  let path = pathname
  try { path = decodeURIComponent(pathname) } catch { /* Odd escapes are matched as written. */ }
  path = path.toLowerCase().replace(/[\\/]+/g, '/')
  return path === '/assets' || path.startsWith('/assets/') || /\.(?:m?js|css|wasm|map)$/.test(path)
}

// Every path gets the same index.html, so search engines would read the home page's description and canonical on /faq too
// and fold it into the home page. Pages meant for search get their own head here; wallet screens and unknown paths get noindex.
const escapeAttribute = (text) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
export async function withPageHead(file, pathname) {
  const page = pageHeadOf(pathname)
  let html = await file.text()
  if (page) {
    const url = `https://stillwallet.net${page.path}`
    const set = (attribute, key, value) => {
      html = html.replace(new RegExp(`(<meta ${attribute}="${key}" content=")[^"]*(")`), (_, start, end) => start + escapeAttribute(value) + end)
    }
    html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeAttribute(page.title)}</title>`)
    html = html.replace(/(<link rel="canonical" href=")[^"]*(")/, (_, start, end) => start + url + end)
    set('name', 'description', page.description)
    set('property', 'og:title', page.title)
    set('property', 'og:description', page.description)
    set('property', 'og:url', url)
    set('name', 'twitter:title', page.title)
    set('name', 'twitter:description', page.description)
  } else {
    html = html.replace('</head>', '  <meta name="robots" content="noindex" />\n  </head>')
  }
  const headers = new Headers(file.headers)
  headers.delete('content-length')
  if (!page) headers.set('X-Robots-Tag', 'noindex')
  return new Response(html, { status: file.status, statusText: file.statusText, headers })
}

// Monero replies go straight through as streams, the node adapter would copy every block batch.
async function answer(request, env, context, url) {
  if (url.pathname !== '/api/health' && await overLimit(request, env, url)) return tooMany()
  if (isMoneroPath(url.pathname)) return moneroProxy(request, monero)
  return node.fetch(request, env, context)
}

export default {
  // Crons at 04:xx and 05:xx UTC, one of them is 00:xx in New York (summer or winter time). The run picks the day's lists.
  async scheduled(controller, env, context) {
    context.waitUntil(gateway.refreshPicks(controller.scheduledTime))
  },
  async fetch(request, env, context) {
    const url = new URL(request.url)
    if (!homeHosts.has(url.hostname)) {
      if (url.pathname === '/sw.js') return new Response(retireWorker, { headers: { 'content-type': 'application/javascript', 'cache-control': 'no-store' } })
      return Response.redirect(home + url.pathname + url.search, 301)
    }
    if (url.protocol === 'http:') return Response.redirect(home + url.pathname + url.search, 301)
    if (!workerPath.test(url.pathname)) {
      const file = await env.ASSETS.fetch(request)
      // A build file that is gone (a tab from before a deploy asks for it) must not get the single page fallback: that is the home page with a script's URL.
      const html = (file.headers.get('content-type') ?? '').includes('text/html')
      if (isBuildFile(url.pathname) && html) return gone()
      return html && file.status === 200 && request.method === 'GET' ? withPageHead(file, url.pathname) : file
    }
    const reply = await answer(request, env, context, url)
    const secured = new Response(reply.body, reply)
    secured.headers.set('Strict-Transport-Security', hsts)
    return secured
  },
}
