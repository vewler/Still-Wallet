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
