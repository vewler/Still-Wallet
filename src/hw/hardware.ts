import type { Network } from '../networks'

/* A device request open right now (waiting for the user to read and press its button): auto-lock waits for it. */
let devicesOpen = 0
const deviceDone = new Set<() => void>()
export const deviceOpen = () => devicesOpen > 0
/** Runs once no device request is open anymore. Returns a stop. */
export function afterDevice(listener: () => void) {
  deviceDone.add(listener)
  return () => { deviceDone.delete(listener) }
}
export async function holdDevice<T>(task: () => Promise<T>): Promise<T> {
  devicesOpen++
  try { return await task() } finally {
    devicesOpen--
    if (!devicesOpen) for (const listener of [...deviceDone]) { deviceDone.delete(listener); listener() }
  }
}

/**
 * What Still keeps about a hardware wallet: only public things, read from the device once when it's added.
 * The keys stay on the device, which shows and signs every transaction itself.
 */
export type HardwareKind = 'ledger' | 'bitbox' | 'trezor'
export type HardwareCoin = 'bitcoin' | 'ethereum' | 'solana'

export type Hardware = {
  kind: HardwareKind
  /** Account on the device, 0 is the first. */
  account: number
  /** The native SegWit account (m/84'/0'/account'): its extended public key, the seed's fingerprint and the first address. */
  bitcoin?: { xpub: string; fingerprint: string; address: string }
  /** m/44'/60'/account'/0/0, used on every EVM network. */
  ethereum?: string
  /** m/44'/501'/account' on a Ledger, m/44'/501'/account'/0' on a Trezor. */
  solana?: string
}

export const firstHardwareSlot = 200
export const hardwareKinds: HardwareKind[] = ['ledger', 'bitbox', 'trezor']
export const hardwareNames: Record<HardwareKind, string> = { ledger: 'Ledger', bitbox: 'BitBox02', trezor: 'Trezor' }
/** Coins Still can read off each device. The BitBox02 has no Solana. */
export const hardwareCoins: Record<HardwareKind, HardwareCoin[]> = {
  ledger: ['bitcoin', 'ethereum', 'solana'],
  bitbox: ['bitcoin', 'ethereum'],
  trezor: ['bitcoin', 'ethereum', 'solana'],
}

/** Ledger and BitBox02 are reached over WebHID, Trezor over WebUSB. Chrome, Brave, Edge and Opera have both on computers. */
export function hardwareReachable(kind: HardwareKind) {
  return typeof navigator !== 'undefined' && (kind === 'trezor' ? 'usb' in navigator : 'hid' in navigator)
}

/** A hardware wallet holds coins only where an address was read for it. EVM networks all share the Ethereum address. */
export function hardwareHolds(hardware: Hardware, network: Network) {
  if (network.chain === 'bitcoin') return !!hardware.bitcoin
  if (network.chain === 'solana') return !!hardware.solana
  return network.chainId !== undefined && !!hardware.ethereum
}

export const hardwarePaths = {
  bitcoin: (account: number) => `84'/0'/${account}'`,
  ethereum: (account: number) => `m/44'/60'/${account}'/0/0`,
  /** Each maker's own app looks for Solana at a different place, so each device uses its maker's. */
  solana: (account: number, kind: HardwareKind) => kind === 'trezor' ? `m/44'/501'/${account}'/0'` : `m/44'/501'/${account}'`,
}

const hardened = 0x80000000
/** `m/84'/0'/0'` as numbers. */
export function pathNumbers(text: string) {
  return text.split('/').filter((part) => part !== 'm').map((part) => part.endsWith("'") ? (Number(part.slice(0, -1)) | hardened) >>> 0 : Number(part))
}

/** Saved data is read back as untrusted: anything that isn't shaped like a hardware wallet is dropped. */
export function validHardware(value: unknown): value is Hardware {
  const entry = value as Hardware | null
  if (!entry || typeof entry !== 'object' || !hardwareKinds.includes(entry.kind)) return false
  if (!Number.isInteger(entry.account) || entry.account < 0 || entry.account > 99) return false
  const bitcoin = entry.bitcoin
  if (bitcoin !== undefined && (typeof bitcoin !== 'object' || !/^xpub[1-9A-HJ-NP-Za-km-z]{100,110}$/.test(bitcoin.xpub) || !/^[\da-f]{8}$/.test(bitcoin.fingerprint) || !/^bc1q[02-9ac-hj-np-z]{38}$/.test(bitcoin.address))) return false
  if (entry.ethereum !== undefined && !/^0x[\da-fA-F]{40}$/.test(entry.ethereum)) return false
  if (entry.solana !== undefined && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(entry.solana)) return false
  if (entry.solana !== undefined && !hardwareCoins[entry.kind].includes('solana')) return false
  return !!(bitcoin || entry.ethereum || entry.solana)
}
