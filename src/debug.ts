import { addressFor, addressShapes, cleanAmount, formatAmount, networks, type Addresses, type Network, type NetworkId } from './networks'
import { tokenById } from './tokens'
import { clearDebugData, openDebugData, saveDebugData, type ActivityItem } from './storage'
import type { Prices, Quote } from './rpc'
import type { Options, Replacement } from './replace'
import { canReplace, cancelSent } from './pending'
import type { Permission } from './permissions'
import { t } from './i18n'
import { sendAll, shortOf } from './fees'

/** Debug mode: made up balances and transfers for trying the app. Nothing here signs, broadcasts or touches the vault.
 *  Saved encrypted with the wallet key and only read after unlock, so it can't be turned on or changed from outside the wallet.
 *  Deleted when debug mode is turned off. Settings > Tools shows "On" next to it while it's on. */
const OLD_KEY = 'still.debug.v1'

/** One wallet's made up money, like a real wallet each one has its own. */
export type DebugWallet = {
  /** Base units per asset id (network id or token id). */
  balances: Record<string, string>
  activity: ActivityItem[]
  /** Fake transfers still on their way: when they confirm and what a swap pays out then. Saved, so a reload in between doesn't leave them pending. */
  landing?: { hash: string; at: number; buy?: string; receive?: string; sell?: string; amount?: string; fee?: string }[]
  /** Sends that could be sped up or cancelled stay pending until they are, so both can be tried. */
  stuck?: boolean
  /** Coins that fake money would put on Home but the user hid there. */
  hidden?: string[]
}
export type DebugState = { wallets: Record<string, DebugWallet> }

const empty: DebugWallet = { balances: {}, activity: [] }
const listeners = new Set<() => void>()
/** Off until a wallet is unlocked and its own saved state is read. */
let state: DebugState | null = null
let landTimer: ReturnType<typeof setTimeout> | undefined
/** The open vault and wallet, set by useWallet. */
let vault = ''
let current = ''

// The plain key older versions used could be written by anyone with access to this site's storage. Never read, always dropped.
const dropOld = () => { try { localStorage.removeItem(OLD_KEY) } catch { /* Nothing to drop. */ } }
dropOld()

function valid(value: unknown): DebugState {
  const wallets = value && typeof value === 'object' ? (value as { wallets?: unknown }).wallets : undefined
  if (!wallets || typeof wallets !== 'object') return { wallets: {} }
  return { wallets: Object.fromEntries(Object.entries(wallets as Record<string, DebugWallet>).filter(([, entry]) => entry && typeof entry.balances === 'object' && entry.balances !== null && Array.isArray(entry.activity))) }
}

/**
 * After unlock. `on` comes from the sealed settings copy: debug mode is only on when that says so, and the made up money
 * is only what was saved with this wallet's key. Anything else found in storage is ignored.
 */
export async function openDebug(id: string, key: CryptoKey, on: boolean) {
  dropOld()
  const saved = await openDebugData(id, key).catch(() => null)
  vault = id
  state = on ? valid(saved) : null
  if (!on && saved) clearDebugData(id)
  listeners.forEach((listener) => listener())
  land()
}

/** On lock: nothing made up stays in memory, and nothing shows until the next unlock reads it again. */
export function closeDebug() {
  vault = ''
  current = ''
  clearTimeout(landTimer)
  if (!state) return
  state = null
  listeners.forEach((listener) => listener())
}

function write(next: DebugState | null) {
  if (!vault) return
  state = next
  try {
    if (next) saveDebugData(vault, next)
    else clearDebugData(vault)
  } catch { /* Still works for this visit. */ }
  listeners.forEach((listener) => listener())
}

/** Changes one wallet's fake money. */
function writeWallet(id: string, change: (wallet: DebugWallet) => DebugWallet) {
  if (!state || !id || (id !== vault && !id.startsWith(`${vault}:`))) return
  write({ wallets: { ...state.wallets, [id]: change(state.wallets[id] ?? empty) } })
}

