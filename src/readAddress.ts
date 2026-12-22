import { addressShapes, networks, type Network } from './networks'
import { base58, shapes, validWatch, type Watch } from './watch'

// Apart from watch.ts: this reaches every chain's address code, which the key worker (it reads saved data too) has no use for.

export type Refusal = 'phrase' | 'key' | 'xpub' | 'monero' | 'shielded'
export type Reading = {
  /** Networks this is a valid address on, each with the address written the way Still keeps it. */
  matches: Watch[]
  /** 64 hex characters: a private key looks exactly like that, so it's never taken without asking. */
  keyLike: boolean
  refused?: Refusal
}

/** Text that is a secret or a whole wallet's public key, by the shapes wallets export them in. */
function secretKind(text: string): Refusal | undefined {
  const words = text.split(/[\s,]+/).filter(Boolean)
  if (words.length >= 11 && words.every((word) => /^(?:\d+[.)]?|[a-z]{3,8})$/i.test(word))) return 'phrase'
  if (new RegExp(`^(?:[xyzYZ]pub|Ltub|Mtub|dgub|drkp)${base58}{100,}$`).test(text)) return 'xpub'
  if (new RegExp(`^(?:[xyzYZ]prv|Ltpv|Mtpv|dgpv)${base58}{100,}$`).test(text)) return 'key'
  // Bitcoin family (WIF), Solana (64 bytes, as text or as a list of numbers), Sui, Aptos, Tezos, Stellar, NEAR, XRP.
  if (new RegExp(`^(?:5${base58}{50}|[KLTQ67X]${base58}{50,51}|${base58}{86,88}|edsk${base58}{50,94}|ed25519:${base58}{43,88}|s${base58}{27,28}|sEd${base58}{28})$`).test(text)) return 'key'
  if (/^suiprivkey1/i.test(text) || /^ed25519-priv-/i.test(text) || /^S[A-D][A-Z2-7]{54}$/.test(text) || /^\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){31,}\s*\]$/.test(text)) return 'key'
}

/** The way Still writes an address, so the same one isn't saved twice and every provider takes it. */
async function canonical(network: Network, text: string) {
  const chain = network.chain
  if (network.chainId !== undefined) return (await import('viem')).getAddress(text)
  if (chain === 'xrp' && text.startsWith('X')) return (await import('ripple-address-codec')).xAddressToClassicAddress(text).classicAddress
  if (chain === 'ton') { const { formatTon, parseTon } = await import('./l1/ton'); return formatTon(parseTon(text), false) }
  if (chain === 'bitcoincash' || chain === 'kaspa') { const prefix = chain === 'kaspa' ? 'kaspa:' : 'bitcoincash:'; const lower = text.toLowerCase(); return lower.startsWith(prefix) ? lower : prefix + lower }
  if (chain === 'stacks') return text.toUpperCase()
  if (['sui', 'aptos', 'near', 'filecoin'].includes(chain) || (chain === 'bitcoin' && /^bc1/i.test(text)) || (chain === 'litecoin' && /^ltc1/i.test(text))) return text.toLowerCase()
  return text
}

/** Works out what was pasted. Runs on this device only: every network's own address check, checksums included. */
export async function readAddress(input: string): Promise<Reading> {
  const text = input.trim()
  const none = { matches: [], keyLike: false }
  if (!text) return none
  const refused = secretKind(text)
  if (refused) return { ...none, refused }
  if (/^(?:zs1|u1|zc)[\da-z]{60,}$/i.test(text)) return { ...none, refused: 'shielded' }
  if (addressShapes.monero!.test(text) && (await import('./monero')).validMoneroAddress(text)) return { ...none, refused: 'monero' }
  const fits = Object.values(networks).filter((network) => shapes[network.chain]?.test(text))
  if (!fits.length) return none
  const { checkRecipient } = await import('./recipient')
  const found = await Promise.all(fits.map((network) => checkRecipient(network, text).then(async (): Promise<Watch> => ({ network: network.id, address: await canonical(network, text) })).catch(() => undefined)))
  return { matches: found.filter((entry): entry is Watch => !!entry && validWatch(entry)), keyLike: /^(?:0x)?[\da-f]{64}$/i.test(text) }
}
