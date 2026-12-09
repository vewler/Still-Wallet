import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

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
