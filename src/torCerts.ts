// Extra certificate checks for TLS done inside the tab in Tor mode (torEngine.ts).
// cadenas checks dates, names, signatures and that the chain ends at a known root, but not that the
// certificates in between may sign others. Without that, any site's own certificate could sign a fake one
// for stillwallet.net. These run after cadenas, on the same chain, and any failure ends the connection.

type Node = { tag: number; start: number; body: number; end: number }

function node(bytes: Uint8Array, at: number, limit = bytes.length): Node {
  if (at + 2 > limit) throw new Error('Bad certificate.')
  const tag = bytes[at]
  let length = bytes[at + 1]
  let body = at + 2
  if (length & 0x80) {
    const size = length & 0x7f
    if (size < 1 || size > 3 || body + size > limit) throw new Error('Bad certificate.')
    length = 0
    for (let index = 0; index < size; index++) length = length * 256 + bytes[body + index]
    body += size
  }
  const end = body + length
  if (end > limit) throw new Error('Bad certificate.')
  return { tag, start: at, body, end }
}

function children(bytes: Uint8Array, parent: Node) {
  const list: Node[] = []
  for (let at = parent.body; at < parent.end;) {
    const child = node(bytes, at, parent.end)
    list.push(child)
    at = child.end
  }
  return list
}

const hex = (bytes: Uint8Array, part: Node) => Array.from(bytes.subarray(part.body, part.end), (byte) => byte.toString(16).padStart(2, '0')).join('')

// Object ids as DER hex.
const BASIC_CONSTRAINTS = '551d13'
const KEY_USAGE = '551d0f'
const EXT_KEY_USAGE = '551d25'
const SUBJECT_ALT_NAME = '551d11'
const SERVER_AUTH = '2b06010505070301'
const ANY_USAGE = '551d2500'
// Policy extensions can be critical on CA certificates; they don't decide who a certificate is for.
const POLICIES = new Set(['551d20', '551d24', '551d36', '551d21'])
const KNOWN = new Set([BASIC_CONSTRAINTS, KEY_USAGE, EXT_KEY_USAGE, SUBJECT_ALT_NAME, ...POLICIES])

export type CertFacts = { ca: boolean; pathLength?: number; keyUsage?: number; serverAuth?: boolean; names: string[]; selfIssued: boolean }

/** Reads what the extra checks need from one DER certificate. Throws on anything it can't read. */
export function certFacts(der: Uint8Array): CertFacts {
  const certificate = node(der, 0)
  if (certificate.tag !== 0x30 || certificate.end !== der.length) throw new Error('Bad certificate.')
  const [tbs] = children(der, certificate)
  if (!tbs || tbs.tag !== 0x30) throw new Error('Bad certificate.')
  const fields = children(der, tbs)
  const offset = fields[0]?.tag === 0xa0 ? 1 : 0
  const issuer = fields[offset + 2]
  const subject = fields[offset + 4]
  if (!issuer || !subject) throw new Error('Bad certificate.')
  const selfIssued = hex(der, issuer) === hex(der, subject)
  const facts: CertFacts = { ca: false, names: [], selfIssued }
  const wrapper = fields.find((field) => field.tag === 0xa3)
  if (!wrapper) return facts
  const [list] = children(der, wrapper)
  if (!list || list.tag !== 0x30) throw new Error('Bad certificate.')
  const seen = new Set<string>()
  for (const extension of children(der, list)) {
    const parts = children(der, extension)
    if (parts[0]?.tag !== 0x06) throw new Error('Bad certificate.')
    const id = hex(der, parts[0])
    if (seen.has(id)) throw new Error('Bad certificate.')
    seen.add(id)
    const critical = parts.length === 3 && parts[1].tag === 0x01 && der[parts[1].body] !== 0
    const value = parts[parts.length - 1]
    if (value.tag !== 0x04) throw new Error('Bad certificate.')
    if (!KNOWN.has(id)) {
      if (critical) throw new Error('Unknown critical certificate extension.')
      continue
    }
    const inner = node(der, value.body, value.end)
    if (id === BASIC_CONSTRAINTS) {
      for (const item of children(der, inner)) {
        if (item.tag === 0x01) facts.ca = der[item.body] !== 0
        if (item.tag === 0x02) facts.pathLength = item.end - item.body > 2 ? 0xffff : Number.parseInt(hex(der, item), 16)
      }
    } else if (id === KEY_USAGE) {
      if (inner.tag !== 0x03) throw new Error('Bad certificate.')
      facts.keyUsage = inner.end - inner.body > 1 ? der[inner.body + 1] : 0
    } else if (id === EXT_KEY_USAGE) {
      facts.serverAuth = children(der, inner).some((item) => item.tag === 0x06 && (hex(der, item) === SERVER_AUTH || hex(der, item) === ANY_USAGE))
    } else if (id === SUBJECT_ALT_NAME) {
      for (const item of children(der, inner)) if (item.tag === 0x82) facts.names.push(new TextDecoder().decode(der.subarray(item.body, item.end)).toLowerCase())
    }
  }
  return facts
}

/** Exact name, or a wildcard that covers only the whole first label (*.example.com). */
export function nameMatches(pattern: string, host: string) {
  const name = pattern.toLowerCase().replace(/\.$/, '')
  const target = host.toLowerCase().replace(/\.$/, '')
  if (!name.includes('*')) return name === target
  if (!name.startsWith('*.') || name.indexOf('*', 1) !== -1) return false
  const rest = name.slice(2)
  // At least two labels after the wildcard, so *.com never counts.
  if (rest.split('.').length < 2) return false
  const dot = target.indexOf('.')
  return dot > 0 && target.slice(dot + 1) === rest
}

// keyUsage bits (first byte, highest bit first).
const DIGITAL_SIGNATURE = 0x80
const KEY_CERT_SIGN = 0x04

/** Throws unless the chain the server sent is fit for this host: the first one is a site certificate for it, every other one is a CA allowed to sign. */
export function checkChain(chain: Uint8Array[], host: string) {
  if (!chain.length || chain.length > 6) throw new Error('Bad certificate chain.')
  const [leaf, ...rest] = chain.map(certFacts)
  if (leaf.ca) throw new Error('The site certificate is a CA.')
  if (leaf.keyUsage !== undefined && !(leaf.keyUsage & DIGITAL_SIGNATURE)) throw new Error('The site certificate can’t sign key exchanges.')
  if (leaf.serverAuth === false) throw new Error('The site certificate isn’t for websites.')
  if (!leaf.names.some((name) => nameMatches(name, host))) throw new Error('The site certificate is for another name.')
  rest.forEach((cert, index) => {
    if (!cert.ca) throw new Error('A certificate in the chain isn’t a CA.')
    if (cert.keyUsage !== undefined && !(cert.keyUsage & KEY_CERT_SIGN)) throw new Error('A certificate in the chain can’t sign certificates.')
    if (cert.serverAuth === false) throw new Error('A certificate in the chain isn’t for websites.')
    // CAs between this one and the site certificate, not counting self-issued ones.
    const below = rest.slice(0, index).filter((entry) => !entry.selfIssued).length
    if (cert.pathLength !== undefined && below > cert.pathLength) throw new Error('The certificate chain is too long.')
  })
}
