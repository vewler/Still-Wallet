import { encodeFunctionData, erc20Abi, getAddress, parseAbi } from 'viem'
import { addressFor, crossNetworks, formatAmount, networks, parseAmount, type Addresses, type Network, type NetworkId } from './networks'
import { api } from './api'
import { evmClient, quoteEvm, type Prices, type Quote } from './rpc'
import { validCustomSlippage } from './storage'
import { tokenById } from './tokens'

const routerAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)',
  'function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
  'function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)',
])

const deployments = {
  'ethereum-main': { router: getAddress('0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D'), weth: getAddress('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2') },
  'base-main': { router: getAddress('0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24'), weth: getAddress('0x4200000000000000000000000000000000000006') },
}
type SwapNetwork = keyof typeof deployments
export const swapNetworks: SwapNetwork[] = ['ethereum-main', 'base-main']

export const slippageOptions = [0, 50, 100, 200, 300]
const stablecoins = ['USDC', 'USDT', 'DAI']

/** `slippage` is in basis points (100 = 1%); 0 means Auto. */
export async function quoteSwap(network: Network, endpoint: string, owner: string, sellId: string, buyId: string, amount: string, signal: AbortSignal, slippage = 0, prices: Prices = {}) {
  if (!slippageOptions.includes(slippage) && !validCustomSlippage(slippage)) throw new Error('Choose a supported slippage.')
  if (!swapNetworks.includes(network.id as SwapNetwork)) throw new Error('Select Ethereum or Base to swap.')
  const { router, weth } = deployments[network.id as SwapNetwork]
  const sell = sellId === network.id ? undefined : tokenById(sellId)
  const buy = buyId === network.id ? undefined : tokenById(buyId)
  if (sellId === buyId || (sellId !== network.id && sell?.network !== network.id) || (buyId !== network.id && buy?.network !== network.id)) {
    throw new Error('Select two different assets on this network.')
  }
  const from = getAddress(owner)
  const input = parseAmount(amount, sell?.decimals ?? network.decimals)
  const sellAddress = sell ? getAddress(sell.contract) : weth
  const buyAddress = buy ? getAddress(buy.contract) : weth
  const client = await evmClient(network, endpoint, signal)
  const direct = [sellAddress, buyAddress]
  const paths = sell && buy ? [direct, [sellAddress, weth, buyAddress]] : [direct]
  const quotes = await Promise.allSettled(paths.map(async (path) => {
    const amounts = await client.readContract({ address: router, abi: routerAbi, functionName: 'getAmountsOut', args: [input, path] })
    return { path, output: amounts.length === path.length && amounts[0] === input ? amounts.at(-1)! : 0n }
  }))
  const best = quotes.flatMap((quote) => quote.status === 'fulfilled' ? [quote.value] : [])
    .sort((left, right) => left.output > right.output ? -1 : left.output < right.output ? 1 : 0)[0]
  if (!best || best.output <= 0n) throw new Error('No usable Uniswap v2 quote for this pair and amount.')

  const display = formatAmount(input, sell?.decimals ?? network.decimals)
  const outputDecimals = buy?.decimals ?? network.decimals
  // Price impact vs a tiny trade on the same path (spot rate).
  const probe = input / 1_000n || 1n
  const spot = await client.readContract({ address: router, abi: routerAbi, functionName: 'getAmountsOut', args: [probe, best.path] }).then((amounts) => amounts.at(-1) ?? 0n, () => 0n)
  const impact = spot > 0n ? Math.max(0, 1 - Number(best.output * probe * 10_000n / (spot * input)) / 10_000) : undefined
  // The pool itself can be thin or off, so also compare with market prices: how much less this gets than the market rate.
  const sellPrice = prices[sell?.priceId ?? network.priceId]
  const buyPrice = prices[buy?.priceId ?? network.priceId]
  const market = marketGap(Number(formatAmount(input, sell?.decimals ?? network.decimals)), sellPrice, Number(formatAmount(best.output, outputDecimals)), buyPrice)
  // Auto: 0.5% for stable pairs, 1% normally, 2% when impact is 1% or more.
  const chosen = slippage || (sell && buy && stablecoins.includes(sell.symbol) && stablecoins.includes(buy.symbol) ? 50 : (impact ?? 0) >= .01 ? 200 : 100)
  const minimum = (best.output * BigInt(10_000 - chosen) + 9_999n) / 10_000n
  if (sell) {
    const [balance, allowance] = await Promise.all([
      client.readContract({ address: sellAddress, abi: erc20Abi, functionName: 'balanceOf', args: [from] }),
      client.readContract({ address: sellAddress, abi: erc20Abi, functionName: 'allowance', args: [from, router] }),
    ])
    if (balance < input) throw new Error(`Insufficient ${sell.symbol} to cover this swap.`)
    if (allowance < input) {
      const approval = allowance > 0n ? 0n : input
      return quoteEvm(network, client, from, {
        to: sellAddress, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [router, approval] }),
      }, { to: router, value: formatAmount(approval, sell.decimals), asset: sell.id, kind: 'approval' })
    }
  }
  const deadline = BigInt(Math.floor(Date.now() / 1_000) + 120)
  const args = [minimum, best.path, from, deadline] as const
  const data = !sell
    ? encodeFunctionData({ abi: routerAbi, functionName: 'swapExactETHForTokens', args })
    : encodeFunctionData({ abi: routerAbi, functionName: buy ? 'swapExactTokensForTokens' : 'swapExactTokensForETH', args: [input, ...args] })
  return quoteEvm(network, client, from, { to: router, value: sell ? 0n : input, data }, {
    to: router, value: display, asset: sell?.id, kind: 'swap', buy: buyId,
    receive: { amount: formatAmount(best.output, outputDecimals), minimum: formatAmount(minimum, outputDecimals), symbol: buy?.symbol ?? network.symbol, slippage: chosen, auto: !slippage, impact, market, unchecked: market === undefined },
  })
}