/** Confirms fake transfers whose few seconds are over and pays out their swaps. Also runs after unlock, for ones a reload or lock cut short. */
function land() {
  clearTimeout(landTimer)
  if (!state) return
  const now = Date.now()
  const wallets = { ...state.wallets }
  let changed = false
  let next = Infinity
  for (const [id, wallet] of Object.entries(wallets)) {
    const waiting = wallet.activity.filter((item) => item.status === 'submitted' && !(wallet.stuck && canReplace(item) && !item.tries?.length))
    const lands = (item: ActivityItem) => (item.tries?.at(-1)?.created ?? item.created) + 4000
    const due = new Set(waiting.filter((item) => lands(item) <= now).map((item) => item.hash))
    for (const item of waiting) if (!due.has(item.hash)) next = Math.min(next, lands(item))
    if (!due.size) continue
    const balances = { ...wallet.balances }
    const settled = wallet.activity.map((item): ActivityItem => {
      if (!due.has(item.hash)) return item
      const entry = wallet.landing?.find((landing) => landing.hash === item.hash)
      const last = item.tries?.at(-1)
      const cancelled = cancelSent(item)
      if (last && entry?.fee) {
        // Only the version that lands costs its fee. A cancel gives the coins back.
        change(balances, item.network, BigInt(entry.fee) - units(last.fee, networks[item.network].decimals))
        if (cancelled && entry.sell && entry.amount) change(balances, entry.sell, BigInt(entry.amount))
      }
      if (!cancelled && entry?.buy && entry.receive && /^\d+$/.test(entry.receive)) change(balances, entry.buy, BigInt(entry.receive))
      return { ...item, status: cancelled ? 'cancelled' : 'confirmed', landed: last?.hash }
    })
    wallets[id] = { ...wallet, balances, activity: settled, landing: wallet.landing?.filter((entry) => !due.has(entry.hash)) }
    changed = true
  }
  if (changed) write({ wallets })
  if (next !== Infinity) landTimer = setTimeout(land, Math.max(50, next - now + 20))
}

export const subscribeDebug = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const debugState = () => state
export const debugOn = () => state !== null
export const debugWallet = (id: string) => state?.wallets[id] ?? empty
export function setDebugWallet(id: string) { current = id }

/** Off wipes every fake balance and fake transfer. Only works while a wallet is open. */
export function setDebug(on: boolean) {
  write(on ? state ?? { wallets: {} } : null)
}

const decimalsOf = (asset: string) => tokenById(asset)?.decimals ?? networks[asset as NetworkId]?.decimals ?? 0
const nativeOf = (asset: string) => tokenById(asset)?.network ?? asset as NetworkId

/** "1.5" in base units, 0 allowed. Throws on anything else. */
function units(text: string, decimals: number) {
  // Same reading of the text as a real send, so what passes here passes there.
  const [whole, fraction = ''] = cleanAmount(text).split('.')
  if (fraction.length > decimals) throw new Error(`Use up to ${decimals} decimal places.`)
  return BigInt(whole + fraction.padEnd(decimals, '0'))
}

export const debugAmount = (asset: string) => BigInt(debugWallet(current).balances[asset] ?? '0')

/** A coin that went back to zero can show on Home again the next time fake money lands on it. */
const stillHidden = (wallet: DebugWallet, balances: Record<string, string>) => wallet.hidden?.filter((id) => BigInt(balances[id] ?? '0') > 0n)

export function setDebugBalance(asset: string, text: string) {
  const amount = units(text, decimalsOf(asset))
  writeWallet(current, (wallet) => {
    const balances = { ...wallet.balances, [asset]: amount.toString() }
    return { ...wallet, balances, hidden: stillHidden(wallet, balances) }
  })
}

/** Home coins that are only there for fake money: which of them the user has hidden. */
export function setDebugHidden(hidden: string[]) {
  writeWallet(current, (wallet) => ({ ...wallet, hidden }))
}

function change(balances: Record<string, string>, asset: string, by: bigint) {
  const next = BigInt(balances[asset] ?? '0') + by
  balances[asset] = (next < 0n ? 0n : next).toString()
}

