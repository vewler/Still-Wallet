import workerUrl from 'monero-ts/dist/monero.worker.js?url'
import { formatAmount, parseAmount, type Network } from './networks'
import { checkFee, sendAll } from './fees'
import { validMoneroAddress } from './monero'
import type { Quote } from './rpc'
import { moneroWallet, type Session } from './vault'
import { torOn, workerFetch } from './tor'

// Nothing sent to a Still wallet can be older than XMR support, so scans start here.
export const launchHeight = 3_812_000
const password = 'still'
const database = 'still-monero'

type Reply = { result?: unknown; error?: { message?: string } }
let worker: Worker | undefined
let calls = 0
const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
const wallets = new Map<string, { id: string; endpoint: string; queue: Promise<unknown> }>()

function call<T>(objectId: string, method: string, ...args: unknown[]) {
  if (!worker) {
    // With Tor on, a small wrapper runs the wallet and hands its requests to this page, which sends them through Tor.
    const current = worker = new Worker(torOn() ? `/monero-tor.js?worker=${encodeURIComponent(new URL(workerUrl, location.href).pathname)}` : workerUrl)
    worker.onmessage = ({ data }: MessageEvent<[string, string, Reply]>) => {
      if (data?.[0] === 'still-tor') {
        const [, id, request] = data as unknown as [string, number, Parameters<typeof workerFetch>[0]]
        void workerFetch(request).then(
          (response) => current.postMessage(['still-tor', id, response], [response.body]),
          (problem: unknown) => current.postMessage(['still-tor', id, { error: problem instanceof Error ? problem.message : 'Request failed.' }]),
        )
        return
      }
      const waiting = pending.get(data[1])
      if (!waiting || !data[2] || typeof data[2] !== 'object') return
      pending.delete(data[1])
      if (data[2].error) waiting.reject(new Error(data[2].error.message || 'Monero wallet error.'))
      else waiting.resolve(data[2].result)
    }
    worker.onerror = () => closeMonero()
  }
  const id = `c${++calls}`
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    worker!.postMessage([objectId, method, id, ...args])
  })
}

/** Locking drops the worker, and the spend key with it. */
export function closeMonero() {
  worker?.terminate()
  worker = undefined
  wallets.clear()
  pending.forEach(({ reject }) => reject(new Error('The Monero wallet closed.')))
  pending.clear()
}

function store<T>(mode: IDBTransactionMode, run: (objects: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open(database, 1)
    open.onupgradeneeded = () => open.result.createObjectStore('wallets')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const request = run(open.result.transaction('wallets', mode).objectStore('wallets'))
      request.onsuccess = () => { resolve(request.result); open.result.close() }
      request.onerror = () => { reject(request.error); open.result.close() }
    }
  })
}

// Ties a cache to the wallet it was saved for, so one from another wallet of the same phrase can't be put in its place.
const cacheData = (session: Session) => new TextEncoder().encode(`still/monero/1/${session.id}`)

/** Scan cache, encrypted with the wallet's activity key so nothing readable sits on disk. */
async function loadCache(session: Session) {
  const saved = await store<{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer } | undefined>('readonly', (objects) => objects.get(session.id)).catch(() => undefined)
  if (!saved) return
  const open = async (additionalData?: Uint8Array<ArrayBuffer>) => {
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: saved.iv, ...(additionalData ? { additionalData } : {}) }, session.activityKey, saved.data))
    const split = new DataView(plain.buffer).getUint32(0)
    return [plain.slice(4, 4 + split), plain.slice(4 + split)]
  }
  // Caches saved before they were tied to a wallet still open once, the address check after opening covers those.
  try { return await open(cacheData(session)) } catch { /* Older cache, or not this wallet's. */ }
  try { return await open() } catch { /* Unreadable. */ }
  await dropCache(session)
}

function dropCache(session: Session) {
  return store('readwrite', (objects) => objects.delete(session.id)).catch(() => {})
}

async function saveCache(session: Session, keys: Uint8Array, cache: Uint8Array) {
  const plain = new Uint8Array(4 + keys.length + cache.length)
  new DataView(plain.buffer).setUint32(0, keys.length)
  plain.set(keys, 4)
  plain.set(cache, 4 + keys.length)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: cacheData(session) }, session.activityKey, plain)
  plain.fill(0)
  await store('readwrite', (objects) => objects.put({ iv, data }, session.id))
}

/** One wallet per session, calls run one at a time. */
function withWallet<T>(session: Session, endpoint: string, run: (id: string) => Promise<T>): Promise<T> {
  let wallet = wallets.get(session.id)
  if (!wallet || wallet.endpoint !== endpoint) {
    const entry = { id: crypto.randomUUID(), endpoint, queue: Promise.resolve() as Promise<unknown> }
    entry.queue = (async () => {
      const server = { uri: endpoint }
      const cached = await loadCache(session)
      if (cached) {
        const address = await call(entry.id, 'openWalletData', '', password, 0, cached[0], cached[1], server).then(() => call<string>(entry.id, 'getAddress', 0, 0), () => undefined)
        if (address === session.addresses.monero) return
        // Broken, or another wallet's cache put here from outside: drop it and scan again from this wallet's own keys.
        await dropCache(session)
        entry.id = crypto.randomUUID()
      }
      await create(entry.id, session, server)
      if (await call<string>(entry.id, 'getAddress', 0, 0) !== session.addresses.monero) throw new Error('The Monero wallet does not match this phrase.')
    })()
    wallet = entry
    wallets.set(session.id, wallet)
  }
  const current = wallet
  const next = current.queue.catch(() => {}).then(() => wallets.get(session.id) === current ? run(current.id) : Promise.reject(new Error('The Monero wallet closed.')))
  current.queue = next
  return next
}

