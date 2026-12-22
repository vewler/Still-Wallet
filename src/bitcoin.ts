import { HDKey } from '@scure/bip32'
import { bitcoinAccountKey, bitcoinAddress } from './keys'
import type { Session } from './vault'

/**
 * Bitcoin on more than one address. All of them come from the wallet's own account key (BIP-84): 0/i to receive on, 1/i for change.
 * Receive shows one that was never paid, so two payments don't meet on the same address. Old ones keep working for good,
 * their coins are counted and spent together. Hardware wallets don't use this, they stay on their first address.
 *
 * An address may only be shown, or used for change, close behind the last one that was really paid. Any wallet that opens the recovery
 * phrase stops looking after 20 unpaid addresses in a row, so everything Still ever hands out is found again.
 */
export const receiveWindow = 10
const changeWindow = 5
/** Unpaid addresses in a row before the search stops, the BIP-44 rule every wallet follows. */
export const searchGap = 20
/** The full search runs on every unlock and then once an hour: another wallet app with the same phrase may be further ahead than Still goes. */
const searchEvery = 60 * 60_000
/** Long lists: empty addresses this far back are asked again only once a minute, unless it's for a send. */
const recentUsed = 30
const quietFor = 60_000
const mostAddresses = 10_000
/** A scan that runs this far past what was known makes sure the server isn't answering the same to everything. */
const farAhead = 100
/** A scan this fresh is good enough to build a send from. */
const freshFor = 5000
/** A scan that broke off is picked up where it stopped for this long. */
const pickUpFor = 10_000

type Side = 'receive' | 'change'
export type BitcoinList = {
  /** Every address below this has been passed: the last one with a confirmed payment that a restore finds, plus one. */
  paid: number
  /** From `paid` on: taken already, by a payment that waits for its first block or by a send or swap from here. */
  taken: number[]
  /** The one in use now. */
  next: number
  /** The highest one ever used or shown here. */
  top: number
}
/** `first` is the wallet's first address: a list left over from another wallet is never taken for this one's. */
export type BitcoinState = Record<Side, BitcoinList> & { first: string }
type Stats = { confirmed: bigint; pending: bigint; used: boolean; waiting: boolean; at: number }
export type BitcoinSource = { side: Side; index: number; address: string; amount: bigint }
type Book = {
  account: string
  state: BitcoinState
  stats: Map<string, Stats>
  names: Map<string, string>
  nodes: Partial<Record<Side, HDKey>>
  /** When the last whole scan started, 0 when something changed since. */
  scanned: number
  /** Goes up with every signed send, so a scan from before it doesn't count as fresh. */
  sends: number
  /** Scans run one after the other: an older one never ends on top of a newer one. */
  running?: Promise<void>
  /** Where the last whole scan put `paid` for Receive. */
  proven?: number
  /** When the last full search ended. */
  searched: number
  /** Start of a scan that broke off: the next one keeps what it already got. */
  broken?: number
  save?: (state: BitcoinState) => void
}

const windows: Record<Side, number> = { receive: receiveWindow, change: changeWindow }
const branch: Record<Side, number> = { receive: 0, change: 1 }
const sides: Side[] = ['receive', 'change']
const books = new Map<string, Book>()
const listeners = new Set<() => void>()
const emptyList = (): BitcoinList => ({ paid: 0, taken: [], next: 0, top: 0 })

function bookOf(account: string) {
  let book = books.get(account)
  if (!book) {
    book = { account, state: { receive: emptyList(), change: emptyList(), first: '' }, stats: new Map(), names: new Map(), nodes: {}, scanned: 0, sends: 0, searched: 0 }
    book.state.first = addressAt(book, 'receive', 0)
    books.set(account, book)
  }
  return book
}

