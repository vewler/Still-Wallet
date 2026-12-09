// Face ID unlock was removed. Phones that turned it on still hold a second,
// passkey-wrapped copy of the phrase: drop it and tell the phone the passkey is gone.
const PASSKEY_KEY = 'still.passkey.v1'

export function forgetOldFaceId() {
  let credential: string | undefined
  try {
    const raw = localStorage.getItem(PASSKEY_KEY)
    if (raw === null) return
    credential = (JSON.parse(raw) as { credential?: unknown } | null)?.credential as string | undefined
  } catch { /* Corrupted entry: just remove it. */ }
  try { localStorage.removeItem(PASSKEY_KEY) } catch { return }
  const signal = typeof PublicKeyCredential === 'undefined' ? undefined
    : (PublicKeyCredential as unknown as { signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void> }).signalUnknownCredential
  if (typeof credential === 'string' && signal) {
    const credentialId = credential.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    void signal.call(PublicKeyCredential, { rpId: location.hostname, credentialId }).catch(() => {})
  }
}
