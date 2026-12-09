import { problems } from './driver'
import { duringPrompt } from '../prompts'

/**
 * The USB side of the BitBox02 library (it asks for these four by name). WebHID only. The library's own version takes
 * whichever device this site was allowed first, so with a Ledger allowed too it could miss the BitBox02.
 */

type Report = { data: DataView }
type HidDevice = {
  vendorId: number
  productId: number
  opened: boolean
  open(): Promise<void>
  close(): Promise<void>
  sendReport(id: number, data: Uint8Array<ArrayBuffer>): Promise<void>
  addEventListener(type: 'inputreport', listener: (event: Report) => void): void
  removeEventListener(type: 'inputreport', listener: (event: Report) => void): void
}
type Hid = {
  getDevices(): Promise<HidDevice[]>
  requestDevice(options: { filters: { vendorId: number; productId: number }[] }): Promise<HidDevice[]>
  addEventListener(type: 'disconnect', listener: (event: { device: HidDevice }) => void): void
  removeEventListener(type: 'disconnect', listener: (event: { device: HidDevice }) => void): void
}

const hid = () => (navigator as unknown as { hid?: Hid }).hid

export const failure = { message: '' }
let open: HidDevice | undefined
let detach: (() => void) | undefined
let pulled: ((problem: Error) => void) | undefined

/**
 * Ends with "unplugged" when the device in use is pulled out. The library itself keeps waiting for an answer that never
 * comes, so the call that uses it races this. Never ends once the device is released.
 */
export function whenUnplugged() {
  failure.message = ''
  return new Promise<never>((_, fail) => { pulled = fail })
}

export const hasWebHID = () => !!hid()
export const jsSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
export async function getBridgeDevice(): Promise<never> { throw new Error(problems.unsupported) }

export async function getWebHIDDevice(vendorId: number, productId: number, closed?: () => void) {
  failure.message = ''
  const usb = hid()
  if (!usb) { failure.message = problems.unsupported; return null }
  const mine = (list: HidDevice[]) => list.find((device) => device.vendorId === vendorId && device.productId === productId)
  let device = mine(await usb.getDevices())
  if (!device) {
    try { device = mine(await duringPrompt(() => usb.requestDevice({ filters: [{ vendorId, productId }] }))) } catch { /* Closed without a pick, or no tap to show it on. */ }
  }
  if (!device) { failure.message = 'No BitBox02 was found. Plug it in, unlock it and try again.'; return null }
  if (!device.opened) {
    try { await device.open() } catch { failure.message = problems.busy; return null }
  }
  const found = device
  open = found
  const queue: Uint8Array[] = []
  const waiting: ((report: Uint8Array) => void)[] = []
  let unplugged = false
  const input = (event: Report) => {
    const report = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength).slice()
    const next = waiting.shift()
    if (next) next(report)
    else queue.push(report)
  }
  // Pulled out while the library waits for an answer: the call using it ends with "unplugged" (see whenUnplugged). The
  // library's own wait is left as it is: failing it makes the library crash, which can break the next connect too.
  const lost = (event: { device: HidDevice }) => {
    if (event.device !== found) return
    unplugged = true
    failure.message = problems.gone
    pulled?.(new Error(problems.gone))
    pulled = undefined
  }
  found.addEventListener('inputreport', input)
  usb.addEventListener('disconnect', lost)
  detach = () => { found.removeEventListener('inputreport', input); usb.removeEventListener('disconnect', lost) }
  return {
    write: (bytes: Uint8Array) => { if (found.opened) void found.sendReport(0, new Uint8Array(bytes)).catch(() => {}) },
    read: () => new Promise<Uint8Array>((done) => { const report = queue.shift(); if (report) done(report); else waiting.push(done) }),
    close: () => { detach?.(); detach = undefined; void found.close().catch(() => {}).then(() => closed?.()) },
    valid: () => found.opened && !unplugged,
  }
}

/** Closes the device if a call left it open, so the next one (or another app) can have it. */
export async function release() {
  const device = open
  open = undefined
  pulled = undefined
  detach?.()
  detach = undefined
  if (device?.opened) await device.close().catch(() => {})
}
