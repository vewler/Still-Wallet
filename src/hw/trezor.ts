import { Address, NETWORK, OutScript, Script } from '@scure/btc-signer'
import { RawOldTx } from '@scure/btc-signer/script.js'
import { bytesToHex, getTypesForEIP712Domain, hexToBytes, isAddressEqual, numberToBytes, pad, toBytes, type Hex } from 'viem'
import { problems, type BitcoinJob, type Driver, type Signature, type TypedData } from './driver'
import { hardwarePaths, pathNumbers, type Hardware } from './hardware'
import { decode as decodeNested, encode, expect, field, reader, withTrezor, type Call } from './trezorWire'

/**
 * Trezor Model T, Safe 3 and Safe 5. Every address and transaction is shown and confirmed on the device. A PIN or
 * passphrase is typed on the Trezor itself.
 */

/** Message numbers of Trezor's protocol. */
const m = {
  getPublicKey: 11, publicKey: 12, signTx: 15, txRequest: 21, txAck: 22, getAddress: 29, address: 30,
  ethGetAddress: 56, ethAddress: 57, ethSignTx: 58, ethTxRequest: 59, ethTxAck: 60, ethSignMessage: 64, ethMessageSignature: 66,
  ethSignTx1559: 452, ethSignTyped: 464, ethStructRequest: 465, ethStructAck: 466, ethValueRequest: 467, ethValueAck: 468, ethTypedSignature: 469,
  solGetAddress: 902, solAddress: 903, solSignTx: 904, solSignature: 905,
}

const unavailable = () => new Error(problems.unavailable)
/** Numbers the way the device wants them: big-endian, nothing for zero. */
const amount = (value: bigint | number | undefined) => !value ? new Uint8Array() : numberToBytes(BigInt(value))

/* Ethereum and every EVM network. */

async function ethereumAddress(call: Call, path: number[], show = false) {
  const address = reader(await expect(call(m.ethGetAddress, encode(field(1, path), field(2, show))), m.ethAddress)).text(2)
  if (!address) throw new Error(problems.bad)
  return address as Hex
}

function withEthereum<T>(hardware: Hardware, task: (call: Call, path: number[]) => Promise<T>, show = false) {
  const saved = hardware.ethereum as Hex | undefined
  if (!saved) throw unavailable()
  const path = pathNumbers(hardwarePaths.ethereum(hardware.account))
  return withTrezor(async (call) => {
    if (!isAddressEqual(await ethereumAddress(call, path, show), saved)) throw new Error(problems.other)
    return task(call, path)
  })
}

function split(signature: Uint8Array | undefined): Signature {
  if (!signature || signature.length !== 65) throw new Error(problems.bad)
  return { r: bytesToHex(signature.subarray(0, 32)), s: bytesToHex(signature.subarray(32, 64)) }
}

/** Typed data goes over piece by piece: the device asks for each struct's layout, then for each value it wants to show or hash. */
type FieldType = { kind: number; size?: number; entry?: FieldType; struct?: string }
const data = { uint: 1, int: 2, bytes: 3, string: 4, bool: 5, address: 6, array: 7, struct: 8 }

function fieldType(name: string, types: TypedData['types']): FieldType {
  const list = /^(.+)\[(\d*)\]$/.exec(name)
  if (list) {
    const entry = fieldType(list[1], types)
    if (entry.kind === data.array) throw new Error(problems.bad)
    return { kind: data.array, size: list[2] ? Number(list[2]) : undefined, entry }
  }
  const sized = /^(u?int|bytes)(\d+)$/.exec(name)
  if (sized) return sized[1] === 'bytes' ? { kind: data.bytes, size: Number(sized[2]) } : { kind: sized[1] === 'uint' ? data.uint : data.int, size: Number(sized[2]) / 8 }
  if (name === 'bytes') return { kind: data.bytes }
  if (name === 'string') return { kind: data.string }
  if (name === 'bool') return { kind: data.bool }
  if (name === 'address') return { kind: data.address }
  if (Object.hasOwn(types, name)) return { kind: data.struct, size: types[name].length, struct: name }
  throw new Error(problems.bad)
}

