import {
  address, appendTransactionMessageInstructions, getAddressEncoder, getProgramDerivedAddress, compileTransaction, createNoopSigner,
  createSolanaRpcFromTransport, createTransactionMessage, getBase64Decoder,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, lamports,
  partiallySignTransaction, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, signature,
  type SignatureBytes, type TransactionMessageBytesBase64,
} from '@solana/kit'
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from '@solana/rpc-spec-types'
import { getTransferSolInstruction } from '@solana-program/system'
import { getCreateAssociatedTokenIdempotentInstruction, getRevokeInstruction, getTransferCheckedInstruction } from '@solana-program/token'
import { BaseError, HttpRequestError, TimeoutError, createPublicClient, defineChain, encodeFunctionData, erc20Abi, getAddress, http, isAddressEqual, keccak256, parseAbi, type Address, type Hex } from 'viem'
import { estimateL1Fee, estimateOperatorFee } from 'viem/op-stack'
import { gatewayOrigin, api } from './api'
import { addressFor, formatAmount, l1Chains, networks, parseAmount, utxoChains, type Addresses, type Network } from './networks'
import { knownToken, tokenById, tokenPriceIds, type Token } from './tokens'
import { type ActivityItem, type Try } from './storage'
import { checkQuoteFee, feeTooHigh, roomOf, sendAll, sendEverything, shortOf, type Room } from './fees'
import { torState } from './torState'
import type { Permission } from './permissions'
import { checkSpender, permit2On, simulateEvm, type Simulation, type SpenderRisk } from './simulate'
import { evmAccount, solanaKeypair, type Session } from './vault'

const responseLimit = 16 * 1024 * 1024

// A balance refresh is a few hundred gateway calls. Fired all at once, the public providers behind it rate limit us, so keep a steady stream instead.
const gatewaySlots = 24
let gatewayBusy = 0
const gatewayWaiting: (() => void)[] = []
function gatewayCall(input: RequestInfo | URL) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  return url.startsWith('/api/rpc/') || (typeof location !== 'undefined' && url.startsWith(`${gatewayOrigin()}/api/rpc/`))
}
async function takeSlot(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  if (gatewayBusy < gatewaySlots) { gatewayBusy++; return }
  await new Promise<void>((resolve, reject) => {
    const start = () => { signal.removeEventListener('abort', stop); gatewayBusy++; resolve() }
    const stop = () => { gatewayWaiting.splice(gatewayWaiting.indexOf(start), 1); reject(new DOMException('Aborted', 'AbortError')) }
    gatewayWaiting.push(start)
    signal.addEventListener('abort', stop, { once: true })
  })
}
function freeSlot() {
  gatewayBusy--
  gatewayWaiting.shift()?.()
}

// Through Tor every call opens its own encrypted connection over three relays and waits its turn, so it gets longer.
const callTimeout = () => torState.on ? 30_000 : 12_000

export function privateFetch(signal: AbortSignal): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController()
    const sources = [signal, init?.signal].filter((source): source is AbortSignal => Boolean(source))
    const abort = () => controller.abort()
    sources.forEach((source) => {
      if (source.aborted) abort()
      else source.addEventListener('abort', abort, { once: true })
    })
    let limited = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      if (gatewayCall(input)) { await takeSlot(controller.signal); limited = true }
      timeout = setTimeout(abort, callTimeout())
      const response = await fetch(input, { ...init, signal: controller.signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' })
      // Read the body within the same timeout, and never more than a provider would sensibly send (a bad custom RPC could freeze the tab).
      if (Number(response.headers.get('content-length')) > responseLimit) { abort(); throw new Error('The RPC sent too much data.') }
      const reader = response.body?.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      if (reader) for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.length
        if (length > responseLimit) { abort(); throw new Error('The RPC sent too much data.') }
        chunks.push(value)
      }
      const body = new Uint8Array(length)
      let offset = 0
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length }
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    } finally {
      clearTimeout(timeout)
      if (limited) freeSlot()
      sources.forEach((source) => source.removeEventListener('abort', abort))
    }
  }
}

export type EvmClient = Awaited<ReturnType<typeof evmClient>>

export async function evmClient(network: Network, endpoint: string, signal: AbortSignal, recheck = false) {
  const chain = defineChain({
    id: network.chainId!,
    name: `${network.name} ${network.label}`,
    nativeCurrency: { name: network.symbol, symbol: network.symbol, decimals: network.decimals },
    rpcUrls: { default: { http: [endpoint] } },
  })
  const client = createPublicClient({
    chain,
    cacheTime: 0,
    ccipRead: false,
    transport: http(endpoint, { retryCount: 0, timeout: callTimeout(), fetchFn: privateFetch(signal) }),
  })
  const key = `${network.id}|${endpoint}`
  if (recheck || !checkedChains.has(key)) {
    // A refresh loads a network's coin and its tokens together: both wait on one check instead of sending two.
    let check = recheck ? undefined : chainChecks.get(key)
    if (!check || check.signal !== signal) {
      const mine = check = { signal, id: client.getChainId() }
      if (!recheck) {
        chainChecks.set(key, mine)
        void mine.id.catch(() => undefined).finally(() => { if (chainChecks.get(key) === mine) chainChecks.delete(key) })
      }
    }
    if (await check.id !== chain.id) throw new Error('The RPC endpoint is connected to a different network.')
    checkedChains.add(key)
  }
  return client
}
// The chain id of an endpoint never changes, so check it once per visit instead of before every call.
const checkedChains = new Set<string>()
const chainChecks = new Map<string, { signal: AbortSignal; id: Promise<number> }>()

async function solanaClient(network: Network, endpoint: string, signal: AbortSignal) {
  const fetchRpc = privateFetch(signal)
  const client = createSolanaRpcFromTransport(async <TResponse>({ payload }: { payload: unknown }) => {
    const response = await fetchRpc(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: stringifyJsonWithBigInts(payload),
    })
    if (!response.ok) throw new Error('The Solana RPC returned an unsuccessful response.')
    return parseJsonWithBigInts(await response.text()) as TResponse
  })
  if (await client.getGenesisHash().send() !== network.genesis) throw new Error('The RPC endpoint is connected to a different network.')
  return client
}

