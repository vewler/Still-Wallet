import { Transaction } from '@scure/btc-signer'
import { base64 } from '@scure/base'
import { bytesToHex, getTypesForEIP712Domain, hexToBytes, isAddressEqual, numberToBytes, type Hex } from 'viem'
import * as api from 'bitbox-api/bitbox_api_bg.js'
import wasmUrl from 'bitbox-api/bitbox_api_bg.wasm?url'
import * as usb from './bitboxHid'
import { problems, type Ask, type Driver, type Signature } from './driver'
import { hardwarePaths, type Hardware } from './hardware'

/**
 * BitBox02, through the maker's own library (Rust built to WebAssembly, loaded only when a BitBox02 is used). The device
 * asks for its password and shows every address and transaction itself. Bitcoin and Ethereum, the BitBox02 has no Solana.
 */

type Box = api.PairedBitBox

export const bitboxMessages = {
  pair: 'This browser isn’t paired with your BitBox02 anymore. Open Add wallet, pick BitBox02 and tap a coin to pair it again.',
  bitcoinOnly: 'This is a Bitcoin-only BitBox02. It has no Ethereum.',
  update: 'Update your BitBox02 in BitBoxApp and try again.',
  failed: 'Your BitBox02 answered with an error. Unlock it and try again.',
}

let ready: Promise<void> | undefined
/** Starts the library. Safe to call early, so a later tap still counts as a tap when the browser's device list opens. */
export function prepare() {
  return ready ??= (async () => {
    const bytes = await (await fetch(wasmUrl)).arrayBuffer()
    const { instance } = await WebAssembly.instantiate(bytes, { './bitbox_api_bg.js': api, './webhid.js': usb } as unknown as WebAssembly.Imports)
    api.__wbg_set_wasm(instance.exports)
  })().catch((problem: unknown) => { ready = undefined; throw problem })
}

function translate(problem: unknown) {
  if (problem instanceof Error && Object.values({ ...problems, ...bitboxMessages }).includes(problem.message)) return problem
  const { code, message } = (problem ?? {}) as { code?: string; message?: string }
  if (code === 'could-not-open' || usb.failure.message) return new Error(usb.failure.message || problems.busy)
  if (code === 'user-abort' || code === 'bitbox-user-abort' || code === 'pairing-rejected') return new Error(problems.rejected)
  if (code === 'communication' || code === 'noise' || code === 'noise-encrypt' || code === 'noise-decrypt') return new Error(problems.gone)
  if (code === 'version' || /firmware version/.test(message ?? '')) return new Error(bitboxMessages.update)
  return new Error(bitboxMessages.failed)
}

let line: Promise<unknown> = Promise.resolve()

/** Runs `task` with the BitBox02 unlocked and its encrypted channel up, one task at a time, and closes it after. */
function withBitBox<T>(task: (box: Box) => Promise<T>, ask?: Ask): Promise<T> {
  const run = line.then(() => connect(task, ask), () => connect(task, ask))
  line = run.catch(() => undefined)
  return run
}

async function connect<T>(task: (box: Box) => Promise<T>, ask?: Ask): Promise<T> {
  if (!usb.hasWebHID()) throw new Error(problems.unsupported)
  try {
    await prepare()
    // Pulled out mid-way, the library would wait for the device forever and the sheet with it.
    return await Promise.race([usb.whenUnplugged(), (async () => {
      const pairing = await (await api.bitbox02ConnectWebHID(undefined)).unlockAndPair()
      // The first time, both screens show a code. The user compares them and confirms on the device.
      const code = pairing.getPairingCode()
      if (code) {
        if (!ask?.pairing) throw new Error(bitboxMessages.pair)
        ask.pairing(code)
      }
      return await task(await pairing.waitConfirm())
    })()])
  } catch (problem) {
    throw translate(problem)
  } finally {
    await usb.release()
  }
}

const bitcoinAccount = (account: number) => `m/${hardwarePaths.bitcoin(account)}`
const p2wpkh = { simpleType: 'p2wpkh' } as const

/** Numbers the way the device wants them: big-endian, nothing for zero. */
const amount = (value: bigint | number | undefined) => !value ? new Uint8Array() : numberToBytes(BigInt(value))

function signature(value: { r: Uint8Array; s: Uint8Array }): Signature {
  if (value.r.length !== 32 || value.s.length !== 32) throw new Error(problems.bad)
  return { r: bytesToHex(value.r), s: bytesToHex(value.s) }
}

/** Opens the device and checks its Ethereum address is the saved one. */
function withEthereum<T>(hardware: Hardware, task: (box: Box, path: string) => Promise<T>, show = false) {
  const saved = hardware.ethereum as Hex | undefined
  if (!saved) throw new Error(problems.unavailable)
  const path = hardwarePaths.ethereum(hardware.account)
  return withBitBox(async (box) => {
    if (!box.ethSupported()) throw new Error(bitboxMessages.bitcoinOnly)
    if (!isAddressEqual(await box.ethAddress(1n, path, show) as Hex, saved)) throw new Error(problems.other)
    return task(box, path)
  })
}

