import { HDKey } from '@scure/bip32'
import { base58 } from '@scure/base'
import { NETWORK, SigHash, p2pkh, p2wpkh, type Transaction } from '@scure/btc-signer'
import { RawOldTx } from '@scure/btc-signer/script.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import {
  hashMessage, hashTypedData, hexToBytes, isAddressEqual, isHex, keccak256, recoverAddress,
  serializeSignature, serializeTransaction, type Hex, type TransactionSerializable,
} from 'viem'
import type { Session } from '../vault'
import { problems, type Ask, type BitcoinInput, type Driver, type Signature, type TypedData } from './driver'
import { hardwareCoins, hardwarePaths, holdDevice, pathNumbers, type Hardware, type HardwareCoin, type HardwareKind } from './hardware'

/**
 * Signing for hardware wallets. Still builds the transaction as for any wallet, the device shows it on its own screen and
 * signs when the user confirms there. Before each one the device is asked for its address again, so a different device or
 * seed is told apart before anything is signed, and every signature that comes back is checked against that address here.
 */

/** Each device's code loads when a wallet of that kind is used. */
export async function driverFor(kind: HardwareKind): Promise<Driver> {
  const driver = kind === 'ledger' ? (await import('./ledgerDriver')).ledger : kind === 'bitbox' ? (await import('./bitbox')).bitbox : (await import('./trezor')).trezor
  // Every call is marked open while the device waits for its button, so auto-lock doesn't cut it.
  return Object.fromEntries(Object.entries(driver).map(([key, call]) => [key, (...args: unknown[]) => holdDevice(() => (call as (...args: unknown[]) => Promise<unknown>).apply(driver, args))])) as Driver
}

function hardwareOf(session: Session) {
  if (!session.hardware) throw new Error('Still could not open this wallet.')
  return session.hardware
}

const unavailable = () => new Error(problems.unavailable)

const firstKey = (xpub: string) => {
  const key = HDKey.fromExtendedKey(xpub).deriveChild(0).deriveChild(0).publicKey
  if (!key) throw new Error(problems.bad)
  return key
}

/** Adding a wallet: read the public things for one coin. What comes back is checked to be an address of that coin. */
export async function readDevice(kind: HardwareKind, coin: HardwareCoin, account: number, ask?: Ask): Promise<Pick<Hardware, HardwareCoin>> {
  if (!hardwareCoins[kind].includes(coin)) throw unavailable()
  const found = await (await driverFor(kind)).read(coin, account, ask)
  if (coin === 'bitcoin') {
    const bitcoin = found.bitcoin
    if (!bitcoin || !/^[\da-f]{8}$/.test(bitcoin.fingerprint) || p2wpkh(firstKey(bitcoin.xpub), NETWORK).address !== bitcoin.address) throw new Error(problems.bad)
    return { bitcoin }
  }
  if (coin === 'ethereum') {
    if (!found.ethereum || !/^0x[\da-fA-F]{40}$/.test(found.ethereum)) throw new Error(problems.bad)
    return { ethereum: found.ethereum }
  }
  if (!found.solana || base58.decode(found.solana).length !== 32) throw new Error(problems.bad)
  return { solana: found.solana }
}

/** Receive: the device shows the wallet's address on its own screen. */
export async function showOnDevice(hardware: Hardware, coin: HardwareCoin) {
  return (await driverFor(hardware.kind)).show(hardware, coin)
}

/* Ethereum and every EVM network. */

/** Which of the two possible keys made this signature. Neither being the wallet's means the answer is no use. */
async function parity(hash: Hex, signature: Signature, address: Hex) {
  for (const yParity of [0, 1]) {
    const signer = await recoverAddress({ hash, signature: { ...signature, yParity } }).catch(() => undefined)
    if (signer && isAddressEqual(signer, address)) return yParity
  }
  throw new Error(problems.bad)
}

function evm(session: Session) {
  const hardware = hardwareOf(session)
  if (!hardware.ethereum) throw unavailable()
  return { hardware, address: hardware.ethereum as Hex }
}

