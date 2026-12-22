import { formatAmount, parseAmount, type Network } from './networks'

/**
 * Fee numbers come from the node, and a bad node (a custom one set by someone else, or a hacked provider) could answer
 * with one that burns the whole balance. These are the most Still accepts for a plain transfer, in the chain's own coin,
 * far above anything these chains have charged. Chains not listed work the fee out themselves or have their own bounds.
 */
const transferFeeCeiling: Partial<Record<Network['chain'], string>> = {
  sui: '1', aptos: '0.5', filecoin: '1', algorand: '1', stacks: '10', multiversx: '0.05', cardano: '5', monero: '0.05', near: '0.5', ton: '2',
}

export const feeTooHigh = 'The network fee from the RPC is far above normal. Check your network settings and try again.'

/** The ceiling in base units, undefined for chains without one here. */
export function feeCeiling(network: Network) {
  const limit = transferFeeCeiling[network.chain]
  return limit === undefined ? undefined : parseAmount(limit, network.decimals)
}

/** Throws when a fee (base units) is above the chain's ceiling. */
export function checkFee(network: Network, fee: bigint) {
  const limit = feeCeiling(network)
  if (limit !== undefined && fee > limit) throw new Error(feeTooHigh)
}

/** Same check for a finished quote, whose fee is already text like "0.0021". Returns the quote. */
export function checkQuoteFee<T extends { fee: string; network: Network }>(quote: T) {
  const [whole, fraction = ''] = quote.fee.split('.')
  if (/^\d+$/.test(whole) && /^\d*$/.test(fraction)) checkFee(quote.network, BigInt(whole + fraction.slice(0, quote.network.decimals).padEnd(quote.network.decimals, '0')))
  return quote
}

/** Above this many US dollars (worked out in the user's currency), a fee gets a red note and a second tap, whatever is being sent. */
export const bigFeeValue = 50

/** Amount text that asks a transfer for everything it can send: the balance minus the fee and anything the chain keeps back. */
export const sendAll = 'max'

/** What a transfer saw: the balance it can spend from, and how much of that it needs on top of the amount (fee, rent, reserve).
 *  The most it can send is the difference. Quotes carry it, and so do their "not enough" errors. */
export type Room = { balance: bigint; need: bigint }

/** A "not enough" error that also says how much room there was. */
export function shortOf(message: string, room: Room) {
  return Object.assign(new Error(message), { room })
}

export function roomOf(problem: unknown): Room | undefined {
  const room = (problem as { room?: Room } | undefined)?.room
  return room && typeof room.balance === 'bigint' && typeof room.need === 'bigint' ? room : undefined
}

/**
 * Everything the coin's own balance can send, fee and reserve left over. `build` is the normal transfer for an amount (plain text).
 * A first try with half the balance (then all of it) shows the room, the second one sends exactly what's left over after the need.
 * If the need grows with the amount (a few more bytes, a fee that moved), the try after that uses the new need.
 */
export async function sendEverything<T extends { room?: Room }>(balance: bigint, decimals: number, symbol: string, build: (amount: string) => Promise<T>) {
  const text = (value: bigint) => formatAmount(value, decimals)
  const empty = () => new Error(`Insufficient ${symbol} to cover the amount and network fee.`)
  if (balance <= 0n) throw empty()
  let room: Room | undefined
  let first: unknown
  for (const probe of balance > 1n ? [balance / 2n, balance] : [balance]) {
    try { room = (await build(text(probe))).room } catch (problem) {
      room = roomOf(problem)
      if (!room) first ??= problem
    }
    if (room) break
  }
  if (!room) throw first ?? empty()
  for (let attempt = 0; ; attempt++) {
    const value = room.balance - room.need
    if (value <= 0n) throw empty()
    try { return await build(text(value)) } catch (problem) {
      const next = roomOf(problem)
      if (!next || attempt >= 2 || next.balance - next.need >= value) throw problem
      room = next
    }
  }
}

/** The Still server's answer when every provider turned the transaction away unread (`notSent` in server/utxoProviders.ts). */
export const neverSent = (status: number, reply: string) => status === 503 && reply.trim() === '{"error":"Not sent"}'
export const refusedSend = () => Object.assign(new Error('The network refused this transaction. Nothing was sent.'), { refused: true })