/** Bitcoin uses an Esplora-style REST API (mempool.space by default). */
async function bitcoinBalance(endpoint: string, owner: string, signal: AbortSignal) {
  const url = new URL(endpoint)
  // Bitcoin Cash providers take the CashAddr without its prefix.
  url.pathname = url.pathname.replace(/\/+$/, '') + '/address/' + encodeURIComponent(owner.replace(/^bitcoincash:/, ''))
  const response = await privateFetch(signal)(url)
  if (!response.ok) throw new Error('The balance provider returned an unsuccessful response.')
  const data = await response.json() as { chain_stats?: { funded_txo_sum?: number; spent_txo_sum?: number }; mempool_stats?: { funded_txo_sum?: number; spent_txo_sum?: number } }
  const sum = (stats?: { funded_txo_sum?: number; spent_txo_sum?: number }) => BigInt(stats?.funded_txo_sum ?? 0) - BigInt(stats?.spent_txo_sum ?? 0)
  if (!data.chain_stats || !data.mempool_stats) throw new Error('The balance provider did not return a balance.')
  return sum(data.chain_stats) + sum(data.mempool_stats)
}

async function xrpBalance(endpoint: string, owner: string, signal: AbortSignal) {
  const { xrpRequest } = await import('./ledgerTransfers')
  const result = await xrpRequest(endpoint, 'account_info', { account: owner, ledger_index: 'validated' }, privateFetch(signal))
  if (result.error === 'actNotFound') return 0n
  const balance = (result.account_data as { Balance?: string } | undefined)?.Balance
  if (result.status !== 'success' || typeof balance !== 'string') throw new Error('The XRP Ledger server could not load the balance.')
  return BigInt(balance)
}

/** Plain JSON call to a Monero daemon (or the Still proxy in front of one). */
async function moneroRequest(endpoint: string, path: string, body: unknown, signal: AbortSignal) {
  const response = await privateFetch(signal)(endpoint.replace(/\/+$/, '') + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error('The Monero node returned an unsuccessful response.')
  return await response.json() as Record<string, unknown>
}

export async function testEndpoint(network: Network, endpoint: string, signal: AbortSignal) {
  if (network.chain === 'monero') {
    const info = await moneroRequest(endpoint, '/json_rpc', { jsonrpc: '2.0', id: '0', method: 'get_info' }, signal)
    if ((info.result as { nettype?: string } | undefined)?.nettype !== 'mainnet') throw new Error('The RPC endpoint is connected to a different network.')
    return
  }
  if (utxoChains.has(network.chain)) return (await import('./ledgerTransfers')).checkBitcoinNetwork(endpoint, privateFetch(signal), network)
  if (network.chain === 'tron') return (await import('./tron')).checkTron(endpoint, privateFetch(signal))
  if (network.chain === 'kaspa') return (await import('./kaspa')).checkKaspa(endpoint, privateFetch(signal))
  if (network.chain === 'sui') { await (await import('./sui')).checkSui(endpoint, privateFetch(signal)); return }
  if (network.chain === 'aptos') return (await import('./aptos')).checkAptos(endpoint, privateFetch(signal))
  if (l1Chains.has(network.chain)) return (await import('./l1/index')).l1Check(network, endpoint, privateFetch(signal))
  if (network.chain === 'xrp') { await (await import('./ledgerTransfers')).xrpServer(endpoint, privateFetch(signal)); return }
  if (network.chain === 'solana') await (await solanaClient(network, endpoint, signal)).getBlockHeight({ commitment: 'confirmed' }).send()
  else await evmClient(network, endpoint, signal, true)
}

export async function getBalance(network: Network, endpoint: string, addresses: Addresses, signal: AbortSignal) {
  const accountAddress = addressFor(network, addresses)
  if (network.chain === 'monero') throw new Error('Monero balances need the unlocked wallet.')
  if (network.chain === 'bitcoin' && addresses.bitcoinAccount) return (await import('./bitcoin')).bitcoinAccountBalance(addresses.bitcoinAccount, endpoint, privateFetch(signal), signal)
  if (utxoChains.has(network.chain)) return bitcoinBalance(endpoint, accountAddress, signal)
  if (network.chain === 'tron') return (await import('./tron')).tronBalance(endpoint, accountAddress, privateFetch(signal))
  if (network.chain === 'kaspa') return (await import('./kaspa')).kaspaBalance(endpoint, accountAddress, privateFetch(signal))
  if (network.chain === 'sui') return (await import('./sui')).suiBalance(endpoint, accountAddress, privateFetch(signal))
  if (network.chain === 'aptos') return (await import('./aptos')).aptosBalance(endpoint, accountAddress, privateFetch(signal))
  if (l1Chains.has(network.chain)) return (await import('./l1/index')).l1Balance(network, endpoint, accountAddress, privateFetch(signal))
  if (network.chain === 'xrp') return xrpBalance(endpoint, accountAddress, signal)
  if (network.chain === 'solana') {
    const client = await solanaClient(network, endpoint, signal)
    return (await client.getBalance(address(accountAddress), { commitment: 'confirmed' }).send()).value
  }
  const client = await evmClient(network, endpoint, signal)
  return client.getBalance({ address: getAddress(accountAddress) })
}

const tokenProgram = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const token2022Program = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
const associatedTokenProgram = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')

async function associatedTokenAddress(owner: string, mint: string) {
  const encoder = getAddressEncoder()
  const [pda] = await getProgramDerivedAddress({ programAddress: associatedTokenProgram, seeds: [encoder.encode(address(owner)), encoder.encode(tokenProgram), encoder.encode(address(mint))] })
  return pda
}

/** Token balances for one network over one connection. Missing token account = 0. */
export async function getTokenBalances(network: Network, endpoint: string, addresses: Addresses, list: Token[], signal: AbortSignal) {
  const owner = addressFor(network, addresses)
  const result: Record<string, bigint> = {}
  if (!list.length) return result
  if (network.chain === 'tron') return (await import('./tron')).tronTokenBalances(endpoint, owner, list, privateFetch(signal))
  if (network.chain === 'solana') {
    const client = await solanaClient(network, endpoint, signal)
    // Read each ATA directly, free RPCs block owner-wide token queries.
    const accounts = await Promise.all(list.map((token) => associatedTokenAddress(owner, token.contract)))
    const { value } = await client.getMultipleAccounts(accounts, { encoding: 'jsonParsed', commitment: 'confirmed' }).send()
    list.forEach((token, index) => {
      const parsed = (value[index]?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } } | undefined)?.parsed
      result[token.id] = BigInt(parsed?.info?.tokenAmount?.amount ?? '0')
    })
    return result
  }
  const client = await evmClient(network, endpoint, signal)
  const contracts = list.map((token) => ({ address: getAddress(token.contract), abi: erc20Abi, functionName: 'balanceOf' as const, args: [getAddress(owner)] as const }))
  // One Multicall3 call per network instead of one call per token, so a refresh doesn't trip provider rate limits.
  // 4 KB of calls per chunk keeps each request well under the gateway's 128 KB body limit (each call encodes to ~450 hex chars).
  // A token that reverts (old or broken contract) only leaves itself out, not the whole network.
  try {
    const replies = await client.multicall({ contracts, allowFailure: true, batchSize: 4_096, multicallAddress: multicallAddress(network) })
    list.forEach((token, index) => { const reply = replies[index]; if (reply.status === 'success') result[token.id] = reply.result })
    return result
  } catch (error) {
    if (signal.aborted) throw error
  }
  const replies = await Promise.allSettled(list.map((_, index) => client.readContract(contracts[index])))
  replies.forEach((reply, index) => { if (reply.status === 'fulfilled') result[list[index].id] = reply.value })
  if (list.length && !Object.keys(result).length) throw new Error('The RPC could not load token balances.')
  return result
}
const multicall3 = '0xcA11bde05977b3631167028862bE2a173976CA11'
const zksyncMulticall = '0xF9cda624FBC7e059355ce98a31693d299FACd963'
export const multicallAddress = (network: Network) => network.chain === 'zksync' ? zksyncMulticall : multicall3

