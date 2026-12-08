import { parseAmount, type Network } from './networks'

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

/** Above this, in the user's currency, a fee gets a red note and a second tap, whatever is being sent. */
export const bigFeeValue = 50
