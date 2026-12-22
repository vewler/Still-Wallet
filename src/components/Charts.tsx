import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { Dialog } from './Dialog'
import { allAssets, arrangeList, type Asset, type AssetLayout } from '../assets'
import type { Preferences } from '../storage'
import { Coin, TokenIcon } from './Icons'
import { Heading } from './Pages'
import { ManageCoins } from './Manage'
import { dateLocale, t } from '../i18n'
import { onLayoutChange } from '../layout'
import type { Candle } from '../rpc'
import { scoped } from '../scope'

const ranges = [['1', '24h'], ['7', '7d'], ['30', '30d'], ['365', '1y']] as const
type Days = typeof ranges[number][0]
const DAYS_KEY = 'still.charts.days'
type History = { points: number[]; first: number; last: number }

// Phone and desktop keep separate chart lists.
const layoutKey = () => scoped(`still.charts.v1.${document.documentElement.dataset.layout ?? 'desktop'}`)
const defaultIds = ['bitcoin-main', 'ethereum-main', 'solana-main', 'litecoin-main', 'bnb-main']
const defaultCharts: AssetLayout = { order: defaultIds, shown: defaultIds }

/** One chart per price (USDC on 3 chains = 1 chart). */
function chartUniverse(environment: Preferences['environment']) {
  // Imported tokens have no price history.
  const all = allAssets(environment).filter((asset) => !asset.token?.user)
  return all.filter((asset, index) => all.findIndex((other) => other.priceId === asset.priceId) === index)
}

function readLayout(): AssetLayout {
  try {
    const value = JSON.parse(localStorage.getItem(layoutKey()) ?? localStorage.getItem(scoped('still.charts.v1')) ?? 'null') as AssetLayout | null
    if (value && Array.isArray(value.order) && Array.isArray(value.shown)) return { order: value.order.filter((id) => typeof id === 'string'), shown: value.shown.filter((id) => typeof id === 'string') }
  } catch { /* Fall back to the default charts. */ }
  return defaultCharts
}

function shownCharts(environment: Preferences['environment'], layout: AssetLayout) {
  return arrangeList(chartUniverse(environment), layout).filter((entry) => entry.shown).map((entry) => entry.asset)
}

// Price history is the same for everyone: cache it locally, show it right away, refresh after the range TTL.
type Entry = History & { at: number }
const CACHE_KEY = 'still.chartCache.v1'
const ttl: Record<Days, number> = { '1': 5 * 60_000, '7': 15 * 60_000, '30': 60 * 60_000, '365': 6 * 60 * 60_000 }
const cache = new Map<string, Entry>(readCache())
const daysOf = (key: string) => key.split(':')[1] as Days
const isFresh = (key: string) => { const entry = cache.get(key); return !!entry && Date.now() - entry.at < ttl[daysOf(key)] }

function readCache(): [string, Entry][] {
  try {
    const stored = JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as Record<string, Entry>
    // Drop entries older than a day or malformed.
    return Object.entries(stored).filter(([, entry]) => entry && Array.isArray(entry.points) && entry.points.length > 1 && Date.now() - entry.at < 86_400_000)
  } catch { return [] }
}
let saveTimer: number | undefined
function store(key: string, history: History) {
  cache.set(key, { ...history, at: Date.now() })
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(cache))) } catch { /* Memory cache still works. */ } }, 500)
}

const pending = new Map<string, Promise<History | 'error'>>()
const batches = new Map<string, Promise<void>>()
const toHistory = (points: number[]): History | 'error' => points.length > 1 ? { points, first: points[0], last: points[points.length - 1] } : 'error'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// The Still server caches CoinGecko and holds the API key, so charts load a few at a time and back off briefly on 429.
const chartSlots = 3
let chartsBusy = 0
const chartsWaiting: (() => void)[] = []
async function queued<T>(task: () => Promise<T>) {
  if (chartsBusy >= chartSlots) await new Promise<void>((resolve) => chartsWaiting.push(resolve))
  else chartsBusy++
  try { return await task() } finally {
    const next = chartsWaiting.shift()
    if (next) next()
    else chartsBusy--
  }
}
async function withRetry<T>(task: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try { return await task() } catch (problem) {
      const status = (problem as { status?: number }).status
      // Only a busy price service is worth waiting for. No connection or any other failure says so right away.
      if (attempt >= 3 || status !== 429 || navigator.onLine === false) throw problem
      await sleep(3_000 * 2 ** attempt)
    }
  }
}