const blockchains: Partial<Record<NetworkId, string>> = {
  'bitcoin-main': 'btc', 'ethereum-main': 'eth', 'solana-main': 'sol', 'bnb-main': 'bsc', 'xrp-main': 'xrp', 'base-main': 'base',
  'dogecoin-main': 'doge', 'tron-main': 'tron', 'litecoin-main': 'ltc', 'bitcoincash-main': 'bch', 'zcash-main': 'zec', 'avalanche-main': 'avax', 'polygon-main': 'pol', 'arbitrum-main': 'arb', 'optimism-main': 'op', 'scroll-main': 'scroll',
  'sui-main': 'sui', 'aptos-main': 'aptos', 'cardano-main': 'cardano', 'dash-main': 'dash', 'stellar-main': 'stellar',
}
/** Some chains list the native coin with its on-chain type as the contract. */
const nativeContracts = new Set(['0x2::sui::sui', '0x0000000000000000000000000000000000000000000000000000000000000002::sui::sui', '0x1::aptos_coin::aptoscoin', '0xa'])
type IntentAsset = { assetId: string; blockchain: string; symbol: string; decimals: number; contractAddress?: string }
let intentAssets: Promise<IntentAsset[]> | undefined

async function swapApi<T>(path: string, signal: AbortSignal, body?: unknown): Promise<T> {
  const response = await fetch(api(`/api/swap/${path}`), {
    method: body ? 'POST' : 'GET', signal, cache: 'no-store', credentials: 'omit',
    headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json().catch(() => undefined)
  if (!response.ok) {
    const message = typeof data?.message === 'string' ? data.message : ''
    throw new Error(message && message.length < 160 ? `Swap unavailable: ${message[0].toLowerCase()}${message.slice(1).replace(/\.?$/, '.')}` : 'The swap service could not quote this pair. Try again soon.')
  }
  return data as T
}

/** The asset's network: tokens carry it, a native coin's id is the network id. */
export function assetNetwork(asset: string) {
  return networks[(tokenById(asset)?.network ?? asset) as NetworkId]
}

async function intentAsset(asset: string, signal: AbortSignal) {
  const network = assetNetwork(asset)
  const token = tokenById(asset)
  // Every quote shares this one list, so it loads on its own clock: a quote that gets cancelled must not cancel it for the next one.
  intentAssets ??= swapApi<IntentAsset[]>('tokens', AbortSignal.timeout(20_000)).catch((error) => { intentAssets = undefined; throw error })
  const list = await intentAssets
  signal.throwIfAborted()
  const chain = blockchains[network.id]
  const match = list.filter((item) => item.blockchain === chain && !/deprecated/i.test(item.symbol) &&
    (token ? item.contractAddress?.toLowerCase() === token.contract.toLowerCase() : (!item.contractAddress || nativeContracts.has(item.contractAddress.toLowerCase())) && item.symbol === network.symbol))
    .sort((left, right) => Number(right.assetId.startsWith('nep141:')) - Number(left.assetId.startsWith('nep141:')))[0]
  if (!match || match.decimals !== (token?.decimals ?? network.decimals)) throw new Error(`${token?.symbol ?? network.symbol} on ${network.name} can't be swapped right now.`)
  return match
}

/** Where a swap between networks stands after the deposit. The swap service does that part, so Still asks it. */
export async function swapProgress(depositAddress: string, memo: string | undefined, signal: AbortSignal): Promise<'pending' | 'done' | 'refunded' | 'failed'> {
  const { status } = await swapApi<{ status?: string }>(`status?${new URLSearchParams(memo ? { depositAddress, depositMemo: memo } : { depositAddress })}`, signal)
  return status === 'SUCCESS' ? 'done' : status === 'REFUNDED' ? 'refunded' : status === 'FAILED' ? 'failed' : 'pending'
}

type IntentRequest = { originAsset?: unknown; destinationAsset?: unknown; amount?: unknown; recipient?: unknown; refundTo?: unknown }
type IntentQuote = { quoteRequest?: IntentRequest; quote: { depositAddress?: string; depositMemo?: string; amountOut: string; minAmountOut: string; amountInUsd?: string; amountOutUsd?: string; timeEstimate?: number } }

/** A swap between networks that would pay this much more than the market rate (10%) isn't believed. */
const tooGoodGap = .1

/** How much less than the market rate a swap gets, from Still's own prices. Undefined when a price is missing. */
export function marketGap(sold: number, sellPrice: number | undefined, bought: number, buyPrice: number | undefined) {
  const value = sellPrice ? sold * sellPrice : 0
  return value > 0 && buyPrice && Number.isFinite(bought) ? 1 - bought * buyPrice / value : undefined
}

/** Any-to-any swap through NEAR Intents: send the coins to a one-time deposit address, the swapped coins land in this wallet.
 *  `transfer` builds the normal send to that address, so signing is the same as Send. */
export async function quoteCrossSwap(addresses: Addresses, sellId: string, buyId: string, amount: string, signal: AbortSignal, slippage: number,
  transfer: (network: Network, to: string, amount: string, asset?: string, tag?: string) => Promise<Quote>, prices: Prices = {}) {
  if (!slippageOptions.includes(slippage) && !validCustomSlippage(slippage)) throw new Error('Choose a supported slippage.')
  if (sellId === buyId) throw new Error('Pick two different coins.')
  const sellNetwork = assetNetwork(sellId)
  const buyNetwork = assetNetwork(buyId)
  if (!crossNetworks.includes(sellNetwork?.id) || !crossNetworks.includes(buyNetwork?.id)) throw new Error('Pick coins on a supported network.')
  const sell = tokenById(sellId)
  const buy = tokenById(buyId)
  const input = parseAmount(amount, sell?.decimals ?? sellNetwork.decimals)
  const refundTo = addressFor(sellNetwork, addresses)
  const recipient = addressFor(buyNetwork, addresses)
  // A hardware wallet has addresses only where its device was read. Coins must never be routed to nowhere.
  if (!refundTo || !recipient) throw new Error('This wallet has no address on that network.')
  const [origin, destination] = await Promise.all([intentAsset(sellId, signal), intentAsset(buyId, signal)])
  const chosen = slippage || (sell && buy && stablecoins.includes(sell.symbol) && stablecoins.includes(buy.symbol) ? 50 : 100)
  const asked = { originAsset: origin.assetId, destinationAsset: destination.assetId, amount: input.toString(), recipient, refundTo }
  const reply = await swapApi<IntentQuote>('quote', signal, {
    dry: false, swapType: 'EXACT_INPUT', slippageTolerance: chosen,
    originAsset: asked.originAsset, depositType: 'ORIGIN_CHAIN', ...sellNetwork.chain === 'stellar' ? { depositMode: 'MEMO' } : {}, destinationAsset: asked.destinationAsset, amount: asked.amount,
    refundTo, refundType: 'ORIGIN_CHAIN',
    recipient, recipientType: 'DESTINATION_CHAIN',
    deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
  })
  const quote = reply?.quote
  const wrong = () => new Error('The swap service’s answer doesn’t match what was asked. Nothing was sent. Try again.')
  if (!quote || typeof quote !== 'object') throw wrong()
  if (!quote.depositAddress || typeof quote.depositAddress !== 'string') throw new Error('The swap service did not return a deposit address. Try again.')
  if (quote.depositMemo && sellNetwork.chain !== 'xrp' && !sellNetwork.memo) throw new Error('This swap needs a memo Still can’t send yet.')
  // The service says what it understood: it has to be this wallet as receiver and for refunds, and the same coins and amount.
  // Compared without case and without a "bitcoincash:" style prefix, which services write either way.
  const plain = (value: unknown) => String(value).toLowerCase().replace(/^[a-z]+:(?=[a-z0-9]+$)/, '')
  // An answer that leaves the request out, or any part of it, is refused too: the service always sends it back, so one without it didn't come from there as is.
  const sameRequest = (request?: IntentRequest) => !!request && typeof request === 'object' && !Array.isArray(request) && (Object.keys(asked) as (keyof typeof asked)[]).every((key) =>
    typeof request[key] === 'string' && (key === 'recipient' || key === 'refundTo' ? plain(request[key]) === plain(asked[key]) : request[key] === asked[key]))
  if (!sameRequest(reply.quoteRequest)) throw wrong()
  // The amounts have to be whole numbers that make sense. How far the floor sits under the estimate is shown and checked on the review.
  if (typeof quote.amountOut !== 'string' || typeof quote.minAmountOut !== 'string' || !/^\d{1,60}$/.test(quote.amountOut) || !/^\d{1,60}$/.test(quote.minAmountOut)) throw wrong()
  const amountOut = BigInt(quote.amountOut)
  const minAmountOut = BigInt(quote.minAmountOut)
  if (amountOut <= 0n || minAmountOut <= 0n || minAmountOut > amountOut) throw wrong()
  const depositAddress = quote.depositAddress
  const base = await transfer(sellNetwork, depositAddress, formatAmount(input, sell?.decimals ?? sellNetwork.decimals), sell?.id, quote.depositMemo)
  const outputDecimals = buy?.decimals ?? buyNetwork.decimals
  const usdIn = Number(quote.amountInUsd)
  const usdOut = Number(quote.amountOutUsd)
  const impact = usdIn > 0 && usdOut > 0 ? Math.max(0, 1 - usdOut / usdIn) : undefined
  // The service's own dollar figures can't vouch for its rate. Still's prices can: same red note and second tap as on Uniswap swaps.
  const market = marketGap(Number(formatAmount(input, sell?.decimals ?? sellNetwork.decimals)), prices[sell?.priceId ?? sellNetwork.priceId],
    Number(formatAmount(amountOut, outputDecimals)), prices[buy?.priceId ?? buyNetwork.priceId])
  // An answer that promises a lot more than the market pays is as odd as one that pays a lot less: the review says the rate can't be checked and asks for a second tap.
  const tooGood = market !== undefined && market <= -tooGoodGap
  return {
    ...base, kind: 'swap' as const, buy: buyId, via: 'NEAR Intents deposit', eta: quote.timeEstimate, deposit: { memo: quote.depositMemo },
    receive: { amount: formatAmount(amountOut, outputDecimals), minimum: formatAmount(minAmountOut, outputDecimals), symbol: buy?.symbol ?? buyNetwork.symbol, network: buyNetwork.name, slippage: chosen, auto: !slippage, impact, market: tooGood ? undefined : market, unchecked: market === undefined || tooGood },
    sign: async (session: Parameters<Quote['sign']>[0]) => {
      const signed = await base.sign(session)
      return {
        ...signed,
        broadcast: async () => {
          await signed.broadcast()
          // Speeds up pickup. The deposit is found without it, so failures don't matter.
          void swapApi('submit', AbortSignal.timeout(15_000), { txHash: signed.hash, depositAddress }).catch(() => undefined)
        },
      }
    },
  } satisfies Quote
}

/** Swaps with Monero: NEAR Intents can't route XMR, so these go through Exolix, which may pause a swap and ask for ID or where the funds came from.
 *  Same shape as a swap between networks: send the coins to a one-time deposit address, the swapped coins land in this wallet. */
export const moneroSwapNetwork: NetworkId = 'monero-main'
const moneroTokens = new Set(['USDT', 'USDC'])

/** A positive amount Exolix sent as a number or as plain decimal text. */
function swapNumber(value: unknown) {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN
  return Number.isFinite(number) && number > 0 && number <= 1e15 ? number : undefined
}

/** The same as a plain decimal, cut to the coin's decimals. An amount too small to show isn't one. */
function swapAmount(value: unknown, decimals: number) {
  const number = swapNumber(value)
  if (number === undefined) return undefined
  const text = number.toFixed(Math.min(decimals, 12)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  return Number(text) > 0 ? text : undefined
}

type Transfer = (network: Network, to: string, amount: string, asset?: string, tag?: string) => Promise<Quote>

/** Exolix's code for each coin and the network it lists it under. Which chain an EVM name means is checked below by Exolix's explorer for it.
 *  Stellar waits: a memo of digits goes out as a number memo, and Exolix may match text. */
const exolixNatives: Partial<Record<NetworkId, [coin: string, network: string]>> = {
  'monero-main': ['XMR', 'XMR'], 'bitcoin-main': ['BTC', 'BTC'], 'litecoin-main': ['LTC', 'LTC'], 'dogecoin-main': ['DOGE', 'DOGE'],
  'bitcoincash-main': ['BCH', 'BCH'], 'zcash-main': ['ZEC', 'ZEC'], 'dash-main': ['DASH', 'DASH'], 'xrp-main': ['XRP', 'XRP'],
  'solana-main': ['SOL', 'SOL'], 'tron-main': ['TRX', 'TRX'], 'cardano-main': ['ADA', 'ADA'], 'sui-main': ['SUI', 'SUI'],
  'ethereum-main': ['ETH', 'ETH'], 'arbitrum-main': ['ETH', 'ARBITRUM'], 'optimism-main': ['ETH', 'OPTIMISM'], 'base-main': ['ETH', 'BASE'],
  'scroll-main': ['ETH', 'SCROLL'], 'bnb-main': ['BNB', 'BSC'], 'polygon-main': ['POL', 'MATIC'], 'avalanche-main': ['AVAX', 'AVAXC'],
}
const exolixTokenNetworks: Partial<Record<NetworkId, string>> = {
  'ethereum-main': 'ETH', 'bnb-main': 'BSC', 'tron-main': 'TRX', 'solana-main': 'SOL', 'arbitrum-main': 'ARBITRUM', 'optimism-main': 'OPTIMISM',
  'base-main': 'BASE', 'polygon-main': 'MATIC', 'avalanche-main': 'AVAXC',
}
// The explorer Exolix links for each EVM network. A name that pointed at another chain would show another explorer.
const exolixExplorers: Record<string, string> = {
  ETH: 'etherscan.io', BSC: 'bscscan.com', ARBITRUM: 'arbiscan.io', OPTIMISM: 'optimistic.etherscan.io', BASE: 'basescan.org', SCROLL: 'scrollscan.com', MATIC: 'polygonscan.com', AVAXC: 'subnets.avax.network',
}
type ExolixNetwork = { network?: unknown; memoNeeded?: unknown; contract?: unknown; precision?: unknown; blockExplorer?: unknown }
const exolixLists = new Map<string, Promise<ExolixNetwork[]>>()

async function exolixCoin(asset: string, signal: AbortSignal) {
  const network = assetNetwork(asset)
  const token = tokenById(asset)
  const symbol = token?.symbol ?? network?.symbol ?? asset
  const wanted = token ? moneroTokens.has(token.symbol) && exolixTokenNetworks[token.network as NetworkId] ? [token.symbol, exolixTokenNetworks[token.network as NetworkId]!] as const : undefined : exolixNatives[asset as NetworkId]
  if (!wanted || !network) throw new Error(`${symbol} can't be swapped with Monero. Try a main coin, USDT or USDC.`)
  const [coin, name] = wanted
  if (!exolixLists.has(coin)) exolixLists.set(coin, swapApi<ExolixNetwork[]>(`xmr/exolix/networks?${new URLSearchParams({ coin })}`, AbortSignal.timeout(25_000)).catch((error) => { exolixLists.delete(coin); throw error }))
  const list = await exolixLists.get(coin)!
  signal.throwIfAborted()
  const entry = Array.isArray(list) ? list.find((item) => item?.network === name) : undefined
  // An empty list (or one without this network) isn't kept: the next try asks again.
  if (!entry) exolixLists.delete(coin)
  // Exolix names the contract it takes on each network. It has to be the coin Still holds, not a bridged or wrapped copy.
  const contract = typeof entry?.contract === 'string' ? entry.contract : ''
  const evm = network.chainId !== undefined
  const same = token ? evm ? contract.toLowerCase() === token.contract.toLowerCase() : contract === token.contract
    : !evm || /^0x(?:e{40}|0{40}|0{36}1010)$/i.test(contract)
  const explorer = (() => { try { return new URL(String(entry?.blockExplorer)).hostname } catch { return '' } })()
  if (!entry || !same || (evm && explorer !== exolixExplorers[name])) throw new Error(`${symbol} on ${network.name} can't be swapped with Monero right now.`)
  // Exolix keeps this many decimals of an amount. More than that and the swap is for a different amount than the one sent.
  const precision = typeof entry.precision === 'number' && Number.isInteger(entry.precision) && entry.precision >= 0 ? Math.min(entry.precision, 8) : 8
  return { coin, network: name, memo: entry.memoNeeded === true, precision }
}

type ExolixRate = { fromAmount?: unknown; toAmount?: unknown; minAmount?: unknown; maxAmount?: unknown; message?: unknown }
type ExolixTrade = { id?: unknown; amount?: unknown; amountTo?: unknown; coinFrom?: { coinCode?: unknown; network?: unknown }; coinTo?: { coinCode?: unknown; network?: unknown }; rateType?: unknown; status?: unknown
  depositAddress?: unknown; depositExtraId?: unknown; withdrawalAddress?: unknown; withdrawalExtraId?: unknown; refundAddress?: unknown; refundExtraId?: unknown }

/** Any coin to Monero or Monero to any coin through Exolix, at a fixed rate: what the review shows is what arrives, or the coins come back.
 *  `transfer` builds the normal send to the deposit address. */
export async function quoteMoneroSwap(addresses: Addresses, sellId: string, buyId: string, amount: string, signal: AbortSignal, transfer: Transfer, prices: Prices = {}) {
  if (sellId === buyId) throw new Error('Pick two different coins.')
  if (sellId !== moneroSwapNetwork && buyId !== moneroSwapNetwork) throw new Error('Pick Monero on one side.')
  const sellNetwork = assetNetwork(sellId)
  const buyNetwork = assetNetwork(buyId)
  if (!sellNetwork || !buyNetwork) throw new Error('Pick coins on a supported network.')
  const sell = tokenById(sellId)
  const buy = tokenById(buyId)
  const sellDecimals = sell?.decimals ?? sellNetwork.decimals
  const buyDecimals = buy?.decimals ?? buyNetwork.decimals
  const input = formatAmount(parseAmount(amount, sellDecimals), sellDecimals)
  const [from, to] = await Promise.all([exolixCoin(sellId, signal), exolixCoin(buyId, signal)])
  const sellSymbol = sell?.symbol ?? sellNetwork.symbol
  // Cut to the decimals Exolix keeps, so the swap is for exactly what's sent. What's cut off stays in the wallet.
  const [whole, fraction = ''] = input.split('.')
  const sent = `${whole}.${fraction.slice(0, Math.min(from.precision, sellDecimals))}`.replace(/\.?0*$/, '') || '0'
  if (Number(sent) <= 0) throw new Error(`Swap at least ${swapAmount(10 ** -from.precision, sellDecimals)} ${sellSymbol} with Monero.`)
  const pair = { coinFrom: from.coin, networkFrom: from.network, coinTo: to.coin, networkTo: to.network, amount: sent, rateType: 'fixed' }
  const wrong = () => new Error('The swap service’s answer doesn’t match what was asked. Nothing was sent. Try again.')
  const sameAmount = (value: unknown) => swapNumber(value) === Number(sent)
  const rate = await swapApi<ExolixRate>(`xmr/exolix/rate?${new URLSearchParams(pair)}`, signal)
  if (!rate || typeof rate !== 'object') throw wrong()
  const minimum = swapNumber(rate.minAmount)
  const maximum = swapNumber(rate.maxAmount)
  if (minimum !== undefined && Number(sent) < minimum) throw new Error(`Swap at least ${swapAmount(minimum, sellDecimals) ?? minimum} ${sellSymbol} with Monero.`)
  if (maximum !== undefined && Number(sent) > maximum) throw new Error(`Swap at most ${swapAmount(maximum, sellDecimals) ?? maximum} ${sellSymbol} with Monero.`)
  if (swapAmount(rate.toAmount, buyDecimals) === undefined) throw new Error(`${sellSymbol} on ${sellNetwork.name} can't be swapped with Monero right now.`)
  if (!sameAmount(rate.fromAmount)) throw wrong()
  const recipient = addressFor(buyNetwork, addresses)
  const refund = addressFor(sellNetwork, addresses)
  const trade = await swapApi<ExolixTrade>(`xmr/exolix/trade?${new URLSearchParams({ ...pair, withdrawalAddress: recipient, refundAddress: refund })}`, signal)
  if (!trade || typeof trade !== 'object') throw wrong()
  // It has to swap these coins on these networks, this amount, at the fixed rate, pay this wallet, refund this wallet, and still wait for the coins.
  const plain = (value: unknown) => String(value).toLowerCase().replace(/^[a-z]+:(?=[a-z0-9]+$)/, '')
  const empty = (value: unknown) => value === undefined || value === null || value === ''
  if (trade.coinFrom?.coinCode !== from.coin || trade.coinFrom.network !== from.network || trade.coinTo?.coinCode !== to.coin || trade.coinTo.network !== to.network) throw wrong()
  if (!sameAmount(trade.amount) || trade.rateType !== 'fixed' || trade.status !== 'wait') throw wrong()
  if (typeof trade.withdrawalAddress !== 'string' || plain(trade.withdrawalAddress) !== plain(recipient) || !empty(trade.withdrawalExtraId)) throw wrong()
  if (typeof trade.refundAddress !== 'string' || plain(trade.refundAddress) !== plain(refund) || !empty(trade.refundExtraId)) throw wrong()
  if (typeof trade.id !== 'string' || !/^[A-Za-z\d]{5,40}$/.test(trade.id)) throw wrong()
  const receive = swapAmount(trade.amountTo, buyDecimals)
  if (receive === undefined) throw wrong()
  const depositAddress = trade.depositAddress
  if (typeof depositAddress !== 'string' || !/^[\w:.-]{20,200}$/.test(depositAddress)) throw new Error('The swap service did not return a deposit address. Try again.')
  if (Object.values(addresses).some((own) => typeof own === 'string' && plain(own) === plain(depositAddress))) throw wrong()
  // The memo (XRP destination tag, Stellar memo) decides whose deposit it is. Exolix says when a coin needs one: without it the coins are lost.
  const given = trade.depositExtraId
  const memoText = typeof given === 'number' && Number.isSafeInteger(given) && given >= 0 ? String(given) : empty(given) ? '' : given
  if (typeof memoText !== 'string' || (!/^[\w-]{0,100}$/.test(memoText.trim()))) throw wrong()
  const memo = memoText.trim() || undefined
  // XRP and Stellar deposits at an exchange are told apart by the tag alone. None, and nothing is sent, whatever the list says.
  if ((from.memo || sellNetwork.chain === 'xrp' || sellNetwork.chain === 'stellar') && !memo) throw wrong()
  if (memo && sellNetwork.chain !== 'xrp' && !sellNetwork.memo) throw new Error('This swap needs a memo Still can’t send yet.')
  const base = await transfer(sellNetwork, depositAddress, sent, sell?.id, memo)
  const market = marketGap(Number(sent), prices[sell?.priceId ?? sellNetwork.priceId], Number(receive), prices[buy?.priceId ?? buyNetwork.priceId])
  const tooGood = market !== undefined && market <= -tooGoodGap
  return {
    ...base, kind: 'swap' as const, buy: buyId, via: 'Exolix deposit', deposit: { memo, trade: trade.id },
    receive: { amount: receive, minimum: receive, symbol: buy?.symbol ?? buyNetwork.symbol, network: buyNetwork.name, exchange: 'Exolix', floating: false, market: tooGood ? undefined : market, unchecked: market === undefined || tooGood },
  } satisfies Quote
}

/** Where a swap with Monero stands after the deposit, from Exolix. */
export async function moneroSwapProgress(trade: string, signal: AbortSignal): Promise<'pending' | 'done' | 'refunded' | 'failed'> {
  const { status } = await swapApi<{ status?: string }>(`xmr/exolix/status?${new URLSearchParams({ id: trade })}`, signal)
  // overdue: no coins came within the fixed rate's hour. refund means the refund is on its way, still pending.
  return status === 'success' ? 'done' : status === 'refunded' ? 'refunded' : status === 'overdue' ? 'failed' : 'pending'
}