export type Prices = Partial<Record<string, number>>

/** Spot prices and 24h change via the Still server. */
export async function getPrices(currency: string, signal: AbortSignal): Promise<{ prices: Prices; changes: Prices }> {
  const ids = [...new Set([...Object.values(networks).map((network) => network.priceId), ...tokenPriceIds()])]
  const response = await privateFetch(signal)(api(`/api/market/prices?currency=${encodeURIComponent(currency)}`))
  if (!response.ok) throw new Error('Prices are unavailable.')
  const data = await response.json() as Record<string, Record<string, unknown> | undefined>
  const price = (id: string) => { const value = data[id]?.[currency]; return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined }
  const change = (id: string) => { const value = data[id]?.[`${currency}_24h_change`]; return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
  return { prices: Object.fromEntries(ids.map((id) => [id, price(id)])), changes: Object.fromEntries(ids.map((id) => [id, change(id)])) }
}

/** Price history for one coin. Only sends the coin id and currency. */
export async function getPriceHistory(priceId: string, currency: string, days: number, signal: AbortSignal): Promise<number[]> {
  const response = await privateFetch(signal)(api(`/api/market/history/${encodeURIComponent(priceId)}?currency=${encodeURIComponent(currency)}&days=${days}`))
  if (!response.ok) throw Object.assign(new Error('Price history is unavailable.'), { status: response.status })
  const data = await response.json() as { prices?: unknown }
  if (!Array.isArray(data.prices)) throw new Error('Price history is unavailable.')
  return data.prices.map((entry) => Array.isArray(entry) ? Number(entry[1]) : NaN).filter((value) => Number.isFinite(value) && value >= 0)
}

export type Candle = { time: number; open: number; high: number; low: number; close: number }

/** Real OHLC candles for one coin, oldest first. */
export async function getOhlc(priceId: string, currency: string, days: number, signal: AbortSignal): Promise<Candle[]> {
  const response = await privateFetch(signal)(api(`/api/market/ohlc/${encodeURIComponent(priceId)}?currency=${encodeURIComponent(currency)}&days=${days}`))
  if (!response.ok) throw Object.assign(new Error('Price history is unavailable.'), { status: response.status })
  const data = await response.json() as unknown
  if (!Array.isArray(data)) throw new Error('Price history is unavailable.')
  return data.flatMap((row) => {
    if (!Array.isArray(row) || row.length < 5) return []
    const [time, open, high, low, close] = row.slice(0, 5).map(Number)
    return [time, open, high, low, close].every((value) => Number.isFinite(value) && value >= 0) && high >= low ? [{ time, open, high, low, close }] : []
  })
}

/** 7d lines for many coins in one call, keyed by coin id. */
export async function getSparklines(priceIds: string[], currency: string, signal: AbortSignal): Promise<Record<string, number[]>> {
  const response = await privateFetch(signal)(api(`/api/market/sparklines?currency=${encodeURIComponent(currency)}`))
  if (!response.ok) throw Object.assign(new Error('Price history is unavailable.'), { status: response.status })
  const data = await response.json() as { id?: unknown; sparkline_in_7d?: { price?: unknown } }[]
  if (!Array.isArray(data)) throw new Error('Price history is unavailable.')
  const result: Record<string, number[]> = {}
  for (const entry of data) {
    const prices = entry.sparkline_in_7d?.price
    if (typeof entry.id === 'string' && priceIds.includes(entry.id) && Array.isArray(prices)) result[entry.id] = prices.map(Number).filter((value) => Number.isFinite(value) && value >= 0)
  }
  return result
}

type SignedTransfer = {
  hash: string
  lastValidBlockHeight?: number
  lastLedgerSequence?: number
  from?: string
  nonce?: number
  /** EVM: the signed transaction itself. */
  raw?: string
  broadcast: () => Promise<void>
}

export type Quote = {
  to: string
  value: string
  fee: string
  asset?: string
  rent?: string
  destinationTag?: number
  kind?: ActivityItem['kind']
  receive?: { amount: string; minimum: string; symbol: string; network?: string; slippage?: number; auto?: boolean; impact?: number; market?: number; unchecked?: boolean
    /** Swaps with Monero: the exchange (Exolix), and whether the rate floats until the coins arrive. */
    exchange?: string; floating?: boolean }
  /** Who receives the coins in a swap, shown on review. */
  via?: string
  /** Swaps: the coin or token id that comes in, so it can join Home. */
  buy?: string
  /** Cross-chain swaps: seconds until the coins arrive. */
  eta?: number
  /** Cross-chain swaps: `to` is a one-time deposit address (with this memo, on chains that need one). */
  deposit?: { memo?: string; trade?: string }
  /** Connected app that asked for this transaction. */
  app?: string
  /** The spending permission this takes back. */
  permission?: ActivityItem['permission']
  /** The network fee is as big as the amount or bigger: review takes a second tap. */
  highFee?: boolean
  /** The network fee is worth a lot by itself, whatever is being sent: red note and a second tap too. */
  bigFee?: boolean
  /** EVM: what a test run of this exact transaction changed for the wallet. Missing where the network or node can't test-run. */
  simulation?: Simulation
  /** The balance this transfer spends from and what it needs besides the amount. Max is worked out from it. */
  room?: Room
  /** EVM: the place in line it will take. */
  nonce?: number
  network: Network
  expires: number
  sign: (session: Session) => Promise<SignedTransfer>
}

/**
 * A transfer ready to review. The fee is checked against the chain's ceiling whichever chain builds it.
 * `sendAll` as the amount sends everything the coin's own balance can (tokens fill in their balance in the form instead).
 * `own` lets the recipient be this wallet: only for working out Max before there's a recipient, such a quote is never signed.
 */
export async function quoteTransfer(network: Network, endpoint: string, addresses: Addresses, recipient: string, amount: string, signal: AbortSignal, asset?: string, tag = '', own = false): Promise<Quote> {
  if (amount !== sendAll) return checkQuoteFee(await buildTransfer(network, endpoint, addresses, recipient, amount, signal, asset, tag, own))
  if (asset) throw new Error('Select an asset on the chosen network.')
  const balance = await getBalance(network, endpoint, addresses, signal)
  return checkQuoteFee(await sendEverything(balance, network.decimals, network.symbol, (value) => buildTransfer(network, endpoint, addresses, recipient, value, signal, undefined, tag, own)))
}

type SolanaClient = Awaited<ReturnType<typeof solanaClient>>
type Lifetime = Parameters<typeof setTransactionMessageLifetimeUsingBlockhash>[0]

/** Builds a transaction paid by this wallet and asks what it costs. */
async function solanaMessage(client: SolanaClient, from: ReturnType<typeof address>, lifetime: Lifetime, instructions: Parameters<typeof appendTransactionMessageInstructions>[0]) {
  const transaction = pipe(
    createTransactionMessage({ version: 'legacy' }),
    (message) => setTransactionMessageFeePayer(from, message),
    (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
    (message) => appendTransactionMessageInstructions(instructions, message),
    compileTransaction,
  )
  const messageBase64 = getBase64Decoder().decode(transaction.messageBytes) as TransactionMessageBytesBase64
  const { value: fee } = await client.getFeeForMessage(messageBase64, { commitment: 'confirmed' }).send()
  if (fee === null) throw new Error('The Solana fee quote expired. Request another quote.')
  return { transaction, fee }
}

function solanaSign(client: SolanaClient, from: ReturnType<typeof address>, lifetime: Lifetime, transaction: Awaited<ReturnType<typeof solanaMessage>>['transaction'], expires: number): Quote['sign'] {
  return async (session) => {
    const key = session.hardware ? undefined : await solanaKeypair(session.mnemonic, session.account)
    if ((key ? key.address : session.addresses.solana) !== from) throw new Error('This quote belongs to a different wallet.')
    if (Date.now() > expires || await client.getBlockHeight({ commitment: 'confirmed' }).send() > lifetime.lastValidBlockHeight) {
      throw new Error('The Solana quote expired. Request another quote.')
    }
    // A hardware wallet signs the same message bytes on the device.
    const signed = key ? await partiallySignTransaction([key.keyPair], transaction)
      : { ...transaction, signatures: { ...transaction.signatures, [from]: await (await import('./hw/signer')).signSolana(session, new Uint8Array(transaction.messageBytes)) as SignatureBytes } }
    // The block it was built on is only good for about a minute. A slow confirm on the device can outlast it, and the network
    // would drop it: said here, nothing is saved as sent.
    if (!key && await client.getBlockHeight({ commitment: 'confirmed' }).send() > lifetime.lastValidBlockHeight) {
      throw new Error('Confirming on the device took too long, so nothing was sent. Try again.')
    }
    const raw = getBase64EncodedWireTransaction(signed)
    const hash = getSignatureFromTransaction(signed)
    return {
      hash, lastValidBlockHeight: Number(lifetime.lastValidBlockHeight),
      async broadcast() {
        const received = await client.sendTransaction(raw, {
          encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 0n,
        }).send()
        if (received !== hash) throw new Error('The RPC returned an unexpected transaction ID.')
      },
    }
  }
}

async function buildTransfer(network: Network, endpoint: string, addresses: Addresses, recipient: string, amount: string, signal: AbortSignal, asset?: string, tag = '', own = false): Promise<Quote> {
  const token = asset ? tokenById(asset) : undefined
  if (asset && (!token || token.network !== network.id)) throw new Error('Select an asset on the chosen network.')
  if (network.chain === 'monero') throw new Error('Monero transfers need the unlocked wallet.')
  if (utxoChains.has(network.chain)) return (await import('./ledgerTransfers')).quoteBitcoin(network, endpoint, addressFor(network, addresses), recipient, amount, privateFetch(signal), own, network.chain === 'bitcoin' ? addresses.bitcoinAccount : '', signal)
  if (network.chain === 'sui') return (await import('./sui')).quoteSui(network, endpoint, addresses.sui, recipient, amount, privateFetch(signal), own)
  if (network.chain === 'aptos') return (await import('./aptos')).quoteAptos(network, endpoint, addresses.aptos, addresses.aptosPublicKey, recipient, amount, privateFetch(signal), own)
  if (network.chain === 'kaspa') return (await import('./kaspa')).quoteKaspa(network, endpoint, addresses.kaspa, recipient, amount, privateFetch(signal), own)
  if (network.chain === 'tron') return (await import('./tron')).quoteTron(network, endpoint, addresses.tron, recipient, amount, token, privateFetch(signal), own)
  if (l1Chains.has(network.chain)) return (await import('./l1/index')).l1Quote(network, endpoint, addressFor(network, addresses), recipient, amount, tag, privateFetch(signal), own)
  if (network.chain === 'xrp') return (await import('./ledgerTransfers')).quoteXrp(network, endpoint, addresses.xrp, recipient, amount, tag, privateFetch(signal), own)
  const decimals = token?.decimals ?? network.decimals
  const value = parseAmount(amount, decimals)
  const display = formatAmount(value, decimals)
  if (network.chain === 'solana') {
    let to: ReturnType<typeof address>
    try { to = address(recipient.trim()) } catch { throw new Error('Enter a valid Solana address.') }
    const from = address(addresses.solana)
    if (from === to && !own) throw new Error('Enter an address other than your own.')
    const client = await solanaClient(network, endpoint, signal)
    const [{ value: lifetime }, { value: balance }, { value: [recipientAccount] }] = await Promise.all([
      client.getLatestBlockhash({ commitment: 'confirmed' }).send(),
      client.getBalance(from, { commitment: 'confirmed' }).send(),
      client.getMultipleAccounts([to], { encoding: 'base64', commitment: 'confirmed' }).send(),
    ])
    // Funds sent to a token account (or an ATA made for it) are stuck.
    if (recipientAccount?.owner === tokenProgram || recipientAccount?.owner === token2022Program) throw new Error('This is a token account, not a wallet address. Ask the recipient for their Solana wallet address.')
    const authority = createNoopSigner(from)
    let rent = 0n
    let instructions
    if (token) {
      const mint = address(token.contract)
      const [source, destination] = await Promise.all([associatedTokenAddress(from, mint), associatedTokenAddress(to, mint)])
      const { value: [sourceAccount, targetAccount] } = await client.getMultipleAccounts([source, destination], { encoding: 'jsonParsed', commitment: 'confirmed' }).send()
      const parsed = (sourceAccount?.data as { parsed?: { info?: { tokenAmount?: { amount?: string } } } } | undefined)?.parsed
      if (BigInt(parsed?.info?.tokenAmount?.amount ?? '0') < value) throw new Error(`Insufficient ${token.symbol} in your associated token account.`)
      if (targetAccount && targetAccount.owner !== tokenProgram) throw new Error('The recipient token account is invalid.')
      if (!targetAccount) rent = await client.getMinimumBalanceForRentExemption(165n, { commitment: 'confirmed' }).send()
      instructions = [
        ...(!targetAccount ? [getCreateAssociatedTokenIdempotentInstruction({ payer: authority, ata: destination, owner: to, mint })] : []),
        getTransferCheckedInstruction({ source, mint, destination, authority, amount: value, decimals }),
      ]
    } else {
      instructions = [getTransferSolInstruction({ source: authority, destination: to, amount: lamports(value) })]
    }
    const { transaction, fee } = await solanaMessage(client, from, lifetime, instructions)
    // Room for Max: the coin itself only, a token's rent and fee come out of SOL next to it.
    const room = token ? undefined : { balance, need: fee + rent }
    if (balance < (token ? 0n : value) + fee + rent) throw room ? shortOf('Insufficient SOL to cover this transfer and any token account rent.', room) : new Error('Insufficient SOL to cover this transfer and any token account rent.')
    const expires = Date.now() + 30_000
    return {
      to, value: display, fee: formatAmount(fee, 9), network, expires, asset, room,
      rent: rent ? formatAmount(rent, 9) : undefined,
      sign: solanaSign(client, from, lifetime, transaction, expires),
    }
  }

  let to: Address
  try {
    const address = recipient.trim()
    to = getAddress(address)
    if (address !== address.toLowerCase() && address !== to) throw new Error('Checksum mismatch.')
    if (BigInt(to) === 0n) throw new Error('Zero address.')
  } catch { throw new Error('Enter a valid Ethereum-format address with the correct checksum.') }
  const from = getAddress(addresses.ethereum)
  if (from === to && !own) throw new Error('Enter an address other than your own.')
  if (token && to === getAddress(token.contract)) throw new Error(`That is the ${token.symbol} contract itself. Tokens sent there are lost; use the recipient's wallet address.`)
  const client = await evmClient(network, endpoint, signal)
  const request = token ? {
    to: getAddress(token.contract), value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, value] }),
  } : { to, value }
  if (token && await client.readContract({ address: request.to, abi: erc20Abi, functionName: 'balanceOf', args: [from] }) < value) {
    throw new Error(`Insufficient ${token.symbol} to cover this transfer.`)
  }
  return quoteEvm(network, client, from, request, { to, value: display, asset })
}