export function subscribeBitcoin(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function changed(book: Book) {
  try { book.save?.(book.state) } catch { /* Found again by the next scan. */ }
  listeners.forEach((listener) => listener())
}

/** Saved lists are read back as untrusted: one that isn't shaped right starts over, and the next scan finds everything again. */
export function readBitcoinState(value: unknown, wallet: string): BitcoinState | undefined {
  const whole = (entry: unknown): entry is number => Number.isInteger(entry) && (entry as number) >= 0 && (entry as number) < mostAddresses
  const list = (entry: unknown): BitcoinList | undefined => {
    const { paid, taken, next, top } = (entry ?? {}) as Partial<BitcoinList>
    if (!whole(paid) || !whole(next) || !whole(top) || !Array.isArray(taken) || taken.length > 100 || !taken.every(whole)) return undefined
    return { paid, taken: [...taken], next, top }
  }
  if (!value || typeof value !== 'object') return undefined
  const { receive, change, first } = value as Record<string, unknown>
  if (first !== wallet) return undefined
  const saved = { receive: list(receive), change: list(change) }
  if (!saved.receive || !saved.change) return undefined
  return { receive: saved.receive, change: saved.change, first: wallet }
}

/** The wallet is open: takes over what this device remembered about its addresses, and keeps it saved from here on. */
export function openBitcoin(account: string, saved: unknown, save: (state: BitcoinState) => void) {
  if (!account) return
  const book = bookOf(account)
  const state = readBitcoinState(saved, book.state.first)
  if (state && !book.save) {
    // A scan may have run before the saved list was open. What either one knows counts.
    for (const side of sides) {
      const [mine, theirs] = [book.state[side], state[side]]
      const paid = Math.max(mine.paid, theirs.paid)
      const list = { paid, taken: [...new Set([...mine.taken, ...theirs.taken])].filter((index) => index >= paid), next: theirs.next, top: Math.max(mine.top, theirs.top) }
      book.state[side] = list
      settle(list, side)
    }
  }
  book.save = save
  changed(book)
}

/** On lock: nothing about the addresses stays in memory. */
export function closeBitcoin() {
  books.clear()
}

function addressAt(book: Book, side: Side, index: number) {
  const name = `${side}/${index}`
  let address = book.names.get(name)
  if (!address) {
    const node = book.nodes[side] ??= HDKey.fromExtendedKey(book.account).deriveChild(branch[side])
    book.names.set(name, address = bitcoinAddress(node.deriveChild(index).publicKey!))
  }
  return address
}

const free = (list: BitcoinList, index: number) => index >= list.paid && !list.taken.includes(index)

/** The one after the current one: one that was never used here if the window has room, else round to the oldest unpaid one. */
function following(list: BitcoinList, side: Side) {
  const end = list.paid + windows[side]
  for (let index = Math.max(list.top + 1, list.paid); index < end; index++) if (free(list, index)) return index
  for (let step = 1; step <= windows[side]; step++) {
    const index = list.paid + (Math.max(list.next - list.paid, -1) + step) % windows[side]
    if (free(list, index)) return index
  }
  // All of them wait for a first block (or their sends never went out): any of them is still a good address.
  return list.next >= list.paid && list.next + 1 < end ? list.next + 1 : list.paid
}

/** Moves on when the current address was paid or taken. */
function settle(list: BitcoinList, side: Side) {
  list.taken = list.taken.filter((index) => index >= list.paid && index < list.paid + windows[side])
  if (!free(list, list.next) || list.next >= list.paid + windows[side]) list.next = following(list, side)
  list.top = Math.max(list.top, list.next)
}

/** The address Receive shows and swaps pay to. */
export function bitcoinReceiveAddress(account: string) {
  const book = bookOf(account)
  return addressAt(book, 'receive', book.state.receive.next)
}

/** Another address before the current one is paid. True when the window is used up and it's one that was shown before. */
export function nextBitcoinAddress(account: string) {
  const book = bookOf(account)
  const list = book.state.receive
  const top = list.top
  list.next = following(list, 'receive')
  list.top = Math.max(top, list.next)
  changed(book)
  return list.next <= top
}

/** The address a send's change goes back to. */
export function bitcoinChange(account: string): BitcoinSource {
  const book = bookOf(account)
  const index = book.state.change.next
  return { side: 'change', index, address: addressAt(book, 'change', index), amount: 0n }
}

/** A signed send uses this change address: the next send gets another one, and balances are read again before it. */
export function takeBitcoinChange(account: string, index?: number) {
  const book = bookOf(account)
  book.scanned = 0
  book.sends++
  if (index === undefined) return
  const list = book.state.change
  if (index >= list.paid && !list.taken.includes(index)) list.taken.push(index)
  settle(list, 'change')
  changed(book)
}

/** One of this wallet's own Bitcoin addresses. */
export function ownBitcoinAddress(account: string, address: string) {
  const book = bookOf(account)
  const text = address.trim().toLowerCase()
  if (!text.startsWith('bc1q')) return false
  return sides.some((side) => {
    const { paid, top } = book.state[side]
    for (let index = 0; index < Math.max(paid + searchGap, top + 1); index++) if (addressAt(book, side, index) === text) return true
    return false
  })
}

const wait = (time: number) => new Promise((done) => setTimeout(done, time))

async function readStats(book: Book, side: Side, index: number, endpoint: string, fetcher: typeof fetch, signal: AbortSignal) {
  const stats = await readAddress(addressAt(book, side, index), endpoint, fetcher, signal)
  book.stats.set(`${side}/${index}`, stats)
  return stats
}

async function readAddress(address: string, endpoint: string, fetcher: typeof fetch, signal: AbortSignal): Promise<Stats> {
  const url = new URL(endpoint)
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/address/${address}`
  type Sums = { funded_txo_sum?: number; spent_txo_sum?: number; tx_count?: number }
  // One address that can't be read would make the balance too low, so each gets a few tries and then the whole balance counts as unavailable.
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try {
      const response = await fetcher(url)
      if (!response.ok) throw new Error('The balance provider returned an unsuccessful response.')
      const data = await response.json() as { chain_stats?: Sums; mempool_stats?: Sums }
      const { chain_stats: chain, mempool_stats: mempool } = data ?? {}
      if (!chain || !mempool) throw new Error('The balance provider did not return a balance.')
      const sum = (stats: Sums) => BigInt(stats.funded_txo_sum ?? 0) - BigInt(stats.spent_txo_sum ?? 0)
      const touched = (stats: Sums) => (stats.tx_count ?? 0) > 0 || (stats.funded_txo_sum ?? 0) > 0
      return { confirmed: sum(chain), pending: sum(mempool), used: touched(chain), waiting: touched(mempool), at: Date.now() }
    } catch (error) {
      if (signal.aborted || attempt >= 2) throw error
      await wait(400 * (attempt + 1))
    }
  }
}

/** One past the last used address that a restore still finds: it stops looking after `searchGap` empty ones in a row. */
function reached(book: Book, side: Side, end: number, used: (stats: Stats) => boolean) {
  let last = 0
  for (let index = 0; index < end && index < last + searchGap; index++) {
    const stats = book.stats.get(`${side}/${index}`)
    if (stats && used(stats)) last = index + 1
  }
  return last
}

/** A few at a time over both lists, so a refresh doesn't hit the provider with all of them at once. */
function lane(width: number) {
  let busy = 0
  const queue: (() => void)[] = []
  return async <T,>(run: () => Promise<T>) => {
    if (busy >= width) await new Promise<void>((next) => queue.push(next))
    busy++
    try { return await run() } finally { busy--; queue.shift()?.() }
  }
}

/** A made up address nobody can have used. A server that says otherwise answers the same to everything, and its word would run the list far ahead. */
async function checkServer(endpoint: string, fetcher: typeof fetch, signal: AbortSignal) {
  const { used, waiting } = await readAddress(bitcoinAddress(crypto.getRandomValues(new Uint8Array(33))), endpoint, fetcher, signal)
  if (used || waiting) throw new Error('The balance provider did not return a balance.')
}

/** Reads every address that was ever used or shown. The lists only change once all of it is in, and always to what the chain says now, so one wrong answer is put right by the next scan. */
async function scan(book: Book, endpoint: string, fetcher: typeof fetch, signal: AbortSignal, sending = false) {
  const before = book.running
  const mine = (async () => {
    if (before) {
      let stop = () => {}
      const stopped = new Promise<void>((done) => { stop = () => done() })
      signal.addEventListener('abort', stop)
      await Promise.race([before.catch(() => {}), stopped])
      signal.removeEventListener('abort', stop)
      signal.throwIfAborted()
      if (Date.now() - book.scanned < freshFor) return
    }
    await scanNow(book, endpoint, fetcher, signal, sending)
  })()
  book.running = mine
  try { await mine } finally { if (book.running === mine) book.running = undefined }
}

async function scanNow(book: Book, endpoint: string, fetcher: typeof fetch, signal: AbortSignal, sending: boolean) {
  const started = Date.now()
  const { sends } = book
  const keep = book.broken !== undefined && started - book.broken < pickUpFor ? book.broken : started
  const full = started - book.searched > searchEvery
  const take = lane(8)
  const ends = { receive: 0, change: 0 }
  try {
    if (full) await checkServer(endpoint, fetcher, signal)
    await Promise.all(sides.map(async (side) => {
      const { paid, taken, top } = book.state[side]
      const known = Math.max(paid + windows[side], top + 1, ...taken.map((index) => index + 1))
      let proved = full
      for (;;) {
        const from = ends[side]
        const end = Math.max(known, reached(book, side, from, (stats) => stats.used || stats.waiting) + (full ? searchGap : windows[side]))
        if (from >= end) break
        if (end > known + farAhead && !proved) {
          proved = true
          await checkServer(endpoint, fetcher, signal)
        }
        // No wallet gets here.
        if (end > mostAddresses) throw new Error('The balance provider did not return a balance.')
        const now = Date.now()
        await Promise.all(Array.from({ length: end - from }, (_, offset) => from + offset).map(async (index) => {
          const last = book.stats.get(`${side}/${index}`)
          if (last && last.at >= keep) return
          // A long list: old addresses that are empty get a look now and then instead of every time.
          if (!sending && last && index < paid - recentUsed && last.confirmed === 0n && last.pending === 0n && now - last.at < quietFor) return
          await take(() => readStats(book, side, index, endpoint, fetcher, signal))
        }))
        ends[side] = end
      }
    }))
  } catch (error) {
    book.broken ??= keep
    if (started - book.broken >= pickUpFor) book.broken = started
    throw error
  }
  book.broken = undefined
  // Locked meanwhile: nothing is written anymore.
  if (books.get(book.account) !== book) return
  // Answers from further out than this scan went don't count, they can only come from one that was refused.
  for (const name of book.stats.keys()) {
    const [side, index] = name.split('/') as [Side, string]
    if (Number(index) >= ends[side]) book.stats.delete(name)
  }
  for (const side of sides) {
    const list = book.state[side]
    list.paid = reached(book, side, ends[side], (stats) => stats.used)
    // Read again from the chain: one whose payment never made it is free again. A change address stays taken, its send may not be out yet.
    if (side === 'receive') list.taken = []
    for (let index = 0; index < ends[side]; index++) {
      const stats = book.stats.get(`${side}/${index}`)
      if (!stats?.used && !stats?.waiting) continue
      // Stays in every later scan, also when it lies further ahead than a restore looks.
      list.top = Math.max(list.top, index)
      if (index >= list.paid && !list.taken.includes(index)) list.taken.push(index)
    }
    settle(list, side)
  }
  book.proven = book.state.receive.paid
  if (full) book.searched = started
  book.scanned = book.sends === sends ? started : 0
  changed(book)
}

/** All of the wallet's Bitcoin, on every address it ever used. Fails when even one of them can't be read. */
export async function bitcoinAccountBalance(account: string, endpoint: string, fetcher: typeof fetch, signal: AbortSignal) {
  const book = bookOf(account)
  await scan(book, endpoint, fetcher, signal)
  let total = 0n
  for (const stats of book.stats.values()) total += stats.confirmed + stats.pending
  return total
}

/** The addresses with coins, for a send. Which of those are confirmed is read again right before it. */
export async function bitcoinSources(account: string, endpoint: string, fetcher: typeof fetch, signal: AbortSignal): Promise<BitcoinSource[]> {
  const book = bookOf(account)
  if (Date.now() - book.scanned > freshFor) await scan(book, endpoint, fetcher, signal, true)
  return [...book.stats].filter(([, stats]) => stats.confirmed > 0n || stats.pending > 0n).map(([name, stats]) => {
    const [side, index] = name.split('/') as [Side, string]
    return { side, index: Number(index), address: addressAt(book, side, Number(index)), amount: stats.confirmed }
  })
}

/** Before an address is shown or handed to a swap: is it still unpaid? Moves on until it is. */
export async function checkBitcoinReceive(account: string, endpoint: string, fetcher: typeof fetch, signal: AbortSignal) {
  const book = bookOf(account)
  const list = book.state.receive
  for (let round = 0; round < receiveWindow; round++) {
    const index = list.next
    const stats = await readStats(book, 'receive', index, endpoint, fetcher, signal)
    if (!stats.used && !stats.waiting) return
    // One answer moves the window on by itself only close to where the last whole scan left it, so it always ends before a restore stops looking.
    if (stats.used && book.proven !== undefined && index < book.proven + receiveWindow) list.paid = Math.max(list.paid, index + 1)
    else if (index >= list.paid && !list.taken.includes(index)) list.taken.push(index)
    // The user asked for another one meanwhile: that one stays.
    if (list.next !== index) return
    settle(list, 'receive')
    if (list.next === index) return
    changed(book)
  }
}

/** The keys behind these addresses, made from the phrase and checked against them. Wipe with `done` right after signing. */
export async function bitcoinSigner(session: Session, account: string) {
  const root = await bitcoinAccountKey(session.mnemonic, session.account)
  const made: HDKey[] = [root]
  const keys: Uint8Array[] = []
  const done = () => { made.forEach((key) => key.wipePrivateData()); keys.forEach((key) => key.fill(0)) }
  if (root.publicExtendedKey !== account) { done(); throw new Error('This quote belongs to a different wallet.') }
  return {
    done,
    key({ side, index, address }: Pick<BitcoinSource, 'side' | 'index' | 'address'>) {
      const parent = root.deriveChild(branch[side])
      const child = parent.deriveChild(index)
      made.push(parent, child)
      const secret = child.privateKey
      if (secret) keys.push(secret)
      if (!child.publicKey || !secret || bitcoinAddress(child.publicKey) !== address) throw new Error('This quote belongs to a different wallet.')
      return secret
    },
  }
}
