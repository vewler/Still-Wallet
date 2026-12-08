// Landing "Watch the market" lists. Picked once a day at 00:00 New York time so every visitor sees the
// same Top tokens and Top movers until the next New York midnight. Prices and lines on the cards stay live.

type MarketResult = { status: number; body: string }
type Market = (path: string, method: string | undefined) => Promise<MarketResult>
type Entry = { id?: unknown; market_cap?: unknown; market_cap_rank?: unknown; sparkline_in_7d?: { price?: unknown } }
export type Picks = { day: string; top: string[]; movers: string[] }
/** Cloudflare KV in production, shared by every location. */
export type PicksStore = {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

const SHOW = 10
// Movers come from coins people actually hold, so a tiny coin's wild week can't take over the list.
const MOVER_RANK = 150
// Same coin as BTC / ETH, would show twice.
const wrapped = new Set(['wrapped-bitcoin', 'weth'])
// Pegged to a dollar, euro or gold, they never really move.
const pegged = new Set(['tether', 'usd-coin', 'dai', 'usds', 'ethena-usde', 'paypal-usd', 'euro-coin', 'pax-gold', 'tether-gold'])

const clock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
/** Date and time in New York (handles summer time). */
export function newYork(at = Date.now()) {
  const part = Object.fromEntries(clock.formatToParts(at).map((item) => [item.type, item.value]))
  return { day: `${part.year}-${part.month}-${part.day}`, hour: Number(part.hour), minute: Number(part.minute) }
}

/** Top tokens = biggest market cap. Top movers = biggest 7 day move, up or down, same 7 days the cards show. */
export function choose(entries: Entry[]): Omit<Picks, 'day'> {
  const coins = entries.flatMap((entry) => {
    const raw = entry.sparkline_in_7d?.price
    const points = Array.isArray(raw) ? raw.map(Number).filter(Number.isFinite) : []
    const cap = Number(entry.market_cap)
    if (typeof entry.id !== 'string' || wrapped.has(entry.id) || !(cap > 0) || points.length < 2 || !(points[0] > 0)) return []
    return [{ id: entry.id, cap, rank: Number(entry.market_cap_rank) || Infinity, change: (points[points.length - 1] - points[0]) / points[0] * 100 }]
  })
  const top = [...coins].sort((a, b) => b.cap - a.cap || a.id.localeCompare(b.id)).slice(0, SHOW)
  const movers = coins.filter((coin) => coin.rank <= MOVER_RANK && !pegged.has(coin.id))
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.id.localeCompare(b.id)).slice(0, SHOW)
  return { top: top.map((coin) => coin.id), movers: movers.map((coin) => coin.id) }
}

const valid = (value: unknown): value is Picks => {
  const picks = value as Picks
  return typeof picks?.day === 'string' && [picks.top, picks.movers].every((list) => Array.isArray(list) && list.length > 0 && list.every((id) => typeof id === 'string'))
}

export function createPicks(market: Market, store?: PicksStore) {
  // This instance's copy for today, saves a store read per visit. Plain values only, no shared promises.
  let memory: Picks | undefined
  const read = async (key: string) => {
    try {
      const saved = JSON.parse(await store?.get(key) ?? 'null') as unknown
      return valid(saved) ? saved : undefined
    } catch { return undefined }
  }
  const compute = async (day: string): Promise<Picks | undefined> => {
    const result = await market('/api/market/sparklines?currency=usd', 'GET')
    if (result.status !== 200) return undefined
    try {
      const data = JSON.parse(result.body) as unknown
      if (!Array.isArray(data)) return undefined
      const picks = { day, ...choose(data as Entry[]) }
      return valid(picks) ? picks : undefined
    } catch { return undefined }
  }
  const save = async (picks: Picks) => {
    memory = picks
    try {
      await store?.put(`picks:${picks.day}`, JSON.stringify(picks), { expirationTtl: 3 * 86_400 })
      await store?.put('picks:latest', JSON.stringify(picks))
    } catch { /* Kept in this instance, the next run tries the store again. */ }
  }

  /** Cron: runs a few times around midnight, only the New York 00:xx runs pick, and only if today isn't picked yet. */
  const refresh = async (at = Date.now()) => {
    const now = newYork(at)
    if (now.hour !== 0 || await read(`picks:${now.day}`)) return
    const picks = await compute(now.day)
    if (picks) await save(picks)
  }

  const answer = async (): Promise<MarketResult> => {
    const now = newYork()
    if (memory?.day === now.day) return { status: 200, body: JSON.stringify(memory) }
    const today = await read(`picks:${now.day}`)
    if (today) { memory = today; return { status: 200, body: JSON.stringify(today) } }
    // The midnight run normally picks. Until it's done, everyone keeps yesterday's lists so nobody sees a different set.
    // Without a store (local dev), or if midnight failed and it's past 00:30, pick now.
    const latest = await read('picks:latest')
    if (!store || !latest || now.hour > 0 || now.minute >= 30) {
      const picks = await compute(now.day)
      if (picks) { await save(picks); return { status: 200, body: JSON.stringify(picks) } }
    }
    const fallback = latest ?? memory
    return fallback ? { status: 200, body: JSON.stringify(fallback) } : { status: 503, body: '{"error":"Market data unavailable"}' }
  }

  return { answer, refresh }
}
