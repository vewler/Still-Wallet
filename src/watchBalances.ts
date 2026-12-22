import { defaultEndpoint, networks, noAddresses, tokenExplorers, type Network, type NetworkId } from './networks'
import { discoverTokens, userTokenPrices, type Found } from './discover'
import { getBalance, getTokenBalances, type Prices } from './rpc'
import { asToken, showsItself, tokens } from './tokens'
import type { Asset } from './assets'
import { watchHolds, type Watch } from './watch'

export type Holding = Asset & { amount: bigint }
export type WatchedBalance = {
  /** Every coin and token with an amount above zero. */
  holdings: Holding[]
  /** Networks that couldn't be read. What's on them is missing from the holdings. */
  failed: NetworkId[]
  /** None of them could be read. */
  unavailable: boolean
  /** Prices of tokens the app has no price for otherwise, in `currency`. */
  prices: Prices
  currency: string
  at: number
}

/** The networks a watched address is read on. */
export const watchedNetworks = (watch: Watch) => Object.values(networks).filter((network) => network.id.endsWith('-main') && watchHolds(watch, network))

/** Everything a watched address holds. The same public reads a wallet's own balances use, only for this address: no session and no key involved. */
export async function watchedBalance(watch: Watch, rpc: Partial<Record<NetworkId, string>>, currency: string, signal: AbortSignal): Promise<WatchedBalance> {
  const addresses = { ...noAddresses(), [networks[watch.network].chain]: watch.address }
  const list = watchedNetworks(watch)
  const endpoint = (network: Network) => rpc[network.id] ?? defaultEndpoint(network)
  // Public providers drop the odd call, so each network gets one more try before it counts as failed.
  const retry = async <T,>(load: () => Promise<T>) => {
    try { return await load() } catch (error) {
      if (signal.aborted) throw error
      await new Promise((done) => setTimeout(done, 700))
      if (signal.aborted) throw error
      return load()
    }
  }
  // Only the built-in tokens: the ones the open wallet imported are its own business.
  const builtIn = tokens.filter((token) => !token.user)
  const known: Record<string, bigint> = {}
  const [own, held, found] = await Promise.all([
    Promise.allSettled(list.map((network) => retry(() => getBalance(network, endpoint(network), addresses, signal)))),
    Promise.allSettled(list.map((network) => retry(() => getTokenBalances(network, endpoint(network), addresses, builtIn.filter((token) => token.network === network.id), signal)))),
    // Tokens Still doesn't list. Best effort, like for the open wallet.
    Promise.allSettled(list.filter((network) => network.chain === 'solana' || tokenExplorers[network.id]).map((network) => discoverTokens(network, endpoint(network), addresses, signal, known, true))),
  ])
  signal.throwIfAborted()
  const holdings: Holding[] = []
  own.forEach((entry, index) => {
    const { id, chain, symbol, name, decimals, priceId } = list[index]
    if (entry.status === 'fulfilled' && entry.value > 0n) holdings.push({ id, network: id, chain, symbol, name, decimals, priceId, amount: entry.value })
  })
  const amounts: Record<string, bigint> = { ...known }
  for (const entry of held) if (entry.status === 'fulfilled') Object.assign(amounts, entry.value)
  // Only found tokens that pass as real, anyone can drop fakes on any address.
  const real = found.flatMap((entry): Found[] => entry.status === 'fulfilled' ? entry.value : []).filter((entry) => showsItself(entry.token)).map(({ token, amount }) => ({ token: asToken(token), amount }))
  for (const { token, amount } of [...builtIn.map((token) => ({ token, amount: amounts[token.id] ?? 0n })), ...real]) {
    const { id, network, chain, symbol, name, decimals, priceId } = token
    if (amount > 0n) holdings.push({ id, network, chain, symbol, name, decimals, priceId, token, amount })
  }
  const prices = real.length ? (await userTokenPrices(real.map((entry) => entry.token), currency, signal).catch(() => ({ prices: {} }))).prices : {}
  signal.throwIfAborted()
  const failed = list.filter((_, index) => own[index].status === 'rejected' || held[index].status === 'rejected').map((network) => network.id)
  return { holdings, failed, unavailable: failed.length === list.length, prices, currency, at: Date.now() }
}