/** Made up fee, a typical size for each chain. */
function fee(network: Network) {
  const chain = network.chain
  const text = chain === 'bitcoin' ? '0.00002' : chain === 'litecoin' || chain === 'bitcoincash' || chain === 'dash' || chain === 'zcash' ? '0.0001'
    : chain === 'dogecoin' || chain === 'tron' ? '1' : chain === 'solana' ? '0.000005' : chain === 'xrp' ? '0.00001' : chain === 'monero' ? '0.0001'
    : network.chainId === 1 ? '0.0002' : network.chainId ? '0.00005' : '0.001'
  return units(text, network.decimals)
}

/** Uniswap v2 routers, the same ones swap.ts uses. Only shown on the review screen. */
const uniswapRouters: Partial<Record<NetworkId, string>> = {
  'ethereum-main': '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D',
  'base-main': '0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24',
}

/** What each quote moves, for the fake balances. Only quotes made here are in it, so real ones can't pass as fake. */
const made = new WeakMap<Quote, { sell: string; buy?: string; amount: bigint; fee: bigint; receive?: bigint }>()
export const isDebugQuote = (quote: Quote) => made.has(quote)

function refuse(): never { throw new Error('Debug mode is on, nothing was signed or sent.') }

function enough(network: Network, sell: string, amount: bigint, cost: bigint) {
  const symbol = tokenById(sell)?.symbol ?? network.symbol
  if (sell === network.id ? debugAmount(sell) < amount + cost : debugAmount(sell) < amount || debugAmount(network.id) < cost) {
    throw new Error(t('Insufficient {symbol} to cover the amount and network fee.', { symbol: sell === network.id || debugAmount(sell) < amount ? symbol : network.symbol }))
  }
}

/** `sendAll` sends all of the fake coin but its fee, `own` allows this wallet's address (only to work out Max). */
export function debugSend(network: Network, addresses: Addresses, to: string, text: string, asset?: string, tag?: string, own = false): Quote {
  const sell = asset ?? network.id
  const recipient = to.trim()
  // The shapes a real send would refuse are refused here too.
  const shape = network.chainId !== undefined ? /^0x[\da-fA-F]{40}$/ : addressShapes[network.chain]
  if (recipient.length < 20 || /\s/.test(recipient) || (shape && !shape.test(recipient))) throw new Error(t('Enter a valid {network} address.', { network: network.name }))
  if (recipient.toLowerCase() === addressFor(network, addresses).toLowerCase() && !own) throw new Error('Enter an address other than your own.')
  const cost = fee(network)
  const amount = text === sendAll && !asset ? debugAmount(sell) - cost : units(text, decimalsOf(sell))
  if (amount <= 0n) throw new Error(text === sendAll ? t('Insufficient {symbol} to cover the amount and network fee.', { symbol: network.symbol }) : 'Enter an amount greater than zero.')
  enough(network, sell, amount, cost)
  const quote: Quote = {
    to: recipient, value: formatAmount(amount, decimalsOf(sell)), fee: formatAmount(cost, network.decimals), asset,
    destinationTag: network.chain === 'xrp' && tag ? Number(tag) : undefined, network, expires: Date.now() + 60_000, sign: refuse,
    room: asset ? undefined : { balance: debugAmount(sell), need: cost },
  }
  made.set(quote, { sell, amount, fee: cost })
  return quote
}

