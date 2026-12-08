// The Tor relay list (consensus) decides which relays a circuit uses, and it's fetched through the bridge.
// The Tor library's own check takes any certificate the bridge hands back for a directory authority, is happy with
// three signatures, counts one authority twice and doesn't look at dates. So a bridge could serve a made up list
// signed with made up keys and put its own relays on every circuit. These checks close that:
// a certificate must be the one of the pinned authority it was asked for and not expired, the list must be current,
// and five different authorities (a majority of the nine) must have signed it.

/** v3 identity fingerprints of the directory authorities, the same eight the library ships. */
export const authorities = new Set([
  '0232AF901C31A04EE9848595AF9BB7620D4C5B2E', '14C131DFC5C6F93646BE72FA1401C02A8DF2E8B4', '23D15D965BC35114467363C165C4F724B64B4F66', '27102BC123E7AF1D4741AE047E160C91ADC76B21',
  '49015F787433103580E3B66A1707A00E60F2D15B', 'E8A9C45EDE6D711294FADF8E7951F4DE6CA56B58', 'ED03BB616EB2F60BEC80151114BB25CEF515B226', 'F533C81CEF0BC0267857C99B2F471ADF249FA232',
])
export const neededAuthorities = 5

type Certificate = { fingerprint: string; preimage?: string }
type Signature = { algorithm?: string; identity: string }
type Document = { preimage?: string; signatures: Signature[] }
/** The parts of the library's Consensus namespace used here. */
export type ConsensusLib<Circuit, Doc extends Document> = {
  verifyOrThrow: (circuit: Circuit, consensus: Doc, signal?: AbortSignal) => Promise<unknown>
  Certificate: { fetchOrThrow: (circuit: Circuit, fingerprint: string, signal?: AbortSignal) => Promise<Certificate> }
}

const hour = 3_600_000
/** Tor writes times as UTC without saying so, and Date would read them as local time. */
function utc(text: string | undefined, field: string) {
  const match = new RegExp(`^${field} (\\d{4}-\\d\\d-\\d\\d) (\\d\\d:\\d\\d:\\d\\d)$`, 'm').exec(text ?? '')
  return match ? Date.parse(`${match[1]}T${match[2]}Z`) : NaN
}

const guarded = new WeakSet<object>()

/** From now on the library only gets authority certificates that are the pinned one asked for, and in date. Safe to call again. */
export function guardCertificates<Circuit, Doc extends Document>(lib: ConsensusLib<Circuit, Doc>, now: () => number = Date.now) {
  if (guarded.has(lib.Certificate)) return
  guarded.add(lib.Certificate)
  const fetchCertificate = lib.Certificate.fetchOrThrow
  // One fetch per authority and page: checking the list asks for the same certificate several times.
  const fetched = new Map<string, Promise<Certificate>>()
  lib.Certificate.fetchOrThrow = async (circuit, fingerprint, signal) => {
    const asked = String(fingerprint).toUpperCase()
    if (!authorities.has(asked)) throw new Error('Not a directory authority.')
    let pending = fetched.get(asked)
    if (!pending) {
      pending = fetchCertificate(circuit, fingerprint, signal)
      fetched.set(asked, pending)
      pending.catch(() => { if (fetched.get(asked) === pending) fetched.delete(asked) })
    }
    const certificate = await pending
    // The library checked that the certificate is signed by the key its own fingerprint line stands for. That line has to be the authority asked for.
    const published = utc(certificate?.preimage, 'dir-key-published')
    const expires = utc(certificate?.preimage, 'dir-key-expires')
    const problem = String(certificate?.fingerprint).toUpperCase() !== asked ? 'The bridge answered with another certificate.'
      : !(published <= now() + 24 * hour) || !(expires >= now() - 24 * hour) ? 'The authority certificate is out of date.' : ''
    if (problem) {
      if (fetched.get(asked) === pending) fetched.delete(asked)
      throw new Error(problem)
    }
    return certificate
  }
}

/** Throws unless the relay list is current and signed by enough different pinned authorities. Call guardCertificates first. */
export async function verifyConsensus<Circuit, Doc extends Document>(lib: ConsensusLib<Circuit, Doc>, circuit: Circuit, consensus: Doc, signal?: AbortSignal, now = Date.now()) {
  const validAfter = utc(consensus.preimage, 'valid-after')
  const validUntil = utc(consensus.preimage, 'valid-until')
  // Like Tor itself: a list is usable from when it's made until a day past its end. Leaves room for a clock that's a bit off.
  if (!(validAfter <= now + 2 * hour) || !(validUntil >= now - 24 * hour) || !(validUntil > validAfter)) throw new Error('The Tor relay list is out of date.')
  const signers = new Map<string, Signature>()
  for (const signature of consensus.signatures ?? []) {
    const identity = String(signature?.identity).toUpperCase()
    if (signature?.algorithm === 'sha256' && authorities.has(identity) && !signers.has(identity)) signers.set(identity, signature)
  }
  let good = 0
  for (const signature of signers.values()) {
    // The library wants three signatures and counts repeats, so one authority's signature is handed to it three times to have it checked alone.
    const valid = await lib.verifyOrThrow(circuit, { ...consensus, signatures: [signature, signature, signature] }, signal).then((result) => result === true, () => false)
    if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
    if (valid) good++
    if (good >= neededAuthorities) return
  }
  throw new Error('The Tor relay list isn’t signed by enough directory authorities.')
}
