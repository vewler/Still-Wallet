// The Tor client itself, loaded only when Tor mode is on (see tor.ts).
// echalote speaks the Tor protocol in the tab and reaches the network through a Snowflake bridge over a WebSocket.
// cadenas does TLS inside the Tor stream, checking the site's certificate, so the exit relay only sees encrypted bytes.
// torCerts.ts adds the chain checks cadenas leaves out, so an exit can't pass off a forged certificate.
import { Consensus, createSnowflakeStream, TorClientDuplex, type Circuit } from '@hazae41/echalote'
import { Ciphers, TlsClientDuplex } from '@hazae41/cadenas'
import { fetch as streamFetch } from '@hazae41/fleche'
import { Opaque, Writable } from '@hazae41/binary'
import { FullDuplex } from '@hazae41/cascade'
import { AesWasm } from '@hazae41/aes.wasm'
import { RsaWasm } from '@hazae41/rsa.wasm'
import { BitwiseWasm } from '@hazae41/bitwise.wasm'
import { Sha1 } from '@hazae41/sha1'
import { Ed25519 } from '@hazae41/ed25519'
import { X25519 } from '@hazae41/x25519'
import { Base16 } from '@hazae41/base16'
import { Base64 } from '@hazae41/base64'
import * as Scure from '@scure/base'
import { checkChain } from './torCerts'
import { guardCertificates, verifyConsensus } from './torConsensus'
import { sha1 } from '@noble/hashes/legacy.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'

const bridges = ['wss://snowflake.torproject.net/', 'wss://snowflake.bamsoftware.com/']
// Only key exchanges whose signature cadenas checks.
const ciphers = [Ciphers.TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384, Ciphers.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384]
const circuitCount = 3
const parallel = 8

export type TorEngine = { fetch: (target: URL, init: { method: string; headers: Headers; body?: Uint8Array; signal: AbortSignal }) => Promise<Response>; close: () => void }

let cryptoReady: Promise<void> | undefined
function setupCrypto() {
  cryptoReady ??= (async () => {
    await Promise.all([AesWasm.initBundled(), RsaWasm.initBundled(), BitwiseWasm.initBundled()])
    Sha1.set(Sha1.fromNoble({ sha1 } as never))
    // These adapters were written for noble v1, which called it randomPrivateKey.
    const ed = { ...ed25519, utils: { ...ed25519.utils, randomPrivateKey: ed25519.utils.randomSecretKey } }
    const x = { ...x25519, utils: { ...x25519.utils, randomPrivateKey: x25519.utils.randomSecretKey } }
    Ed25519.set(await Ed25519.fromNativeOrNoble({ ed25519: ed } as never))
    // Not the WebCrypto one: it imports public keys with usages browsers now reject.
    X25519.set(X25519.fromNoble({ x25519: x } as never))
    Base16.set(Base16.fromScure(Scure as never))
    Base64.set(Base64.fromScure(Scure as never))
  })()
  return cryptoReady
}

const timeout = (ms: number) => AbortSignal.timeout(ms)
const pick = <T>(list: T[]) => list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length]

/** A WebSocket as the byte duplex echalote reads from and writes to. */
function socketDuplex(socket: WebSocket) {
  const duplex = new FullDuplex<Opaque, Writable>({
    output: { write: (chunk: Writable) => { socket.send(Writable.writeToBytesOrThrow(chunk) as Uint8Array<ArrayBuffer>) } },
    close: () => socket.close(),
    error: () => socket.close(),
  } as never)
  socket.binaryType = 'arraybuffer'
  socket.addEventListener('message', (event) => { try { duplex.input.enqueue(new Opaque(new Uint8Array(event.data as ArrayBuffer))) } catch { /* closed */ } })
  socket.addEventListener('close', () => { try { duplex.close() } catch { /* already closed */ } })
  return duplex
}

function openSocket(Socket: typeof WebSocket, url: string) {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new Socket(url)
    const timer = window.setTimeout(() => { socket.close(); reject(new Error('The Tor bridge did not answer.')) }, 15_000)
    socket.onopen = () => { window.clearTimeout(timer); resolve(socket) }
    socket.onerror = () => { window.clearTimeout(timer); reject(new Error('Couldn’t reach the Tor bridge.')) }
  })
}