/** Takes a spending permission back. The spender is the one it's about, nothing is sent to it. */
export async function quoteRevoke(network: Network, endpoint: string, addresses: Addresses, permission: Permission, signal: AbortSignal): Promise<Quote> {
  if (permission.network !== network.id) throw new Error('Select an asset on the chosen network.')
  const details = {
    to: permission.spender, value: '0', kind: 'revoke' as const, asset: permission.asset,
    permission: { id: permission.id, symbol: permission.symbol, spender: permission.name },
  }
  if (network.chain === 'tron') return { ...details, ...await (await import('./tron')).quoteTronRevoke(network, endpoint, addresses.tron, permission.contract, permission.spender, privateFetch(signal)) }
  if (network.chain === 'solana') {
    const from = address(addresses.solana)
    const client = await solanaClient(network, endpoint, signal)
    const [{ value: lifetime }, { value: balance }] = await Promise.all([
      client.getLatestBlockhash({ commitment: 'confirmed' }).send(),
      client.getBalance(from, { commitment: 'confirmed' }).send(),
    ])
    const programAddress = permission.program === token2022Program ? token2022Program : tokenProgram
    const instruction = getRevokeInstruction({ source: address(permission.account!), owner: createNoopSigner(from) }, { programAddress })
    const { transaction, fee } = await solanaMessage(client, from, lifetime, [instruction])
    if (balance < fee) throw shortOf('Insufficient SOL to cover the network fee.', { balance, need: fee })
    const expires = Date.now() + 30_000
    return { ...details, fee: formatAmount(fee, 9), network, expires, sign: solanaSign(client, from, lifetime, transaction, expires) }
  }
  const client = await evmClient(network, endpoint, signal)
  if (permission.kind === 'token' && (knownToken(network.id, permission.contract)?.user ?? true)) {
    // On an NFT contract the same call, a limit of 0, would hand out item number 0.
    const holder = await client.readContract({ address: getAddress(permission.contract), abi: revokeAbi, functionName: 'ownerOf', args: [0n] }).catch((problem: unknown) => {
      // Most tokens have no items and refuse. A node that couldn't be reached says nothing about it.
      if (signal.aborted || (problem instanceof BaseError && problem.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError))) throw problem
      return undefined
    })
    if (holder && isAddressEqual(holder, getAddress(addresses.ethereum))) throw new Error('This contract does more than remove the permission, so Still didn’t sign anything.')
  }
  const quote = await quoteEvm(network, client, getAddress(addresses.ethereum), revokeCall(network, permission), details).catch((problem: unknown) => {
    const room = roomOf(problem)
    if (room) throw shortOf(`Insufficient ${network.symbol} to cover the network fee.`, room)
    throw problem instanceof Error && problem.message.startsWith('The network rejected this transaction in a test run') ? new Error('The network rejected this in a test run, so nothing was sent. The permission is still there.') : problem
  })
  // A contract Still doesn't know can do anything when called. All this one may do is take the permission back.
  const run = quote.simulation
  if (run && !run.failed && (run.native !== 0n || run.changes.some((change) => change.out) || run.grants.some((grant) => !grant.removed))) {
    throw new Error('This contract does more than remove the permission, so Still didn’t sign anything.')
  }
  return { ...quote, permission: details.permission }
}