async function create(id: string, session: Session, server: { uri: string }) {
  const keys = await moneroWallet(session.mnemonic, session.account)
  await call(id, 'createWalletFull', { networkType: 0, password, privateSpendKey: keys.spend, primaryAddress: keys.address, restoreHeight: launchHeight, server })
}

async function sync(session: Session, id: string) {
  await call(id, 'sync', undefined, false)
  const [keys, cache] = (await call<DataView[]>(id, 'getData')).map((view) => new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
  await saveCache(session, keys, cache).catch(() => {})
}

/** Scans new blocks with the view key on this device, then returns the total balance. */
export function moneroBalance(session: Session, endpoint: string) {
  return withWallet(session, endpoint, async (id) => {
    await sync(session, id)
    return BigInt(await call<string>(id, 'getBalance', undefined, undefined))
  })
}

type TxSet = { txs?: { hash?: string; fee?: string | number; metadata?: string; outgoingTransfer?: { amount?: string | number } }[] }

/** `sendAll` sends all unlocked XMR in one transaction (a sweep), `own` allows this wallet's address for working out Max, never signed. */
export async function quoteMonero(network: Network, endpoint: string, session: Session, recipient: string, amount: string, signal: AbortSignal, own = false): Promise<Quote> {
  const to = recipient.trim()
  if (!validMoneroAddress(to)) throw new Error('Enter a valid Monero mainnet address.')
  if (to === session.addresses.monero && !own) throw new Error('Enter an address other than your own.')
  const everything = amount === sendAll
  let value = everything ? 0n : parseAmount(amount, network.decimals)
  const tx = await withWallet(session, endpoint, async (id) => {
    await sync(session, id)
    if (everything) {
      let sets: TxSet[]
      try { sets = await call<TxSet[]>(id, 'sweepUnlocked', { accountIndex: 0, address: to, relay: false }) }
      catch (problem) {
        if (BigInt(await call<string>(id, 'getUnlockedBalance', 0, undefined)) === 0n) {
          throw new Error(BigInt(await call<string>(id, 'getBalance', 0, undefined)) > 0n ? 'Some of your XMR is still locked. New funds unlock after 10 blocks, about 20 minutes.' : 'Insufficient XMR to cover this transfer.')
        }
        throw new Error(problem instanceof Error && /not enough|insufficient/i.test(problem.message) ? 'Insufficient unlocked XMR to cover the amount and network fee.' : 'The Monero node could not prepare this transfer. Try again.')
      }
      const txs = Array.isArray(sets) ? sets.flatMap((set) => set?.txs ?? []) : []
      if (txs.length !== 1) throw new Error('Your XMR is spread over too many small payments to send in one go. Send a smaller amount.')
      const sent = String(txs[0].outgoingTransfer?.amount ?? '')
      if (!/^\d{1,30}$/.test(sent) || BigInt(sent) <= 0n) throw new Error('The Monero wallet returned an incomplete transaction.')
      value = BigInt(sent)
      return txs[0]
    }
    const unlocked = BigInt(await call<string>(id, 'getUnlockedBalance', 0, undefined))
    if (unlocked < value) throw new Error(BigInt(await call<string>(id, 'getBalance', 0, undefined)) >= value
      ? 'Some of your XMR is still locked. New funds unlock after 10 blocks, about 20 minutes.'
      : 'Insufficient XMR to cover this transfer.')
    let set: TxSet
    try { set = await call<TxSet>(id, 'createTxs', { accountIndex: 0, destinations: [{ address: to, amount: value.toString() }], relay: false }) }
    catch (problem) { throw new Error(problem instanceof Error && /not enough|insufficient/i.test(problem.message) ? 'Insufficient unlocked XMR to cover the amount and network fee.' : 'The Monero node could not prepare this transfer. Try again.') }
    if (set.txs?.length !== 1) throw new Error('This amount needs more than one transaction. Send a smaller amount.')
    return set.txs[0]
  })
  signal.throwIfAborted()
  if (!tx.hash || !tx.metadata || tx.fee === undefined) throw new Error('The Monero wallet returned an incomplete transaction.')
  // The fee rate comes from the node.
  checkFee(network, BigInt(tx.fee))
  const { hash, metadata } = tx
  const expires = Date.now() + 120_000
  return {
    to, value: formatAmount(value, network.decimals), fee: formatAmount(BigInt(tx.fee), network.decimals), network, expires,
    async sign(signer) {
      if (signer.id !== session.id) throw new Error('This quote belongs to a different wallet.')
      if (Date.now() > expires) throw new Error('The Monero quote expired. Request another quote.')
      return {
        hash,
        async broadcast() {
          const sent = await withWallet(session, endpoint, (id) => call<string[]>(id, 'relayTxs', [metadata]))
          if (sent?.[0] !== hash) throw new Error('The node returned an unexpected transaction ID.')
        },
      }
    },
  }
}