/** Connects to Tor and keeps a few 3-hop circuits ready. Socket is the real WebSocket (the global one is blocked in Tor mode). */
export async function startTor(Socket: typeof WebSocket): Promise<TorEngine> {
  await setupCrypto()
  let socket: WebSocket | undefined
  for (const bridge of bridges) {
    try { socket = await openSocket(Socket, bridge); break } catch { /* try the next bridge */ }
  }
  if (!socket) throw new Error('Couldn’t reach a Tor bridge.')
  const bridgeSocket = socket
  const tor = new TorClientDuplex()
  const snowflake = createSnowflakeStream(socketDuplex(bridgeSocket) as never)
  snowflake.outer.readable.pipeTo(tor.inner.writable).catch(() => {})
  tor.inner.readable.pipeTo(snowflake.outer.writable).catch(() => {})
  await tor.waitOrThrow(timeout(30_000))

  // One hop to the bridge is enough to read the public relay list.
  const directory = await tor.createOrThrow(timeout(20_000))
  // The library's own check is too easy on a lying bridge, see torConsensus.ts.
  guardCertificates(Consensus as never)
  const listSignal = timeout(90_000)
  const consensus = await Consensus.fetchOrThrow(directory, listSignal)
  await verifyConsensus(Consensus as never, directory, consensus as never, listSignal)
  const stable = (relay: Consensus.Microdesc.Head) => relay.flags.includes('Fast') && relay.flags.includes('Stable') && relay.flags.includes('Running') && relay.flags.includes('Valid')
  const middles = consensus.microdescs.filter((relay) => stable(relay) && !relay.flags.includes('Exit'))
  const exits = consensus.microdescs.filter((relay) => stable(relay) && relay.flags.includes('Exit') && !relay.flags.includes('BadExit'))
  if (!middles.length || !exits.length) throw new Error('The Tor relay list was empty.')

  let closed = false
  async function buildCircuit(): Promise<Circuit> {
    let last: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      let circuit: Circuit | undefined
      try {
        circuit = await tor.createOrThrow(timeout(20_000))
        const middle = await Consensus.Microdesc.fetchOrThrow(directory, pick(middles), timeout(15_000))
        await circuit.extendOrThrow(middle, timeout(15_000))
        const exit = await Consensus.Microdesc.fetchOrThrow(directory, pick(exits), timeout(15_000))
        await circuit.extendOrThrow(exit, timeout(15_000))
        return circuit
      } catch (problem) {
        last = problem
        void circuit?.close().catch(() => {})
        if (closed || tor.closed) break
      }
    }
    throw new Error('Couldn’t build a Tor circuit.', { cause: last })
  }

  const circuits: (Promise<Circuit> | undefined)[] = []
  const slot = (index: number) => {
    const building = buildCircuit()
    circuits[index] = building
    building.catch(() => { if (circuits[index] === building) circuits[index] = undefined })
    return building
  }
  for (let index = 0; index < circuitCount; index++) slot(index)
  await Promise.any(circuits as Promise<Circuit>[]).catch((problem: AggregateError) => { throw problem.errors[0] })

  // Requests share the circuits; a few at a time so the bridge isn't flooded.
  let active = 0
  const waiting: (() => void)[] = []
  const acquire = () => active < parallel ? (active++, Promise.resolve()) : new Promise<void>((resolve) => waiting.push(() => { active++; resolve() }))
  const release = () => { active--; waiting.shift()?.() }
  let turn = 0

  async function torFetch(target: URL, init: { method: string; headers: Headers; body?: Uint8Array; signal: AbortSignal }) {
    if (closed || tor.closed) throw new Error('Tor is closed.')
    await acquire()
    try {
      for (let attempt = 0; ; attempt++) {
        const index = turn++ % circuitCount
        const circuit = await (circuits[index] ?? slot(index))
        let stream
        try {
          const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80)
          stream = await circuit.openOrThrow(target.hostname, port, undefined, AbortSignal.any([init.signal, timeout(20_000)]))
        } catch (problem) {
          if (init.signal.aborted) throw problem
          // A dead circuit or an exit that won't connect there: replace it and try another.
          const current = circuits[index]
          if (current && await current.then((open) => open === circuit, () => false)) { void circuit.close().catch(() => {}); slot(index) }
          if (attempt >= 2) throw problem
          continue
        }
        let transport = stream.outer
        if (target.protocol === 'https:') {
          const host = target.hostname
          const certificates = (chain: { toDER: () => unknown }[]) => checkChain(chain.map((cert) => new Uint8Array(Writable.writeToBytesOrThrow(cert.toDER() as never))), host)
          const tls = new TlsClientDuplex({ host_name: host, ciphers, certificates } as never)
          stream.outer.readable.pipeTo(tls.inner.writable).catch(() => {})
          tls.inner.readable.pipeTo(stream.outer.writable).catch(() => {})
          transport = tls.outer as never
        }
        const headers = new Headers(init.headers)
        headers.set('Connection', 'close')
        // A fixed length, so a GET isn't sent as an empty chunked body.
        headers.set('Content-Length', String(init.body?.length ?? 0))
        return await streamFetch(target.href, { method: init.method, headers, body: init.body, signal: init.signal, stream: transport } as never)
      }
    } finally {
      release()
    }
  }

  return {
    fetch: torFetch,
    close() {
      closed = true
      circuits.forEach((circuit) => void circuit?.then((open) => open.close(), () => {}).catch(() => {}))
      try { tor.close() } catch { /* already closed */ }
      bridgeSocket.close()
    },
  }
}
