import type { IncomingMessage, ServerResponse } from 'node:http'
import { networks, tokenExplorers, utxoChains, type NetworkId } from '../src/networks.ts'
import { dogecoinRoute } from './dogecoin.ts'
import { blockchairRoute, firstAnswer, haskoinRoute, insightRoute, kaspaPath, notSent } from './utxoProviders.ts'
import { Readable } from 'node:stream'
import { createHmac, randomBytes } from 'node:crypto'
import { createMarket } from './market.ts'
import { createPicks, type PicksStore } from './picks.ts'
import { extensionOrigins } from './extension.ts'
import { isMoneroPath, moneroProxy } from './monero.ts'
import { givenPermissions, hasHistory } from './permissions.ts'
import { allowCustomRpc, customRpcChains, restChains, restRoute } from './layer1.ts'
import * as suiQueryModule from '../node_modules/@mysten/sui/dist/graphql/generated/queries.mjs'
import { tonapiWallet, tonCached, tonMasterchainInfo, tonSave, tonWalletAddress } from './ton.ts'
import { afterDebugTry, checkDebugCode, debugBlocked, debugLockRules, memoryDebugLocks, signDebugAccess, type DebugLockStore } from './debugAccess.ts'

const evmMethods = new Set([
  'eth_chainId', 'eth_getBalance', 'eth_call', 'eth_estimateGas', 'eth_getBlockByNumber',
  'eth_maxPriorityFeePerGas', 'eth_gasPrice', 'eth_feeHistory', 'eth_getTransactionCount',
  'eth_sendRawTransaction', 'eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getCode', 'eth_simulateV1',
])
// Test runs before signing. Where the main provider can't run eth_simulateV1, this one can (checked 2026-12-08).
const simulators: Partial<Record<string, string>> = {
  polygon: 'https://polygon.drpc.org',
  hyperevm: 'https://hyperliquid.drpc.org',
}
const callKeys = new Set(['from', 'to', 'value', 'data', 'input', 'gas'])
/** One block with a few plain calls, nothing that rewrites state or blocks: what the wallet sends, never a general purpose compute job. */
function validSimulation(params: unknown) {
  if (!Array.isArray(params) || params.length !== 2 || params[1] !== 'latest') return false
  const [options] = params as [Record<string, unknown>]
  if (!options || typeof options !== 'object' || Object.keys(options).some((key) => !['blockStateCalls', 'traceTransfers', 'validation'].includes(key))) return false
  if (options.validation !== false || typeof options.traceTransfers !== 'boolean') return false
  const blocks = options.blockStateCalls
  if (!Array.isArray(blocks) || blocks.length !== 1 || !blocks[0] || typeof blocks[0] !== 'object' || Object.keys(blocks[0]).some((key) => key !== 'calls')) return false
  const calls = (blocks[0] as { calls?: unknown }).calls
  return Array.isArray(calls) && calls.length >= 1 && calls.length <= 4 && calls.every((call) => call && typeof call === 'object' && !Array.isArray(call)
    && Object.entries(call).every(([key, value]) => callKeys.has(key) && typeof value === 'string' && /^0x[\da-f]*$/i.test(value)))
}
const solanaMethods = new Set([
  'getGenesisHash', 'getBalance', 'getMultipleAccounts', 'getAccountInfo', 'getTokenAccountBalance',
  'getLatestBlockhash', 'getFeeForMessage', 'getMinimumBalanceForRentExemption', 'getSignatureStatuses',
  'getBlockHeight', 'sendTransaction', 'simulateTransaction', 'getAsset', 'searchAssets', 'getTokenAccountsByOwner',
])
// Helius DAS methods take named params.
const objectParams = new Set(['getAsset', 'searchAssets'])
// Operations the Sui SDK sends (its generated GraphQL documents), nothing hand-written.
// The exact query texts the Sui SDK sends (same package version as the app). Anything else, even with an allowed name, is refused.
const suiDocuments = new Set(Object.values(suiQueryModule as Record<string, unknown>).filter((value): value is string => value instanceof String && /^\s*(?:query|mutation)\b/.test(String(value))).map(String))
/** Rate limit key for an IP. An IPv6 user gets a whole /64, so they're counted per /64, not per address. */
export function clientKey(ip: string) {
  const address = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  if (!address.includes(':')) return address
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/.test(address)) return address.slice(7)
  const [head, tail = ''] = address.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = address.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '') || '0').join(':') + '::/64'
}
/** What the rate limits count requests by: a one-way scramble of the address, so no counter ever holds the address itself.
 *  Without the key nobody can turn it back or tell which address it came from. */
export function clientId(ip: string, key: string | Uint8Array) {
  return createHmac('sha256', key).update(clientKey(ip)).digest('hex').slice(0, 32)
}
const xrpMethods = new Set(['server_info', 'account_info', 'fee', 'submit', 'tx'])
const tronPaths = new Set([
  '/wallet/getblockbynum', '/wallet/getnowblock', '/wallet/getaccount', '/wallet/getaccountresource', '/wallet/getchainparameters',
  '/wallet/triggerconstantcontract', '/wallet/broadcasthex', '/wallet/gettransactioninfobyid',
])
const aptosGet = /^(?:|\/accounts\/0x[a-f\d]{64}(?:\/balance\/0x1::aptos_coin::AptosCoin)?|\/estimate_gas_price|\/transactions\/by_hash\/0x[a-f\d]{64})$/
const aptosPost = new Set(['/transactions', '/transactions/simulate'])
// Public providers rate-limit shared Cloudflare IPs, so busy chains get a second provider.
const backups: Partial<Record<string, string[]>> = {
  solana: ['https://api.mainnet-beta.solana.com'],
  ethereum: ['https://eth.drpc.org'],
  hyperevm: ['https://hyperliquid.drpc.org'],
  // Nodely (also behind algonode.cloud) has a daily quota per address since 2026-12-15, and Cloudflare's addresses are shared.
  algorand: ['https://mainnet-api.4160.nodely.dev'],
  ethereumclassic: ['https://etc.etcdesktop.com', 'https://geth-at.etc-network.info'],
  cronos: ['https://cronos-evm-rpc.publicnode.com', 'https://cronos.drpc.org'],
  base: ['https://mainnet.base.org', 'https://base.drpc.org'],
  bitcoin: ['https://blockstream.info/api'],
  bitcoincash: ['https://api.haskoin.com/bch'],
  dogecoin: ['https://api.blockchair.com/dogecoin'],
}
/** Turned away before the request was looked at: blocked, over a quota, or a paid plan only. Asking the same provider again won't help. */
const turnedAway = new Set([401, 402, 403])
/** A node that already has the transaction it's handed, which is a yes. */
const alreadySent = /already known|known transaction|already imported|already exists/i
const hex = /^[a-f\d]+$/i
const bitcoinGet = /^\/(?:block-height\/0|blocks\/tip\/height|fee-estimates|v1\/fees\/recommended|address\/[A-Za-z\d]{25,90}(?:\/utxo)?|tx\/[a-f\d]{64}\/(?:hex|status))$/
const requestLimit = 128 * 1024
const responseLimit = 8 * 1024 * 1024 + 1024