/** 7d lines for all coins in one request, fills the cache. */
async function loadSparklines(assets: Asset[], currency: string): Promise<void> {
  // Reuse a batch already in flight (e.g. the prefetch).
  await Promise.allSettled([...batches.values()])
  const missing = assets.filter((asset) => !isFresh(`${asset.priceId}:7:${currency}`))
  if (!missing.length) return
  const key = `sparklines:${currency}:${missing.map((asset) => asset.priceId).join(',')}`
  let request = batches.get(key)
  if (!request) {
    request = withRetry(() => import('../rpc').then(({ getSparklines }) => getSparklines(missing.map((asset) => asset.priceId), currency, new AbortController().signal)))
      .then((lines) => { for (const asset of missing) { const history = lines[asset.priceId] && toHistory(lines[asset.priceId]); if (history && history !== 'error') store(`${asset.priceId}:7:${currency}`, history) } })
      .finally(() => batches.delete(key))
    batches.set(key, request)
  }
  return request
}

/** Dedupe requests per coin/range/currency. */
function loadHistory(asset: Asset, days: Days, currency: string) {
  const key = `${asset.priceId}:${days}:${currency}`
  if (isFresh(key)) return Promise.resolve<History | 'error'>(cache.get(key)!)
  let request = pending.get(key)
  if (!request) {
    const single = () => queued(() => withRetry(() => import('../rpc').then(({ getPriceHistory }) => getPriceHistory(asset.priceId, currency, Number(days), new AbortController().signal))))
      .then(toHistory)
    // 7d normally comes from the batch, fall back to a single request.
    request = (days === '7' ? loadSparklines([asset], currency).catch(() => undefined).then(() => isFresh(key) ? cache.get(key)! : single()) : single())
      // Only cache successes so a 429'd coin retries later.
      .then((value) => { if (value !== 'error' && !isFresh(key)) store(key, value); return value })
      .finally(() => pending.delete(key))
    pending.set(key, request)
  }
  return request
}

/** Prefetch every range for the visible charts. 7d is batched, the rest queued for rate limits. */
export async function prefetchCharts(environment: Preferences['environment'], currency: string) {
  const shown = shownCharts(environment, readLayout())
  await loadSparklines(shown, currency).catch(() => undefined)
  for (const days of ['1', '30', '365'] as const) for (const asset of shown) void loadHistory(asset, days, currency).catch(() => undefined)
}

