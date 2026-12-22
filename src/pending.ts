import { networks, type Chain } from './networks'
import type { ActivityItem } from './storage'

/**
 * Networks whose nodes keep waiting transactions in a pool and take a new one with the same nonce for a higher fee.
 * Left out: Arbitrum keeps the first one it gets whatever the fee, and ZKsync, Cronos, Sei, Hedera and Flow don't promise replacing.
 */
export const replaceChains = new Set<Chain>(['ethereum', 'bnb', 'polygon', 'avalanche', 'base', 'optimism', 'scroll', 'mantle', 'ethereumclassic', 'sonic', 'flare', 'hyperevm'])

/** Sent, and nothing has landed yet. */
export const isWaiting = (item: ActivityItem) => item.status === 'submitted' || item.status === 'unknown'

/** Nothing landed and it still can. A send no node lists any more counts while its signed copy is here: another node may hold it. */
export const isOpen = (item: ActivityItem) => isWaiting(item) || (item.status === 'expired' && !!item.raw && item.nonce !== undefined)

/** A newer send has the same place in line, so replacing this one would push that one out. */
export const placeTaken = (item: ActivityItem, items: ActivityItem[]) => item.nonce !== undefined && items.some((other) => other.hash !== item.hash &&
  other.network === item.network && other.nonce === item.nonce && other.from === item.from && other.created > item.created && other.status !== 'failed')

/** Whether this row can be sped up or cancelled. Known without asking the network. */
export const canReplace = (item: ActivityItem) => isOpen(item) && item.kind !== 'receive' && replaceChains.has(networks[item.network].chain) &&
  ((item.nonce !== undefined && !!item.from) || item.hash.startsWith('debug-'))

/** The versions the network took, oldest first, without the original. */
export const sentTries = (item: ActivityItem) => item.tries?.filter((entry) => !entry.refused || entry.seen) ?? []

/** A cancel went out and could still land. */
export const cancelSent = (item: ActivityItem) => sentTries(item).some((entry) => entry.cancel)

/** The version to show in the explorer: the one that landed, else the newest one sent. */
export const shownHash = (item: ActivityItem) => item.landed ?? (isWaiting(item) ? sentTries(item).at(-1)?.hash : undefined) ?? item.hash

/** What the status word says. */
export function statusLabel(item: ActivityItem) {
  if (item.status === 'submitted' || (item.status === 'unknown' && sentTries(item).length)) return cancelSent(item) ? 'Cancelling' : sentTries(item).length ? 'Speeding up' : 'Pending'
  if (item.replaced && item.status === 'failed') return 'Replaced'
  return { confirmed: 'Confirmed', failed: 'Failed', unknown: 'Unverified', expired: 'Expired', cancelled: 'Cancelled' }[item.status]
}

/** The original went through although a cancel was sent. */
export const lostCancel = (item: ActivityItem) => item.status === 'confirmed' && cancelSent(item)
