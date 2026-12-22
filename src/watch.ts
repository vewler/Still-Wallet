import { addressShapes, networks, type Network, type NetworkId } from './networks'

/**
 * Watched wallets: addresses the user only looks at. Each is one public address and the network it's on, never a key,
 * and none of them is ever the open wallet, so nothing here can send, swap or sign.
 * An Ethereum address counts for every EVM network and Hyperliquid, they share it.
 */
export type Watch = { network: NetworkId; address: string }
export type Watched = Watch & { id: string; name: string }

export const maxWatched = 100

export const base58 = '[1-9A-HJ-NP-Za-km-z]'
const bech32 = '[02-9ac-hj-np-z]'
/** What an address looks like on each network, so only the networks that could fit are checked for real. Monero isn't here: its balance needs a private key. */
export const shapes: Partial<Record<Network['chain'], RegExp>> = {
  ethereum: /^0x[\da-f]{40}$/i,
  bitcoin: addressShapes.bitcoin!, litecoin: addressShapes.litecoin!, dogecoin: addressShapes.dogecoin!,
  solana: addressShapes.solana!, tron: addressShapes.tron!, cardano: addressShapes.cardano!,
  // The longer kind is an X-address, which has the destination tag inside.
  xrp: new RegExp(`^(?:r${base58}{24,34}|X${base58}{46})$`),
  // Other lengths are short forms of the same thing and look like other networks' addresses.
  sui: /^0x[\da-f]{64}$/i, aptos: /^0x[\da-f]{64}$/i,
  // Old style 1… and 3… addresses are left to Bitcoin.
  bitcoincash: /^(?:bitcoincash:)?[qp][02-9ac-hj-np-z]{41}$/i,
  dash: new RegExp(`^[X7]${base58}{33}$`),
  zcash: new RegExp(`^t[13]${base58}{33}$`),
  kaspa: new RegExp(`^(?:kaspa:)?[qp]${bech32}{60,62}$`, 'i'),
  ton: /^(?:[UE][Qf][\w+/-]{46}|(?:-1|0):[\da-f]{64})$/i,
  tezos: new RegExp(`^tz[123]${base58}{33}$`),
  filecoin: /^f(?:[13][a-z2-7]{39,90}|410f[a-z2-7]{39})$/i,
  stacks: /^S[PM][\dA-Z]{38,40}$/i,
  stellar: /^G[A-Z2-7]{55}$/,
  algorand: /^[A-Z2-7]{58}$/,
  multiversx: new RegExp(`^erd1${bech32}{58}$`),
  cosmos: new RegExp(`^cosmos1${bech32}{38}$`), celestia: new RegExp(`^celestia1${bech32}{38}$`), kava: new RegExp(`^kava1${bech32}{38}$`),
  axelar: new RegExp(`^axelar1${bech32}{38}$`), injective: new RegExp(`^inj1${bech32}{38}$`),
  near: /^(?:[\da-f]{64}|(?:[\da-z]+(?:[-_][\da-z]+)*\.)+(?:near|tg))$/i,
}

/** Networks where one address is only one of many in the wallet it belongs to. */
export const oneOfMany = new Set<Network['chain']>(['bitcoin', 'litecoin', 'dogecoin', 'bitcoincash', 'dash', 'zcash', 'kaspa', 'cardano'])

/** Does the watched address have a balance on this network? */
export function watchHolds(watch: Watch, network: Network) {
  return watch.network === 'ethereum-main' ? network.chainId !== undefined || network.chain === 'hypercore' : network.id === watch.network
}

/** Saved data is read back as untrusted: anything that isn't shaped like a watched address is dropped. */
export function validWatch(value: unknown): value is Watch {
  const entry = value as Watch | null
  if (!entry || typeof entry !== 'object' || typeof entry.address !== 'string' || typeof entry.network !== 'string' || !Object.hasOwn(networks, entry.network)) return false
  return !!shapes[networks[entry.network].chain]?.test(entry.address)
}

/** A name for one that wasn't given any: its network, with a number when that's taken. */
export function watchName(network: NetworkId, list: Watched[]) {
  const base = networks[network].name
  const taken = new Set(list.map((entry) => entry.name))
  let name = base
  for (let count = 2; taken.has(name); count++) name = `${base} ${count}`
  return name
}