export function ChartsPage({ preferences }: { preferences: Preferences }) {
  const [days, setDaysState] = useState<Days>(() => { const saved = localStorage.getItem(scoped(DAYS_KEY)); return ranges.some(([value]) => value === saved) ? saved as Days : '7' })
  const setDays = (value: Days) => { setDaysState(value); try { localStorage.setItem(scoped(DAYS_KEY), value) } catch { /* Keep it for this visit. */ } }
  const [layout, setLayout] = useState(readLayout)
  // A window dragged across the phone width switches the layout live, and with it the list.
  useEffect(() => onLayoutChange(() => setLayout(readLayout())), [])
  const [managing, setManaging] = useState(false)
  const shown = shownCharts(preferences.environment, layout)
  const [ready, setReady] = useState(() => shown.every((asset) => cache.has(`${asset.priceId}:7:${preferences.currency}`)))

  // Batch the visible 7d lines before the cards mount.
  useEffect(() => {
    if (preferences.offline || days !== '7') { setReady(true); return }
    let current = true
    void loadSparklines(shown, preferences.currency).catch(() => undefined).finally(() => { if (current) setReady(true) })
    return () => { current = false }
  }, [days, preferences.currency, preferences.offline, shown.map((asset) => asset.priceId).join(',')])

  function save(next: AssetLayout) {
    setLayout(next)
    try { localStorage.setItem(layoutKey(), JSON.stringify(next)) } catch { /* Keep the change for this visit. */ }
  }

  // Long range names (24 Std., 24時間) next to the title: when they don't fit on one line, the ranges get their own line under it.
  const page = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const head = page.current!.querySelector<HTMLElement>('.page-title')!
    const fit = () => {
      delete head.dataset.stacked
      if (head.scrollWidth > head.clientWidth) head.dataset.stacked = ''
    }
    fit()
    let width = head.clientWidth
    const observer = new ResizeObserver(() => { if (head.clientWidth !== width) { width = head.clientWidth; fit() } })
    observer.observe(head)
    void document.fonts?.ready.then(fit)
    return () => observer.disconnect()
  }, [])

  return <div ref={page} className="page charts-page">
    <Heading title="Charts" action={<div className="charts-actions">
      <Toggle className="charts-range" label={t('Time range')} options={ranges} value={days} set={setDays} />
      <button type="button" className="round-button" aria-label={t('Manage charts')} onClick={() => setManaging(true)}><SlidersHorizontal size={18} /></button>
    </div>} />
    {preferences.offline ? <p className="field-note">{t('Network requests are paused, so charts can’t load. Turn them back on in Settings.')}</p>
      : shown.length === 0 ? <p className="field-note">{t('No charts turned on. Use the manage button to add some.')}</p>
      : <div className="chart-grid">{shown.map((asset) => <ChartCard key={`${asset.priceId}-${preferences.currency}`} asset={asset} days={days} currency={preferences.currency} ready={ready} />)}</div>}
    <p className="field-note">{t('Prices from CoinGecko.')}</p>
    {managing && <ManageCoins environment={preferences.environment} assets={chartUniverse(preferences.environment)} layout={layout} defaults={defaultCharts} save={save} place="in Charts" close={() => setManaging(false)} />}
  </div>
}

const money = (value: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase(), currencyDisplay: 'narrowSymbol', ...(value < .001 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: value < 1 ? 6 : 2 }) }).format(value)
// Short price for tight cards so the coin name gets the room: $59.7K, $1.68K, $42.1
const shortMoney = (value: number, currency: string) => new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase(), currencyDisplay: 'narrowSymbol', notation: 'compact', maximumSignificantDigits: 3 }).format(value)
const changeOf = (history: History) => (history.last - history.first) / history.first * 100

/** History for one coin/range: cache first, refresh if stale. */
function useHistory(asset: Asset, days: Days, currency: string, ready = true) {
  const key = `${asset.priceId}:${days}:${currency}`
  const [state, setState] = useState<{ key: string; history: History | 'error' | undefined }>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const setHistory = (history: History | 'error' | undefined) => setState({ key, history })
    setHistory(cache.get(key))
    if (isFresh(key) || !ready) return
    let current = true
    loadHistory(asset, days, currency)
      // On failure keep the old chart.
      .then((value) => { if (current) setHistory(value === 'error' ? cache.get(key) ?? 'error' : value) })
      .catch(() => { if (current) setHistory(cache.get(key) ?? 'error') })
    return () => { current = false }
  }, [key, asset, currency, days, ready, attempt])

  // Another range counts from this render on, never one more render with the old range's line.
  return [state?.key === key ? state.history : cache.get(key), () => { setState({ key, history: undefined }); setAttempt((value) => value + 1) }] as const
}

