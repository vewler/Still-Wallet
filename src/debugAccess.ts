import { api } from './api'
import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

/*
 * Debug mode is for devs and testers: the Still server checks the passcode, it is never in this code. A right one comes back
 * with a signature for this wallet that only the server can make. The app keeps it in the sealed settings and checks it on every
 * unlock, so a made up answer unlocks nothing. A new passcode comes with a new key here, and every device enters the new one.
 */
export const DEBUG_ACCESS_KEY = '4dc3930a7440a33e6055694da870bd9c839a207096ee73eb75bb2b723a46ddd5'
/** What the server signs for a wallet: a one-way hash of its vault ID, nothing the server can trace back. */
export const debugBinding = (vault: string) => bytesToHex(sha256(new TextEncoder().encode(`still/debug-vault/1/${vault}`)))
export function validDebugToken(token: string, vault: string, key = DEBUG_ACCESS_KEY) {
  if (!token || !vault || !/^[\w-]{86}$/.test(token)) return false
  try {
    const signature = Uint8Array.from(atob(token.replace(/-/g, '+').replace(/_/g, '/') + '=='), (char) => char.charCodeAt(0))
    return ed25519.verify(signature, new TextEncoder().encode(`still/debug-access/1/${debugBinding(vault)}`), hexToBytes(key))
  } catch { return false }
}

/*
 * Wrong passcodes on this device: 5 in a row and every try for the next 10 minutes says "try again later" without asking the server.
 * The server keeps its own count too, so clearing this changes nothing. How long is left is never shown.
 */
const WAIT_KEY = 'still.debug.wait'
const tooMany = 'Too many tries. Try again later.'
type Wait = { wrong: number; last: number; until: number }
function readWait(): Wait {
  try {
    const value = JSON.parse(localStorage.getItem(WAIT_KEY) ?? 'null') as Partial<Wait> | null
    if (value && [value.wrong, value.last, value.until].every((entry) => typeof entry === 'number')) return value as Wait
  } catch { /* Unreadable counts as none: the server still counts. */ }
  return { wrong: 0, last: 0, until: 0 }
}
function saveWait(wait: Wait | null) {
  try { if (wait) localStorage.setItem(WAIT_KEY, JSON.stringify(wait)); else localStorage.removeItem(WAIT_KEY) } catch { /* The server still counts. */ }
}
const waitMs = 10 * 60_000

/** Asks the server. Resolves with the signature for this wallet, throws on a wrong passcode, a block or no answer. */
export async function checkDebugPasscode(code: string, vault: string) {
  const now = Date.now()
  const wait = readWait()
  // A clock set back doesn't shorten the wait: anything further away than a whole wait is read as a wait from now.
  if (wait.until > now) { if (wait.until - now > waitMs) saveWait({ ...wait, until: now + waitMs }); throw new Error(tooMany) }
  const response = await fetch(api('/api/debug/unlock'), {
    method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, vault: debugBinding(vault) }),
  }).catch(() => undefined)
  if (response?.status === 401 || response?.status === 429) {
    const wrong = response.status === 401 ? (now - wait.last < waitMs ? wait.wrong : 0) + 1 : 5
    saveWait(wrong >= 5 ? { wrong: 0, last: now, until: now + waitMs } : { wrong, last: now, until: 0 })
    throw new Error(response.status === 401 ? 'Wrong passcode.' : tooMany)
  }
  const token = response?.ok ? (await response.json().catch(() => null) as { token?: unknown } | null)?.token : undefined
  if (typeof token !== 'string' || !validDebugToken(token, vault)) throw new Error('Couldn’t check the passcode. Try again.')
  saveWait(null)
  return token
}
