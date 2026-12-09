import { sha256 } from '@noble/hashes/sha2.js'
import { join, messages, pathBytes, problem, type Send } from './ledger'

/**
 * The Ledger Bitcoin app (2.1 and newer). The app has too little memory to hold a transaction, so the wallet sends
 * only fingerprints (Merkle roots) of it and the app then asks for the pieces it wants, each with a proof that the
 * piece belongs to what was fingerprinted. Protocol: github.com/LedgerHQ/app-bitcoin-new, doc/bitcoin.md.
 */

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16))
const text = (value: string) => Uint8Array.from(value, (character) => character.charCodeAt(0))

/** Bitcoin's variable length number. */
export function varint(value: number) {
  if (value < 0xfd) return Uint8Array.of(value)
  if (value <= 0xffff) return Uint8Array.of(0xfd, value & 0xff, value >> 8)
  return Uint8Array.of(0xfe, value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, value >>> 24)
}

function readVarint(bytes: Uint8Array, at: number): [value: number, size: number] {
  const first = bytes[at]
  if (first < 0xfd) return [first, 1]
  if (first === 0xfd) return [bytes[at + 1] | (bytes[at + 2] << 8), 3]
  if (first === 0xfe) return [(bytes[at + 1] | (bytes[at + 2] << 8) | (bytes[at + 3] << 16) | (bytes[at + 4] << 24)) >>> 0, 5]
  throw new Error(messages.bad)
}

const u32 = (value: number) => { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value >>> 0, true); return out }
const u64 = (value: bigint) => { const out = new Uint8Array(8); new DataView(out.buffer).setBigUint64(0, value, true); return out }

const leaf = (data: Uint8Array) => sha256(join([0], data))
const pair = (left: Uint8Array, right: Uint8Array) => sha256(join([1], left, right))
/** The left half of a tree holds the biggest power of two that leaves the right half something. */
const split = (count: number) => { let size = 1; while (size * 2 < count) size *= 2; return size }

export function root(leaves: Uint8Array[]): Uint8Array {
  if (!leaves.length) return new Uint8Array(32)
  if (leaves.length === 1) return leaves[0]
  const at = split(leaves.length)
  return pair(root(leaves.slice(0, at)), root(leaves.slice(at)))
}

/** The hashes next to the path from a leaf up to the root, lowest first. */
export function proof(leaves: Uint8Array[], index: number): Uint8Array[] {
  if (leaves.length < 2) return []
  const at = split(leaves.length)
  return index < at ? [...proof(leaves.slice(0, at), index), root(leaves.slice(at))] : [...proof(leaves.slice(at), index - at), root(leaves.slice(0, at))]
}

/** A sorted map as the app wants it: number of entries, root of the keys, root of the values. */
type Entries = { keys: Uint8Array[]; values: Uint8Array[] }
const entries = (map: Map<string, Uint8Array>): Entries => {
  const sorted = [...map.keys()].sort()
  return { keys: sorted.map(unhex), values: sorted.map((key) => map.get(key)!) }
}
const commitment = ({ keys, values }: Entries) => join(varint(keys.length), root(keys.map(leaf)), root(values.map(leaf)))

/** Answers what the app asks for while it works through a command. */
class Answers {
  private preimages = new Map<string, Uint8Array>()
  private trees = new Map<string, Uint8Array[]>()
  private queue: Uint8Array[] = []
  readonly yielded: Uint8Array[] = []

  know(preimage: Uint8Array) { this.preimages.set(hex(sha256(preimage)), preimage) }
  list(elements: Uint8Array[]) {
    for (const element of elements) this.know(join([0], element))
    const leaves = elements.map(leaf)
    this.trees.set(hex(root(leaves)), leaves)
  }
  map(value: Entries) { this.list(value.keys); this.list(value.values) }

  answer(request: Uint8Array): Uint8Array {
    const body = request.subarray(1)
    switch (request[0]) {
      // The app hands back a result (a signature).
      case 0x10: this.yielded.push(body.slice()); return new Uint8Array()
      // The data behind a hash.
      case 0x40: {
        if (body.length !== 33 || body[0] !== 0) throw new Error(messages.bad)
        const preimage = this.preimages.get(hex(body.subarray(1)))
        if (!preimage) throw new Error(messages.bad)
        const length = varint(preimage.length)
        const size = Math.min(255 - length.length - 1, preimage.length)
        for (let at = size; at < preimage.length; at++) this.queue.push(preimage.subarray(at, at + 1))
        return join(length, [size], preimage.subarray(0, size))
      }
      // A leaf of a tree with its proof.
      case 0x41: {
        const leaves = this.trees.get(hex(body.subarray(0, 32)))
        const [size, sizeLength] = readVarint(body, 32)
        const [index] = readVarint(body, 32 + sizeLength)
        if (!leaves || leaves.length !== size || index >= size || this.queue.length) throw new Error(messages.bad)
        const steps = proof(leaves, index)
        const now = Math.min(Math.floor((255 - 32 - 1 - 1) / 32), steps.length)
        this.queue.push(...steps.slice(now))
        return join(leaves[index], [steps.length, now], ...steps.slice(0, now))
      }
      // Where a leaf sits in a tree.
      case 0x42: {
        if (body.length !== 64) throw new Error(messages.bad)
        const leaves = this.trees.get(hex(body.subarray(0, 32)))
        if (!leaves) throw new Error(messages.bad)
        const wanted = hex(body.subarray(32))
        const index = leaves.findIndex((entry) => hex(entry) === wanted)
        return join([index < 0 ? 0 : 1], varint(Math.max(index, 0)))
      }
      // The rest of an answer that didn't fit.
      case 0xa0: {
        if (!this.queue.length) throw new Error(messages.bad)
        const size = this.queue[0].length
        const count = Math.min(Math.floor(253 / size), this.queue.length)
        return join([count, size], ...this.queue.splice(0, count))
      }
      default: throw new Error(messages.bad)
    }
  }
}