function ChartCard({ asset, days, currency, ready }: { asset: Asset; days: Days; currency: string; ready: boolean }) {
  const [loaded, retry] = useHistory(asset, days, currency, ready)
  // Range switch: keep the old line until the new one arrives, then morph.
  const last = useRef<History>(undefined)
  if (loaded && loaded !== 'error') last.current = loaded
  const history = loaded ?? last.current
  const [open, setOpen] = useState(false)
  const change = history && history !== 'error' ? changeOf(history) : undefined
  const up = (change ?? 0) >= 0
  const price = history && history !== 'error' ? money(history.last, currency) : ''
  // Name beats price: shorten the price ($59.7K), then shrink it, before the name gets cut.
  const header = useRef<HTMLElement>(null)
  const [fit, setFit] = useState<0 | 1 | 2 | 3>(0)
  useLayoutEffect(() => {
    const head = header.current
    if (!head || !price) return
    const measure = () => {
      const name = head.querySelector<HTMLElement>('.chart-name')
      const side = head.querySelector<HTMLElement>('.chart-price')
      const [full, compact, change, tiny, tinyChange] = Array.from(head.querySelectorAll<HTMLElement>('.chart-price-measure > *'))
      if (!name || !side || !tinyChange) return
      // Layout widths only (cards animate with transforms).
      const room = name.offsetWidth + side.offsetWidth - 2 // offsetWidth rounds, keep a little slack
      const nameWidth = Math.max(...Array.from(name.children, (child) => child.scrollWidth))
      const fullWidth = Math.max(full.offsetWidth, change.offsetWidth)
      const shortWidth = Math.max(compact.offsetWidth, change.offsetWidth)
      const tinyWidth = Math.max(tiny.offsetWidth, tinyChange.offsetWidth)
      setFit(nameWidth + fullWidth <= room ? 0 : nameWidth + shortWidth <= room ? 1 : nameWidth + tinyWidth <= room ? 2 : 3)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(head)
    document.fonts?.ready.then(measure)
    return () => observer.disconnect()
  }, [price, asset.name, asset.symbol])
  return <article className="chart-card">
    <button type="button" className="chart-hit" aria-label={t('Open {name} chart', { name: asset.name })} onClick={() => setOpen(true)} />
    <header ref={header}>
      {asset.token ? <TokenIcon token={asset.token} /> : <Coin chain={asset.chain} />}
      <span className="chart-name"><strong>{asset.name}</strong><small>{asset.symbol}</small></span>
      {history && history !== 'error' && <span className={fit > 1 ? 'chart-price chart-price--small' : 'chart-price'}>
        <strong>{fit ? shortMoney(history.last, currency) : price}</strong>
        <small className={up ? 'up' : 'danger-text'}>{up ? '+' : ''}{change!.toFixed(fit > 1 ? 1 : 2)}%</small>
        <span className="chart-price-measure" aria-hidden="true">
          <strong>{price}</strong><strong>{shortMoney(history.last, currency)}</strong><small>{up ? '+' : ''}{change!.toFixed(2)}%</small>
          <strong className="tiny">{shortMoney(history.last, currency)}</strong><small className="tiny">{up ? '+' : ''}{change!.toFixed(1)}%</small>
        </span>
      </span>}
    </header>
    {history === 'error' ? <p className="chart-empty">{t('Chart unavailable right now.')} <button type="button" className="text-link" onClick={retry}>{t('Try again')}</button></p>
      : history ? <MorphLine points={history.points} up={up} label={t('{name} price, {change}% over the period', { name: asset.name, change: change!.toFixed(2) })} />
      : <div className="chart-loading" aria-label={t('Loading chart')} />}
    {open && <ChartView asset={asset} days={days} currency={currency} close={() => setOpen(false)} />}
  </article>
}

type Kind = 'line' | 'candle'
let lastKind: Kind = 'line' // remembered between opens for this visit
const kinds = [['line', 'Line'], ['candle', 'Candles']] as const

/** Segmented control with a sliding pill. */
function Toggle<T extends string>({ className, label, options, value, set }: { className: string; label: string; options: readonly (readonly [T, string])[]; value: T; set: (value: T) => void }) {
  const index = options.findIndex(([option]) => option === value)
  return <div className={`segmented segmented--slide ${className}`} role="group" aria-label={label} style={{ '--n': options.length, '--i': index } as CSSProperties}>
    <span className="segmented-pill" aria-hidden="true" />
    {options.map(([option, text]) => <button key={option} type="button" aria-pressed={value === option} onClick={() => set(option)}>{t(text)}</button>)}
  </div>
}

const tween = (ms: number, step: (t: number) => void) => {
  const start = performance.now()
  let frame = 0
  const tick = (now: number) => {
    const t = Math.min(1, (now - start) / ms)
    step(1 - (1 - t) ** 3) // ease-out cubic
    if (t < 1) frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)
  return () => cancelAnimationFrame(frame)
}

/** Number that counts from its old value to the new one. */
export function useRolling(value: number, ms = 333) {
  const [shown, setShown] = useState(value)
  const from = useRef(value)
  useEffect(() => {
    const start = from.current
    if (start === value) return
    return tween(ms, (t) => { from.current = start + (value - start) * t; setShown(from.current) })
  }, [value, ms])
  return shown
}

export function Rolling({ value, format, ms = 333 }: { value: number; format: (value: number) => string; ms?: number }) {
  // Writes the text each frame without re-rendering. Smoother on phones.
  const span = useRef<HTMLSpanElement>(null)
  const from = useRef(value)
  const formatRef = useRef(format)
  formatRef.current = format
  useEffect(() => {
    const start = from.current
    // Edits React's own text node so the two never fight.
    const write = (shown: number) => { const text = span.current?.firstChild; if (text) text.nodeValue = formatRef.current(shown) }
    if (start === value) { write(value); return }
    return tween(ms, (t) => { from.current = start + (value - start) * t; write(from.current) })
  }, [value, ms])
  return <span ref={span} className="rolling">{format(from.current)}</span>
}

// Resample every range to the same point count so lines can morph.
const SAMPLES = 160
function resample(points: number[]) {
  return Array.from({ length: SAMPLES }, (_, index) => {
    const at = index / (SAMPLES - 1) * (points.length - 1)
    const low = Math.floor(at), high = Math.min(points.length - 1, low + 1)
    return points[low] + (points[high] - points[low]) * (at - low)
  })
}
/** `least`: the smallest move (share of the price) that fills the height, smaller moves stay flatter and centered. */
const toUnit = (points: number[], least = 0) => {
  let min = Math.min(...points), span = Math.max(...points) - min || 1
  const floor = (min + span / 2) * least
  if (span < floor) { min -= (floor - span) / 2; span = floor }
  return points.map((value) => (value - min) / span)
}

/** Line chart that morphs between ranges. */
export function MorphLine({ points, up, label, least = 0 }: { points: number[]; up: boolean; label: string; least?: number }) {
  const target = toUnit(resample(points), least)
  const key = target.join(',')
  const current = useRef(target)
  const area = useRef<SVGPathElement>(null)
  const stroke = useRef<SVGPathElement>(null)
  const width = 320, height = 110
  const pathOf = (shape: number[]) => shape.map((value, index) => `${index ? 'L' : 'M'}${(index / (SAMPLES - 1) * width).toFixed(1)},${(height - 6 - value * (height - 12)).toFixed(1)}`).join('')
  // The morph writes paths to the SVG each frame, bypassing React. No-op when the shape is unchanged.
  useEffect(() => {
    const start = current.current
    if (start.every((value, index) => value === target[index])) return
    return tween(550, (t) => {
      current.current = start.map((value, index) => value + (target[index] - value) * t)
      // Re-stretch each frame to full height so the line does not shrink mid-morph.
      const line = pathOf(least ? current.current : toUnit(current.current))
      stroke.current?.setAttribute('d', line)
      area.current?.setAttribute('d', `${line}L${width},${height}L0,${height}Z`)
    })
  }, [key])
  const line = pathOf(current.current)
  return <svg className={`sparkline ${up ? 'sparkline--up' : 'sparkline--down'}`} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={label}>
    <path ref={area} className="sparkline-area" d={`${line}L${width},${height}L0,${height}Z`} />
    <path ref={stroke} className="sparkline-line" d={line} vectorEffect="non-scaling-stroke" />
  </svg>
}

/**
 * Crossfade: the old content fades out while the new one fades in, never an empty frame.
 * A change in the middle of a fade goes on from what is on screen: each layer turns around at the opacity it has right then.
 */
export function CrossFade({ id, children, ms = 63 }: { id: string; children: ReactNode; ms?: number }) {
  // What is on screen by id, the ones besides `id` are fading out. They keep their order, a moved node would restart its own animations.
  const layers = useRef(new Map<string, ReactNode>())
  layers.current.set(id, children)
  const fades = useRef(new Map<string, { to: number; motion: Animation }>())
  const box = useRef<HTMLSpanElement>(null)
  const shown = useRef(id)
  const [, redraw] = useState(0)
  useLayoutEffect(() => {
    if (shown.current === id) return
    const before = shown.current
    shown.current = id
    ;[...layers.current.keys()].forEach((layer, index) => {
      const element = box.current!.children[index]
      const running = fades.current.get(layer)
      const to = layer === id ? 1 : 0
      if (running?.to === to) return
      const from = running ? Number(getComputedStyle(element).opacity) : layer === before ? 1 : 0
      running?.motion.cancel()
      const motion = element.animate([{ opacity: from }, { opacity: to }], { duration: ms, easing: 'ease-out', fill: 'forwards' })
      fades.current.set(layer, { to, motion })
      motion.onfinish = () => {
        fades.current.delete(layer)
        if (to) motion.cancel()
        else { layers.current.delete(layer); redraw((count) => count + 1) }
      }
    })
  }, [id, ms])
  return <span ref={box} className="crossfade">
    {[...layers.current].map(([layer, node]) => <span key={layer} aria-hidden={layer !== id || undefined}>{node}</span>)}
  </span>
}

// The range ends now. Each label sits in the middle of its column, so it shows the date at that spot.
function axisLabels(days: Days) {
  const span = Number(days) * 86_400_000, now = Date.now()
  const format = days === '1' ? { hour: 'numeric' } as const : days === '365' ? { month: 'short' } as const : { month: 'short', day: 'numeric' } as const
  return Array.from({ length: 5 }, (_, index) => new Date(now - span + span * (index + .5) / 5).toLocaleString(dateLocale('en-US'), format))
}

// Real candles, kept in memory per coin/range/currency.
const ohlcCache = new Map<string, { candles: Candle[]; at: number }>()
const ohlcPending = new Map<string, Promise<Candle[]>>()
function loadOhlc(asset: Asset, days: Days, currency: string) {
  const key = `${asset.priceId}:${days}:${currency}`
  const hit = ohlcCache.get(key)
  if (hit && Date.now() - hit.at < ttl[days]) return Promise.resolve(hit.candles)
  let request = ohlcPending.get(key)
  if (!request) {
    const start = Date.now() - Number(days) * 86_400_000
    request = withRetry(() => import('../rpc').then(({ getOhlc }) => getOhlc(asset.priceId, currency, Number(days), new AbortController().signal)))
      .then((rows) => {
        // Rows are stamped at their close. Drop a first candle that opened before the range.
        const step = rows.length > 1 ? rows[1].time - rows[0].time : 0
        const candles = rows.filter((row) => row.time - step >= start - 60_000)
        if (candles.length < 2) throw new Error('No candles')
        ohlcCache.set(key, { candles, at: Date.now() })
        return candles
      })
      .finally(() => ohlcPending.delete(key))
    ohlcPending.set(key, request)
  }
  return request
}

/** Real candles of a range. 'none' when they fail or take too long (a busy price service), undefined while they load. */
function useOhlc(asset: Asset, days: Days, currency: string) {
  const key = `${asset.priceId}:${days}:${currency}`
  const [state, setState] = useState<{ key: string; candles: Candle[] | 'none' }>()
  useEffect(() => {
    let current = true
    const timer = window.setTimeout(() => setState((now) => now?.key === key ? now : { key, candles: 'none' }), 4_000)
    loadOhlc(asset, days, currency).then((candles) => { if (current) setState({ key, candles }) }).catch(() => { if (current) setState({ key, candles: 'none' }) })
      .finally(() => window.clearTimeout(timer))
    return () => { current = false; window.clearTimeout(timer) }
  }, [key])
  return state?.key === key ? state.candles : ohlcCache.get(key)?.candles
}

/** Full chart for one coin: range + line/candles. */
function ChartView({ asset, days: startDays, currency, close }: { asset: Asset; days: Days; currency: string; close: () => void }) {
  const [days, setDays] = useState<Days>(startDays)
  const [kind, setKind] = useState<Kind>(lastKind)
  // Set once the chart type was changed here, so the new chart doesn't draw in from the left.
  const switched = useRef(false)
  const [fresh, retry] = useHistory(asset, days, currency)
  const ohlc = useOhlc(asset, days, currency)
  // Keep the previous range while loading so it morphs.
  const good = useRef<History | undefined>(undefined)
  if (fresh && fresh !== 'error') good.current = fresh
  const history = fresh === 'error' ? 'error' : good.current
  const change = history && history !== 'error' ? changeOf(history) : undefined
  const up = (change ?? 0) >= 0
  const label = ranges.find(([value]) => value === days)![1]
  // Candles need the line and the real candles of a range. Until both are in, the previous range's stay with their High/Low, so they move once.
  // High/low: real intraday highs and lows from the candles, the line only has sampled prices.
  const settled = useRef<{ candles: Ohlc[]; high: number; low: number } | undefined>(undefined)
  if (fresh && fresh !== 'error' && ohlc) {
    const real = ohlc === 'none' ? [] : ohlc
    settled.current = {
      candles: real.length ? groupCandles(real, candleCount[days]) : toCandles(fresh.points, candleCount[days]),
      high: Math.max(...fresh.points, ...real.map((candle) => candle.high)), low: Math.min(...fresh.points, ...real.map((candle) => candle.low)),
    }
  }
  const candles = settled.current?.candles
  // Next to the line they follow the line, the real ones take over once the candles are in.
  const extremes = useRef<{ high: number; low: number } | undefined>(undefined)
  if (fresh && fresh !== 'error') {
    if (ohlc) extremes.current = settled.current
    else if (kind === 'line' || !settled.current) extremes.current = { high: Math.max(...fresh.points), low: Math.min(...fresh.points) }
  }
  const { high, low } = extremes.current ?? { high: 0, low: 0 }

  return <Dialog title={`${asset.name} · ${asset.symbol}`} close={close}>
    <div className="chart-view">
      <div className="chart-view-price">
        <strong>{history && history !== 'error' ? <Rolling value={history.last} format={(value) => money(value, currency)} /> :' '}</strong>
        <small className={up ? 'up' : 'danger-text'}>{change === undefined ?' ' : <><Rolling value={change} format={(value) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`} /> · <CrossFade id={label}>{t(label)}</CrossFade></>}</small>
      </div>
      <div className="chart-view-plot">
        {history === 'error' ? <p className="chart-empty">{t('Chart unavailable right now.')} <button type="button" className="text-link" onClick={retry}>{t('Try again')}</button></p>
          : !history ? <div className="chart-loading" aria-label={t('Loading chart')} />
          // Line <-> candles: the old chart fades out under the new one, no blank box and no wipe in from the left.
          : <CrossFade id={kind === 'candle' && !candles ? 'loading' : kind} ms={250}><div className={switched.current ? 'chart-kind-pane chart-kind-pane--switched' : 'chart-kind-pane'}>{kind === 'line' ? <MorphLine points={history.points} up={up} label={t('{name} price over {range}', { name: asset.name, range: t(label) })} />
            : !candles ? <div className="chart-loading" aria-label={t('Loading chart')} />
            : <Candles candles={candles} label={t('{name} candles over {range}', { name: asset.name, range: t(label) })} />}</div></CrossFade>}
        {history && history !== 'error' ? <CrossFade id={days}><div className="chart-axis" aria-hidden="true">{axisLabels(days).map((text, index) => <span key={index}>{text}</span>)}</div></CrossFade>
          : <div className="chart-axis" aria-hidden="true" />}
      </div>
      <dl className="chart-view-stats">
        <div><dt>{t('High')}</dt><dd>{history && history !== 'error' ? <Rolling value={high} format={(value) => money(value, currency)} /> : '—'}</dd></div>
        <div><dt>{t('Low')}</dt><dd>{history && history !== 'error' ? <Rolling value={low} format={(value) => money(value, currency)} /> : '—'}</dd></div>
      </dl>
      <div className="chart-view-controls">
        <Toggle className="charts-range" label={t('Time range')} options={ranges} value={days} set={setDays} />
        <Toggle className="chart-kind" label={t('Chart type')} options={kinds} value={kind} set={(value) => { if (value !== kind) switched.current = true; lastKind = value; setKind(value) }} />
      </div>
    </div>
  </Dialog>
}

// About this many candles per range: 24h hourly, 7d 4h, 30d daily, 1y ~8 days (CoinGecko's 4 day candles, paired).
const candleCount: Record<Days, number> = { '1': 24, '7': 42, '30': 30, '365': 46 }
type Ohlc = { open: number; close: number; high: number; low: number }
/** Merges real candles into bigger ones, newest candle stays the live one. */
export function groupCandles(rows: Ohlc[], count: number) {
  const size = Math.max(1, Math.round(rows.length / count))
  const candles: Ohlc[] = []
  for (let end = rows.length; end > 0; end -= size) {
    const slice = rows.slice(Math.max(0, end - size), end)
    candles.unshift({ open: slice[0].open, close: slice[slice.length - 1].close, high: Math.max(...slice.map((row) => row.high)), low: Math.min(...slice.map((row) => row.low)) })
  }
  return candles
}
/** Fallback if the real candles fail or take too long: buckets of the line points. */
export function toCandles(points: number[], count: number) {
  const size = Math.max(1, Math.ceil((points.length - 1) / count))
  const candles: Ohlc[] = []
  // Each bucket opens at the previous close.
  for (let start = 0; start < points.length - 1; start += size) {
    const slice = points.slice(start, Math.min(points.length, start + size + 1))
    candles.push({ open: slice[0], close: slice[slice.length - 1], high: Math.max(...slice), low: Math.min(...slice) })
  }
  return candles
}

type Shape = { x: number; w: number; open: number; close: number; high: number; low: number }

/** Candles ease from their old position/width/prices on a range change. */
function Candles({ candles: raw, label }: { candles: Ohlc[]; label: string }) {
  const width = 320, height = 110
  const min = Math.min(...raw.map((candle) => candle.low)), span = Math.max(...raw.map((candle) => candle.high)) - min || 1
  const unit = (value: number) => (value - min) / span
  const target: Shape[] = raw.map((candle, index) => ({ x: (index + .5) / raw.length, w: 1 / raw.length, open: unit(candle.open), close: unit(candle.close), high: unit(candle.high), low: unit(candle.low) }))
  const [shapes, setShapes] = useState(target)
  const current = useRef(target)
  const key = target.map((shape) => shape.close).join(',')
  useEffect(() => {
    const before = current.current
    const start = target.map((_, index) => before[Math.round(index * (before.length - 1) / Math.max(1, target.length - 1))] ?? target[index])
    return tween(450, (t) => {
      current.current = target.map((end, index) => {
        const from = start[index]
        const mix = (a: number, b: number) => a + (b - a) * t
        return { x: mix(from.x, end.x), w: mix(from.w, end.w), open: mix(from.open, end.open), close: mix(from.close, end.close), high: mix(from.high, end.high), low: mix(from.low, end.low) }
      })
      setShapes(current.current)
    })
  }, [key])
  const y = (value: number) => height - 6 - value * (height - 12)
  return <svg className="candles" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={label}>
    {shapes.map((shape, index) => {
      const x = shape.x * width, top = y(Math.max(shape.open, shape.close)), bottom = y(Math.min(shape.open, shape.close))
      // Color follows the target candle, no flicker.
      const up = (target[index] ?? shape).close >= (target[index] ?? shape).open
      return <g key={index} className={up ? 'candle--up' : 'candle--down'}>
        <line x1={x} x2={x} y1={y(shape.high)} y2={y(shape.low)} vectorEffect="non-scaling-stroke" />
        <rect x={x - shape.w * width * .32} width={shape.w * width * .64} y={top} height={Math.max(.8, bottom - top)} />
      </g>
    })}
  </svg>
}
