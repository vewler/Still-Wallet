import { base58 } from '@scure/base'
import { getAddress, type Hex } from 'viem'
import { duringPrompt } from '../prompts'

/**
 * Ledger devices, spoken to directly over USB (WebHID). Every command is a small binary message (an APDU) that goes
 * to the device and nowhere else: no Ledger server, no Ledger script, no account.
 */

/** One command to the app that's open on the device. Resolves with the reply and its two status bytes as a number. */
export type Send = (cla: number, ins: number, p1: number, p2: number, data?: Uint8Array) => Promise<{ data: Uint8Array; status: number }>
export type LedgerApp = 'Bitcoin' | 'Ethereum' | 'Solana'

const vendor = 0x2c97
const done = 0x9000
const hardened = 0x80000000

export const messages = {
  unsupported: 'This browser can’t reach USB devices. Use Chrome, Brave or Edge on a computer.',
  none: 'No Ledger was found. Plug it in, unlock it and try again.',
  busy: 'The device is busy in another tab or app. Close it there and try again.',
  gone: 'The device was unplugged. Plug it in and try again.',
  locked: 'Unlock your Ledger and try again.',
  rejected: 'Rejected on the device.',
  blind: (app: LedgerApp) => `Turn on Blind signing in the ${app} app settings on your Ledger, then try again.`,
  other: 'This is a different device or account than the one this wallet was added with.',
  bad: 'The device sent an answer Still can’t use. Nothing was signed.',
}

/** `m/84'/0'/0'` as numbers. */
export function path(text: string) {
  return text.split('/').slice(1).map((part) => part.endsWith("'") ? (Number(part.slice(0, -1)) | hardened) >>> 0 : Number(part))
}

export function pathBytes(parts: number[], count = true) {
  const out = new Uint8Array((count ? 1 : 0) + parts.length * 4)
  const view = new DataView(out.buffer)
  if (count) out[0] = parts.length
  parts.forEach((part, index) => view.setUint32((count ? 1 : 0) + index * 4, part))
  return out
}

export function join(...parts: (Uint8Array | number[])[]) {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes)

/** What a status other than "done" means, in words the user can act on. */
export function problem(status: number, app: LedgerApp) {
  // 5515 and 6b0c: the screen is locked. 6982 is what older apps said for the same.
  if (status === 0x5515 || status === 0x6b0c || (status === 0x6982 && app !== 'Bitcoin')) return new Error(messages.locked)
  // The user pressed Reject (6985 everywhere, 5501 on newer firmware).
  if (status === 0x6985 || status === 0x5501) return new Error(messages.rejected)
  // The app can't show what this does (a token it doesn't know, a contract call, typed data) and only signs such things with this setting on.
  if ((status === 0x6a80 && app === 'Ethereum') || (status === 0x6808 && app === 'Solana')) return new Error(messages.blind(app))
  // The command isn't known to what's open: the home screen or another coin's app.
  if ([0x6d00, 0x6e00, 0x6e01, 0x6d02, 0x6511, 0x6a15, 0x6807].includes(status)) return new Error(`Open the ${app} app on your Ledger and try again.`)
  return new Error(`Your Ledger answered with an error (${status.toString(16).padStart(4, '0')}).`)
}

function ok(reply: { data: Uint8Array; status: number }, app: LedgerApp) {
  if (reply.status !== done) throw problem(reply.status, app)
  return reply.data
}

/** Name and version of what's open on the device. "BOLOS" is the home screen. */
export async function openApp(send: Send) {
  const reply = await send(0xb0, 0x01, 0, 0)
  // A locked screen answers 5515 (6982 or 6b0c on some firmware): the PIN is the problem, not the app.
  if ([0x5515, 0x6b0c, 0x6982].includes(reply.status)) throw new Error(messages.locked)
  if (reply.status !== done || reply.data[0] !== 1) return { name: '', version: '' }
  const nameLength = reply.data[1]
  const name = ascii(reply.data.subarray(2, 2 + nameLength))
  const versionLength = reply.data[2 + nameLength]
  return { name, version: ascii(reply.data.subarray(3 + nameLength, 3 + nameLength + versionLength)) }
}

/** The app for `app` has to be the one that's open: the Ethereum and Solana apps read some of the same bytes as different commands. */
export async function needApp(send: Send, app: LedgerApp) {
  const { name, version } = await openApp(send)
  if (name !== app) throw new Error(`Open the ${app} app on your Ledger and try again.`)
  // The Bitcoin app speaks this protocol since 2.1.
  const [major, minor] = version.split('.').map(Number)
  if (app === 'Bitcoin' && (major < 2 || (major === 2 && minor < 1))) throw new Error('Update the Bitcoin app on your Ledger and try again.')
}