/** The call that takes it back: a limit of zero, or no approved address. */
export function revokeCall(network: Network, permission: Pick<Permission, 'kind' | 'contract' | 'spender' | 'item'>): { to: Address; value: bigint; data: Hex } {
  const contract = getAddress(permission.contract)
  const spender = getAddress(permission.spender)
  if (permission.kind === 'permit2') return { to: getAddress(permit2On(network)), value: 0n, data: encodeFunctionData({ abi: revokeAbi, functionName: 'approve', args: [contract, spender, 0n, 0] }) }
  if (permission.kind === 'all') return { to: contract, value: 0n, data: encodeFunctionData({ abi: revokeAbi, functionName: 'setApprovalForAll', args: [spender, false] }) }
  if (permission.kind === 'item') return { to: contract, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: ['0x0000000000000000000000000000000000000000', BigInt(permission.item!)] }) }
  return { to: contract, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, 0n] }) }
}
const revokeAbi = parseAbi(['function approve(address token, address spender, uint160 amount, uint48 expiration)', 'function setApprovalForAll(address operator, bool approved)', 'function ownerOf(uint256 id) view returns (address)'])

/** A transaction a connected app asked for. */
export async function quoteDapp(network: Network, endpoint: string, from: string, call: { to?: string; value?: string; data?: Hex }, app: string, signal: AbortSignal): Promise<Quote> {
  if (!call.to) throw new Error('Deploying contracts from apps isn’t supported.')
  const to = getAddress(call.to)
  const value = call.value ? BigInt(call.value) : 0n
  const client = await evmClient(network, endpoint, signal)
  const data = call.data && call.data !== '0x' ? call.data : undefined
  return { ...await quoteEvm(network, client, getAddress(from), { to, value, data }, { to, value: formatAmount(value, network.decimals), kind: 'dapp' }), app }
}