const fieldTypeBytes = (type: FieldType): Uint8Array =>
  encode(field(1, type.kind), field(2, type.size), field(3, type.entry && fieldTypeBytes(type.entry)), field(4, type.struct))

function valueBytes(value: unknown, type: string): Uint8Array {
  const kind = fieldType(type, {})
  if (kind.kind === data.string) return new TextEncoder().encode(String(value))
  if (kind.kind === data.bool) return Uint8Array.of(value === true || value === 'true' ? 1 : 0)
  if (kind.kind === data.bytes || kind.kind === data.address) {
    const bytes = hexToBytes(String(value) as Hex)
    if ((kind.kind === data.address && bytes.length !== 20) || (kind.size && bytes.length !== kind.size)) throw new Error(problems.bad)
    return bytes
  }
  if (!kind.size || !/^-?(0x[\da-fA-F]+|\d+)$/.test(String(value))) throw new Error(problems.bad)
  return toBytes(BigInt.asUintN(kind.size * 8, BigInt(String(value))), { size: kind.size })
}

async function signTyped(call: Call, path: number[], typed: TypedData) {
  const types: TypedData['types'] = { EIP712Domain: [...getTypesForEIP712Domain({ domain: typed.domain })], ...typed.types }
  let reply = await call(m.ethSignTyped, encode(field(1, path), field(2, typed.primaryType), field(3, true)))
  for (let guard = 0; reply.type === m.ethStructRequest; guard++) {
    const name = reader(reply.fields).text(1) ?? ''
    if (!Object.hasOwn(types, name) || guard > 200) throw new Error(problems.bad)
    reply = await call(m.ethStructAck, encode(field(1, types[name].map((member) => encode(field(1, fieldTypeBytes(fieldType(member.type, types))), field(2, member.name))))))
  }
  for (let guard = 0; reply.type === m.ethValueRequest; guard++) {
    const [first, ...rest] = reader(reply.fields).numbers(1)
    if (first > 1 || guard > 5000) throw new Error(problems.bad)
    let type = first === 0 ? 'EIP712Domain' : typed.primaryType
    let value: unknown = first === 0 ? typed.domain : typed.message
    for (const index of rest) {
      if (Array.isArray(value)) {
        type = /^(.+)\[\d*\]$/.exec(type)?.[1] ?? ''
        value = value[index]
      } else {
        const member = Object.hasOwn(types, type) ? types[type][index] : undefined
        if (!member || typeof value !== 'object' || value === null) throw new Error(problems.bad)
        type = member.type
        value = (value as Record<string, unknown>)[member.name]
      }
      if (value === undefined || value === null) throw new Error(problems.bad)
    }
    // A list is answered with its length. The device then asks for each entry.
    reply = await call(m.ethValueAck, encode(field(1, Array.isArray(value) ? Uint8Array.of(value.length >> 8, value.length & 0xff) : valueBytes(value, type))))
  }
  if (reply.type !== m.ethTypedSignature) throw new Error(problems.bad)
  return split(reader(reply.fields).bytes(1))
}

/* Bitcoin. */

const witness = 3
const bitcoinAccount = (account: number) => pathNumbers(`m/${hardwarePaths.bitcoin(account)}`)

async function bitcoinKey(call: Call, path: number[]) {
  const reply = reader(await expect(call(m.getPublicKey, encode(field(1, path), field(4, 'Bitcoin'), field(5, witness), field(6, true))), m.publicKey))
  const xpub = reply.text(2)
  const fingerprint = reply.number(3)
  if (!xpub || fingerprint === undefined) throw new Error(problems.bad)
  return { xpub, fingerprint: fingerprint.toString(16).padStart(8, '0') }
}

async function bitcoinAddress(call: Call, path: number[], show = false) {
  const address = reader(await expect(call(m.getAddress, encode(field(1, path), field(2, 'Bitcoin'), field(3, show), field(5, witness))), m.address)).text(1)
  if (!address) throw new Error(problems.bad)
  return address
}

