import type { Hex, TransactionSerializable, TypedDataDomain } from 'viem'
import type { Hardware, HardwareCoin } from './hardware'

/** Messages every device shares. The ones that name a device or an app are in that device's file. */
export const problems = {
  unsupported: 'This browser can’t reach USB devices. Use Chrome, Brave or Edge on a computer.',
  busy: 'The device is busy in another tab or app. Close it there and try again.',
  gone: 'The device was unplugged. Plug it in and try again.',
  rejected: 'Rejected on the device.',
  other: 'This is a different device or account than the one this wallet was added with.',
  bad: 'The device sent an answer Still can’t use. Nothing was signed.',
  unavailable: 'This wallet has no address on that network.',
}

export type Signature = { r: Hex; s: Hex }
export type TypedData = { domain: TypedDataDomain; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> }

export type BitcoinInput = {
  txid: Uint8Array
  index: number
  sequence: number
  amount: bigint
  script: Uint8Array
  /** The whole transaction this input spends from, without witness data. */
  previous: Uint8Array
  publicKey: Uint8Array
  path: number[]
}
export type BitcoinOutput = { amount: bigint; script: Uint8Array }
export type BitcoinJob = { version: number; lockTime: number; inputs: BitcoinInput[]; outputs: BitcoinOutput[] }

/** Something shown to the user while the device waits, like a pairing code to compare. */
export type Ask = { pairing?: (code: string) => void }

/**
 * One kind of hardware wallet. Each call opens the device, checks it is the one the wallet was added with (same address
 * or account key) and closes it again. Signatures come back unchecked: src/hw/signer.ts checks every one.
 */
export type Driver = {
  read(coin: HardwareCoin, account: number, ask?: Ask): Promise<Pick<Hardware, HardwareCoin>>
  /** Puts the saved address on the device's screen for the user to compare. */
  show(hardware: Hardware, coin: HardwareCoin): Promise<void>
  evmTransaction(hardware: Hardware, transaction: TransactionSerializable): Promise<Signature>
  evmMessage(hardware: Hardware, bytes: Uint8Array): Promise<Signature>
  evmTyped(hardware: Hardware, typed: TypedData): Promise<Signature>
  solana(hardware: Hardware, message: Uint8Array): Promise<Uint8Array>
  /** One signature per input, DER with the sighash byte at the end. */
  bitcoin(hardware: Hardware, job: BitcoinJob): Promise<Uint8Array[]>
}