/* Ethereum app. */

export async function ethereumAddress(send: Send, parts: number[], show = false) {
  const reply = ok(await send(0xe0, 0x02, show ? 1 : 0, 0, pathBytes(parts)), 'Ethereum')
  const keyLength = reply[0]
  const length = reply[1 + keyLength]
  const text = ascii(reply.subarray(2 + keyLength, 2 + keyLength + length))
  if (!/^[\da-fA-F]{40}$/.test(text)) throw new Error(messages.bad)
  return getAddress(`0x${text}`)
}

const signature = (reply: Uint8Array) => {
  if (reply.length !== 65) throw new Error(messages.bad)
  return { r: hexOf(reply.subarray(1, 33)), s: hexOf(reply.subarray(33, 65)) }
}

const hexOf = (bytes: Uint8Array) => `0x${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}` as Hex

/**
 * Signs a serialized, unsigned transaction. `tail` is how many bytes at the end are the chain id and the two empty values
 * of an older style (EIP-155) transaction: the app reads them as one piece, so no chunk may stop right in front of them.
 */
export async function ethereumSign(send: Send, parts: number[], unsigned: Uint8Array, tail = 0) {
  const lead = pathBytes(parts)
  const marker = tail ? unsigned.length - tail : -1
  let reply: Uint8Array = new Uint8Array()
  for (let at = 0; at < unsigned.length;) {
    const room = at ? 150 : 150 - lead.length
    let size = Math.min(room, unsigned.length - at)
    if (at + size === marker) size--
    const chunk = unsigned.subarray(at, at + size)
    reply = ok(await send(0xe0, 0x04, at ? 0x80 : 0x00, 0, at ? chunk : join(lead, chunk)), 'Ethereum')
    at += size
  }
  return signature(reply)
}

/** personal_sign: the app adds the "Ethereum Signed Message" prefix itself and shows the text. */
export async function ethereumSignMessage(send: Send, parts: number[], message: Uint8Array) {
  const length = new Uint8Array(4)
  new DataView(length.buffer).setUint32(0, message.length)
  const first = join(pathBytes(parts), length)
  let reply: Uint8Array = new Uint8Array()
  for (let at = 0, start = true; start || at < message.length; start = false) {
    const size = Math.min(start ? 150 - first.length : 150, message.length - at)
    const chunk = message.subarray(at, at + size)
    reply = ok(await send(0xe0, 0x08, start ? 0x00 : 0x80, 0, start ? join(first, chunk) : chunk), 'Ethereum')
    at += size
  }
  return signature(reply)
}

/** Typed data (EIP-712) by its two hashes. The device shows the hashes, not the fields. */
export async function ethereumSignTyped(send: Send, parts: number[], domainHash: Uint8Array, messageHash: Uint8Array) {
  return signature(ok(await send(0xe0, 0x0c, 0, 0, join(pathBytes(parts), domainHash, messageHash)), 'Ethereum'))
}

/* Solana app. */

export async function solanaAddress(send: Send, parts: number[], show = false) {
  const reply = ok(await send(0xe0, 0x05, show ? 1 : 0, 0, pathBytes(parts)), 'Solana')
  if (reply.length !== 32) throw new Error(messages.bad)
  return base58.encode(reply)
}

/** Signs a transaction message. Returns the 64-byte signature. */
export async function solanaSign(send: Send, parts: number[], message: Uint8Array) {
  const payload = join([1], pathBytes(parts), message)
  let p2 = 0
  let at = 0
  // Long messages go in pieces of 255 bytes: "more follows" on all but the last, "continues" on all but the first.
  while (payload.length - at > 255) {
    ok(await send(0xe0, 0x06, 1, p2 | 0x02, payload.subarray(at, at + 255)), 'Solana')
    at += 255
    p2 |= 0x01
  }
  const reply = ok(await send(0xe0, 0x06, 1, p2, payload.subarray(at)), 'Solana')
  if (reply.length !== 64) throw new Error(messages.bad)
  return reply
}

/* The USB link. */

type HidDevice = {
  opened: boolean; vendorId: number; productName: string
  collections: { usagePage?: number }[]
  open(): Promise<void>; close(): Promise<void>
  sendReport(id: number, data: Uint8Array<ArrayBuffer>): Promise<void>
  addEventListener(type: 'inputreport', listener: (event: { data: DataView }) => void): void
  removeEventListener(type: 'inputreport', listener: (event: { data: DataView }) => void): void
}
type Hid = {
  getDevices(): Promise<HidDevice[]>
  requestDevice(options: { filters: { vendorId: number }[] }): Promise<HidDevice[]>
  addEventListener(type: 'disconnect', listener: (event: { device: HidDevice }) => void): void
  removeEventListener(type: 'disconnect', listener: (event: { device: HidDevice }) => void): void
}