/** An output as the device wants it: an address to show, or the data of an OP_RETURN. */
function output(script: Uint8Array, value: bigint) {
  if (script[0] === 0x6a) {
    const parts = Script.decode(script)
    const note = parts[1]
    if (parts.length !== 2 || !(note instanceof Uint8Array) || value !== 0n) throw new Error(problems.bad)
    return encode(field(3, 0), field(4, 3), field(6, note))
  }
  let address: string
  try { address = Address(NETWORK).encode(OutScript.decode(script)) } catch { throw new Error(problems.bad) }
  return encode(field(1, address), field(3, value), field(4, 0))
}

async function signBitcoin(call: Call, job: BitcoinJob) {
  const previous = new Map(job.inputs.map((input) => [bytesToHex(input.txid), RawOldTx.decode(input.previous)]))
  const signatures: (Uint8Array | undefined)[] = job.inputs.map(() => undefined)
  let reply = await expect(call(m.signTx, encode(field(1, job.outputs.length), field(2, job.inputs.length), field(3, 'Bitcoin'), field(4, job.version), field(5, job.lockTime))), m.txRequest)
  for (let guard = 0; guard < 100000; guard++) {
    const request = reader(reply)
    const serialized = request.bytes(3)
    if (serialized) {
      const part = reader(decodeNested(serialized))
      const index = part.number(1)
      const signature = part.bytes(2)
      if (index !== undefined && signature) {
        if (index >= signatures.length || signatures[index]) throw new Error(problems.bad)
        // The device leaves the hash type off. It signs for all inputs and outputs.
        signatures[index] = Uint8Array.from([...signature, 1])
      }
    }
    const kind = request.number(1) ?? 0
    if (kind === 3) {
      if (signatures.some((signature) => !signature)) throw new Error(problems.bad)
      return signatures as Uint8Array[]
    }
    const details = reader(decodeNested(request.bytes(2) ?? new Uint8Array()))
    const index = details.number(1) ?? 0
    const hash = details.bytes(2)
    let tx: Uint8Array
    if (hash?.length) {
      // About a transaction one of the inputs spends from. The device checks the amounts against them.
      const old = previous.get(bytesToHex(hash))
      if (!old) throw new Error(problems.bad)
      if (kind === 2) tx = encode(field(1, old.version), field(4, old.lockTime), field(6, old.inputs.length), field(7, old.outputs.length))
      else if (kind === 0 && old.inputs[index]) tx = encode(field(2, encode(field(2, old.inputs[index].txid), field(3, old.inputs[index].index), field(4, old.inputs[index].finalScriptSig), field(5, old.inputs[index].sequence))))
      else if (kind === 1 && old.outputs[index]) tx = encode(field(3, encode(field(1, old.outputs[index].amount), field(2, old.outputs[index].script))))
      else throw new Error(problems.bad)
    } else if (kind === 0 && job.inputs[index]) {
      const input = job.inputs[index]
      tx = encode(field(2, encode(field(1, input.path), field(2, input.txid), field(3, input.index), field(5, input.sequence), field(6, witness), field(8, input.amount))))
    } else if (kind === 1 && job.outputs[index]) {
      tx = encode(field(5, output(job.outputs[index].script, job.outputs[index].amount)))
    } else throw new Error(problems.bad)
    reply = await expect(call(m.txAck, encode(field(1, tx))), m.txRequest)
  }
  throw new Error(problems.bad)
}

