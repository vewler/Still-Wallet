import { type NetworkId } from '../src/networks.ts'

/** A spending permission somebody once gave, as found in the history. The app reads from the chain whether it still counts. */
export type Given = { kind: 'token' | 'item' | 'all' | 'permit2'; contract: string; spender: string; id?: string; hash?: string }
export type GivenList = { complete: boolean; list: Given[] }
type Log = { address?: unknown; topics?: unknown; data?: unknown; transactionHash?: unknown; blockNumber?: unknown }
type Fetch = typeof fetch

const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
const PERMIT2_APPROVAL = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'
const PERMIT2_PERMIT = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec'
/** Uniswap's Permit2: the same address everywhere, its own one on ZKsync. Any contract could log what it logs, so only these count. */
const permit2 = new Set(['0x000000000022d473030f116ddee9f6b43ac78ba3', '0x0000000000225e31d15943971f47ad3022f714fa'])
const topics = [APPROVAL, APPROVAL_FOR_ALL, PERMIT2_APPROVAL, PERMIT2_PERMIT]

/** Networks whose own node answers for the whole history of one address in a single call (checked 2026-12-22). */
const wholeHistory = new Set<NetworkId>(['sonic-main', 'scroll-main', 'zksync-main'])
const TRONGRID = 'https://api.trongrid.io'

const textLimit = 8 * 1024 * 1024
const most = 2000
const none: GivenList = { complete: false, list: [] }

const topicAddress = (topic: unknown) => typeof topic === 'string' && /^0x0{24}[\da-f]{40}$/i.test(topic) ? `0x${topic.slice(26).toLowerCase()}` : ''

/** Every permission these logs ever gave, each one once. Whether it still stands is for the app to read from the chain: the logs may come in any order. */
export function readGiven(logs: Log[], owner: string): Given[] {
  const me = owner.toLowerCase()
  const given = new Map<string, Given>()
  for (const log of logs) {
    const parts = Array.isArray(log.topics) ? log.topics.filter((topic) => typeof topic === 'string') as string[] : []
    const contract = typeof log.address === 'string' && /^0x[\da-f]{40}$/i.test(log.address) ? log.address.toLowerCase() : ''
    const data = typeof log.data === 'string' && /^0x[\da-f]*$/i.test(log.data) ? log.data : '0x'
    if (!contract || topicAddress(parts[1]) !== me) continue
    const hash = typeof log.transactionHash === 'string' && /^0x[\da-f]{64}$/i.test(log.transactionHash) ? log.transactionHash.toLowerCase() : undefined
    const first = /^0x[\da-f]{64}/i.test(data) ? BigInt(data.slice(0, 66)) : 0n
    const spender = topicAddress(parts[2])
    if (parts[0] === APPROVAL && parts.length === 4) {
      if (!/^0x[\da-f]{64}$/i.test(parts[3])) continue
      const id = BigInt(parts[3]).toString()
      if (spender && BigInt(spender)) given.set(`item ${contract} ${id}`, { kind: 'item', contract, spender, id, hash })
    } else if (parts[0] === APPROVAL && spender) {
      if (first) given.set(`token ${contract} ${spender}`, { kind: 'token', contract, spender, hash })
    } else if (parts[0] === APPROVAL_FOR_ALL && spender) {
      if (first) given.set(`all ${contract} ${spender}`, { kind: 'all', contract, spender, hash })
    } else if ((parts[0] === PERMIT2_APPROVAL || parts[0] === PERMIT2_PERMIT) && permit2.has(contract)) {
      const [token, app] = [spender, topicAddress(parts[3])]
      if (!token || !app) continue
      if (first) given.set(`permit2 ${token} ${app}`, { kind: 'permit2', contract: token, spender: app, hash })
    }
  }
  return [...given.values()]
}