/** For each spender: one Still knows, some contract, or a personal address. Undefined where the node couldn't say. */
export async function spenderRisks(network: Network, endpoint: string, spenders: string[], signal: AbortSignal): Promise<(SpenderRisk | undefined)[]> {
  const client = await evmClient(network, endpoint, signal)
  return Promise.all(spenders.map((spender) => checkSpender(client, spender).catch(() => undefined)))
}

/** Highest fee price in gwei Still accepts from an RPC, far above anything these chains have charged. */
const gasCeiling: Partial<Record<Network['chain'], bigint>> = Object.fromEntries(Object.entries({
  ethereum: 2000, base: 200, optimism: 200, arbitrum: 200, zksync: 200, scroll: 200, bnb: 500, polygon: 50_000, avalanche: 10_000,
  hyperevm: 1000, ethereumclassic: 2000, sonic: 20_000, cronos: 200_000, mantle: 500, flare: 20_000, hedera: 50_000, flow: 2000, sei: 20_000,
}).map(([chain, gwei]) => [chain, BigInt(gwei) * 1_000_000_000n]))
/** For an EVM chain added later without its own line: still a limit, never none. */
const defaultGasCeiling = 200_000n * 1_000_000_000n

export async function quoteEvm(network: Network, client: EvmClient, from: Address, transaction: { to: Address; value: bigint; data?: Hex }, details: Pick<Quote, 'to' | 'value' | 'asset' | 'kind' | 'receive' | 'buy'>): Promise<Quote> {
  const request = { account: from, ...transaction }
  const [estimate, fees, balance, nonce, simulation] = await Promise.all([
    // Gas estimation reverts on a low balance, keep the error for the balance check below.
    client.estimateGas(request).catch((problem: unknown) => problem instanceof Error ? problem : new Error(String(problem))),
    feeFields(network, client),
    client.getBalance({ address: from, blockTag: 'pending' }),
    client.getTransactionCount({ address: from, blockTag: 'pending' }),
    // A test run that shows what moves. It never holds up the review for long: without it, review shows what it always showed.
    testRun(network, client, from, transaction),
  ])
  if (balance < transaction.value) throw new Error(`Insufficient ${network.symbol} to cover the amount and network fee.`)
  if (estimate instanceof Error) {
    throw new Error(balance === 0n ? `Insufficient ${network.symbol} to cover the network fee.` : 'The network rejected this transaction in a test run. Check the amount and balances, then try again.')
  }
  const estimatedGas = estimate
  const gas = roomyGas(estimatedGas)
  const extra = await layerFee(network, client, from, transaction)
  const price = fees.type === 'legacy' ? fees.gasPrice : fees.maxFeePerGas
  const tip = fees.type === 'legacy' ? 0n : fees.maxPriorityFeePerGas
  // The limit can't burn money by itself (unused gas isn't charged), the price and tip can. The review also flags a fee that's big in money.
  checkGasPrice(network, price, tip)
  const fee = gas * price + extra
  const room = { balance, need: fee }
  if (balance < transaction.value + fee) throw shortOf(`Insufficient ${network.symbol} to cover the amount and network fee.`, room)
  const expires = Date.now() + 45_000
  return {
    ...details, fee: formatAmount(fee, network.decimals), network, expires, nonce, highFee: transaction.value > 0n && fee >= transaction.value, simulation, room,
    async sign(session) {
      if (await client.getTransactionCount({ address: from, blockTag: 'pending' }) !== nonce) {
        throw new Error('Your pending transactions changed. Request another quote.')
      }
      if (Date.now() > expires) throw new Error('The fee quote expired. Request another quote.')
      const request = { ...transaction, ...fees, chainId: client.chain.id, nonce, gas }
      const signed = await signEvm(session, from, request)
      const hash = keccak256(signed)
      return { hash, nonce, from, raw: signed, broadcast: () => broadcastEvm(client, signed, hash) }
    },
  }
}