export const trezor: Driver = {
  read(coin, account) {
    return withTrezor(async (call) => {
      if (coin === 'ethereum') return { ethereum: await ethereumAddress(call, pathNumbers(hardwarePaths.ethereum(account))) }
      if (coin === 'solana') {
        const solana = reader(await expect(call(m.solGetAddress, encode(field(1, pathNumbers(hardwarePaths.solana(account, 'trezor'))), field(2, false))), m.solAddress)).text(1)
        if (!solana) throw new Error(problems.bad)
        return { solana }
      }
      const origin = bitcoinAccount(account)
      const { xpub, fingerprint } = await bitcoinKey(call, origin)
      return { bitcoin: { xpub, fingerprint, address: await bitcoinAddress(call, [...origin, 0, 0]) } }
    })
  },

  async show(hardware, coin) {
    if (coin === 'ethereum') return withEthereum(hardware, async () => {}, true)
    if (coin === 'solana') {
      const saved = hardware.solana
      if (!saved) throw unavailable()
      return withTrezor(async (call) => {
        const shown = reader(await expect(call(m.solGetAddress, encode(field(1, pathNumbers(hardwarePaths.solana(hardware.account, 'trezor'))), field(2, true))), m.solAddress)).text(1)
        if (shown !== saved) throw new Error(problems.other)
      })
    }
    const saved = hardware.bitcoin
    if (!saved) throw unavailable()
    const origin = bitcoinAccount(hardware.account)
    return withTrezor(async (call) => {
      if ((await bitcoinKey(call, origin)).fingerprint !== saved.fingerprint) throw new Error(problems.other)
      if (await bitcoinAddress(call, [...origin, 0, 0], true) !== saved.address) throw new Error(problems.other)
    })
  },

  evmTransaction(hardware, transaction) {
    const { to, chainId } = transaction
    if (!to || !chainId) throw new Error(problems.bad)
    const bytes = hexToBytes(transaction.data ?? '0x')
    const first = bytes.subarray(0, 1024)
    return withEthereum(hardware, async (call, path) => {
      let reply = reader(await expect(transaction.type === 'eip1559'
        ? call(m.ethSignTx1559, encode(field(1, path), field(2, amount(transaction.nonce)), field(3, amount(transaction.maxFeePerGas)), field(4, amount(transaction.maxPriorityFeePerGas)),
          field(5, amount(transaction.gas)), field(6, to), field(7, amount(transaction.value)), field(8, first), field(9, bytes.length), field(10, chainId)))
        : call(m.ethSignTx, encode(field(1, path), field(2, amount(transaction.nonce)), field(3, amount(transaction.gasPrice)), field(4, amount(transaction.gas)),
          field(11, to), field(6, amount(transaction.value)), field(7, first), field(8, bytes.length), field(9, chainId))), m.ethTxRequest))
      // Long call data follows in pieces of the size the device asks for.
      for (let at = first.length; reply.number(1) !== undefined;) {
        const size = reply.number(1) ?? 0
        if (!size || at + size > bytes.length) throw new Error(problems.bad)
        reply = reader(await expect(call(m.ethTxAck, encode(field(1, bytes.subarray(at, at + size)))), m.ethTxRequest))
        at += size
      }
      const r = reply.bytes(3)
      const s = reply.bytes(4)
      if (!r || !s || r.length > 32 || s.length > 32) throw new Error(problems.bad)
      // Numbers: a shorter one is missing zeros at the front (bytesToHex with a size would add them at the back).
      return { r: pad(bytesToHex(r), { size: 32 }), s: pad(bytesToHex(s), { size: 32 }) }
    })
  },

  evmMessage(hardware, bytes) {
    return withEthereum(hardware, async (call, path) => split(reader(await expect(call(m.ethSignMessage, encode(field(1, path), field(2, bytes))), m.ethMessageSignature)).bytes(2)))
  },

  evmTyped(hardware, typed) {
    return withEthereum(hardware, (call, path) => signTyped(call, path, typed))
  },

  solana(hardware, message) {
    const saved = hardware.solana
    if (!saved) throw unavailable()
    const path = pathNumbers(hardwarePaths.solana(hardware.account, 'trezor'))
    return withTrezor(async (call) => {
      if (reader(await expect(call(m.solGetAddress, encode(field(1, path), field(2, false))), m.solAddress)).text(1) !== saved) throw new Error(problems.other)
      const signature = reader(await expect(call(m.solSignTx, encode(field(1, path), field(2, message))), m.solSignature)).bytes(1)
      if (!signature) throw new Error(problems.bad)
      return signature.slice()
    })
  },

  bitcoin(hardware, job) {
    const account = hardware.bitcoin
    if (!account) throw unavailable()
    const origin = bitcoinAccount(hardware.account)
    return withTrezor(async (call) => {
      const device = await bitcoinKey(call, origin)
      if (device.fingerprint !== account.fingerprint || device.xpub !== account.xpub) throw new Error(problems.other)
      return signBitcoin(call, job)
    })
  },
}
