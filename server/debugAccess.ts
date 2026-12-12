import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { ed25519 } from '@noble/curves/ed25519.js'

/**
 * Debug mode's passcode. Only devs and testers get it, so it is never in this code: the worker secret STILL_DEBUG_CODE holds
 * `pbkdf2-sha256$<iterations>$<salt>$<hash>` (base64url), a salted hash of it. Make one with `hashDebugCode`.
 * True when `code` is right, false when not, undefined when no usable secret is set (debug mode stays locked then).
 */
export async function checkDebugCode(secret: string | undefined, code: string): Promise<boolean | undefined> {
  const parts = (secret ?? '').trim().split('$')
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return undefined
  const iterations = Number(parts[1])
  const salt = new Uint8Array(Buffer.from(parts[2], 'base64url'))
  const expected = Buffer.from(parts[3], 'base64url')
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 100_000 || salt.length < 16 || expected.length !== 32) return undefined
  return timingSafeEqual(await derive(code, salt, iterations), expected)
}

/** The secret's value for a passcode. Run it where nobody can read along, and keep the passcode out of files and logs. */
export async function hashDebugCode(code: string, iterations = 20_000) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16))
  return `pbkdf2-sha256$${iterations}$${Buffer.from(salt).toString('base64url')}$${(await derive(code, salt, iterations)).toString('base64url')}`
}

async function derive(code: string, salt: Uint8Array<ArrayBuffer>, iterations: number) {
  const key = await globalThis.crypto.subtle.importKey('raw', new TextEncoder().encode(code.normalize('NFC')), 'PBKDF2', false, ['deriveBits'])
  return Buffer.from(await globalThis.crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256))
}

/*
 * What a right passcode gets back: a signature the app keeps with the wallet and checks on every unlock, so a made up
 * "right" answer (a replaced fetch, a proxy) unlocks nothing. The key comes from the secret, so a new passcode means a new key:
 * every device has to enter the new one, and the app's DEBUG_ACCESS_KEY (src/debug.ts) is set to `debugPublicKey` of it.
 */
const signingSeed = (secret: string) => createHmac('sha256', secret.trim()).update('still/debug-sign/1').digest()
export const debugAccessMessage = (binding: string) => new TextEncoder().encode(`still/debug-access/1/${binding}`)
/** `binding` is the app's one-way hash of the wallet's vault ID, so the signature only fits that wallet. */
export const signDebugAccess = (secret: string, binding: string) => Buffer.from(ed25519.sign(debugAccessMessage(binding), new Uint8Array(signingSeed(secret)))).toString('base64url')
export const debugPublicKey = (secret: string) => Buffer.from(ed25519.getPublicKey(new Uint8Array(signingSeed(secret)))).toString('hex')

/*
 * Wrong passcodes: 5 in a row and that client is blocked for 10 minutes. Every try in that time gets the same "try again later",
 * the right passcode too, and nothing says how long is left. Kept on the server, so a restart or a cleared browser changes nothing.
 */
export type DebugLock = { wrong: number; last: number; until: number }
export type DebugLockStore = { get(client: string): Promise<DebugLock | undefined>; set(client: string, lock: DebugLock | undefined): Promise<void> }
export const debugLockRules = { tries: 5, wait: 10 * 60_000 }
export const debugBlocked = (lock: DebugLock | undefined, now = Date.now()) => !!lock && lock.until > now
/** After a try: right clears it, the fifth wrong one in a row (each within 10 minutes of the last) starts the wait. */
export function afterDebugTry(lock: DebugLock | undefined, right: boolean, now = Date.now()): DebugLock | undefined {
  if (right) return undefined
  const wrong = (lock && now - lock.last < debugLockRules.wait ? lock.wrong : 0) + 1
  return wrong >= debugLockRules.tries ? { wrong: 0, last: now, until: now + debugLockRules.wait } : { wrong, last: now, until: 0 }
}
/** In memory, for one server process. The worker adds its own store that outlives an instance. */
export function memoryDebugLocks(): DebugLockStore {
  const locks = new Map<string, DebugLock>()
  return {
    async get(client) {
      const now = Date.now()
      if (locks.size > 10_000) for (const [key, lock] of locks) if (lock.until <= now && now - lock.last >= debugLockRules.wait) locks.delete(key)
      return locks.get(client)
    },
    async set(client, lock) { if (lock) locks.set(client, lock); else locks.delete(client) },
  }
}