async function request(send: Send, ins: number, data: Uint8Array, answers?: Answers) {
  let reply = await send(0xe1, ins, 0, 1, data)
  // e000: the app stopped to ask for something.
  while (reply.status === 0xe000) {
    if (!answers) throw new Error(messages.bad)
    reply = await send(0xf8, 0x01, 0, 1, answers.answer(reply.data))
  }
  if (reply.status !== 0x9000) throw problem(reply.status, 'Bitcoin')
  return reply.data
}

/** The account's extended public key, e.g. for m/84'/0'/0'. Asked without a screen on the device, which only standard paths allow. */
export async function bitcoinXpub(send: Send, parts: number[]) {
  const reply = await request(send, 0x00, join([0], pathBytes(parts)))
  const xpub = String.fromCharCode(...reply)
  if (!/^[1-9A-HJ-NP-Za-km-z]{100,120}$/.test(xpub)) throw new Error(messages.bad)
  return xpub
}

/** Eight hex characters that name the device's seed. Addresses and signatures are asked for with it. */
export async function bitcoinFingerprint(send: Send) {
  const reply = await request(send, 0x05, new Uint8Array())
  if (reply.length !== 4) throw new Error(messages.bad)
  return hex(reply)
}

/** A plain native SegWit account: every address is a key of the account xpub. `origin` is like `84'/0'/0'`. */
function policy(fingerprint: string, origin: string, xpub: string) {
  const template = 'wpkh(@0/**)'
  const keys = [text(`[${fingerprint}/${origin}]${xpub}`)]
  const serialized = join([2], varint(0), varint(template.length), sha256(text(template)), varint(keys.length), root(keys.map(leaf)))
  const answers = new Answers()
  answers.know(serialized)
  answers.list(keys)
  answers.know(text(template))
  return { id: sha256(serialized), answers }
}

/** The account's address at change/index, and with `show` on the device's own screen for the user to compare. */
export async function bitcoinAddress(send: Send, account: { fingerprint: string; origin: string; xpub: string }, change: 0 | 1, index: number, show = false) {
  const { id, answers } = policy(account.fingerprint, account.origin, account.xpub)
  const at = new Uint8Array(4)
  new DataView(at.buffer).setUint32(0, index)
  const reply = await request(send, 0x03, join([show ? 1 : 0], id, new Uint8Array(32), [change], at), answers)
  return String.fromCharCode(...reply)
}

type BitcoinInput = {
  /** Transaction id as shown in explorers. */
  txid: Uint8Array
  index: number
  sequence: number
  amount: bigint
  script: Uint8Array
  /** The whole previous transaction, so the app can check the amount itself. */
  previous: Uint8Array
  publicKey: Uint8Array
  /** Full path of the key, numbers. */
  path: number[]
}
type BitcoinOutput = { amount: bigint; script: Uint8Array }

/**
 * Has the app show and sign a transaction that spends native SegWit coins of one account.
 * Resolves with one signature (DER plus the hash type byte) per input, in input order.
 */
export async function bitcoinSign(send: Send, account: { fingerprint: string; origin: string; xpub: string }, transaction: { version: number; lockTime: number; inputs: BitcoinInput[]; outputs: BitcoinOutput[] }) {
  const { id, answers } = policy(account.fingerprint, account.origin, account.xpub)
  const fingerprint = unhex(account.fingerprint)
  const global = entries(new Map([
    ['02', u32(transaction.version)], ['03', u32(transaction.lockTime)],
    ['04', varint(transaction.inputs.length)], ['05', varint(transaction.outputs.length)], ['fb', u32(2)],
  ]))
  const inputs = transaction.inputs.map((input) => entries(new Map([
    ['00', input.previous],
    ['01', join(u64(input.amount), varint(input.script.length), input.script)],
    [`06${hex(input.publicKey)}`, join(fingerprint, ...input.path.map(u32))],
    ['0e', input.txid.slice().reverse()],
    ['0f', u32(input.index)],
    ['10', u32(input.sequence)],
  ])))
  const outputs = transaction.outputs.map((output) => entries(new Map([['03', u64(output.amount)], ['04', output.script]])))
  answers.map(global)
  for (const map of [...inputs, ...outputs]) answers.map(map)
  const inputCommitments = inputs.map(commitment)
  const outputCommitments = outputs.map(commitment)
  answers.list(inputCommitments)
  answers.list(outputCommitments)
  await request(send, 0x04, join(
    commitment(global),
    varint(inputs.length), root(inputCommitments.map(leaf)),
    varint(outputs.length), root(outputCommitments.map(leaf)),
    id, new Uint8Array(32),
  ), answers)
  const signatures: Uint8Array[] = []
  for (const item of answers.yielded) {
    const [index, size] = readVarint(item, 0)
    const keyLength = item[size]
    const key = item.subarray(size + 1, size + 1 + keyLength)
    const input = transaction.inputs[index]
    // A signature for an input that isn't there, or by another key than the one asked for, is no use.
    if (!input || hex(key) !== hex(input.publicKey)) throw new Error(messages.bad)
    signatures[index] = item.slice(size + 1 + keyLength)
  }
  if (signatures.length !== transaction.inputs.length || signatures.includes(undefined as never)) throw new Error(messages.bad)
  return signatures
}