export type EvmFees = { type: 'legacy'; gasPrice: bigint } | { type: 'eip1559'; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

/** What the network charges right now, in the form Still signs for it. */
export function feeFields(network: Network, client: EvmClient): Promise<EvmFees> {
  return network.chain === 'bnb' || network.chain === 'ethereumclassic'
    ? client.getGasPrice().then((gasPrice) => ({ type: 'legacy' as const, gasPrice }))
    : client.estimateFeesPerGas({ type: 'eip1559' }).then((fees) => ({ type: 'eip1559' as const, ...fees }))
}

/** A fifth on top of an estimate. A plain transfer costs exactly 21000. */
export const roomyGas = (estimate: bigint) => estimate > 21_000n ? (estimate * 120n + 99n) / 100n : estimate

/** What Base and Optimism charge on top for writing the transaction to Ethereum. */
export async function layerFee(network: Network, client: EvmClient, from: Address, transaction: { to: Address; value: bigint; data?: Hex }) {
  if (network.chain !== 'base' && network.chain !== 'optimism') return 0n
  const request = { account: from, ...transaction, gasPriceOracleAddress: '0x420000000000000000000000000000000000000F' as const }
  const [layer, operator] = await Promise.all([estimateL1Fee(client, request), estimateOperatorFee(client, request)])
  return layer + operator
}

/** The fee price comes straight from the RPC: a bad node could set it to the whole balance. */
export function checkGasPrice(network: Network, price: bigint, tip: bigint) {
  const ceiling = gasCeiling[network.chain] ?? defaultGasCeiling
  if (price > ceiling || tip > ceiling) throw new Error(feeTooHigh)
}

/** Signs on this device, or on the hardware wallet when the session is one. */
export async function signEvm(session: Session, from: Address, request: { to: Address; value: bigint; data?: Hex; chainId: number; nonce: number; gas: bigint } & EvmFees): Promise<Hex> {
  if (session.hardware) {
    if (session.addresses.ethereum !== from) throw new Error('This quote belongs to a different wallet.')
    return (await import('./hw/signer')).signEvmTransaction(session, request)
  }
  const account = evmAccount(session.mnemonic, session.account)
  if (account.address !== from) throw new Error('This quote belongs to a different wallet.')
  return account.signTransaction(request)
}

export async function broadcastEvm(client: EvmClient, signed: Hex, hash: Hex) {
  let sent: Hex
  try { sent = await client.sendRawTransaction({ serializedTransaction: signed }) } catch (problem) {
    const reply = errorText(problem)
    // The node already has it, which is a yes.
    if (/already known|known transaction|already imported|already exists/i.test(reply)) return
    // A plain no: it never went out, so it isn't left as "Unverified" (which would block the same send for good).
    if (/nonce too low|nonce has already been used|insufficient funds|insufficient balance|underpriced|intrinsic gas too low|exceeds block gas limit|max fee per gas less than block base fee|fee cap less than|invalid sender|invalid signature|invalid chain ?id|transaction type not supported|oversized data/i.test(reply)) {
      throw Object.assign(new Error('The network refused this transaction. Nothing was sent.'), { refused: true, low: /underpriced/i.test(reply) })
    }
    throw problem
  }
  if (sent !== hash) throw new Error('The RPC returned an unexpected transaction ID.')
}

function testRun(network: Network, client: EvmClient, from: Address, transaction: { to: Address; value: bigint; data?: Hex }) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    simulateEvm(network, client as never, from, transaction).catch(() => undefined),
    new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), torState.on ? 20_000 : 8_000) }),
  ]).finally(() => clearTimeout(timer))
}

/** Everything an RPC error says, down its chain of causes. */
function errorText(problem: unknown) {
  const parts: string[] = []
  for (let error = problem as { message?: unknown; details?: unknown; cause?: unknown } | undefined, depth = 0; error && typeof error === 'object' && depth < 6; error = error.cause as typeof error, depth++) {
    if (typeof error.message === 'string') parts.push(error.message)
    if (typeof error.details === 'string') parts.push(error.details)
  }
  return parts.join(' ').slice(0, 4000)
}