export function debugSwap(addresses: Addresses, sell: string, buy: string, text: string, slippage: number, prices: Prices): Quote {
  const network = networks[nativeOf(sell)]
  const target = networks[nativeOf(buy)]
  const amount = units(text, decimalsOf(sell))
  if (!amount) throw new Error('Enter an amount greater than zero.')
  const cost = fee(network)
  enough(network, sell, amount, cost)
  const sellPrice = prices[tokenById(sell)?.priceId ?? network.priceId]
  const buyPrice = prices[tokenById(buy)?.priceId ?? target.priceId]
  const decimals = decimalsOf(buy)
  // Market rate minus 0.3%, worked out in floats then cut to 8 decimals: it only has to look right.
  const sold = Number(formatAmount(amount, decimalsOf(sell)))
  const out = sellPrice && buyPrice ? sold * sellPrice / buyPrice * .997 : sold
  const receive = units(out.toFixed(Math.min(8, decimals)), decimals)
  const bps = slippage || 100
  const minimum = receive * BigInt(10_000 - bps) / 10_000n
  // Like the real thing: Uniswap for same-network swaps on Ethereum and Base, NEAR Intents for the rest.
  const router = network.id === target.id ? uniswapRouters[network.id] : undefined
  const cross = network.id !== target.id
  // Swaps with Monero go through Exolix.
  const monero = network.chain === 'monero' || target.chain === 'monero'
  const symbol = tokenById(buy)?.symbol ?? target.symbol
  const quote: Quote = {
    to: router ?? addressFor(network, addresses), value: formatAmount(amount, decimalsOf(sell)), fee: formatAmount(cost, network.decimals), asset: tokenById(sell) ? sell : undefined,
    kind: 'swap', buy, network, expires: Date.now() + 60_000, sign: refuse, room: tokenById(sell) ? undefined : { balance: debugAmount(sell), need: cost }, via: router ? undefined : monero ? 'Exolix deposit' : 'NEAR Intents deposit', eta: router ? undefined : monero ? undefined : 120,
    receive: monero ? { amount: formatAmount(receive, decimals), minimum: formatAmount(receive, decimals), symbol, network: target.name, exchange: 'Exolix', floating: false, unchecked: !(sellPrice && buyPrice) }
      : { amount: formatAmount(receive, decimals), minimum: formatAmount(minimum, decimals), symbol, network: cross ? target.name : undefined, slippage: bps, auto: !slippage, unchecked: !(sellPrice && buyPrice) },
  }
  made.set(quote, { sell, buy, amount, fee: cost, receive })
  return quote
}

export function debugRevoke(permission: Permission): Quote {
  const network = networks[permission.network]
  const cost = fee(network)
  if (debugAmount(network.id) < cost) throw shortOf(`Insufficient ${network.symbol} to cover the network fee.`, { balance: debugAmount(network.id), need: cost })
  const quote: Quote = {
    to: permission.spender, value: '0', fee: formatAmount(cost, network.decimals), asset: permission.asset, kind: 'revoke',
    permission: { id: permission.id, symbol: permission.symbol, spender: permission.name }, network, expires: Date.now() + 60_000, sign: refuse,
  }
  made.set(quote, { sell: network.id, amount: 0n, fee: cost })
  return quote
}

/** Pretend to send: a short wait, then it goes like a real one. Never calls quote.sign. */
export async function debugSubmit(quote: Quote): Promise<ActivityItem> {
  const moves = made.get(quote)
  const id = current
  if (!moves || !state || !id) throw new Error('The wallet or network settings changed. Open a new transfer.')
  if (Date.now() > quote.expires) throw new Error('The fee quote expired. Edit the transfer to request a new one.')
  await new Promise((done) => setTimeout(done, 900))
  if (!state || current !== id) throw new Error('The wallet or network settings changed. Open a new transfer.')
  const item: ActivityItem = {
    hash: `debug-${crypto.randomUUID()}`, to: quote.to, value: quote.value, network: quote.network.id, created: Date.now(), status: 'submitted',
    asset: quote.asset, destinationTag: quote.destinationTag, kind: quote.kind, permission: quote.permission, receive: quote.receive && { amount: quote.receive.amount, minimum: quote.receive.minimum, symbol: quote.receive.symbol },
  }
  made.delete(quote)
  writeWallet(id, (wallet) => {
    const balances = { ...wallet.balances }
    change(balances, moves.sell, -moves.amount)
    change(balances, quote.network.id, -moves.fee)
    return { ...wallet, balances, hidden: stillHidden(wallet, balances), activity: [item, ...wallet.activity], landing: [...wallet.landing ?? [], { hash: item.hash, at: item.created + 4000, buy: moves.buy, receive: moves.receive?.toString(), sell: moves.sell, amount: moves.amount.toString(), fee: moves.fee.toString() }] }
  })
  // Confirms a few seconds later like a real one, and swapped coins land then.
  land()
  return item
}

/** Whether made up sends wait to be sped up or cancelled. */
export const debugStuck = () => !!debugWallet(current).stuck
export function setDebugStuck(stuck: boolean) {
  writeWallet(current, (wallet) => ({ ...wallet, stuck }))
  land()
}

