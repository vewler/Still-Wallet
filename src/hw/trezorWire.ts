import { problems } from './driver'
import { duringPrompt } from '../prompts'

/**
 * How Still talks to a Trezor: its open USB protocol, spoken directly over WebUSB. No Trezor Connect, no Trezor Suite
 * and no Trezor server is involved. Messages are protobuf, cut into 64-byte packets.
 */

export const trezorMessages = {
  none: 'No Trezor was found. Plug it in, unlock it and try again.',
  model: 'This Trezor model isn’t supported. Still works with the Model T, Safe 3 and Safe 5.',
  setup: 'Set up your Trezor in Trezor Suite first.',
  update: 'Update your Trezor in Trezor Suite and try again.',
  failed: 'Your Trezor answered with an error. Unlock it and try again.',
}

/* Protobuf, just what these messages need: numbers, bytes, text, nested messages. */

export type Value = bigint | Uint8Array
export type Fields = Map<number, Value[]>

function varint(value: bigint) {
  const out: number[] = []
  let rest = BigInt.asUintN(64, value)
  do {
    const byte = Number(rest & 0x7fn)
    rest >>= 7n
    out.push(rest ? byte | 0x80 : byte)
  } while (rest)
  return out
}

const text = new TextEncoder()

/** One field. `undefined` is left out, a list is repeated. */
export function field(id: number, value: number | bigint | boolean | string | Uint8Array | undefined | (number | Uint8Array)[]): number[] {
  if (value === undefined) return []
  if (Array.isArray(value)) return value.flatMap((entry) => field(id, entry))
  if (typeof value === 'string') return field(id, text.encode(value))
  if (value instanceof Uint8Array) return [...varint(BigInt(id << 3 | 2)), ...varint(BigInt(value.length)), ...value]
  return [...varint(BigInt(id << 3)), ...varint(BigInt(value))]
}

export const encode = (...fields: number[][]) => Uint8Array.from(fields.flat())

export function decode(bytes: Uint8Array): Fields {
  const out: Fields = new Map()
  let at = 0
  const number = () => {
    let value = 0n
    for (let shift = 0n; ; shift += 7n) {
      if (at >= bytes.length || shift > 63n) throw new Error(problems.bad)
      const byte = bytes[at++]
      value |= BigInt(byte & 0x7f) << shift
      if (!(byte & 0x80)) return value
    }
  }
  while (at < bytes.length) {
    const key = Number(number())
    const kind = key & 7
    let value: Value
    if (kind === 0) value = number()
    else if (kind === 2) {
      const length = Number(number())
      if (at + length > bytes.length) throw new Error(problems.bad)
      value = bytes.subarray(at, at + length)
      at += length
    } else throw new Error(problems.bad)
    const id = key >> 3
    out.set(id, [...out.get(id) ?? [], value])
  }
  return out
}

export const reader = (fields: Fields) => ({
  number: (id: number) => { const value = fields.get(id)?.[0]; return typeof value === 'bigint' ? Number(value) : undefined },
  numbers: (id: number) => (fields.get(id) ?? []).flatMap((value) => typeof value === 'bigint' ? [Number(value)] : []),
  bytes: (id: number) => { const value = fields.get(id)?.[0]; return value instanceof Uint8Array ? value : undefined },
  text: (id: number) => { const value = fields.get(id)?.[0]; return value instanceof Uint8Array ? new TextDecoder().decode(value) : undefined },
  flag: (id: number) => fields.get(id)?.[0] === 1n,
})

/* Packets. The first one of a message carries its type and length. */

export function packets(type: number, payload: Uint8Array) {
  const body = new Uint8Array(8 + payload.length)
  const view = new DataView(body.buffer)
  body.set([0x23, 0x23])
  view.setUint16(2, type)
  view.setUint32(4, payload.length)
  body.set(payload, 8)
  const out: Uint8Array<ArrayBuffer>[] = []
  for (let at = 0; at < body.length; at += 63) {
    const packet = new Uint8Array(64)
    packet[0] = 0x3f
    packet.set(body.subarray(at, at + 63), 1)
    out.push(packet)
  }
  return out
}

/* USB. */

type UsbDevice = {
  vendorId: number
  productId: number
  opened: boolean
  configuration: unknown
  open(): Promise<void>
  close(): Promise<void>
  selectConfiguration(value: number): Promise<void>
  claimInterface(index: number): Promise<void>
  releaseInterface(index: number): Promise<void>
  transferOut(endpoint: number, data: Uint8Array<ArrayBuffer>): Promise<unknown>
  transferIn(endpoint: number, length: number): Promise<{ data?: DataView }>
}
type Usb = { getDevices(): Promise<UsbDevice[]>; requestDevice(options: { filters: { vendorId: number; productId: number }[] }): Promise<UsbDevice> }

