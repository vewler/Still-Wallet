import { activeNetworks, type Chain, type Environment, type NetworkId } from './networks'
import { tokensFor, type Token } from './tokens'

/** One asset row: a native coin or a token. */
export type Asset = {
  /** The network id for native coins, `${network}:${symbol}` for tokens. */
  id: string
  network: NetworkId
  chain: Chain
  symbol: string
  name: string
  decimals: number
  priceId: string
  token?: Token
}

export function allAssets(environment: Environment): Asset[] {
  const natives = activeNetworks(environment).map((network): Asset => ({
    id: network.id, network: network.id, chain: network.chain, symbol: network.symbol, name: network.name, decimals: network.decimals, priceId: network.priceId,
  }))
  const tokens = tokensFor(environment).map((token): Asset => ({
    id: token.id, network: token.network, chain: token.chain, symbol: token.symbol, name: token.name, decimals: token.decimals, priceId: token.priceId, token,
  }))
  return [...natives, ...tokens]
}

/** Default coins for new wallets. The rest are in Manage. */
export const defaultShown = ['bitcoin-main', 'ethereum-main', 'solana-main', 'litecoin-main', 'bnb-main']

/** Manage tokens shows only these (plus the user's own tokens) until you search. Most used first. */
export const popularAssets = [
  'bitcoin-main', 'ethereum-main', 'solana-main', 'xrp-main', 'bnb-main',
  'ethereum-main:USDT', 'ethereum-main:USDC', 'tron-main:USDT', 'solana-main:USDC',
  'dogecoin-main', 'tron-main', 'cardano-main', 'hyperevm-main', 'litecoin-main', 'avalanche-main', 'sui-main', 'ton-main',
  'monero-main', 'ethereum-main:LINK', 'bitcoincash-main', 'zcash-main', 'polygon-main', 'base-main', 'arbitrum-main',
  'ethereum-main:SHIB', 'ethereum-main:PEPE', 'solana-main:BONK', 'solana-main:WIF', 'solana-main:TRUMP', 'ethereum-main:UNI',
]

/** Priority coins: the first 8 of the landing Works with strip, then Tether and Tron. Pickers show only these until you search. */
export const priorityAssets = ['bitcoin-main', 'ethereum-main', 'solana-main', 'litecoin-main', 'ethereum-main:USDC', 'monero-main', 'xrp-main', 'bnb-main', 'ethereum-main:USDT', 'tron-main']
/** The priority coins that are networks, for network lists (the first 8 only). */
export const priorityNetworks = priorityAssets.slice(0, 8).filter((id) => !id.includes(':')) as NetworkId[]

export type AssetLayout = { order: string[]; shown: string[] }
export const defaultLayout: AssetLayout = { order: defaultShown, shown: defaultShown }

/** Saved order first, then new assets, each marked shown or hidden. */
export function arrangeAssets(environment: Environment, layout: AssetLayout) {
  return arrangeList(allAssets(environment), layout)
}

/** Sort by a saved layout (Home, Charts). */
export function arrangeList(all: Asset[], layout: AssetLayout) {
  // Looked up by map: this runs on every Home render over a few hundred assets.
  const saved = new Map<string, number>()
  layout.order.forEach((id, index) => { if (!saved.has(id)) saved.set(id, index) })
  const listed = new Map<string, number>()
  all.forEach((asset, index) => { if (!listed.has(asset.id)) listed.set(asset.id, 1000 + index) })
  const rank = (id: string) => saved.get(id) ?? listed.get(id)!
  const shown = new Set(layout.shown)
  return [...all].sort((a, b) => rank(a.id) - rank(b.id)).map((asset) => ({ asset, shown: shown.has(asset.id) }))
}