async function json(fetchUpstream: Fetch, url: string, signal: AbortSignal, body?: string) {
  const upstream = await fetchUpstream(url, {
    method: body ? 'POST' : 'GET', body, redirect: 'error', signal,
    headers: { Accept: 'application/json', 'User-Agent': 'StillWallet/0.1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
  })
  if (!upstream.ok) { await upstream.body?.cancel(); throw new Error('The provider refused.') }
  const parts: Uint8Array[] = []
  let size = 0
  for await (const part of upstream.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length
    if (size > textLimit) throw new Error('Too much history.')
    parts.push(part)
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>
}

const padded = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`

async function fromNode(endpoint: string, owner: string, fetchUpstream: Fetch, signal: AbortSignal) {
  const reply = await json(fetchUpstream, endpoint, signal, JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [{ fromBlock: '0x0', toBlock: 'latest', topics: [topics, padded(owner)] }],
  }))
  if (!Array.isArray(reply.result)) throw new Error('The provider sent no history.')
  return reply.result as Log[]
}

/** TronGrid lists an address's token approvals next to its transfers, newest first. */
async function fromTron(owner: string, fetchUpstream: Fetch, signal: AbortSignal): Promise<GivenList> {
  const seen = new Map<string, Given>()
  let next = ''
  for (let round = 0; ; round++) {
    if (round === 5) throw new Error('Too much history.')
    const reply = await json(fetchUpstream, `${TRONGRID}/v1/accounts/${owner}/transactions/trc20?only_confirmed=true&only_from=true&limit=200${next ? `&fingerprint=${encodeURIComponent(next)}` : ''}`, signal)
    if (!Array.isArray(reply.data)) throw new Error('The provider sent no history.')
    for (const entry of reply.data as { type?: unknown; from?: unknown; to?: unknown; value?: unknown; transaction_id?: unknown; token_info?: { address?: unknown } }[]) {
      const contract = entry?.token_info?.address
      if (entry?.type !== 'Approval' || entry.from !== owner || !tronAddress(contract) || !tronAddress(entry.to)) continue
      const id = `${contract} ${entry.to}`
      if (entry.value !== '0' && !seen.has(id)) seen.set(id, { kind: 'token', contract, spender: entry.to, hash: typeof entry.transaction_id === 'string' && /^[\da-f]{64}$/i.test(entry.transaction_id) ? entry.transaction_id : undefined })
    }
    const more = (reply.meta as { fingerprint?: unknown } | undefined)?.fingerprint
    if (typeof more !== 'string' || !more) break
    next = more
  }
  return { complete: true, list: [...seen.values()] }
}
const tronAddress = (value: unknown): value is string => typeof value === 'string' && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(value)

/** Whether there's anyone to ask on this network. */
export const hasHistory = (network: NetworkId) => network === 'tron-main' || wholeHistory.has(network)

/**
 * Permissions this address ever gave on a network, where the provider that already reads its balance can say all of it.
 * No explorer is asked on the other networks: that would be one more company that learns the address.
 * `complete` is only true when it did. Anything else (no such provider, busy, too long a history) comes back empty and incomplete.
 */
export async function givenPermissions(network: NetworkId, owner: string, endpoint: string, fetchUpstream: Fetch, gone?: AbortSignal): Promise<GivenList> {
  if (!hasHistory(network)) return none
  const deadline = Date.now() + 10_000
  const signal = () => { const late = AbortSignal.timeout(Math.max(1, deadline - Date.now())); return gone ? AbortSignal.any([gone, late]) : late }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (network === 'tron-main') return cut(await fromTron(owner, fetchUpstream, signal()))
      return cut({ complete: true, list: readGiven(await fromNode(endpoint, owner, fetchUpstream, signal()), owner) })
    } catch {
      if (attempt || gone?.aborted || Date.now() > deadline - 3_000) return none
      await new Promise((done) => setTimeout(done, 800))
    }
  }
  return none
}
const cut = (given: GivenList): GivenList => given.list.length > most ? { complete: false, list: given.list.slice(-most) } : given