const vendor = 0x1209
const product = 0x53c1
const usb = () => (navigator as unknown as { usb?: Usb }).usb

export type Call = (type: number, payload?: Uint8Array) => Promise<{ type: number; fields: Fields }>

export const types = { initialize: 0, failure: 3, features: 17, pinRequest: 18, cancel: 20, buttonRequest: 26, buttonAck: 27, passphraseRequest: 41, passphraseAck: 42 }

let line: Promise<unknown> = Promise.resolve()

/** Runs `task` with the Trezor open, one task at a time, and closes it after. The browser's device list shows the first time. */
export function withTrezor<T>(task: (call: Call) => Promise<T>): Promise<T> {
  const run = line.then(() => connect(task), () => connect(task))
  line = run.catch(() => undefined)
  return run
}

async function connect<T>(task: (call: Call) => Promise<T>): Promise<T> {
  const bus = usb()
  if (!bus) throw new Error(problems.unsupported)
  const mine = (device: UsbDevice) => device.vendorId === vendor && device.productId === product
  let device = (await bus.getDevices()).find(mine)
  if (!device) {
    try { device = await duringPrompt(() => bus.requestDevice({ filters: [{ vendorId: vendor, productId: product }] })) } catch { /* Closed without a pick, or no tap to show it on. */ }
  }
  if (!device || !mine(device)) throw new Error(trezorMessages.none)
  const found = device
  try {
    if (!found.opened) await found.open()
    if (!found.configuration) await found.selectConfiguration(1)
    await found.claimInterface(0)
  } catch {
    await found.close().catch(() => {})
    // Trezor Suite or its bridge has it.
    throw new Error(problems.busy)
  }
  const lost = <R>(work: Promise<R>) => work.catch(() => { throw new Error(problems.gone) })
  const receive = async () => {
    const part = async () => {
      const { data } = await lost(found.transferIn(1, 64))
      if (!data || data.byteLength !== 64 || data.getUint8(0) !== 0x3f) throw new Error(problems.bad)
      return new Uint8Array(data.buffer, data.byteOffset + 1, 63)
    }
    const first = await part()
    if (first[0] !== 0x23 || first[1] !== 0x23) throw new Error(problems.bad)
    const view = new DataView(first.buffer, first.byteOffset, first.byteLength)
    const type = view.getUint16(2)
    const length = view.getUint32(4)
    if (length > 1 << 20) throw new Error(problems.bad)
    const payload = new Uint8Array(length)
    payload.set(first.subarray(8, 8 + length))
    for (let at = 55; at < length; at += 63) payload.set((await part()).subarray(0, length - at), at)
    return { type, fields: decode(payload) }
  }
  const send = async (type: number, payload: Uint8Array = new Uint8Array()) => { for (const packet of packets(type, payload)) await lost(found.transferOut(1, packet)) }
  const call: Call = async (type, payload) => {
    await send(type, payload)
    for (;;) {
      const reply = await receive()
      const read = reader(reply.fields)
      // The device waits for a tap: tell it to go on showing the screen.
      if (reply.type === types.buttonRequest) await send(types.buttonAck)
      // A passphrase is typed on the Trezor itself, never here.
      else if (reply.type === types.passphraseRequest) await send(types.passphraseAck, encode(field(3, true)))
      else if (reply.type === types.pinRequest) {
        // Only the old Model One asks for its PIN on the computer.
        await send(types.cancel)
        await receive().catch(() => {})
        throw new Error(trezorMessages.model)
      } else if (reply.type === types.failure) throw failure(read.number(1), read.text(2))
      else return reply
    }
  }
  try {
    const features = reader((await expect(call(types.initialize), types.features)))
    if (features.flag(5)) throw new Error(trezorMessages.update)
    if (features.text(21) === '1' || (features.number(2) ?? 0) < 2) throw new Error(trezorMessages.model)
    if (!features.flag(12)) throw new Error(trezorMessages.setup)
    return await task(call)
  } finally {
    await found.releaseInterface(0).catch(() => {})
    await found.close().catch(() => {})
  }
}

function failure(code: number | undefined, message = '') {
  // 4: cancelled on the device, 6: PIN entry cancelled.
  if (code === 4 || code === 6) return new Error(problems.rejected)
  if (code === 11) return new Error(trezorMessages.setup)
  // 17: the device speaks the newer protocol only.
  if (code === 17) return new Error(trezorMessages.model)
  // 1: a message this firmware doesn't know.
  if (code === 1 || /unknown message|not supported|firmware/i.test(message)) return new Error(trezorMessages.update)
  return new Error(trezorMessages.failed)
}

/** The reply has to be of this type, anything else is no use. */
export async function expect(reply: ReturnType<Call>, type: number) {
  const got = await reply
  if (got.type !== type) throw new Error(problems.bad)
  return got.fields
}