export const bitbox: Driver = {
  read(coin, account, ask) {
    return withBitBox(async (box) => {
      if (coin === 'ethereum') {
        if (!box.ethSupported()) throw new Error(bitboxMessages.bitcoinOnly)
        return { ethereum: await box.ethAddress(1n, hardwarePaths.ethereum(account), false) }
      }
      if (coin !== 'bitcoin') throw new Error(problems.unavailable)
      const origin = bitcoinAccount(account)
      const fingerprint = await box.rootFingerprint()
      const xpub = await box.btcXpub('btc', origin, 'xpub', false)
      const address = await box.btcAddress('btc', `${origin}/0/0`, p2wpkh, false)
      return { bitcoin: { xpub, fingerprint, address } }
    }, ask)
  },

  async show(hardware, coin) {
    if (coin === 'ethereum') return withEthereum(hardware, async () => {}, true)
    const saved = hardware.bitcoin
    if (coin !== 'bitcoin' || !saved) throw new Error(problems.unavailable)
    const origin = bitcoinAccount(hardware.account)
    return withBitBox(async (box) => {
      if (await box.rootFingerprint() !== saved.fingerprint) throw new Error(problems.other)
      if (await box.btcAddress('btc', `${origin}/0/0`, p2wpkh, true) !== saved.address) throw new Error(problems.other)
    })
  },

  evmTransaction(hardware, transaction) {
    const { to, chainId } = transaction
    // The device signs transfers and contract calls, not the making of a new contract.
    if (!to || !chainId) throw new Error(problems.bad)
    const shared = { nonce: amount(transaction.nonce), gasLimit: amount(transaction.gas), recipient: hexToBytes(to), value: amount(transaction.value), data: hexToBytes(transaction.data ?? '0x') }
    return withEthereum(hardware, async (box, path) => signature(transaction.type === 'eip1559'
      ? await box.ethSign1559Transaction(path, { ...shared, chainId, maxPriorityFeePerGas: amount(transaction.maxPriorityFeePerGas), maxFeePerGas: amount(transaction.maxFeePerGas) })
      : await box.ethSignTransaction(BigInt(chainId), path, { ...shared, gasPrice: amount(transaction.gasPrice) })))
  },

  evmMessage(hardware, bytes) {
    return withEthereum(hardware, async (box, path) => signature(await box.ethSignMessage(1n, path, bytes)))
  },

  /** The device shows the typed data field by field. */
  evmTyped(hardware, typed) {
    const types = { EIP712Domain: getTypesForEIP712Domain({ domain: typed.domain }), ...typed.types }
    const chain = BigInt(typed.domain.chainId ?? 1)
    const message = JSON.parse(JSON.stringify({ types, primaryType: typed.primaryType, domain: typed.domain, message: typed.message }, (_key, value: unknown) => typeof value === 'bigint' ? value.toString() : value)) as unknown
    return withEthereum(hardware, async (box, path) => signature(await box.ethSignTypedMessage(chain, path, message)))
  },

  async solana() { throw new Error(problems.unavailable) },

  bitcoin(hardware, job) {
    const account = hardware.bitcoin
    if (!account) throw new Error(problems.unavailable)
    const origin = bitcoinAccount(hardware.account)
    const fingerprint = parseInt(account.fingerprint, 16)
    // The device takes the transaction as a PSBT that says which of its keys each input belongs to.
    const tx = new Transaction({ version: job.version, lockTime: job.lockTime, allowUnknownOutputs: true })
    for (const input of job.inputs) {
      tx.addInput({
        txid: input.txid, index: input.index, sequence: input.sequence, witnessUtxo: { amount: input.amount, script: input.script },
        nonWitnessUtxo: input.previous, bip32Derivation: [[input.publicKey, { fingerprint, path: input.path }]],
      })
    }
    for (const output of job.outputs) tx.addOutput({ amount: output.amount, script: output.script })
    return withBitBox(async (box) => {
      if (await box.rootFingerprint() !== account.fingerprint || await box.btcXpub('btc', origin, 'xpub', false) !== account.xpub) throw new Error(problems.other)
      const signed = Transaction.fromPSBT(base64.decode(await box.btcSignPSBT('btc', base64.encode(tx.toPSBT()), undefined, 'default')))
      return job.inputs.map((input, index) => {
        const found = signed.getInput(index).partialSig?.find(([key]) => bytesToHex(key) === bytesToHex(input.publicKey))
        if (!found) throw new Error(problems.bad)
        return found[1]
      })
    })
  },
}