class GatewayError extends Error {
  readonly status: number
  constructor(status: number) {
    super()
    this.status = status
  }
}

async function readBody(request: IncomingMessage, limit = requestLimit) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) {
      request.resume()
      throw new GatewayError(413)
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function allowRpc(methods: Set<string>, body: string) {
  let payload
  try { payload = JSON.parse(body) } catch { throw new GatewayError(400) }
  if (!payload || Array.isArray(payload) || !methods.has(payload.method)) throw new GatewayError(400)
  if (objectParams.has(payload.method)) {
    const params = payload.params
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new GatewayError(400)
    if (payload.method === 'searchAssets' && (params.tokenType !== 'fungible' || typeof params.ownerAddress !== 'string' || Number(params.limit) > 100)) throw new GatewayError(400)
    if (payload.method === 'getAsset' && typeof params.id !== 'string') throw new GatewayError(400)
  } else if (payload.params !== undefined && !Array.isArray(payload.params)) throw new GatewayError(400)
  if (payload.method === 'submit') {
    const [params] = payload.params ?? []
    if (payload.params?.length !== 1 || !params || typeof params.tx_blob !== 'string' || !hex.test(params.tx_blob) ||
      Object.keys(params).some((key) => key !== 'tx_blob' && key !== 'fail_hard')) throw new GatewayError(400)
  }
  if (payload.method === 'getTokenAccountsByOwner' && !['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'].includes(payload.params?.[1]?.programId)) throw new GatewayError(400)
  if (payload.method === 'eth_getBlockByNumber' && payload.params?.[1] !== false) throw new GatewayError(400)
  if (payload.method === 'eth_simulateV1' && !validSimulation(payload.params)) throw new GatewayError(400)
  if (payload.method === 'getMultipleAccounts' && (!Array.isArray(payload.params?.[0]) || payload.params[0].length > 16)) {
    throw new GatewayError(400)
  }
  return payload as { id?: unknown; method: string }
}

export function createGateway(env = process.env, fetchUpstream = fetch, picksStore?: PicksStore, debugLockStore?: DebugLockStore) {
  const market = createMarket(env, fetchUpstream)
  const picks = createPicks(market, picksStore)
  const endpoints = new Map(Object.values(networks).map((network) => {
    const list = [env[`STILL_RPC_${network.chain.toUpperCase()}`] || network.rpc, ...(backups[network.chain] ?? [])].map((value) => {
      let endpoint: URL | undefined
      try { endpoint = new URL(value) } catch { /* Keep malformed provider URLs out of startup logs. */ }
      if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
        throw new Error(`Invalid server RPC URL for ${network.name}. Use an HTTPS URL.`)
      }
      return endpoint
    })
    return [network.id, list]
  }))
  let active = 0
  // Running provider calls per client, so a few slow clients can't hold every slot.
  const running = new Map<string, number>()
  // Per-client limit so the gateway can't be used as a free RPC/price proxy. One balance refresh is ~250 calls (every network and token), so leave room for a few.
  const perMinute = Math.max(1, Number(env.STILL_RATE_LIMIT) || 1200)
  const trustProxy = env.STILL_TRUST_PROXY === '1'
  const clients = new Map<string, { count: number; reset: number }>()
  // Made on the first request (Workers can't make random values at startup) and gone when this process ends.
  let scramble: Uint8Array | undefined
  const clientOf = (request: IncomingMessage) => {
    const forwarded = trustProxy ? String(request.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : ''
    return clientId(forwarded || request.socket.remoteAddress || 'unknown', scramble ??= randomBytes(32))
  }
  // Debug mode passcode: wrong tries per client, in memory and, on the worker, in a store that outlives this instance.
  const debugMemory = memoryDebugLocks()
  const debugLock = async (client: string) => {
    const [mine, kept] = await Promise.all([debugMemory.get(client), debugLockStore?.get(client).catch(() => undefined)])
    // Whichever knows more: a block from either counts, and the higher wrong count.
    if (!kept) return mine
    if (!mine) return kept
    return { wrong: Math.max(mine.wrong, kept.wrong), last: Math.max(mine.last, kept.last), until: Math.max(mine.until, kept.until) }
  }
  const saveDebugLock = async (client: string, lock: ReturnType<typeof afterDebugTry>) => {
    await debugMemory.set(client, lock)
    await debugLockStore?.set(client, lock).catch(() => {})
  }
  const overBudget = (client: string, cost = 1) => {
    const now = Date.now()
    if (clients.size > 10_000) for (const [key, entry] of clients) if (entry.reset <= now) clients.delete(key)
    const entry = clients.get(client)
    if (!entry || entry.reset <= now) { clients.set(client, { count: cost, reset: now + 60_000 }); return false }
    return (entry.count += cost) > perMinute
  }

  // Cross-chain swaps go through NEAR Intents (1Click). Proxied so the provider never sees the user's IP.
  const swapRoutes: Record<string, [method: string, upstream: string]> = {
    '/api/swap/tokens': ['GET', 'tokens'], '/api/swap/quote': ['POST', 'quote'], '/api/swap/submit': ['POST', 'deposit/submit'],
    '/api/swap/status': ['GET', 'status'],
  }
  const text = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200
  const one = (...allowed: unknown[]) => (value: unknown) => allowed.includes(value)
  const swapFields: Record<string, Record<string, (value: unknown) => boolean>> = {
    '/api/swap/quote': {
      dry: one(false), swapType: one('EXACT_INPUT'), slippageTolerance: (value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 5000,
      originAsset: text, depositType: one('ORIGIN_CHAIN'), depositMode: one('MEMO'), destinationAsset: text, amount: (value) => typeof value === 'string' && /^\d{1,60}$/.test(value),
      refundTo: text, refundType: one('ORIGIN_CHAIN'), recipient: text, recipientType: one('DESTINATION_CHAIN'), deadline: (value) => text(value) && !Number.isNaN(Date.parse(value as string)),
    },
    '/api/swap/submit': { txHash: text, depositAddress: text },
  }
  const swapProxy = async (asked: string, request: IncomingMessage, response: ServerResponse, fail: (status: number) => void) => {
    const [path, query] = asked.split('?')
    const route = Object.hasOwn(swapRoutes, path) && (query === undefined || path === '/api/swap/status') ? swapRoutes[path] : undefined
    if (!route) return fail(404)
    if (route[0] !== request.method) return fail(405)
    try {
      let search = ''
      if (path === '/api/swap/status') {
        // How a swap is going, asked by its one-time deposit address (and memo). Nothing else gets through.
        const fields = new URLSearchParams(query ?? '')
        const address = fields.get('depositAddress') ?? ''
        const memo = fields.get('depositMemo')
        if (!/^[\w:.-]{20,200}$/.test(address) || (memo !== null && !/^[\w-]{1,100}$/.test(memo)) || [...fields.keys()].some((key) => key !== 'depositAddress' && key !== 'depositMemo')) throw new GatewayError(400)
        search = `?${new URLSearchParams(memo === null ? { depositAddress: address } : { depositAddress: address, depositMemo: memo })}`
      }
      let body: string | undefined
      if (request.method === 'POST') {
        body = (await readBody(request, 16 * 1024)).toString('utf8')
        const payload = JSON.parse(body)
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new GatewayError(400)
        // Only the fields Still sends, so the key can't be used for anything else.
        const fields = swapFields[path]
        if (Object.entries(payload).some(([key, value]) => !Object.hasOwn(fields, key) || !fields[key](value))) throw new GatewayError(400)
        if (path === '/api/swap/quote' && ['originAsset', 'destinationAsset', 'amount', 'refundTo', 'recipient'].some((key) => !(key in payload))) throw new GatewayError(400)
        body = JSON.stringify(payload)
      }
      const token = env.STILL_ONECLICK_JWT
      const upstream = await fetchUpstream(`https://1click.chaindefuser.com/v0/${route[1]}${search}`, {
        method: request.method, body, redirect: 'error', signal: AbortSignal.timeout(20_000),
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      })
      const text = await upstream.text()
      if (text.length > responseLimit) throw new GatewayError(502)
      if (upstream.status >= 500 || upstream.status === 429) return fail(upstream.status === 429 ? 429 : 502)
      response.statusCode = upstream.status
      // The status reply repeats the whole quote. Still only needs the one word.
      response.end(path === '/api/swap/status' && upstream.ok ? JSON.stringify({ status: String((JSON.parse(text) as { status?: unknown }).status ?? '') }) : text)
    } catch (error) {
      if (!response.destroyed) fail(error instanceof GatewayError ? error.status : error instanceof SyntaxError ? 400 : 502)
    }
  }

  // Swaps with Monero go through Exolix (NEAR Intents can't route XMR): no key needed. Exolix may pause a swap and ask for ID or where the funds came from.
  // Proxied like the rest: Exolix never sees the user's IP. Only Still's fields in their shapes, replies cut to what Still reads.
  const decimal = /^\d{1,20}(?:\.\d{1,18})?$/
  const wallet = /^[\w:.-]{20,200}$/
  const memoValue = /^[\w-]{1,100}$/
  const tradeId = /^[A-Za-z\d]{5,40}$/
  const exolix = 'https://exolix.com/api/v2'
  const exolixCoin = /^[A-Z\d]{2,10}$/
  const exolixNetwork = /^[A-Z\d]{2,12}$/
  const exolixPair = { coinFrom: exolixCoin, networkFrom: exolixNetwork, coinTo: exolixCoin, networkTo: exolixNetwork, amount: decimal, rateType: /^(?:fixed|float)$/ }
  const exolixFields: Record<string, [fields: Record<string, RegExp>, optional?: string[]]> = {
    '/api/swap/xmr/exolix/networks': [{ coin: /^(?:XMR|BTC|LTC|DOGE|BCH|ZEC|DASH|XRP|SOL|TRX|ADA|SUI|ETH|BNB|POL|AVAX|USDT|USDC)$/ }],
    '/api/swap/xmr/exolix/rate': [exolixPair],
    '/api/swap/xmr/exolix/trade': [{ ...exolixPair, withdrawalAddress: wallet, withdrawalExtraId: memoValue, refundAddress: wallet, refundExtraId: memoValue }, ['withdrawalExtraId', 'refundExtraId']],
    '/api/swap/xmr/exolix/status': [{ id: tradeId }],
  }
  const exolixNetworks = new Map<string, { at: number; body: string }>()
  const shortText = (value: unknown) => typeof value === 'string' && value.length < 140 && !/key|token/i.test(value) ? value : undefined
  const exolixProxy = async (path: string, given: URLSearchParams, request: IncomingMessage, response: ServerResponse, fail: (status: number) => void) => {
    const route = Object.hasOwn(exolixFields, path) ? exolixFields[path] : undefined
    if (!route) return fail(404)
    if (request.method !== 'GET') return fail(405)
    const [fields, optional = []] = route
    const keys = [...given.keys()]
    if (new Set(keys).size !== keys.length || keys.some((key) => !Object.hasOwn(fields, key)) ||
      Object.entries(fields).some(([key, shape]) => given.has(key) ? !shape.test(given.get(key)!) : !optional.includes(key))) return fail(400)
    const coin = given.get('coin')
    const cached = coin ? exolixNetworks.get(coin) : undefined
    if (cached && Date.now() - cached.at < 3_600_000) return void response.end(cached.body)
    const values = Object.fromEntries(given)
    const key = env.STILL_EXOLIX_KEY
    const headers = { accept: 'application/json', ...key ? { Authorization: key } : {} }
    const url = path.endsWith('/networks') ? `${exolix}/currencies/${coin}/networks` : path.endsWith('/rate') ? `${exolix}/rate?${new URLSearchParams(values)}`
      : path.endsWith('/status') ? `${exolix}/transactions/${values.id}` : `${exolix}/transactions`
    const trade = path.endsWith('/trade')
    try {
      const upstream = await fetchUpstream(url, trade
        ? { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000), headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...values, amount: Number(values.amount) }) }
        : { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(25_000), headers })
      const text = await upstream.text()
      if (text.length > responseLimit) throw new GatewayError(502)
      if (upstream.status >= 500 || upstream.status === 429) return fail(upstream.status === 429 ? 429 : 502)
      let data: unknown
      try { data = JSON.parse(text) } catch { throw new GatewayError(502) }
      const value = (data && typeof data === 'object' && !Array.isArray(data) ? data : {}) as Record<string, unknown>
      let body: unknown
      if (path.endsWith('/rate') && (upstream.ok || upstream.status === 422)) {
        // A rate under the minimum or a pair it doesn't offer comes back as 422 with the limits or a reason. Still reads both.
        body = { fromAmount: value.fromAmount, toAmount: value.toAmount, minAmount: value.minAmount, maxAmount: value.maxAmount, message: shortText(value.message) ?? shortText(value.error) ?? null }
      } else if (!upstream.ok) {
        const reason = shortText(value.error) ?? shortText(value.message)
        response.statusCode = upstream.status === 401 || upstream.status === 403 ? 502 : upstream.status === 404 ? 404 : 400
        return void response.end(JSON.stringify(reason ? { message: reason } : { error: 'RPC request rejected' }))
      } else if (path.endsWith('/networks')) {
        if (!Array.isArray(data)) throw new GatewayError(502)
        body = data.flatMap((item) => item && typeof item === 'object' ? [{ network: item.network, memoNeeded: item.memoNeeded, contract: item.contract, precision: item.precision, blockExplorer: item.blockExplorer }] : [])
      } else if (path.endsWith('/status')) {
        body = { status: String(value.status ?? '') }
      } else {
        const side = (part: unknown) => part && typeof part === 'object' ? { coinCode: (part as Record<string, unknown>).coinCode, network: (part as Record<string, unknown>).network } : undefined
        body = { id: value.id, amount: value.amount, amountTo: value.amountTo, coinFrom: side(value.coinFrom), coinTo: side(value.coinTo), rateType: value.rateType, status: value.status,
          depositAddress: value.depositAddress, depositExtraId: value.depositExtraId, withdrawalAddress: value.withdrawalAddress, withdrawalExtraId: value.withdrawalExtraId, refundAddress: value.refundAddress, refundExtraId: value.refundExtraId }
      }
      const reply = JSON.stringify(body)
      // An empty list is a hiccup on their side, not an answer worth keeping for an hour.
      if (coin && Array.isArray(body) && body.length) exolixNetworks.set(coin, { at: Date.now(), body: reply })
      response.end(reply)
    } catch (error) {
      if (!response.destroyed) fail(error instanceof GatewayError ? error.status : 502)
    }
  }

  // Tokens an EVM address holds, from Blockscout. Proxied so the explorer never sees the user's IP; trimmed to what discovery needs.
  // Curated token lists (Uniswap's, plus PancakeSwap's on BNB Chain): spam-free, the app reads balances on chain.
  type Listed = { contract: string; name: string; symbol: string; decimals: number; curated: true }
  const lists = new Map<string, { tokens: { chainId: number; token: Listed }[]; expires: number }>()
  const loadList = async (url: string) => {
    const cached = lists.get(url)
    if (cached && cached.expires > Date.now()) return cached.tokens
    const upstream = await fetchUpstream(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json', 'User-Agent': 'StillWallet/0.1' } })
    if (!upstream.ok) { await upstream.body?.cancel(); throw new GatewayError(502) }
    const text = await upstream.text()
    if (text.length > responseLimit) throw new GatewayError(502)
    const data = JSON.parse(text) as { tokens?: { chainId?: number; address?: string; name?: string; symbol?: string; decimals?: number }[] }
    const tokens = (data.tokens ?? []).flatMap((token) => typeof token.chainId === 'number' && typeof token.address === 'string' && /^0x[\da-fA-F]{40}$/.test(token.address)
      ? [{ chainId: token.chainId, token: { contract: token.address, name: String(token.name ?? '').slice(0, 80), symbol: String(token.symbol ?? '').slice(0, 30), decimals: Number(token.decimals), curated: true as const } }] : [])
    lists.set(url, { tokens, expires: Date.now() + 6 * 60 * 60_000 })
    return tokens
  }
  const curated = async (network: NetworkId) => {
    const chainId = networks[network].chainId
    const sources = ['https://tokens.uniswap.org', ...network === 'bnb-main' ? ['https://tokens.pancakeswap.finance/pancakeswap-extended.json'] : []]
    const loaded = await Promise.allSettled(sources.map(loadList))
    const seen = new Map<string, Listed>()
    for (const result of loaded) if (result.status === 'fulfilled') for (const entry of result.value) if (entry.chainId === chainId && !seen.has(entry.token.contract.toLowerCase())) seen.set(entry.token.contract.toLowerCase(), entry.token)
    if (!seen.size && loaded.every((result) => result.status === 'rejected')) throw new GatewayError(502)
    return JSON.stringify([...seen.values()].slice(0, 800))
  }
  const tokenList = async (path: string, request: IncomingMessage, response: ServerResponse, fail: (status: number) => void) => {
    const match = /^\/api\/tokens\/([a-z]+-main)\/(0x[\da-fA-F]{40}|T[1-9A-HJ-NP-Za-km-z]{33})$/.exec(path)
    const host = match && Object.hasOwn(tokenExplorers, match[1]) ? tokenExplorers[match[1] as NetworkId] : undefined
    if (!match || !host || (match[1] === 'tron-main') !== match[2].startsWith('T')) return fail(404)
    if (request.method !== 'GET') return fail(405)
    try {
      if (match[1] === 'tron-main') {
        // TronGrid: TRC-20 balances only, metadata is read from the chain by the app.
        const upstream = await fetchUpstream(`https://${host}/v1/accounts/${match[2]}?only_confirmed=true`, {
          redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json', 'User-Agent': 'StillWallet/0.1' },
        })
        if (!upstream.ok) { await upstream.body?.cancel(); return fail(upstream.status === 429 ? 429 : 502) }
        const text = await upstream.text()
        if (text.length > responseLimit) throw new GatewayError(502)
        const data = JSON.parse(text) as { data?: { trc20?: Record<string, unknown>[] }[] }
        const tokens = (data.data?.[0]?.trc20 ?? []).flatMap((entry) => Object.entries(entry ?? {}))
          .filter(([contract, value]) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(contract) && typeof value === 'string' && /^\d+$/.test(value) && value !== '0')
          .map(([contract, value]) => ({ contract, value })).slice(0, 300)
        return void response.end(JSON.stringify(tokens))
      }
      if (host === 'tokens.pancakeswap.finance') return void response.end(await curated(match[1] as NetworkId))
      if (host.startsWith('api.routescan.io/')) {
        // Routescan has no free balance list: return tokens the address ever received, the app checks balances on chain.
        const upstream = await fetchUpstream(`https://${host}/etherscan/api?module=account&action=tokentx&address=${match[2]}&page=1&offset=500&sort=desc`, {
          redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json', 'User-Agent': 'StillWallet/0.1' },
        })
        if (!upstream.ok) { await upstream.body?.cancel(); return void response.end(await curated(match[1] as NetworkId)) }
        const text = await upstream.text()
        if (text.length > responseLimit) throw new GatewayError(502)
        const data = JSON.parse(text) as { result?: unknown }
        const seen = new Map<string, { contract: string; name: string; symbol: string; decimals: number; priced: boolean; scam: boolean }>()
        for (const entry of Array.isArray(data.result) ? data.result : []) {
          const contract = entry?.contractAddress
          if (typeof contract !== 'string' || !/^0x[\da-fA-F]{40}$/.test(contract) || seen.has(contract.toLowerCase())) continue
          seen.set(contract.toLowerCase(), { contract, name: String(entry.tokenName ?? '').slice(0, 80), symbol: String(entry.tokenSymbol ?? '').slice(0, 30), decimals: Number(entry.tokenDecimal), priced: false, scam: false })
        }
        return void response.end(JSON.stringify([...seen.values()].slice(0, 300)))
      }
      // Blockscout rate-limits shared Cloudflare IPs, wait a moment and try again.
      let upstream: Response | undefined
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await new Promise((done) => setTimeout(done, 1200 * attempt))
        upstream = await fetchUpstream(`https://${host}/api/v2/addresses/${match[2]}/token-balances`, {
          redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { Accept: 'application/json', 'User-Agent': 'StillWallet/0.1' },
        })
        if (upstream.status !== 429) break
        await upstream.body?.cancel()
      }
      if (!upstream!.ok) {
        await upstream!.body?.cancel()
        // No activity yet: Blockscout answers 404.
        if (upstream!.status === 404) return void response.end('[]')
        // Blocked or rate-limited: fall back to the curated list.
        return void response.end(await curated(match[1] as NetworkId))
      }
      const text = await upstream!.text()
      if (text.length > responseLimit) throw new GatewayError(502)
      const list = JSON.parse(text) as unknown
      if (!Array.isArray(list)) throw new GatewayError(502)
      const tokens = list.flatMap((entry) => {
        const token = entry?.token
        const contract = token?.address_hash ?? token?.address
        if (token?.type !== 'ERC-20' || typeof contract !== 'string' || typeof entry.value !== 'string' || !/^\d+$/.test(entry.value) || entry.value === '0') return []
        return [{
          contract, value: entry.value, name: String(token.name ?? '').slice(0, 80), symbol: String(token.symbol ?? '').slice(0, 30),
          decimals: Number(token.decimals), priced: token.exchange_rate != null, scam: token.reputation === 'scam' || token.is_scam === true,
        }]
      }).slice(0, 300)
      response.end(JSON.stringify(tokens))
    } catch (error) {
      if (!response.destroyed) fail(error instanceof GatewayError ? error.status : 502)
    }
  }

  // Spending permissions an address gave, from its history. Proxied like the token list, so no provider sees the user's IP.
  const permissionList = async (path: string, request: IncomingMessage, response: ServerResponse, fail: (status: number) => void) => {
    const match = /^\/api\/permissions\/([a-z]+-main)\/(0x[\da-fA-F]{40}|T[1-9A-HJ-NP-Za-km-z]{33})$/.exec(path)
    const network = match && Object.hasOwn(networks, match[1]) ? networks[match[1] as NetworkId] : undefined
    if (!match || !network || (network.chain === 'tron') !== match[2].startsWith('T') || (network.chain !== 'tron' && !network.chainId)) return fail(404)
    if (request.method !== 'GET') return fail(405)
    if (!hasHistory(network.id)) return void response.end('{"complete":false,"list":[]}')
    // One history can take a provider many pages: it counts for more than a plain request, takes a slot, and stops when nobody waits for it.
    const client = clientOf(request)
    if (overBudget(client, 20)) { response.setHeader('Retry-After', '60'); return fail(429) }
    const mine = running.get(client) ?? 0
    if (active >= 256 || mine >= 48) return fail(429)
    active++
    running.set(client, mine + 1)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    response.once('close', cancel)
    try {
      const given = await givenPermissions(network.id, match[2], endpoints.get(network.id)![0].href, fetchUpstream, controller.signal)
      if (!response.destroyed) response.end(JSON.stringify(given))
    } finally {
      response.off('close', cancel)
      active--
      const left = (running.get(client) ?? 1) - 1
      if (left > 0) running.set(client, left)
      else running.delete(client)
    }
  }

  return Object.assign(async (request: IncomingMessage, response: ServerResponse, next: () => void) => {
    const path = request.url ?? ''
    const monero = isMoneroPath(path)
    if (!path.startsWith('/api/') && !monero) return next()
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Content-Type', 'application/json; charset=utf-8')
    const fail = (status: number) => {
      response.statusCode = status
      response.end(JSON.stringify({ error: status >= 500 ? 'Chain provider unavailable' : 'RPC request rejected' }))
    }
    if (path === '/api/health' && request.method === 'GET') return response.end('{"ok":true}')
    const origin = request.headers.origin
    if (!extensionOrigins.has(origin ?? '') && (request.headers['sec-fetch-site'] === 'cross-site' ||
      (origin && !['http://' + request.headers.host, 'https://' + request.headers.host].includes(origin)))) return fail(403)
    const client = clientOf(request)
    if (overBudget(client)) {
      response.setHeader('Retry-After', '60')
      return fail(429)
    }
    if (monero) {
      const host = request.headers.host ?? 'localhost'
      const protocol = (request.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'
      let body: Uint8Array<ArrayBuffer> | undefined
      try { body = request.method === 'POST' ? new Uint8Array(await readBody(request, 1024 * 1024)) : undefined } catch { return fail(413) }
      const reply = await moneroProxy(new Request(`${protocol}://${host}${path}`, {
        method: request.method, body, headers: Object.entries(request.headers).flatMap(([key, value]) => typeof value === 'string' && (key === 'origin' || key === 'sec-fetch-site') ? [[key, value]] : []),
      }), endpoints.get('monero-main')![0], fetchUpstream)
      if (response.destroyed) return void reply.body?.cancel()
      response.writeHead(reply.status, Object.fromEntries(reply.headers))
      if (reply.body) Readable.fromWeb(reply.body as never).on('error', () => response.destroy()).pipe(response)
      else response.end()
      return
    }
    // Debug mode's passcode: right or wrong, nothing else. Only the salted hash in the worker secret knows it.
    // A right one gets a signature for that wallet (see signDebugAccess). 5 wrong in a row block that client for 10 minutes.
    if (path === '/api/debug/unlock') {
      if (request.method !== 'POST') return fail(405)
      // The worker passes one scrambled ID per address per day, the same on every instance: blocks are kept by that, so they hold
      // across instances. Elsewhere it's this process's own scramble (kept in memory only).
      const forwarded = trustProxy ? String(request.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : ''
      const locked = forwarded ? clientId(forwarded, 'still/debug-lock/1') : client
      const blocked = () => { response.setHeader('Retry-After', String(debugLockRules.wait / 1000)); fail(429) }
      if (debugBlocked(await debugLock(locked))) return blocked()
      let body: { code?: unknown; vault?: unknown }
      try { body = JSON.parse((await readBody(request, 1024)).toString('utf8')) ?? {} } catch { return fail(400) }
      const { code, vault } = body
      if (typeof code !== 'string' || !code || code.length > 128 || typeof vault !== 'string' || !/^[\da-f]{64}$/.test(vault)) return fail(400)
      const secret = env.STILL_DEBUG_CODE
      const right = await checkDebugCode(secret, code)
      if (right === undefined || !secret) return fail(503)
      // Read again: tries sent at the same moment all count.
      const lock = afterDebugTry(await debugLock(locked), right)
      await saveDebugLock(locked, lock)
      if (!right) { response.statusCode = 401; return void response.end('{"error":"Wrong passcode"}') }
      return void response.end(JSON.stringify({ ok: true, token: signDebugAccess(secret, vault) }))
    }
    if (path.startsWith('/api/market/')) {
      const result = path === '/api/market/picks' ? request.method === 'GET' ? await picks.answer() : { status: 405, body: '{"error":"RPC request rejected"}' }
        : await market(path, request.method)
      if (!response.destroyed) response.writeHead(result.status).end(result.body)
      return
    }
    // WalletConnect project id lives in a worker secret, not in the code.
    if (path === '/api/walletconnect') return request.method === 'GET' ? void response.end(JSON.stringify({ projectId: env.STILL_WALLETCONNECT_PROJECT_ID ?? '' })) : fail(405)
    if (path.startsWith('/api/swap/xmr/')) { const [route, query = ''] = path.split('?'); return void await exolixProxy(route, new URLSearchParams(query), request, response, fail) }
    if (path.startsWith('/api/swap/')) return void await swapProxy(path, request, response, fail)
    if (path.startsWith('/api/permissions/')) return void await permissionList(path, request, response, fail)
    if (path.startsWith('/api/tokens/')) return void await tokenList(path, request, response, fail)
    const match = /^\/api\/rpc\/([a-z\d]+-main)(\/[^?#]*)?(\?[^#]*)?$/.exec(path)
    if (!match || !Object.hasOwn(networks, match[1])) return fail(404)
    const isRest = restChains.has(networks[match[1] as NetworkId].chain)
    if (match[3] && !isRest) return fail(404)
    // One wallet refresh sends a few hundred calls that usually land on the same isolate, 24 at a time.
    const mine = running.get(client) ?? 0
    if (active >= 256 || mine >= 48) return fail(429)

    active++
    running.set(client, mine + 1)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    response.once('close', cancel)
    const deadline = setTimeout(() => {
      controller.abort()
      if (!request.complete) request.destroy()
    }, 11_000)
    try {
      const network = networks[match[1] as NetworkId]
      const [endpoint, ...spares] = endpoints.get(network.id)!.map((url) => new URL(url))
      const suffix = match[2] ?? ''
      const isBitcoin = utxoChains.has(network.chain)
      const isTron = network.chain === 'tron'
      const isKaspa = network.chain === 'kaspa'
      // These providers aren't Esplora, the routes below translate.
      const translated = ['dogecoin', 'bitcoincash', 'dash', 'zcash'].includes(network.chain)
      const isAptos = network.chain === 'aptos'
      const method = request.method
      let body: string | Uint8Array<ArrayBuffer> | undefined
      let upstreamBody: string | Uint8Array<ArrayBuffer> | undefined
      let tonAddress: string | undefined
      let simulating = false
      let sending = isBitcoin && method === 'POST'
      let contentType = isBitcoin ? 'text/plain' : isAptos ? 'application/x.aptos.signed_transaction+bcs' : 'application/json'
      if (isRest) {
        if (method === 'POST') {
          if (Number(request.headers['content-length']) > requestLimit) throw new GatewayError(413)
          body = (await readBody(request)).toString('utf8')
        }
        const route = restRoute(network.chain, suffix + (match[3] ?? ''), method, body as string | undefined)
        if (!route) throw new GatewayError(405)
        const target = new URL(route.path, 'http://localhost')
        for (const url of [endpoint, ...spares]) {
          url.pathname = url.pathname.replace(/\/+$/, '') + target.pathname
          url.search = target.search
        }
        upstreamBody = route.body
        if (route.type) contentType = route.type
        if (network.chain === 'ton' && method === 'GET') {
          if (route.path === '/v2/getMasterchainInfo') return void response.end(tonMasterchainInfo)
          tonAddress = tonWalletAddress(route.path)
          const cached = tonAddress && tonCached(tonAddress)
          if (cached) return void response.end(cached)
        }
      } else if (isBitcoin) {
        if (!(method === 'GET' && bitcoinGet.test(suffix)) && !(method === 'POST' && suffix === '/tx')) throw new GatewayError(405)
        if (!translated) for (const url of [endpoint, ...spares]) url.pathname = url.pathname.replace(/\/+$/, '') + suffix
      } else if (isKaspa) {
        if (!(method === 'GET' && kaspaPath.test(suffix)) && !(method === 'POST' && suffix === '/transactions')) throw new GatewayError(405)
        endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + suffix
      } else if (isTron) {
        if (method !== 'POST' || !tronPaths.has(suffix)) throw new GatewayError(405)
        endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + suffix
      } else if (isAptos) {
        if (!(method === 'GET' && aptosGet.test(suffix)) && !(method === 'POST' && aptosPost.has(suffix))) throw new GatewayError(405)
        endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + suffix
      } else if (method !== 'POST' || suffix) throw new GatewayError(405)
      if (method === 'POST' && !isRest) {
        if (Number(request.headers['content-length']) > requestLimit) throw new GatewayError(413)
        const raw = await readBody(request)
        body = isAptos ? new Uint8Array(raw) : raw.toString('utf8')
        if (typeof body !== 'string') {
          // Signed Aptos transactions are BCS bytes.
          if (!body.length) throw new GatewayError(400)
        } else if (isBitcoin) {
          if (body.length % 2 !== 0 || !hex.test(body)) throw new GatewayError(400)
        } else if (isTron || isKaspa) {
          let payload
          try { payload = JSON.parse(body) } catch { throw new GatewayError(400) }
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new GatewayError(400)
        } else if (network.chain === 'sui') {
          let payload
          try { payload = JSON.parse(body) } catch { throw new GatewayError(400) }
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.query !== 'string' || !suiDocuments.has(payload.query)) throw new GatewayError(400)
          // Sending a signed transaction is the only change the wallet makes.
          const operation = /^\s*(query|mutation)\s+([A-Za-z]+)\b/.exec(payload.query)
          if (!operation || (operation[1] === 'mutation' && operation[2] !== 'executeTransaction')) throw new GatewayError(400)
        } else {
          const custom = customRpcChains.has(network.chain)
          if (custom && !allowCustomRpc(network.chain, body)) throw new GatewayError(400)
          const payload = custom ? JSON.parse(body) as { id?: unknown; method: string } : allowRpc(network.chain === 'xrp' ? xrpMethods : network.chain === 'solana' ? solanaMethods : evmMethods, body)
          sending = !custom && (payload.method === 'eth_sendRawTransaction' || payload.method === 'sendTransaction')
          simulating = !custom && network.chainId !== undefined && payload.method === 'eth_simulateV1'
          // The genesis hash never changes, so answer it here and save a provider call.
          if (payload.method === 'getGenesisHash' && network.genesis) {
            return void response.end(JSON.stringify({ jsonrpc: '2.0', result: network.genesis, id: payload.id ?? null }))
          }
        }
      }
      if (translated) {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
        const text = body as string | undefined
        const reply = await firstAnswer([endpoint, endpoint, ...spares], method === 'POST', signal, (url, limit) =>
          network.chain === 'dash' ? insightRoute(url, suffix, method!, text, fetchUpstream, limit)
            : network.chain === 'zcash' ? blockchairRoute(url, suffix, method!, text, fetchUpstream, limit, env.STILL_BLOCKCHAIR_KEY)
            : url.host === 'api.haskoin.com' ? haskoinRoute(url, suffix, method!, text, fetchUpstream, limit)
              : url.host === 'api.blockchair.com' ? blockchairRoute(url, suffix, method!, text, fetchUpstream, limit, env.STILL_BLOCKCHAIR_KEY)
              : dogecoinRoute(url, suffix, method!, text, fetchUpstream, limit))
        if (response.destroyed) return
        if (reply.type) response.setHeader('Content-Type', reply.type)
        response.statusCode = reply.status
        return void response.end(reply.body)
      }
      // Busy public providers drop, stall or rate limit some calls from shared Cloudflare IPs at random: on to the backups, then once more.
      const simulator = simulating ? simulators[network.chain] : undefined
      let queue = simulator ? [new URL(simulator)] : spares.length ? [endpoint, ...spares, endpoint] : [endpoint, endpoint, endpoint]
      // Where a 400 or 404 is an answer about the address or transaction. A JSON-RPC node says such things in a 200.
      const plain = isRest || isBitcoin || isKaspa || isTron || isAptos
      let upstream: Response | undefined
      let asked = 0
      // For a signed transaction: did a provider look at it, and could one that never said so have sent it?
      let seen = false
      let unsure = false
      while (queue.length) {
        const url = queue.shift()!
        const last = !queue.length
        const limited = upstream?.status === 429
        if (upstream) await upstream.body?.cancel()
        upstream = undefined
        // Keyless providers (TON, Cardano) allow about one call a second per IP, give them a moment.
        if (limited && url === endpoint) await new Promise((done) => setTimeout(done, 600 * asked))
        if (url === endpoint) asked++
        if (controller.signal.aborted) throw new GatewayError(504)
        try {
          upstream = await fetchUpstream(url, {
            method, body: isRest ? upstreamBody : body, redirect: 'error',
            signal: last ? controller.signal : AbortSignal.any([controller.signal, AbortSignal.timeout(2_000)]),
            headers: { ...(body ? { 'Content-Type': contentType } : {}), ...(network.chain === 'ton' && env.STILL_TONCENTER_KEY ? { 'X-API-Key': env.STILL_TONCENTER_KEY } : {}) },
          })
        } catch (error) {
          if (controller.signal.aborted || (last && !tonAddress)) throw error
          seen = unsure = true
          continue
        }
        if (upstream.status !== 429 && !turnedAway.has(upstream.status)) {
          seen = true
          // Also a 408 or 499: its front gave up waiting for a node that may have it.
          if (!upstream.ok) unsure = true
        }
        if (upstream.ok) break
        if (upstream.status < 500 && upstream.status !== 429) {
          if (plain && !turnedAway.has(upstream.status)) break
          queue = queue.filter((next) => next !== url)
        }
      }
      if (tonAddress && (!upstream || upstream.status === 429 || upstream.status >= 500)) {
        // Toncenter busy: ask TonAPI, else the last answer from the past few minutes.
        await upstream?.body?.cancel()
        const second = () => tonapiWallet(tonAddress!, fetchUpstream, controller.signal).catch(() => undefined)
        // Both count by address and share ours with others, so a moment later is often enough.
        const reply = await second() ?? tonCached(tonAddress, true) ?? await new Promise((done) => setTimeout(done, 1_500)).then(second)
        if (!reply) return fail(upstream?.status === 429 ? 429 : 502)
        tonSave(tonAddress, reply)
        return void response.end(reply)
      }
      if (!upstream) throw new GatewayError(502)
      if (sending && isBitcoin && !seen) {
        await upstream.body?.cancel()
        response.statusCode = notSent.status
        return void response.end(notSent.body)
      }
      // An unfunded Stellar account isn't an error, answer null (the app reads it as a zero balance) so browsers don't log a failed request.
      if (network.chain === 'stellar' && upstream.status === 404 && /^\/accounts\/G[A-Z2-7]{55}$/.test(suffix)) {
        await upstream.body?.cancel()
        return void response.end('null')
      }
      if (isRest && (upstream.status === 400 || upstream.status === 404)) response.statusCode = upstream.status
      else if (!upstream.ok) {
        await upstream.body?.cancel()
        return fail(upstream.status === 429 ? 429 : isBitcoin && upstream.status === 404 ? 404 : 502)
      }
      const reader = upstream.body?.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          length += value.length
          if (length > responseLimit) {
            await reader.cancel()
            throw new GatewayError(502)
          }
          chunks.push(value)
        }
      }
      if (isBitcoin && !/\/(?:address|status|utxo|fee-estimates|recommended)(?:\/|$)/.test(suffix)) {
        response.setHeader('Content-Type', 'text/plain; charset=utf-8')
      }
      const reply = Buffer.concat(chunks, length)
      // An earlier node may have taken it before going quiet, so this one's no ("nonce too low") can be about that very transaction.
      if (sending && unsure && !isBitcoin) {
        let error: { message?: unknown } | undefined
        try { error = (JSON.parse(reply.toString('utf8')) as { error?: { message?: unknown } }).error } catch { error = {} }
        if (error && !alreadySent.test(String(error.message))) return fail(502)
      }
      if (tonAddress && response.statusCode === 200) tonSave(tonAddress, reply.toString('utf8'))
      response.end(reply)
    } catch (error) {
      if (!response.destroyed) fail(error instanceof GatewayError ? error.status : controller.signal.aborted ? 504 : (error as { status?: unknown }).status === 429 ? 429 : 502)
    } finally {
      clearTimeout(deadline)
      response.off('close', cancel)
      active--
      const left = (running.get(client) ?? 1) - 1
      if (left > 0) running.set(client, left)
      else running.delete(client)
    }
  }, { refreshPicks: picks.refresh })
}