export async function checkTransaction(item: ActivityItem, network: Network, endpoint: string, signal: AbortSignal): Promise<ActivityItem['status']> {
  if (utxoChains.has(network.chain)) return (await import('./ledgerTransfers')).bitcoinStatus(item, endpoint, privateFetch(signal))
  if (network.chain === 'tron') return (await import('./tron')).tronStatus(item, endpoint, privateFetch(signal))
  if (network.chain === 'kaspa') return (await import('./kaspa')).kaspaStatus(item, endpoint, privateFetch(signal))
  if (network.chain === 'sui') return (await import('./sui')).suiStatus(item, endpoint, privateFetch(signal))
  if (network.chain === 'aptos') return (await import('./aptos')).aptosStatus(item, endpoint, privateFetch(signal))
  if (l1Chains.has(network.chain)) return (await import('./l1/index')).l1Status(item, network, endpoint, privateFetch(signal))
  if (network.chain === 'xrp') return (await import('./ledgerTransfers')).xrpStatus(item, endpoint, privateFetch(signal))
  if (network.chain === 'monero') {
    const reply = await moneroRequest(endpoint, '/get_transactions', { txs_hashes: [item.hash] }, signal) as { txs?: { in_pool?: boolean; block_height?: number }[] }
    const [tx] = reply.txs ?? []
    return tx && !tx.in_pool && tx.block_height ? 'confirmed' : tx ? 'submitted' : item.status
  }
  if (network.chain === 'solana') {
    const client = await solanaClient(network, endpoint, signal)
    const { value: [status] } = await client.getSignatureStatuses([signature(item.hash)], { searchTransactionHistory: true }).send()
    if (status?.err) return 'failed'
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return 'confirmed'
    if (!status && item.lastValidBlockHeight !== undefined && await client.getBlockHeight({ commitment: 'confirmed' }).send() > BigInt(item.lastValidBlockHeight)) return 'expired'
    return item.status
  }
  return (await checkEvm(item, network, endpoint, signal)).status
}

/**
 * How many blocks have to sit on top before Still says how a cancel ended. Until then a reshuffle could still let the other one in.
 * Polygon reshuffles deeper now and then, Ethereum Classic has had long ones.
 */
const settledDepth = (network: Network) => network.chain === 'polygon' ? 16n : network.chain === 'ethereumclassic' ? 60n : 2n

/** What a check found. `seen`: versions a node has waiting. `settling`: one is in a block, but not deep enough yet. */
export type Found = Pick<ActivityItem, 'status' | 'landed' | 'replaced'> & { seen?: string[]; settling?: boolean }

/** Whether something landed in this transaction's place in line, so it can't go through any more. */
export async function placeUsed(item: ActivityItem, network: Network, endpoint: string, signal: AbortSignal) {
  const client = await evmClient(network, endpoint, signal)
  return await client.getTransactionCount({ address: getAddress(item.from!), blockTag: 'latest' }) > item.nonce!
}

/**
 * Where an EVM transaction stands, with every version of it that was sent (sped up, cancelled). All of them have the same nonce,
 * so at most one has a receipt, and that one says what really happened.
 */
export async function checkEvm(item: ActivityItem, network: Network, endpoint: string, signal: AbortSignal): Promise<Found> {
  const client = await evmClient(network, endpoint, signal)
  const versions: Pick<Try, 'hash' | 'cancel' | 'refused' | 'seen'>[] = [{ hash: item.hash, cancel: false }, ...(item.tries ?? [])]
  const same = { status: item.status, landed: item.landed, replaced: item.replaced }
  // A cancel the network turned down can't land. One that got no answer still can.
  const cancelling = versions.some((version) => version.cancel && (version.seen || (version.refused !== 'low' && version.refused !== 'no')))
  const outcome = async (): Promise<Found | undefined> => {
    const receipts = await Promise.allSettled(versions.map((version) => client.request({ method: 'eth_getTransactionReceipt', params: [version.hash as Hex] })))
    const index = receipts.findIndex((entry) => entry.status === 'fulfilled' && entry.value)
    if (index >= 0) {
      const receipt = (receipts[index] as PromiseFulfilledResult<{ status: string; blockNumber?: Hex }>).value
      const { hash, cancel } = versions[index]
      // With a cancel out there are two ways this can end, so neither is told before it's settled.
      if (cancelling || cancel) {
        const latest = await client.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })
        if (!receipt.blockNumber || !latest?.number || BigInt(latest.number) < BigInt(receipt.blockNumber) + settledDepth(network)) return { status: 'submitted', seen: [hash], settling: true }
      }
      return { status: cancel ? 'cancelled' : receipt.status === '0x1' ? 'confirmed' : 'failed', landed: hash }
    }
    const problem = receipts.find((entry) => entry.status === 'rejected')
    if (problem) throw problem.reason
    return undefined
  }
  const done = await outcome()
  if (done) return done
  // No receipt. A transaction the network never took (or dropped later) never gets one, so "Unverified" used to stay forever
  // and block the same send. Ask whether the network still has it.
  const known = await Promise.allSettled(versions.map((version) => client.request({ method: 'eth_getTransactionByHash', params: [version.hash as Hex] })))
  // The network has it and it isn't in a block yet: it's on its way, whatever an earlier look said.
  const seen = versions.filter((_, index) => { const entry = known[index]; return entry.status === 'fulfilled' && !!entry.value }).map((version) => version.hash)
  if (seen.length) return { status: 'submitted', seen }
  if (known.some((entry) => entry.status === 'rejected')) return same
  // Marked failed before (refused when sent, or its place in line looked taken): only a receipt or the transaction itself changes that.
  // Failed rows get this look for a day, because a node that lags or answers from two machines can call a waiting send failed.
  if (item.status === 'failed') return same
  const age = Date.now() - Math.max(item.created, ...(item.tries ?? []).map((entry) => entry.created))
  // New transactions take a moment to spread between nodes.
  if (age < 3 * 60_000) return same
  if (item.nonce !== undefined && item.from) {
    const used = await client.getTransactionCount({ address: getAddress(item.from), blockTag: 'latest' })
    // Another transaction took its place in line, so this one can never go through. The count and the receipt can come from machines that
    // are a few blocks apart, so the receipt gets 10 minutes to show up before the send is called failed.
    if (used > item.nonce) return await outcome() ?? (age > 10 * 60_000 ? { status: 'failed', replaced: true } : same)
    // Its place is still free and no node has it: after 10 minutes it's gone. A new send takes the same place, so both can't go through.
    if (age <= 10 * 60_000 || item.status === 'expired') return same
    // Not listed, but something is waiting in that place: a node doesn't always list what it holds.
    if (await client.getTransactionCount({ address: getAddress(item.from), blockTag: 'pending' }) > item.nonce) return { status: 'submitted' }
    return { status: 'expired' }
  }
  // Saved before Still kept the place in line: only time can tell.
  return age > 6 * 3_600_000 ? { status: 'expired' } : same
}