/** The signed transaction, ready to broadcast. */
export async function signEvmTransaction(session: Session, transaction: TransactionSerializable): Promise<Hex> {
  const { hardware, address } = evm(session)
  const legacy = transaction.type === 'legacy'
  if (!legacy && transaction.type !== 'eip1559') throw new Error(problems.bad)
  const signature = await (await driverFor(hardware.kind)).evmTransaction(hardware, transaction)
  const yParity = await parity(keccak256(serializeTransaction(transaction)), signature, address)
  return serializeTransaction(transaction, legacy ? { ...signature, v: 27n + BigInt(yParity) } : { ...signature, yParity })
}

/** personal_sign. The device shows the text. */
export async function signEvmMessage(session: Session, message: string): Promise<Hex> {
  const { hardware, address } = evm(session)
  const bytes = isHex(message) ? hexToBytes(message) : new TextEncoder().encode(message)
  const signature = await (await driverFor(hardware.kind)).evmMessage(hardware, bytes)
  return serializeSignature({ ...signature, yParity: await parity(hashMessage({ raw: bytes }), signature, address) })
}

/** Typed data (EIP-712). */
export async function signEvmTyped(session: Session, typed: TypedData): Promise<Hex> {
  const { hardware, address } = evm(session)
  const hash = hashTypedData({ domain: typed.domain, types: typed.types, primaryType: typed.primaryType, message: typed.message } as never)
  const signature = await (await driverFor(hardware.kind)).evmTyped(hardware, typed)
  return serializeSignature({ ...signature, yParity: await parity(hash, signature, address) })
}

/* Solana. */

/** The signature over a transaction's message bytes. */
export async function signSolana(session: Session, message: Uint8Array): Promise<Uint8Array> {
  const hardware = hardwareOf(session)
  const address = hardware.solana
  if (!address) throw unavailable()
  const signature = await (await driverFor(hardware.kind)).solana(hardware, message)
  if (signature.length !== 64 || !ed25519.verify(signature, message, base58.decode(address))) throw new Error(problems.bad)
  return signature
}

/* Bitcoin. */

/** Has the device sign every input of a transaction that spends from the wallet's address. The signatures go into `tx`, ready to finalize. */
export async function signBitcoin(session: Session, tx: Transaction, from: string) {
  const hardware = hardwareOf(session)
  const account = hardware.bitcoin
  if (!account) throw unavailable()
  const origin = hardwarePaths.bitcoin(hardware.account)
  const publicKey = firstKey(account.xpub)
  const own = p2wpkh(publicKey, NETWORK)
  if (own.address !== from) throw new Error('This quote belongs to a different wallet.')
  const inputs: BitcoinInput[] = Array.from({ length: tx.inputsLength }, (_, index) => {
    const input = tx.getInput(index)
    const previous = input.nonWitnessUtxo
    const spent = previous?.outputs[input.index ?? -1]
    // The device works out the fee from the previous transactions itself, so each one has to be there and be the one this input names.
    if (!input.txid || input.index === undefined || !previous || !spent || spent.amount === undefined || !spent.script) throw new Error(problems.bad)
    if (!same(spent.script, own.script)) throw new Error('This quote belongs to a different wallet.')
    return {
      txid: input.txid, index: input.index, sequence: input.sequence ?? 0xffffffff, amount: spent.amount, script: spent.script,
      previous: RawOldTx.encode({ version: previous.version, inputs: previous.inputs, outputs: previous.outputs, lockTime: previous.lockTime }),
      publicKey, path: pathNumbers(`m/${origin}/0/0`),
    }
  })
  const outputs = Array.from({ length: tx.outputsLength }, (_, index) => {
    const output = tx.getOutput(index)
    if (output.amount === undefined || !output.script) throw new Error(problems.bad)
    return { amount: output.amount, script: output.script }
  })
  const signatures = await (await driverFor(hardware.kind)).bitcoin(hardware, { version: tx.version, lockTime: tx.lockTime, inputs, outputs })
  if (signatures.length !== inputs.length) throw new Error(problems.bad)
  const script = p2pkh(publicKey, NETWORK).script
  signatures.forEach((signature, index) => {
    const hash = tx.preimageWitnessV0(index, script, SigHash.ALL, inputs[index].amount)
    if (signature[signature.length - 1] !== SigHash.ALL || !secp256k1.verify(signature.subarray(0, -1), hash, publicKey, { prehash: false, format: 'der' })) throw new Error(problems.bad)
    tx.updateInput(index, { partialSig: [[publicKey, signature]] })
  })
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index])