const madeTries = new WeakSet<Replacement>()
export const isDebugReplacement = (option: Replacement) => madeTries.has(option)

/** Both ways to replace a made up send, with made up fees. */
export function debugOptions(hash: string): Options {
  const wallet = debugWallet(current)
  const item = wallet.activity.find((entry) => entry.hash === hash)
  if (!item || item.status !== 'submitted') return { state: 'settled', status: item?.status ?? 'failed', landed: item?.landed }
  const network = networks[item.network]
  const paid = BigInt(wallet.landing?.find((entry) => entry.hash === hash)?.fee ?? fee(network))
  const last = item.tries?.at(-1)
  const before = last ? units(last.fee, network.decimals) : paid
  const option = (cancel: boolean) => {
    // The first fee is already off the balance. Tokens and calls cost more than the plain transfer a cancel is.
    const cost = before * 3n / 2n
    if (debugAmount(network.id) + paid + (cancel && !item.asset && item.kind !== 'approval' ? units(item.value, network.decimals) : 0n) < cost) return 'funds' as const
    const made: Replacement = { cancel, network, before: formatAmount(before, network.decimals), fee: formatAmount(cost, network.decimals), expires: Date.now() + 45_000, versions: item.tries?.length ?? 0, sign: refuse }
    madeTries.add(made)
    return made
  }
  return { state: 'waiting', status: item.status, speed: option(false), cancel: option(true) }
}

/** Pretend to send the new version. */
export async function debugReplace(hash: string, option: Replacement) {
  const id = current
  await new Promise((done) => setTimeout(done, 900))
  if (!madeTries.has(option) || !state || current !== id) throw new Error('The wallet or network settings changed. Open a new transfer.')
  const item = debugWallet(id).activity.find((entry) => entry.hash === hash)
  if (item?.status !== 'submitted') throw Object.assign(new Error('The network already took this transaction. Nothing new was sent.'), { landed: true })
  madeTries.delete(option)
  const entry = { hash: `debug-${crypto.randomUUID()}`, cancel: option.cancel || undefined, price: '0', tip: '0', fee: option.fee, created: Date.now() }
  writeWallet(id, (wallet) => ({ ...wallet, activity: wallet.activity.map((other) => other.hash === hash ? { ...other, tries: [...other.tries ?? [], entry] } : other) }))
  land()
}

/** A made up sender in the same format as this wallet's own address on that network (0x…, bc1q…, T…). */
function senderLike(own: string) {
  const pick = (chars: string, length: number) => Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => chars[byte % chars.length]).join('')
  if (/^0x/i.test(own)) return `0x${pick('0123456789abcdef', Math.max(own.length - 2, 40))}`
  const bech = own.match(/^([a-z]+[1:][a-z0-9]?)[02-9ac-hj-np-z]+$/)
  if (bech) return bech[1] + pick('023456789acdefghjklmnpqrstuvwxyz', own.length - bech[1].length)
  return own[0] + pick('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz', Math.max(own.length - 1, 32))
}

/** A made up incoming transfer that plays out like a real one: shows in Activity as Pending, confirms a few seconds later, then the coins land. */
export function debugReceive(asset: string, text: string, addresses?: Addresses) {
  const amount = units(text, decimalsOf(asset))
  if (!amount) throw new Error('Enter an amount greater than zero.')
  const network = networks[nativeOf(asset)]
  const own = addresses ? addressFor(network, addresses) : ''
  const item: ActivityItem = {
    hash: `debug-${crypto.randomUUID()}`, to: own, from: own ? senderLike(own) : undefined, value: formatAmount(amount, decimalsOf(asset)), network: network.id,
    created: Date.now(), status: 'submitted', asset: tokenById(asset) ? asset : undefined, kind: 'receive',
  }
  writeWallet(current, (wallet) => ({ ...wallet, activity: [item, ...wallet.activity], landing: [...wallet.landing ?? [], { hash: item.hash, at: item.created + 4000, buy: asset, receive: amount.toString() }] }))
  land()
}

export const isDebugItem = (item: ActivityItem) => item.hash.startsWith('debug-')
