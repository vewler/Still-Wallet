import { l1Chains, utxoChains, type Network } from './networks'

/**
 * The address check a send runs, without the send and without a network call. Throws the message Send would show.
 * For places that keep or use an address before any send: the address book, debug mode. Each chain's own code does the checking,
 * so an address that passes here is one Send takes, and the other way round.
 */
export async function checkRecipient(network: Network, recipient: string) {
  const to = recipient.trim()
  const chain = network.chain
  if (network.chainId !== undefined) {
    const { getAddress } = await import('viem')
    try {
      const address = getAddress(to)
      if (to !== to.toLowerCase() && to !== address) throw new Error('Checksum mismatch.')
      if (BigInt(address) === 0n) throw new Error('Zero address.')
    } catch { throw new Error('Enter a valid Ethereum-format address with the correct checksum.') }
    return
  }
  if (chain === 'bitcoincash' || chain === 'zcash') return (await import('./forkTransfers')).forkRecipient(network, to)
  if (utxoChains.has(chain)) return (await import('./ledgerTransfers')).utxoRecipient(network, to)
  if (chain === 'xrp') return (await import('./ledgerTransfers')).xrpRecipient(to)
  if (l1Chains.has(chain)) return (await import('./l1/index')).l1Recipient(network, to)
  if (chain === 'sui') return (await import('./sui')).suiRecipient(to)
  if (chain === 'aptos') return (await import('./aptos')).aptosRecipient(to)
  if (chain === 'monero') {
    if (!(await import('./monero')).validMoneroAddress(to)) throw new Error('Enter a valid Monero mainnet address.')
    return
  }
  if (chain === 'solana') {
    const { address } = await import('@solana/kit')
    try { address(to) } catch { throw new Error('Enter a valid Solana address.') }
    return
  }
  if (chain === 'tron') {
    try { (await import('./keys')).tronDecode(to) } catch { throw new Error('Enter a valid Tron address (starts with T).') }
    return
  }
  if (chain === 'kaspa') {
    const text = to.toLowerCase()
    try { (await import('./kaspa')).kaspaScript(text.includes(':') ? text : `kaspa:${text}`) } catch { throw new Error('Enter a valid Kaspa mainnet address (kaspa:…).') }
    return
  }
  throw new Error('Unsupported network.')
}