const hid = () => (navigator as unknown as { hid?: Hid }).hid

/** WebHID is in Chrome, Brave, Edge and Opera on computers. Not in Safari, Firefox or any phone browser. */
export const usbSupported = () => typeof navigator !== 'undefined' && !!hid()

/** A command as 64-byte USB packets: channel, tag, packet number, and on the first one the length. */
export function packets(apdu: Uint8Array) {
  const body = join([apdu.length >> 8, apdu.length & 0xff], apdu)
  const out: Uint8Array<ArrayBuffer>[] = []
  for (let index = 0, at = 0; at < body.length; index++, at += 59) {
    const packet = new Uint8Array(64)
    packet.set([0x01, 0x01, 0x05, index >> 8, index & 0xff])
    packet.set(body.subarray(at, at + 59), 5)
    out.push(packet)
  }
  return out
}

/** Puts reply packets back together. Returns undefined until the last one is in. */
export function collect(parts: Uint8Array[]) {
  if (!parts.length || parts[0].length < 7) return undefined
  const length = (parts[0][5] << 8) | parts[0][6]
  const out = new Uint8Array(length)
  let at = 0
  for (const [index, part] of parts.entries()) {
    if (part[0] !== 0x01 || part[1] !== 0x01 || part[2] !== 0x05 || ((part[3] << 8) | part[4]) !== index) throw new Error(messages.bad)
    const chunk = part.subarray(index ? 5 : 7, (index ? 5 : 7) + (length - at))
    out.set(chunk, at)
    at += chunk.length
  }
  return at === length ? out : undefined
}

let line: Promise<unknown> = Promise.resolve()

/**
 * Runs `task` with the Ledger open, one task at a time, and closes it after. The browser's own device picker shows the
 * first time (it needs the tap that started this); later the device is found without asking.
 */
export function withLedger<T>(task: (send: Send) => Promise<T>): Promise<T> {
  const run = line.then(() => connect(task), () => connect(task))
  line = run.catch(() => undefined)
  return run
}

async function connect<T>(task: (send: Send) => Promise<T>): Promise<T> {
  const usb = hid()
  if (!usb) throw new Error(messages.unsupported)
  const mine = (list: HidDevice[]) => {
    const found = list.filter((device) => device.vendorId === vendor)
    // A Ledger can show a second interface for security keys. The wallet apps listen on the 0xffa0 one.
    return found.find((device) => device.collections.some((entry) => entry.usagePage === 0xffa0)) ?? found[0]
  }
  let device = mine(await usb.getDevices())
  if (!device) {
    try { device = mine(await duringPrompt(() => usb.requestDevice({ filters: [{ vendorId: vendor }] }))) } catch { /* Closed without a pick, or no tap to show it on. */ }
  }
  if (!device) throw new Error(messages.none)
  if (!device.opened) {
    try { await device.open() } catch { throw new Error(messages.busy) }
  }
  let waiting: { parts: Uint8Array[]; done: (reply: Uint8Array) => void; fail: (problem: Error) => void } | undefined
  const input = (event: { data: DataView }) => {
    const current = waiting
    if (!current) return
    current.parts.push(new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength).slice())
    try {
      const reply = collect(current.parts)
      if (reply) { waiting = undefined; current.done(reply) }
    } catch (problem) { waiting = undefined; current.fail(problem as Error) }
  }
  const unplugged = (event: { device: HidDevice }) => {
    if (event.device !== device || !waiting) return
    const { fail } = waiting
    waiting = undefined
    fail(new Error(messages.gone))
  }
  device.addEventListener('inputreport', input)
  usb.addEventListener('disconnect', unplugged)
  const send: Send = async (cla, ins, p1, p2, data = new Uint8Array()) => {
    if (data.length > 255) throw new Error(messages.bad)
    const reply = new Promise<Uint8Array>((done, fail) => { waiting = { parts: [], done, fail } })
    try {
      for (const packet of packets(join([cla, ins, p1, p2, data.length], data))) await device.sendReport(0, packet)
    } catch {
      waiting = undefined
      throw new Error(messages.gone)
    }
    const bytes = await reply
    if (bytes.length < 2) throw new Error(messages.bad)
    return { data: bytes.subarray(0, -2), status: (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1] }
  }
  try {
    return await task(send)
  } finally {
    device.removeEventListener('inputreport', input)
    usb.removeEventListener('disconnect', unplugged)
    await device.close().catch(() => undefined)
  }
}
