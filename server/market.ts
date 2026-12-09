import { networks, pricePlatforms, type NetworkId } from '../src/networks.ts'
import { tokenPriceIds } from '../src/tokens.ts'

const ids = [...new Set([...Object.values(networks).map((network) => network.priceId), ...tokenPriceIds()])].sort()
// chf left the app's list, still served so an old tab or extension build with it saved keeps its prices until it updates.
const currencies = new Set(['usd', 'eur', 'gbp', 'jpy', 'cny', 'inr', 'krw', 'rub', 'try', 'ils', 'vnd', 'php', 'uah', 'ngn', 'thb', 'gel', 'bdt', 'chf'])
const daysAllowed = new Set(['1', '7', '30', '365'])

type MarketResult = { status: number; body: string }

export function createMarket(env: NodeJS.ProcessEnv, request: typeof fetch) {
  const pro = env.STILL_COINGECKO_PRO_KEY
  const demo = env.STILL_COINGECKO_DEMO_KEY
  const headers = new Headers({ Accept: 'application/json', 'User-Agent': 'StillWallet/0.1' })
  if (pro) headers.set('x-cg-pro-api-key', pro)
  else if (demo) headers.set('x-cg-demo-api-key', demo)
  const root = pro ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3'
  const cache = new Map<string, { expires: number; body: string }>()
  let throttledUntil = 0
  // A few upstream calls at once, the rest wait on a timer. No queue or shared promises: on Workers a request
  // that waits on another request's promise is killed ("Worker threw exception", the 500s on charts).
  let running = 0
  const STALE = 60 * 60_000
  const reject = (status: number): MarketResult => ({ status, body: '{"error":"Market data unavailable"}' })
  // Last good answer kept for a day in the Cloudflare edge cache (shared by every instance), shown when CoinGecko rate limits us.
  const edge = (globalThis as { caches?: { default?: Cache } }).caches?.default
  const backupKey = (upstream: string) => 'https://stillwallet.net/__market-backup' + upstream
  const keepBackup = (upstream: string, body: string) => {
    if (!edge) return
    void edge.put(backupKey(upstream), new Response(body, { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } })).catch(() => undefined)
  }
  const backup = async (upstream: string, status: number): Promise<MarketResult> => {
    try {
      const saved = await edge?.match(backupKey(upstream))
      if (saved?.ok) return { status: 200, body: await saved.text() }
    } catch { /* No backup, report the failure. */ }
    return reject(status)
  }

  return async (path: string, method: string | undefined): Promise<MarketResult> => {
    if (method !== 'GET') return reject(405)
    if (path.length > 900) return reject(400)
    const url = new URL(path, 'http://localhost')
    const currency = url.searchParams.get('currency') ?? ''
    if (!currencies.has(currency)) return reject(400)
    let upstream: string
    let ttl = 120_000
    if (url.pathname === '/api/market/token-prices') {
      // Imported tokens, priced by contract. Tells Still whether CoinGecko lists them.
      const network = url.searchParams.get('network') ?? ''
      const platform = Object.hasOwn(pricePlatforms, network) ? pricePlatforms[network as NetworkId] : undefined
      const contracts = (url.searchParams.get('contracts') ?? '').split(',')
      if (!platform || !contracts.length || contracts.length > 10 || contracts.some((contract) => !/^(?:0x[\da-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(contract))) return reject(400)
      const list = [...new Set(contracts.map((contract) => contract.startsWith('0x') ? contract.toLowerCase() : contract))].sort().join(',')
      upstream = `/simple/token_price/${platform}?contract_addresses=${list}&vs_currencies=${currency}&include_24hr_change=true`
    } else if (url.pathname === '/api/market/prices') {
      upstream = `/simple/price?ids=${ids.join(',')}&vs_currencies=${currency}&include_24hr_change=true`
    } else if (url.pathname === '/api/market/sparklines') {
      upstream = `/coins/markets?ids=${ids.join(',')}&vs_currency=${currency}&sparkline=true&per_page=250`
      ttl = 15 * 60_000
    } else {
      const [, kind = '', priceId = ''] = /^\/api\/market\/(history|ohlc)\/([a-z0-9-]+)$/.exec(url.pathname) ?? []
      const days = url.searchParams.get('days') ?? ''
      if (!ids.includes(priceId) || !daysAllowed.has(days)) return reject(400)
      // ohlc = real candles with true highs and lows, history = the line.
      upstream = kind === 'ohlc' ? `/coins/${priceId}/ohlc?vs_currency=${currency}&days=${days}` : `/coins/${priceId}/market_chart?vs_currency=${currency}&days=${days}`
      ttl = (days === '1' ? 5 : days === '7' ? 15 : 60) * 60_000
    }
    // Busy: wait on a timer (this request's own event), then check whether another request filled the cache.
    for (let tries = 0; running >= 8 && tries < 40; tries++) await new Promise((done) => setTimeout(done, 150))
    const existing = cache.get(upstream)
    if (existing && existing.expires > Date.now()) return { status: 200, body: existing.body }
    // Stale but under an hour old: serve it while the provider is slow.
    const stale = existing && existing.expires + STALE > Date.now() ? { status: 200, body: existing.body } : undefined
    if (throttledUntil > Date.now() || running >= 8) return stale ?? backup(upstream, 429)

    running++
    try {
      const response = await request(root + upstream, { headers, redirect: 'error', signal: AbortSignal.timeout(8_000) })
      if (!response.ok) {
        await response.body?.cancel()
        if (response.status === 429) throttledUntil = Date.now() + 15_000
        return stale ?? await backup(upstream, response.status === 429 ? 429 : 502)
      }
      // The fixed list of coins and chart ranges bound normal provider responses.
      const body = await response.text()
      if (body.length > 1024 * 1024) return stale ?? await backup(upstream, 502)
      for (const [key, item] of cache) if (item.expires + STALE <= Date.now()) cache.delete(key)
      if (cache.size >= 96) cache.delete(cache.keys().next().value!)
      // Contracts CoinGecko doesn't know stay unknown for a while, don't ask again soon.
      const unknown = upstream.startsWith('/simple/token_price/') && /^\s*\{\s*\}\s*$/.test(body)
      cache.set(upstream, { body, expires: Date.now() + (unknown ? 6 * 60 * 60_000 : ttl) })
      if (!unknown) keepBackup(upstream, body)
      return { status: 200, body }
    } catch {
      return stale ?? await backup(upstream, 502)
    } finally {
      running--
    }
  }
}
